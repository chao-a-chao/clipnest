import {tools, thermal, gateway, matchTools, keyBinding, keyLabel, createSampler} from './registry.mjs';

const mac = /Mac/i.test(navigator.platform);
const primary = mac ? '⌘' : 'Ctrl+';
const native = window.ClipNestNative;
const loaded = new Map();
let selected = 0, results = [], current = 'launcher', visible = true, recording = null;
let shortcut = {binding:'',error:null,shot:'',shotError:null,translate:'',translateError:null};
window.state = {clipSearch:'', clipFilter:'all', selectedClipId:null, confirmCallback:null};
window.CLIP_ITEMS = [];
window.toolbox = {mac, quickPaste: Boolean(window.clipnestPopup), createSampler, active: id => current === id && visible && !document.hidden};
window.updateStorageStatus = () => { $('#clipCount').textContent = CLIP_ITEMS.length; };

/** 注册表提供本地脚本路径。每项工具只初始化一次，失败时允许重新打开。 */
function loadTool(tool) {
  if (!loaded.has(tool.id)) {
    const task = new Promise((resolve,reject) => {
      const script = document.createElement('script');
      script.src = tool.file;
      script.onload = resolve;
      script.onerror = () => reject(new Error('无法加载' + tool.title));
      document.head.appendChild(script);
    }).then(async () => {
      if (tool.id === 'clipboard') {
        bindClipboard();
        await initClipboard();
      }
    }).catch(error => { loaded.delete(tool.id); throw error; });
    loaded.set(tool.id, task);
  }
  return loaded.get(tool.id);
}

/** 单一可见状态通知工具，避免隐藏、最小化或文件任务收尾期间继续采样。 */
function syncActivity() {
  window.dispatchEvent(new Event('toolbox-change'));
  if (window.toolbox.active('clipboard') && window.refreshClipboard) refreshClipboard();
}

/** 切换工具时保留正在运行的文件操作，首次进入时加载对应模块。 */
async function navigate(id) {
  const tool = mac && id === thermal.id ? thermal : id === gateway.id ? gateway : tools.find(item => item.id === id);
  const pane = Boolean(window.toolbox.quickPaste) && (id === 'hardware' || id === 'fan');
  if (!tool && !pane && id !== 'launcher' && id !== 'settings' && id !== 'notes') return;
  if (recording) showShortcut(shortcut);
  if (id === 'settings' && mac) {
    updatePastePermission();
    updateShotPermission();
  }
  if (current === 'notes' && id !== 'notes') window.Notes?.flush?.();
  current = id;
  document.body.dataset.view = id;
  $$('.view').forEach(view => view.classList.toggle('active', view.id === (id === 'launcher' ? id : 'view-' + id)));
  $$('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.nav === id);
    if (btn.dataset.nav === id) btn.setAttribute('aria-current','page');
    else btn.removeAttribute('aria-current');
  });
  $$('#popupTabs [data-tab]').forEach(btn => btn.setAttribute('aria-selected', String(btn.dataset.tab === id)));
  syncActivity();
  if (id === 'launcher') {
    $('#toolSearch').value = '';
    filterTools();
    $('#toolSearch').focus();
  }
  if (id === 'notes') {
    try { await window.Notes?.show?.(); } catch (error) { showToast(error.message); }
    return;
  }
  if (!tool) return;
  try {
    await loadTool(tool);
    if (current === 'clipboard') $('#clipSearch').focus();
    if (current === id && id === thermal.id) $('#thermalTitle').focus({preventScroll:true});
  } catch (error) { showToast(error.message); }
}

/** 键盘方向键环选搜索结果，保持选中项可见。 */
function selectTool(index) {
  if (!results.length) return;
  selected = (index + results.length) % results.length;
  $$('.tool-row').forEach((row,i) => row.classList.toggle('chosen', i === selected));
  $('.tool-row.chosen')?.scrollIntoView({block:'nearest'});
}

