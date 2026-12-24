/* ClipNest 常用工具
 * - 文件工具（解压压缩包、压缩为 ZIP、文件哈希校验）：通过原生通道调用 macOS 系统能力（bsdtar / ditto / Rust），只在本机处理。
 * - 文本工具（Base64、JSON 格式化、时间戳转换、随机密码）：纯本地 JS，网页版与安装包都可用。 */
(function () {
  'use strict';

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  var isNative = window.ClipNestNative.isNative;
  var nativeCall = window.ClipNestNative.call;

  function toast(message) {
    if (typeof window.showToast === 'function') window.showToast(message);
  }

  /* ---------- 小工具 ---------- */
  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function displayPath(path) {
    if (!path) return '—';
    var match = /^\/Users\/[^/]+(\/.*)?$/.exec(path);
    return match ? '~' + (match[1] || '') : path;
  }

  function legacyCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (error) { ok = false; }
    document.body.removeChild(area);
    if (!ok) throw new Error('复制失败，请手动选中复制');
    return true;
  }

  function copyText(text) {
    if (!text) return Promise.reject(new Error('没有可复制的内容'));
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function setHint(el, kind, text) {
    if (!el) return;
    el.className = 'tool-hint' + (kind ? ' ' + kind : '');
    el.textContent = text || '';
  }

  function hideResult(el) {
    if (!el) return;
    el.classList.add('hidden');
    el.classList.remove('ok', 'error');
    el.textContent = '';
  }

  function showResult(el, kind, title, detail) {
    if (!el) return;
    el.classList.remove('hidden');
    el.classList.remove('ok', 'error');
    el.classList.add(kind);
    el.textContent = '';
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon icon-16');
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', kind === 'ok' ? '#i-check-circle' : '#i-info');
    svg.appendChild(use);
    var wrap = document.createElement('div');
    var strong = document.createElement('strong');
    strong.textContent = title;
    wrap.appendChild(strong);
    if (detail) {
      var span = document.createElement('span');
      span.textContent = detail;
      wrap.appendChild(span);
    }
    el.appendChild(svg);
    el.appendChild(wrap);
  }

  /* ---------- 文件任务进度与取消 ----------
   * 解压/压缩/哈希在原生端登记为可取消任务：页面生成 jobId 随调用传入，
   * 原生端经 file-tool-progress 事件回报阶段与进度，取消按钮调用 cancelFileTool。
   * 进度 UI 动态创建并插在操作按钮旁，不依赖页面预置节点。 */
  var activeFileJobs = {};

  function makeJobId(kind) {
    return kind + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function ensureJobUI(kind, anchorBtn) {
    var existing = activeFileJobs[kind];
    if (existing && existing.container) return existing;
    var container = document.createElement('div');
    container.className = 'tool-progress';
    container.style.display = 'none';
    container.style.alignItems = 'center';
    container.style.gap = '8px';
    container.style.marginTop = '8px';
    container.style.flexWrap = 'wrap';
    var bar = document.createElement('progress');
    bar.style.flex = '1 1 120px';
    bar.setAttribute('aria-label', '处理进度');
    var text = document.createElement('span');
    text.className = 'tool-progress-text';
    text.setAttribute('aria-live', 'polite');
    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn ghost small';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', function () { cancelFileJob(kind); });
    container.appendChild(bar);
    container.appendChild(text);
    container.appendChild(cancelBtn);
    var anchor = anchorBtn && anchorBtn.closest
      ? (anchorBtn.closest('.tool-actions') || anchorBtn.closest('.tool-file-row') || anchorBtn)
      : anchorBtn;
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(container, anchor.nextSibling);
    var job = { jobId: null, container: container, bar: bar, text: text, cancelBtn: cancelBtn };
    activeFileJobs[kind] = job;
    return job;
  }

  function startFileJob(kind, anchorBtn, label) {
    var job = ensureJobUI(kind, anchorBtn);
    job.jobId = makeJobId(kind);
    job.bar.removeAttribute('value');
    job.bar.removeAttribute('max');
    job.text.textContent = label || '正在处理…';
    job.cancelBtn.disabled = false;
    job.cancelBtn.textContent = '取消';
    job.container.style.display = 'flex';
    return job.jobId;
  }

  function finishFileJob(kind, jobId) {
    var job = activeFileJobs[kind];
    if (!job || (jobId && job.jobId !== jobId)) return;
    job.jobId = null;
    job.container.style.display = 'none';
  }

  function cancelFileJob(kind) {
    var job = activeFileJobs[kind];
    if (!job || !job.jobId) return;
    job.cancelBtn.disabled = true;
    job.cancelBtn.textContent = '正在取消…';
    nativeCall('cancelFileTool', { jobId: job.jobId }).catch(function (error) {
      job.cancelBtn.disabled = false;
      job.cancelBtn.textContent = '取消';
      toast('取消失败：' + error.message);
    });
  }

  function formatProgressValue(value, unit) {
    return unit === 'entries' ? value + ' 项' : formatBytes(value);
  }

  function handleFileProgress(payload) {
    if (!payload || !payload.jobId) return;
    var kinds = Object.keys(activeFileJobs);
    for (var i = 0; i < kinds.length; i += 1) {
      var job = activeFileJobs[kinds[i]];
      if (!job || job.jobId !== payload.jobId) continue;
      var label = payload.message || '正在处理…';
      if (payload.percent !== null && payload.percent !== undefined) {
        job.bar.max = 100;
        job.bar.value = payload.percent;
        label += ' ' + Math.round(payload.percent) + '%';
      } else {
        job.bar.removeAttribute('value');
        job.bar.removeAttribute('max');
        if (payload.done !== null && payload.done !== undefined &&
            payload.total !== null && payload.total !== undefined) {
          label += ' ' + formatProgressValue(payload.done, payload.unit) +
            ' / ' + formatProgressValue(payload.total, payload.unit);
        } else if (payload.done !== null && payload.done !== undefined) {
          label += ' ' + formatProgressValue(payload.done, payload.unit);
        }
      }
      if (payload.elapsedMs >= 1000) label += ' · 已用 ' + Math.round(payload.elapsedMs / 1000) + ' 秒';
      job.text.textContent = label;
      return;
    }
  }

  function listenFileProgress() {
    if (window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen) {
      window.__TAURI__.event.listen('file-tool-progress', function (event) {
        handleFileProgress(event.payload);
      }).catch(function () {});
    }
  }

  function isCancelled(error) {
    return !!(error && /已取消/.test(error.message || ''));
  }

  /* ---------- 解压压缩包 ---------- */
  var archive = null;

  function renderEntries(entries, total) {
    var box = $('#extractEntries');
    if (!box) return;
    box.textContent = '';
    var preview = entries.slice(0, 6);
    preview.forEach(function (name) {
      var code = document.createElement('code');
      code.textContent = name;
      code.title = name;
      box.appendChild(code);
    });
    if (total > preview.length) {
      var more = document.createElement('span');
      more.className = 'tool-entries-more';
      more.textContent = '… 共 ' + total + ' 项';
      box.appendChild(more);
    }
  }

  function pickArchive() {
    return nativeCall('pickArchive').then(function (info) {
      if (!info) return null;
      archive = { path: info.path, name: info.name, size: info.size, dest: info.defaultDest, extracted: false };
      $('#extractEmpty').classList.add('hidden');
      $('#extractBody').classList.remove('hidden');
      $('#extractName').textContent = info.name;
      $('#extractName').title = info.path;
      $('#extractMeta').textContent = formatBytes(info.size) + ' · ' + displayPath(info.path);
      $('#extractDest').textContent = displayPath(info.defaultDest);
      $('#extractDest').title = info.defaultDest;
      $('#extractRevealBtn').classList.add('hidden');
      hideResult($('#extractResult'));
      var box = $('#extractEntries');
      box.innerHTML = '<span class="tool-entries-more">正在读取压缩包内容…</span>';
      return nativeCall('listArchive', { path: info.path }).then(function (listed) {
        if (!archive || archive.path !== info.path) return;
        renderEntries(listed.entries || [], listed.total || 0);
        $('#extractMeta').textContent = formatBytes(info.size) + ' · 共 ' + (listed.total || 0) + ' 项 · ' + displayPath(info.path);
      }).catch(function (error) {
        box.textContent = '';
        var err = document.createElement('span');
        err.className = 'tool-entries-error';
        err.textContent = '无法预览内容：' + error.message;
        box.appendChild(err);
      });
    }).catch(function (error) {
      toast(error.message);
    });
  }

  function changeExtractDest() {
    if (!archive) return Promise.resolve();
    return nativeCall('chooseFolder').then(function (picked) {
      if (!picked || !picked.path) return;
      archive.dest = picked.path;
      archive.extracted = false;
      $('#extractDest').textContent = displayPath(picked.path);
      $('#extractDest').title = picked.path;
      $('#extractRevealBtn').classList.add('hidden');
      hideResult($('#extractResult'));
    }).catch(function (error) { toast(error.message); });
  }

  function runExtract() {
    if (!archive) return Promise.resolve();
    var btn = $('#extractRunBtn');
    if (!btn || btn.getAttribute('aria-busy') === 'true') return Promise.resolve();
    btn.setAttribute('aria-busy', 'true');
    var original = btn.innerHTML;
    btn.textContent = '正在解压…';
    hideResult($('#extractResult'));
    $('#extractRevealBtn').classList.add('hidden');
    var jobId = startFileJob('extract', btn, '正在检查压缩包内容…');
    return nativeCall('extractArchive', { path: archive.path, dest: archive.dest, jobId: jobId }).then(function (result) {
      archive.dest = result.dest;
      archive.extracted = true;
      $('#extractDest').textContent = displayPath(result.dest);
      $('#extractDest').title = result.dest;
      showResult($('#extractResult'), 'ok', '已解压 ' + result.files + ' 个文件', '保存位置：' + displayPath(result.dest));
      $('#extractRevealBtn').classList.remove('hidden');
      toast('解压完成：' + result.files + ' 个文件');
    }).catch(function (error) {
      if (isCancelled(error)) {
        showResult($('#extractResult'), 'error', '已取消解压', '已解压的部分文件保留在目标文件夹中');
        toast('已取消解压');
      } else {
        showResult($('#extractResult'), 'error', '解压失败', error.message);
        toast('解压失败：' + error.message);
      }
    }).then(function () {
      btn.removeAttribute('aria-busy');
      btn.innerHTML = original;
      finishFileJob('extract', jobId);
    });
  }

  /* ---------- 文件哈希 ---------- */
  var hashTarget = null;

  function pickHashFile() {
    return nativeCall('pickFile').then(function (info) {
      if (!info) return null;
      hashTarget = { path: info.path, name: info.name };
      $('#hashEmpty').classList.add('hidden');
      $('#hashBody').classList.remove('hidden');
      $('#hashName').textContent = info.name;
      $('#hashName').title = info.path;
      $('#hashMeta').textContent = formatBytes(info.size) + ' · ' + displayPath(info.path);
      hideResult($('#hashResult'));
      ['#hashMd5', '#hashSha1', '#hashSha256', '#hashSha512'].forEach(function (sel) { $(sel).textContent = '计算中…'; });
      var jobId = startFileJob('hash', $('#hashChangeBtn'), '正在计算哈希…');
      return nativeCall('hashFile', { path: info.path, jobId: jobId }).then(function (result) {
        if (!hashTarget || hashTarget.path !== info.path) return;
        $('#hashMd5').textContent = result.md5;
        $('#hashSha1').textContent = result.sha1;
        $('#hashSha256').textContent = result.sha256;
        $('#hashSha512').textContent = result.sha512;
        $('#hashMeta').textContent = formatBytes(result.size) + ' · ' + displayPath(info.path);
        showResult($('#hashResult'), 'ok', '已在本机完成计算', '文件未上传，哈希值可直接复制核对');
      }).then(function () {
        finishFileJob('hash', jobId);
      }, function (error) {
        finishFileJob('hash', jobId);
        throw error;
      });
    }).catch(function (error) {
      if (hashTarget) {
        ['#hashMd5', '#hashSha1', '#hashSha256', '#hashSha512'].forEach(function (sel) { $(sel).textContent = '—'; });
        if (isCancelled(error)) showResult($('#hashResult'), 'error', '已取消计算', '文件未被修改，可重新选择后计算');
        else showResult($('#hashResult'), 'error', '计算失败', error.message);
      }
      toast(isCancelled(error) ? '已取消计算' : '计算失败：' + error.message);
    });
  }

  /* ---------- 压缩为 ZIP ---------- */
  var zipTarget = null;
  var zipOutputPath = null;

  function pickZipFolder() {
    return nativeCall('pickFolder').then(function (info) {
      if (!info) return null;
      zipTarget = { path: info.path, name: info.name };
      zipOutputPath = null;
      $('#zipEmpty').classList.add('hidden');
      $('#zipBody').classList.remove('hidden');
      $('#zipName').textContent = info.name;
      $('#zipName').title = info.path;
      $('#zipMeta').textContent = displayPath(info.path);
      $('#zipRevealBtn').classList.add('hidden');
      hideResult($('#zipResult'));
    }).catch(function (error) { toast(error.message); });
  }

  function runZip() {
    if (!zipTarget) return Promise.resolve();
    var btn = $('#zipRunBtn');
    if (!btn || btn.getAttribute('aria-busy') === 'true') return Promise.resolve();
    btn.setAttribute('aria-busy', 'true');
    var original = btn.innerHTML;
    btn.textContent = '正在压缩…';
    hideResult($('#zipResult'));
    $('#zipRevealBtn').classList.add('hidden');
    var jobId = startFileJob('zip', btn, '正在压缩…');
    return nativeCall('zipFolder', { path: zipTarget.path, jobId: jobId }).then(function (result) {
      zipOutputPath = result.path;
      showResult($('#zipResult'), 'ok', '已生成 ' + result.name, formatBytes(result.size) + ' · ' + displayPath(result.path));
      $('#zipRevealBtn').classList.remove('hidden');
      toast('压缩完成：' + result.name);
    }).catch(function (error) {
      if (isCancelled(error)) {
        showResult($('#zipResult'), 'error', '已取消压缩', '未完成的 ZIP 已删除');
        toast('已取消压缩');
      } else {
        showResult($('#zipResult'), 'error', '压缩失败', error.message);
        toast('压缩失败：' + error.message);
      }
    }).then(function () {
      btn.removeAttribute('aria-busy');
      btn.innerHTML = original;
      finishFileJob('zip', jobId);
    });
  }

  /* ---------- 文本工具 ---------- */
  var clockTimer;
  /** 仅在前台显示时间戳标签页时刷新，工具切换或面板隐藏即停。 */
  function syncToolClock() {
    clearInterval(clockTimer);
    if (document.hidden || !$('#view-tools').classList.contains('active') ||
        !$('.tool-tab.active[data-tool-tab="time"]') || (window.toolbox && !window.toolbox.active('tools'))) return;
    updateNow();
    clockTimer = setInterval(updateNow, 1000);
  }

  function switchToolTab(name) {
    $$('.tool-tab').forEach(function (tab) {
      var active = tab.dataset.toolTab === name;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $$('.tool-panel').forEach(function (panel) {
      panel.classList.toggle('active', panel.dataset.toolPanel === name);
    });
    syncToolClock();
  }

  function b64Encode() {
    var input = $('#b64Input').value;
    var hint = $('#b64Hint');
    if (!input) { setHint(hint, '', '请先输入要编码的文本'); return; }
    var bytes = new TextEncoder().encode(input);
    var binary = '';
    for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    var out = btoa(binary);
    $('#b64Output').value = out;
    setHint(hint, 'ok', '已编码 · ' + bytes.length + ' 字节 → ' + out.length + ' 个 Base64 字符');
  }

  function b64Decode() {
    var raw = $('#b64Input').value.trim();
    var hint = $('#b64Hint');
    if (!raw) { setHint(hint, '', '请先输入要解码的 Base64 文本'); return; }
    try {
      var normalized = raw.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
      while (normalized.length % 4) normalized += '=';
      var binary = atob(normalized);
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      var text = new TextDecoder('utf-8').decode(bytes);
      $('#b64Output').value = text;
      setHint(hint, 'ok', '已解码 · ' + bytes.length + ' 字节');
    } catch (error) {
      $('#b64Output').value = '';
      setHint(hint, 'error', '不是有效的 Base64 文本，请检查输入');
    }
  }

  function jsonAction(minify) {
    var input = $('#jsonInput').value.trim();
    var hint = $('#jsonHint');
    if (!input) { setHint(hint, '', '请先粘贴 JSON 文本'); return; }
    try {
      var value = JSON.parse(input);
      var out = minify ? JSON.stringify(value) : JSON.stringify(value, null, 2);
      $('#jsonOutput').value = out;
      var type = Array.isArray(value) ? '数组' : (value === null ? 'null' : typeof value);
      setHint(hint, 'ok', (minify ? '已压缩为一行' : '已格式化') + ' · 类型：' + type + ' · ' + out.length + ' 字符');
    } catch (error) {
      $('#jsonOutput').value = '';
      setHint(hint, 'error', 'JSON 解析失败：' + error.message);
    }
  }

  function pad2(n) { return String(n).padStart(2, '0'); }
  function formatLocal(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' +
      pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
  }
  function formatUTC(date) {
    return date.toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ');
  }
  function updateNow() {
    var now = new Date();
    var local = $('#timeNowLocal');
    var unix = $('#timeNowUnix');
    if (local) local.textContent = formatLocal(now);
    if (unix) unix.textContent = String(Math.floor(now.getTime() / 1000));
  }

  function convertTimestamp() {
    var hint = $('#timeTsHint');
    var raw = $('#timeTsInput').value.trim();
    if (!/^-?\d{9,16}$/.test(raw)) { setHint(hint, 'error', '请输入 10 位秒级或 13 位毫秒级时间戳'); return; }
    var digits = raw.replace('-', '');
    var value = Number(raw);
    var ms = digits.length >= 13 ? value : value * 1000;
    var date = new Date(ms);
    if (isNaN(date.getTime())) { setHint(hint, 'error', '时间戳超出可表示范围'); return; }
    setHint(hint, 'ok', '本地时间：' + formatLocal(date) + ' · UTC：' + formatUTC(date));
  }

  function convertDate() {
    var hint = $('#timeDateHint');
    var raw = $('#timeDateInput').value;
    if (!raw) { setHint(hint, 'error', '请选择日期和时间'); return; }
    var date = new Date(raw);
    if (isNaN(date.getTime())) { setHint(hint, 'error', '无法识别该日期时间'); return; }
    var ms = date.getTime();
    setHint(hint, 'ok', '秒：' + Math.floor(ms / 1000) + ' · 毫秒：' + ms + ' · 本地：' + formatLocal(date));
  }

  var PWD_SETS = {
    upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ',
    lower: 'abcdefghijkmnopqrstuvwxyz',
    digits: '23456789',
    symbols: '!@#$%^&*()-_=+[]{};:,.?'
  };

  function randomInt(max) {
    var limit = Math.floor(0x100000000 / max) * max;
    var buf = new Uint32Array(1);
    var value;
    do { crypto.getRandomValues(buf); value = buf[0]; } while (value >= limit);
    return value % max;
  }

  function generatePassword() {
    var length = Number($('#pwdLength').value) || 20;
    var sets = [];
    if ($('#pwdUpper').checked) sets.push(PWD_SETS.upper);
    if ($('#pwdLower').checked) sets.push(PWD_SETS.lower);
    if ($('#pwdDigits').checked) sets.push(PWD_SETS.digits);
    if ($('#pwdSymbols').checked) sets.push(PWD_SETS.symbols);
    var hint = $('#pwdHint');
    if (!sets.length) { setHint(hint, 'error', '至少选择一种字符类型'); return; }
    var pool = sets.join('');
    var chars = [];
    sets.forEach(function (set) { if (chars.length < length) chars.push(set[randomInt(set.length)]); });
    while (chars.length < length) chars.push(pool[randomInt(pool.length)]);
    for (var i = chars.length - 1; i > 0; i -= 1) {
      var j = randomInt(i + 1);
      var tmp = chars[i];
      chars[i] = chars[j];
      chars[j] = tmp;
    }
    var password = chars.join('');
    $('#pwdOutput').textContent = password;
    setHint(hint, 'ok', length + ' 位 · 字符池 ' + pool.length + ' 个字符 · 已避开易混淆字符（0/O、1/l/I）');
  }

  /* ---------- 初始化 ---------- */
  function initTools() {
    if (!$('#view-tools')) return;

    var native = isNative();
    if (!native) {
      var note = $('#toolsBrowserNote');
      if (note) note.classList.remove('hidden');
      ['#extractEmpty', '#hashEmpty', '#zipEmpty'].forEach(function (sel) {
        var el = $(sel);
        if (el) el.classList.add('tool-browser-disabled');
      });
      ['#extractPickBtn', '#hashPickBtn', '#zipPickBtn'].forEach(function (sel) {
        var btn = $(sel);
        if (btn) { btn.disabled = true; btn.title = '需在 macOS 安装包中使用'; }
      });
    }

    listenFileProgress();

    // 解压
    $('#extractPickBtn').addEventListener('click', pickArchive);
    $('#extractChangeBtn').addEventListener('click', pickArchive);
    $('#extractDestBtn').addEventListener('click', changeExtractDest);
    $('#extractRunBtn').addEventListener('click', runExtract);
    $('#extractRevealBtn').addEventListener('click', function () {
      if (archive) nativeCall('reveal', { path: archive.dest }).catch(function () {});
    });

    // 哈希
    $('#hashPickBtn').addEventListener('click', pickHashFile);
    $('#hashChangeBtn').addEventListener('click', pickHashFile);
    $$('[data-hash-copy]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var ids = { md5: '#hashMd5', sha1: '#hashSha1', sha256: '#hashSha256', sha512: '#hashSha512' };
        var text = $(ids[btn.dataset.hashCopy]).textContent;
        if (!text || text === '—' || text === '计算中…') { toast('还没有可复制的哈希值'); return; }
        copyText(text).then(function () {
          btn.classList.add('copied');
          btn.textContent = '已复制';
          setTimeout(function () { btn.classList.remove('copied'); btn.textContent = '复制'; }, 1400);
          toast(btn.dataset.hashCopy.toUpperCase() + ' 已复制');
        }).catch(function (error) { toast(error.message); });
      });
    });

    // 压缩
    $('#zipPickBtn').addEventListener('click', pickZipFolder);
    $('#zipChangeBtn').addEventListener('click', pickZipFolder);
    $('#zipRunBtn').addEventListener('click', runZip);
    $('#zipRevealBtn').addEventListener('click', function () {
      if (zipOutputPath) nativeCall('reveal', { path: zipOutputPath }).catch(function () {});
    });

    // 文本工具标签
    $$('.tool-tab').forEach(function (tab) {
      tab.addEventListener('click', function () { switchToolTab(tab.dataset.toolTab); });
    });

    // Base64
    $('#b64EncodeBtn').addEventListener('click', b64Encode);
    $('#b64DecodeBtn').addEventListener('click', b64Decode);
    $('#b64CopyBtn').addEventListener('click', function () {
      var value = $('#b64Output').value;
      if (!value) { toast('还没有可复制的结果'); return; }
      copyText(value).then(function () { toast('结果已复制'); }).catch(function (error) { toast(error.message); });
    });
    $('#b64ClearBtn').addEventListener('click', function () {
      $('#b64Input').value = '';
      $('#b64Output').value = '';
      setHint($('#b64Hint'), '', '');
    });

    // JSON
    $('#jsonFormatBtn').addEventListener('click', function () { jsonAction(false); });
    $('#jsonMinifyBtn').addEventListener('click', function () { jsonAction(true); });
    $('#jsonCopyBtn').addEventListener('click', function () {
      var value = $('#jsonOutput').value;
      if (!value) { toast('还没有可复制的结果'); return; }
      copyText(value).then(function () { toast('结果已复制'); }).catch(function (error) { toast(error.message); });
    });
    $('#jsonClearBtn').addEventListener('click', function () {
      $('#jsonInput').value = '';
      $('#jsonOutput').value = '';
      setHint($('#jsonHint'), '', '');
    });

    // 时间戳
    document.addEventListener('visibilitychange', syncToolClock);
    window.addEventListener('toolbox-change', syncToolClock);
    if (!window.toolbox) new MutationObserver(syncToolClock).observe($('#view-tools'), { attributes: true, attributeFilter: ['class'] });
    syncToolClock();
    $('#timeNowCopyBtn').addEventListener('click', function () {
      copyText($('#timeNowUnix').textContent).then(function () { toast('秒级时间戳已复制'); }).catch(function (error) { toast(error.message); });
    });
    $('#timeTsBtn').addEventListener('click', convertTimestamp);
    $('#timeTsInput').addEventListener('keydown', function (event) { if (event.key === 'Enter') convertTimestamp(); });
    $('#timeDateBtn').addEventListener('click', convertDate);

    // 随机密码
    $('#pwdLength').addEventListener('input', function () {
      $('#pwdLengthLabel').textContent = $('#pwdLength').value;
      generatePassword();
    });
    ['#pwdUpper', '#pwdLower', '#pwdDigits', '#pwdSymbols'].forEach(function (sel) {
      $(sel).addEventListener('change', generatePassword);
    });
    $('#pwdGenerateBtn').addEventListener('click', generatePassword);
    $('#pwdCopyBtn').addEventListener('click', function () {
      var value = $('#pwdOutput').textContent;
      if (!value || value === '—') { toast('还没有生成密码'); return; }
      // 新监听器需要识别本工具主动复制的密码，普通文本工具沿用原有复制行为。
      const copied = isNative() ? nativeCall('copyPrivate', { text: value }) : copyText(value);
      copied.then(function () { toast('密码已复制'); }).catch(function (error) { toast(error.message); });
    });
    generatePassword();
  }


  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initTools);
  else initTools();
})();