/** 根据中文用途、名称或英文缩写筛选，查询内容不拼入 HTML。 */
function filterTools() {
  const query = $('#toolSearch').value;
  results = matchTools(query, mac);
  $('#resultTitle').textContent = query.trim() ? '搜索结果' : '全部工具';
  $('#resultCount').textContent = results.length + ' 项';
  $('#results').innerHTML = results.map(tool => `
    <button class="tool-row" data-nav="${tool.id}">
      <span class="tile ${tool.color}">${icon(tool.icon)}</span>
      <span class="row-copy"><strong>${tool.title}</strong><small>${tool.description}</small></span>
      ${tool === thermal ? '<span class="tool-chevron" aria-hidden="true">›</span>' : '<kbd>'+primary+(tools.indexOf(tool)+1)+'</kbd>'}
    </button>`).join('') || '<div class="no-results">没有匹配的工具，试试“文件”或“CPU”</div>';
  selectTool(0);
}

/** 按常驻端实际返回的组合展示剪贴板与截图快捷键，注册冲突时保留旧值并显示原因。 */
function showShortcut(status) {
  shortcut = {binding:'',error:null,shot:'',shotError:null,translate:'',translateError:null,...status};
  recording = null;
  const value = keyLabel(shortcut.binding,mac);
  $('#shortcutRecord').textContent = value || '录入快捷键';
  $('#shortcutHint').textContent = shortcut.error || '点按右侧按钮，按下新的组合键';
  $('#shortcutHint').classList.toggle('error',Boolean(shortcut.error));
  $('#binding').textContent = value || '设置';
  const shot = keyLabel(shortcut.shot || '',mac);
  $('#shotShortcut').textContent = shot || (mac ? '⇧⌘A' : 'Ctrl+Alt+A');
  $('#shotShortcutRecord').textContent = shot || '录入快捷键';
  $('#shotShortcutHint').textContent = shortcut.shotError || '点按「录入快捷键」可自定义截图快捷键';
  $('#shotShortcutHint').classList.toggle('error',Boolean(shortcut.shotError));
  const translate = keyLabel(shortcut.translate || '',mac);
  $('#translateShortcut').textContent = translate || (mac ? '⌥⇧A' : 'Ctrl+Alt+T');
  $('#translateShortcutRecord').textContent = translate || '录入快捷键';
  $('#translateShortcutHint').textContent = shortcut.translateError || '点按「录入快捷键」可自定义截图翻译快捷键';
  $('#translateShortcutHint').classList.toggle('error',Boolean(shortcut.translateError));
}

/** 录入优先于工具导航。输入法组合期间不触发工具，也不拦截普通编辑键。 */
function handleKey(event) {
  if (event.isComposing) return;
  const {code} = event;
  if (recording) {
    event.preventDefault();
    if (code === 'Escape') return showShortcut(shortcut);
    const binding = keyBinding(event);
    if (binding) {
      const kind = recording;
      recording = null;
      const action = kind === 'translate' ? 'setTranslateShortcut' : kind === 'shot' ? 'setShotShortcut' : 'setShortcut';
      const field = kind === 'translate' ? 'translateError' : kind === 'shot' ? 'shotError' : 'error';
      native.call(action,{binding}).catch(error => showShortcut({...shortcut,[field]:error.message}));
    }
    return;
  }
  if (!$('#confirmModal').classList.contains('hidden') || !$('#donateModal').classList.contains('hidden')) {
    if (code === 'Escape') { closeConfirm(); closeDonate(); }
    return;
  }
  if (window.Gateway?.handleKey?.(event)) return;
  if (current === 'clipboard' && window.handleClipKey?.(event)) return;
  if (window.toolbox.quickPaste) {
    if (code === 'Escape') {
      event.preventDefault();
      native.call('closePopup').catch(error => showToast(error.message));
    }
    const command = mac ? event.metaKey : event.ctrlKey;
    if (command && !event.altKey && !event.shiftKey && code === 'KeyF') {
      event.preventDefault();
      (current === 'notes' ? $('#noteSearch') : $('#clipSearch')).select();
    }
    if (command && !event.altKey && !event.shiftKey && code === 'KeyP' && current === 'clipboard') {
      event.preventDefault();
      window.toggleSelectedClipPin?.();
    }
    return;
  }
  const command = mac ? event.metaKey : event.ctrlKey;
  if (command && !event.altKey && !event.shiftKey) {
    const id = code === 'KeyK' ? 'launcher' : code === 'Comma' ? 'settings' : code === 'Digit4' ? 'notes' : /^Digit[1-9]$/.test(code) && tools[Number(code.at(-1))-1]?.id;
    if (id) { event.preventDefault(); navigate(id); return; }
    if (code === 'KeyF' && (current === 'clipboard' || current === 'notes')) {
      event.preventDefault();
      (current === 'notes' ? $('#noteSearch') : $('#clipSearch')).select();
    }
  }
  if (code === 'Escape' && current !== 'launcher' && !(event.target.type === 'search' && event.target.value)) navigate('launcher');
  if (current !== 'launcher' || event.target !== $('#toolSearch') || !results.length) return;
  if (code === 'ArrowDown' || code === 'ArrowUp') {
    event.preventDefault();
    selectTool(selected + (code === 'ArrowDown' ? 1 : -1));
  } else if (code === 'Enter' || code === 'NumpadEnter') {
    event.preventDefault();
    navigate(results[selected].id);
  }
}

/** 显示真实的系统登录项状态，不主动注册。 */
function showLogin(status) {
  const btn = $('#loginItemToggle');
  btn.disabled = false;
  btn.setAttribute('aria-checked', String(status.enabled));
  btn.classList.toggle('on',status.enabled);
  $('#loginItemStatus').textContent = status.status === 'requiresApproval' ? '请在系统设置中允许登录项' : '登录后在后台待命，不弹出面板';
}

/** 确认清空时重新取一次本机列表，避免工具未加载时丢失记录或误删后来内容。 */
async function clearHistory() {
  const {items} = await native.call('clipboardList',{query:''});
  if (!items.length) return showToast('剪贴板历史已经是空的');
  openConfirm({title:'清空全部剪贴板历史？',message:`将删除 ${items.length} 条记录，包括固定内容，操作不可撤销。`,confirmText:'清空全部',
    onConfirm: async () => {
      try {
        const count = await native.call('clipboardRemove',{ids:items.map(x=>x.id),unpinnedOnly:false});
        if (window.refreshClipboard) refreshClipboard();
        showToast(`已删除 ${count} 条剪贴板记录`);
      } catch (error) { showToast(error.message); }
    }});
}

/** 手动检查可安装的更新，用户确认具体版本后才开始下载。 */
async function checkDesktopUpdate() {
  const button = $('#update'), status = $('#updateStatus'), latest = $('#latest');
  button.disabled = true;
  status.textContent = '正在检查更新…';
  status.dataset.state = 'busy';
  latest.classList.add('hidden');
  try {
    const update = await native.call('checkUpdate');
    if (!update) {
      status.textContent = '已经是最新版本';
      status.dataset.state = 'ok';
      return;
    }
    status.textContent = `发现新版本 ${update.version}`;
    status.dataset.state = 'new';
    latest.classList.remove('hidden');
    openConfirm({title:`更新到 ClipNest ${update.version}？`, message:'将下载安装新版，并自动重启 ClipNest。',
      confirmText:'下载安装', onConfirm:() => installDesktopUpdate(update.version)});
  } catch (error) {
    status.textContent = error.message;
    status.dataset.state = 'error';
    latest.classList.remove('hidden');
  } finally {
    button.disabled = false;
  }
}

/** 下载并安装刚确认的版本，安装失败时保留状态并允许重新检查。 */
async function installDesktopUpdate(version) {
  const button = $('#update'), status = $('#updateStatus');
  button.disabled = true;
  status.textContent = '正在下载并安装更新…';
  try {
    await native.call('installUpdate', {version});
    status.textContent = '安装完成，正在重启…';
  } catch (error) {
    status.textContent = error.message;
    showToast(error.message);
    button.disabled = false;
  }
}

// ---------- 截图翻译设置：免密钥通道默认可用，也可保存自己的 API Key ----------
const TR_PROVIDERS = {free:'免密钥通道',openai:'OpenAI 兼容接口',deepl:'DeepL',baidu:'百度翻译'};
const TR_KEYED = ['openai','deepl','baidu'];
const TR_FIELDS = {
  openai: {
    endpointHint: 'OpenAI 兼容接口的根地址，例如 DeepSeek 的 https://api.deepseek.com/v1 或通义千问的 https://dashscope.aliyuncs.com/compatible-mode/v1',
    endpointPlaceholder: 'https://api.deepseek.com/v1',
    secretPlaceholder: '粘贴 API Key（例如 sk-…）'
  },
  deepl: {
    endpointHint: '留空使用 DeepL 官方接口；仅支持 https:// 开头，本机服务可用 http://localhost',
    endpointPlaceholder: '留空使用官方接口',
    secretPlaceholder: '粘贴 DeepL API Key'
  },
  baidu: {
    endpointHint: '留空使用百度翻译官方接口；仅支持 https:// 开头，本机服务可用 http://localhost',
    endpointPlaceholder: '留空使用官方接口',
    secretPlaceholder: '粘贴百度翻译开放平台的应用密钥'
  }
};
let translateView = null;

function setTranslateStatus(id, text, state = '') {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.dataset.state = state;
  el.classList.toggle('error', state === 'error');
  el.classList.toggle('ok', state === 'ok');
}

/** 按表单里选择的翻译服务显示对应字段与密钥状态；密钥本身不会回填到页面。 */
function applyTranslateProviderUI() {
  const provider = $('#translateProvider').value;
  const view = translateView;
  $$('#translateSettings [data-translate-provider]').forEach(row => {
    row.hidden = !row.dataset.translateProvider.split(' ').includes(provider);
  });
  const meta = TR_FIELDS[provider];
  if (meta) {
    $('#translateEndpointHint').textContent = meta.endpointHint;
    $('#translateEndpoint').placeholder = meta.endpointPlaceholder;
    $('#translateSecret').placeholder = meta.secretPlaceholder;
  }
  const savedKey = Boolean(view && view.hasKey && view.provider === provider);
  $('#translateKeyStatus').textContent = !TR_KEYED.includes(provider)
    ? '免密钥通道无需填写密钥'
    : savedKey ? `已保存密钥 ${view.keyHint || ''}（存于仅当前用户可读的本机文件）`
    : view && view.provider !== provider ? '点按「保存设置」后显示该服务的密钥状态' : '尚未保存密钥';
  $('#translateKeyStatus').classList.toggle('ok', savedKey);
  $('#translateSecret').disabled = !TR_KEYED.includes(provider);
  $('#translateSecretSave').disabled = !TR_KEYED.includes(provider);
  $('#translateSecretClear').disabled = !savedKey;
}

/** 把后端返回的配置视图写回表单（只含密钥末四位提示，不含密钥本身）。 */
function applyTranslateView(view) {
  if (!view) return;
  translateView = view;
  const auto = Boolean(view.autoTranslate);
  $('#translateAutoToggle').setAttribute('aria-checked', String(auto));
  $('#translateAutoToggle').classList.toggle('on', auto);
  $('#translateTarget').value = view.target || 'auto';
  $('#translateDefaultMode').value = view.defaultMode === 'translated' ? 'translated' : 'compare';
  $('#translateProvider').value = ['free',...TR_KEYED].includes(view.provider) ? view.provider : 'free';
  $('#translateEndpoint').value = view.endpoint || '';
  $('#translateModel').value = view.model || '';
  $('#translateAppId').value = view.appId || '';
  applyTranslateProviderUI();
}

function collectTranslateConfig() {
  return {
    version: 1,
    autoTranslate: $('#translateAutoToggle').getAttribute('aria-checked') === 'true',
    provider: $('#translateProvider').value,
    endpoint: $('#translateEndpoint').value.trim(),
    model: $('#translateModel').value.trim(),
    appId: $('#translateAppId').value.trim(),
    source: 'auto',
    target: $('#translateTarget').value,
    timeoutSec: translateView?.timeoutSec || 15,
    defaultMode: $('#translateDefaultMode').value
  };
}

/** 保存翻译设置；quiet 用于自动翻译开关等无独立状态区的即时保存。返回最新配置视图。 */
async function saveTranslateConfig({quiet = false} = {}) {
  const button = $('#translateSave');
  button.disabled = true;
  if (!quiet) setTranslateStatus('#translateSaveStatus', '正在保存…', 'busy');
  try {
    const view = await native.call('translateConfigSet', {config: collectTranslateConfig()});
    applyTranslateView(view);
    setTranslateStatus('#translateSaveStatus', '翻译设置已保存', 'ok');
    return view;
  } catch (error) {
    setTranslateStatus('#translateSaveStatus', error.message, 'error');
    throw error;
  } finally {
    button.disabled = false;
  }
}

async function saveTranslateSecret() {
  const provider = $('#translateProvider').value;
  if (!TR_KEYED.includes(provider)) return;
  const input = $('#translateSecret');
  const secret = input.value.trim();
  if (!secret) {
    setTranslateStatus('#translateKeyStatus', '请先填写 API Key', 'error');
    input.focus();
    return;
  }
  $('#translateSecretSave').disabled = true;
  setTranslateStatus('#translateKeyStatus', '正在保存密钥…', 'busy');
  try {
    // 先保存设置，确保密钥关联到当前选择的翻译服务。
    await saveTranslateConfig({quiet: true});
    const view = await native.call('translateSecretSet', {provider, secret});
    input.value = '';
    applyTranslateView(view);
    showToast('已保存 API Key');
  } catch (error) {
    setTranslateStatus('#translateKeyStatus', error.message, 'error');
  } finally {
    $('#translateSecretSave').disabled = !TR_KEYED.includes($('#translateProvider').value);
  }
}

async function clearTranslateSecret() {
  const provider = $('#translateProvider').value;
  if (!(translateView?.hasKey && translateView.provider === provider)) return;
  $('#translateSecretClear').disabled = true;
  try {
    const view = await native.call('translateSecretClear', {provider});
    applyTranslateView(view);
    showToast('已清除 API Key');
  } catch (error) {
    setTranslateStatus('#translateKeyStatus', error.message, 'error');
    $('#translateSecretClear').disabled = false;
  }
}

/** 保存当前设置后让后端翻译一句示例，验证通道与密钥是否可用。 */
async function testTranslate() {
  const button = $('#translateTest');
  button.disabled = true;
  setTranslateStatus('#translateTestStatus', '正在测试翻译服务…', 'busy');
  try {
    await saveTranslateConfig({quiet: true});
    const result = await native.call('translateTest');
    const sample = Array.isArray(result?.segments) ? result.segments.join(' ').trim() : '';
    const label = result?.provider ? (TR_PROVIDERS[result.provider] || result.provider) : '';
    setTranslateStatus('#translateTestStatus', `翻译成功${label ? '（' + label + '）' : ''}：${sample || '（无译文）'}`, 'ok');
  } catch (error) {
    setTranslateStatus('#translateTestStatus', error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

/** 只保留与首版工具相关的偏好和操作，导出不读取旧账号数据。 */
function settings() {
  const theme = $('#theme'), dark = matchMedia('(prefers-color-scheme: dark)');
  const savedTheme = localStorage.getItem('clipnest-theme');
  theme.value = ['light','dark'].includes(savedTheme) ? savedTheme : 'system';
  const apply = () => { document.documentElement.dataset.theme = theme.value === 'system' ? (dark.matches ? 'dark' : 'light') : theme.value; };
  theme.onchange = () => { localStorage.setItem('clipnest-theme',theme.value); apply(); };
  dark.addEventListener('change',apply);
  apply();
  $('#shortcutRecord').onclick = () => {
    if (recording) return showShortcut(shortcut);
    recording = 'paste';
    $('#shortcutRecord').textContent = '请按组合键…';
    $('#shortcutHint').textContent = '修饰键 + 字母、数字、空格或 F1–F12，按 Esc 取消';
  };
  $('#shortcutRecord').onblur = () => { if (recording === 'paste') showShortcut(shortcut); };
  $('#shotShortcutRecord').onclick = () => {
    if (recording) return showShortcut(shortcut);
    recording = 'shot';
    $('#shotShortcutRecord').textContent = '请按组合键…';
    $('#shotShortcutHint').textContent = '修饰键 + 字母、数字、空格或 F1–F12，按 Esc 取消';
  };
  $('#shotShortcutRecord').onblur = () => { if (recording === 'shot') showShortcut(shortcut); };
  $('#translateShortcutRecord').onclick = () => {
    if (recording) return showShortcut(shortcut);
    recording = 'translate';
    $('#translateShortcutRecord').textContent = '请按组合键…';
    $('#translateShortcutHint').textContent = '修饰键 + 字母、数字、空格或 F1–F12，按 Esc 取消';
    $('#translateShortcutHint').classList.remove('error');
  };
  $('#translateShortcutRecord').onblur = () => { if (recording === 'translate') showShortcut(shortcut); };
  // 自动翻译开关即时保存；其余下拉与输入框点「保存设置」后生效。
  $('#translateAutoToggle').onclick = async () => {
    const toggle = $('#translateAutoToggle');
    const next = toggle.getAttribute('aria-checked') !== 'true';
    toggle.setAttribute('aria-checked', String(next));
    toggle.classList.toggle('on', next);
    try { await saveTranslateConfig({quiet: true}); }
    catch (error) {
      // 保存失败时恢复为已保存的状态，避免界面与常驻端不一致。
      const saved = Boolean(translateView?.autoTranslate);
      toggle.setAttribute('aria-checked', String(saved));
      toggle.classList.toggle('on', saved);
    }
  };
  $('#translateProvider').onchange = () => {
    applyTranslateProviderUI();
    setTranslateStatus('#translateSaveStatus', '修改后点按「保存设置」生效', '');
  };
  $('#translateSave').onclick = () => { saveTranslateConfig().catch(() => {}); };
  $('#translateTest').onclick = testTranslate;
  $('#translateSecretSave').onclick = saveTranslateSecret;
  $('#translateSecretClear').onclick = clearTranslateSecret;
  $('#translateSecret').addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveTranslateSecret();
    }
  });
  applyTranslateProviderUI();
  $('#loginItemToggle').onclick = async event => {
    const btn = event.currentTarget;
    btn.disabled = true;
    try { showLogin(await native.call('setLoginItem',{enabled:btn.getAttribute('aria-checked') !== 'true'})); }
    catch (error) { showToast(error.message); }
    finally { btn.disabled = false; }
  };
  $('#shotStart').onclick = () => native.call('screenshotCapture').catch(error => showToast(error.message));
  $('#clearAllHistory').onclick = () => clearHistory().catch(error=>showToast(error.message));
  $('#exportLocal').onclick = async () => {
    try {
      if (await native.call('exportLocal',{data:{version:1}})) showToast('已导出剪贴板历史');
    } catch (error) { showToast(error.message); }
  };
  $('#exportDiagnostics').onclick = async () => {
    try {
      if (await native.call('exportDiagnostics')) showToast('已导出脱敏诊断报告');
    } catch (error) { showToast(error.message); }
  };
  $('#donateBtn').onclick = openDonate;
  $('#donateClose').onclick = $('#donateBackdrop').onclick = closeDonate;
  $('#version').textContent = 'v' + ClipNestRelease.currentVersion;
  const urls = ClipNestRelease.urls();
  $('#latest').href = urls.latest;
  // 作者 / 开源仓库 / 意见反馈 / 更新记录链接随 config.js 的 repo 解析
  const repo = urls.configured ? urls.repo : '';
  const owner = repo ? repo.split('/')[0] : '';
  if (owner) {
    $('#authorCard').href = 'https://github.com/' + owner;
    $('#authorName').textContent = owner;
  }
  if (repo) {
    $('#repoCard').href = 'https://github.com/' + repo;
    $('#repoName').textContent = repo.split('/')[1];
    $('#feedbackCard').href = 'https://github.com/' + repo + '/issues/new';
  }
  if (urls.releases) $('#changelogLink').href = urls.releases;
  $('#update').onclick = checkDesktopUpdate;
}

/**
 * 在设置页进入或重新获取焦点时读取系统授权结果。
 * @param {boolean} request 仅用户主动点击时请求辅助功能授权。
 */
async function updatePastePermission(request = false) {
  const button = $('#pastePermission');
  const status = $('#pastePermissionStatus');
  button.disabled = true;
  try {
    const granted = await native.call('pastePermission', {request});
    status.textContent = granted ? '辅助功能已授权，可将选中内容粘贴到原输入框。' :
      '尚未授权。请在系统设置 → 隐私与安全性 → 辅助功能中开启 ClipNest。';
    button.textContent = granted ? '已授权' : '去授权';
    button.disabled = granted;
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
}

/**
 * 检查录屏权限，仅用户主动点击时请求授权并打开系统设置。
 * @param {boolean} request 是否请求系统授权。
 */
async function updateShotPermission(request = false) {
  const button = $('#shotPermission');
  const status = $('#shotPermissionStatus');
  if (!button || !status) return;
  button.disabled = true;
  try {
    const granted = await native.call('shotPermission', { request });
    status.textContent = granted ? '录屏权限已授权，可以使用截图。' :
      '尚未授权。请在系统设置 → 隐私与安全性 → 录屏与系统录音中开启 ClipNest。';
    button.textContent = granted ? '已授权' : '去授权';
    button.disabled = granted;
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
}

/** 订阅常驻进程信号，读取启动时的实际状态。 */
async function connect() {
  if (!native.isNative()) return;
  const listen = window.__TAURI__.event.listen;
  await Promise.all([
    listen('launcher-open', e => {
      closeConfirm(); closeDonate();
      const view = typeof e?.payload === 'string' && e.payload ? e.payload : 'launcher';
      navigate(view);
      native.call('takeLaunchView').catch(() => {});
    }),
    listen('panel-active', e => { visible = e.payload; syncActivity(); }),
    listen('shortcut-changed',e => showShortcut(e.payload)),
    listen('login-changed',e => showLogin(e.payload))
  ]);
  await Promise.all([
    native.call('getShortcut').then(showShortcut),
    native.call('getLoginItem').then(showLogin),
    // 翻译设置读取失败时保留页面默认值，不影响其他设置。
    native.call('translateConfigGet').then(applyTranslateView).catch(() => {})
  ]);
  // 面板冷启动主窗口时事件早于页面订阅，这里补读一次待打开页面。
  const pending = await native.call('takeLaunchView').catch(() => null);
  if (pending && current === 'launcher') navigate(pending);
}

$('#toolNav').innerHTML = tools.map((tool,i) =>
  `<button class="nav-item" data-nav="${tool.id}">${icon(tool.icon)}<span class="nav-text">${tool.title}</span><span class="nav-kbd">${primary}${i+1}</span></button>`).join('');
$$('[data-key]').forEach(el => { el.textContent = primary + el.dataset.key; });
$$('[data-shot-key]').forEach(el => { el.textContent = mac ? '⇧⌘A' : 'Ctrl+Alt+A'; });
$('#shotShortcut').textContent = mac ? '⇧⌘A' : 'Ctrl+Alt+A';
$('#translateShortcut').textContent = mac ? '⌥⇧A' : 'Ctrl+Alt+T';
$('#clipSearch').nextElementSibling.textContent = primary + 'F';
if (mac && !window.toolbox.quickPaste) {
  $('#pastePermissionRow').classList.remove('hidden');
  $('#pastePermission').onclick = () => updatePastePermission(true);
  $('#shotPermissionRow').classList.remove('hidden');
  $('#shotPermission').onclick = () => updateShotPermission(true);
  window.addEventListener('focus', () => {
    if (current === 'settings') {
      updatePastePermission();
      updateShotPermission();
    }
  });
}
if (!mac) for (const id of ['extractRevealBtn','zipRevealBtn']) $('#' + id).lastChild.textContent = '在资源管理器中显示';
$('#toolSearch').addEventListener('input',filterTools);
document.addEventListener('click',event => {
  if (event.target.closest('[data-shot]')) {
    native.call('screenshotCapture').catch(error => showToast(error.message));
    return;
  }
  const button = event.target.closest('[data-nav]');
  if (button) navigate(button.dataset.nav);
});
document.addEventListener('keydown',handleKey);
document.addEventListener('visibilitychange',syncActivity);
window.addEventListener('pagehide',() => { visible = false; syncActivity(); });
bindConfirm();
settings();
if (window.toolbox.quickPaste) {
  // 快捷键唤起只展示剪贴板；菜单栏图标展开完整分区面板（剪贴板 / 密码本 / 硬件 / 风扇）。
  const popupMode = window.clipnestPopupMode === 'full' ? 'full' : 'clipboard';
  window.clipnestPopupMode = popupMode;
  document.body.classList.add('quick-popup', 'mode-' + popupMode);
  if (mac && native.isNative()) document.documentElement.classList.add('mac-glass');
  $('#clipboardTitle').textContent = '剪贴板';
  $('#clipSearch').placeholder = '搜索剪贴板';
  $('.meta-hint').textContent = '方向键选择　↵ 粘贴　Esc 收起';
  if (popupMode === 'full') {
    if (!mac) $('#popupTabs [data-tab="fan"]')?.classList.add('hidden');
    window.initPopup?.();
    $('#popupTabs')?.addEventListener('click', (event) => {
      const tab = event.target.closest('[data-tab]');
      if (tab) navigate(tab.dataset.tab);
    });
  } else if (!mac) {
    $('#quickPinKey').textContent = 'Ctrl+P';
  }
  navigate('clipboard');
} else {
  navigate('launcher');
  connect().catch(error=>showToast(error.message));
}
