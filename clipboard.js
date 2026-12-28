/* ---------- clipboard ---------- */
const clipTime = new Intl.DateTimeFormat('sv-SE', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
let clipLimit = 16;
let clipDirty = false;
let clipLoading = false;

/**
 * 只在纯文本标签内容变化时写入，避免每次复制都替换相同的文本节点。
 * @param {Element} node 仅包含文本的标签。
 * @param {string|number} value 最新内容或数量。
 */
function setClipText(node, value) {
  const text = String(value);
  if (node.textContent !== text) node.textContent = text;
}

/**
 * 更新监听状态，未获得系统访问权限或网页版不显示运行中的绿点。
 * @param {string} notice 当前不可用的原因，空值表示正常。
 */
function setClipStatus(notice) {
  setClipText($('#clipStatus'), notice || '正在监听 · 已跳过带隐私标记的内容');
  $('#clipStatusDot').classList.toggle('idle', Boolean(notice));
}

/** 复用在途查询，积压时仅补查最后状态，避免连续输入或复制导致旧请求和历史快照堆积。 */
async function refreshClipboard() {
  if (!window.ClipNestNative.isNative() || window.toolbox && !window.toolbox.active('clipboard')) return;
  clipDirty = true;
  if (clipLoading) return;
  clipLoading = true;
  try {
    while (clipDirty) {
      clipDirty = false;
      const query = state.clipSearch;
      try {
        // 历史编号只增不复用，正文不会更改。始终以最新列表为准，已知编号复用原预览。
        const previews = new Map(CLIP_ITEMS.map((item) => [item.id, item]));
        const afterId = Math.max(0, ...previews.keys());
        const known = previews.size > 0;
        const result = await window.ClipNestNative.call('clipboardList', { query, afterId, compact: Boolean(window.toolbox) });
        if (window.toolbox && !window.toolbox.active('clipboard')) break;
        if (query !== state.clipSearch) continue;
        CLIP_ITEMS = result.items;
        for (const item of CLIP_ITEMS) {
          const previous = previews.get(item.id);
          if (!previous) continue;
          item.text = previous.text;
          // 识别结果只增不减，避免较早发出的列表快照把刚写入的 OCR 状态覆盖回未识别。
          if (previous.ocrDone && !item.ocrDone) {
            item.ocr = previous.ocr || '';
            item.ocrDone = true;
          }
        }
        // 旧记录只回传编号与可变标记；新版本额外带上 OCR 结果与完成状态，保持旧格式兼容。
        for (const row of result.retained || []) {
          const [id, pinned, matched, ocr, ocrDone] = row;
          const existing = previews.get(id);
          if (!existing) continue;
          existing.pinned = pinned;
          existing.matched = matched;
          if (row.length >= 5) {
            if (typeof ocr === 'string') existing.ocr = ocr;
            if (ocrDone) existing.ocrDone = true;
          }
          CLIP_ITEMS.push(existing);
        }
        // 记录消失后其译文状态也一并清理，避免长期运行后残留。
        const alive = new Set(CLIP_ITEMS.map((item) => item.id));
        for (const id of clipTr.keys()) if (!alive.has(id)) clipTr.delete(id);
        // 运行期间新到达的图片立即优先识别，即使被当前搜索/筛选暂时隐藏；历史图片只识别当前渲染到的部分，
        // 避免首次打开时把整库旧截图排进队列，拖慢刚复制的新截图。
        if (clipOcrEnabled() && known) {
          for (const item of CLIP_ITEMS) {
            if (item.kind === 'image' && !previews.has(item.id) && item.id > afterId) queueClipOcr(item, true);
          }
        }
        setClipStatus(result.notice);
        // 桌面版的存储状态只有下方渲染的条数，网页版还需单独显示字节数。
        if (!window.toolbox) updateStorageStatus();
        renderClipboard();
      } catch (error) {
        if (!clipDirty) setClipStatus(error.message);
      }
    }
  } finally { clipLoading = false; }
}

let clipObserver;
let thumbnailLoading = false;
const watchedImages = new Set();
const visibleImages = new Set();
const thumbnailCache = new Map();

/**
 * 离屏或移除卡片时撤销该节点的临时地址。缓存只保存原始预览，重新可见时仍可复用。
 * @param {HTMLImageElement} img 已经不再展示的缩略图。
 */
function releaseClipPreview(img) {
  const src = img.getAttribute('src');
  if (!src) return;
  img.onerror = null;
  img.removeAttribute('src');
  if (src.startsWith('blob:')) URL.revokeObjectURL(src);
}

/**
 * macOS 连续显示不同的 PNG 数据地址时，网页驻留量在清空后仍偏高。
 * 给可见图片分配独立的短期地址，创建或加载失败时保留原预览路径。
 * @param {HTMLImageElement} img 仍连接在当前列表中的可见图片。
 * @param {string} src 原生层生成的 PNG 缩略图数据地址，不包含剪贴板原图。
 */
function showClipPreview(img, src) {
  const prefix = 'data:image/png;base64,';
  if (window.toolbox?.mac && src.startsWith(prefix)) {
    let url;
    try {
      const raw = atob(src.slice(prefix.length));
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      url = URL.createObjectURL(new Blob([bytes], {type:'image/png'}));
      img.onerror = () => {
        // 离屏后重新显示会分配新地址，旧错误不能撤销新图或把旧地址写回卡片。
        if (img.getAttribute('src') !== url) return;
        releaseClipPreview(img);
        if (img.isConnected && img.dataset.visible) img.src = src;
      };
      img.src = url;
      return;
    } catch {
      // 地址已创建但属性赋值失败时，节点上还没有可供离屏清理的 src。
      if (url) {
        img.onerror = null;
        URL.revokeObjectURL(url);
      }
    }
  }
  img.src = src;
}

/** 仅处理当前屏幕附近的图片，串行解码并缓存最近 12 张小图，离屏立即移除图片引用。 */
async function loadVisibleImages() {
  if (thumbnailLoading) return;
  thumbnailLoading = true;
  try {
    while (visibleImages.size) {
      if (window.toolbox && !window.toolbox.active('clipboard')) {
        visibleImages.clear();
        break;
      }
      const img = visibleImages.values().next().value;
      visibleImages.delete(img);
      // 首屏测量和交叉观察可能先后通知同一张图。图片节点只对应一个编号，
      // 已显示的图片即使被逐出小图缓存也不必重新解码。离屏时会清除 src。
      if (!img.isConnected || !img.dataset.visible || img.getAttribute('src')) continue;
      const id = Number(img.dataset.thumbnail);
      try {
        const src = thumbnailCache.get(id) || await window.ClipNestNative.call('clipboardThumbnail', { id });
        if (!CLIP_ITEMS.some((item) => item.id === id)) continue;
        thumbnailCache.delete(id);
        thumbnailCache.set(id, src);
        if (thumbnailCache.size > 12) thumbnailCache.delete(thumbnailCache.keys().next().value);
        if (img.isConnected && img.dataset.visible && !img.getAttribute('src')) showClipPreview(img, src);
      } catch (error) { img.alt = error.message; }
    }
  } finally { thumbnailLoading = false; }
}

/** 更新当前列表的监听目标；销毁旧节点前解除观察，删除历史时同时释放其缩略图。 */
function observeClipImages() {
  if (!window.ClipNestNative.isNative()) return;
  if (!clipObserver) {
    clipObserver = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!target.isConnected) continue;
        if (isIntersecting) {
          target.dataset.visible = '1';
          visibleImages.add(target);
        } else {
          delete target.dataset.visible;
          visibleImages.delete(target);
          releaseClipPreview(target);
        }
      }
      loadVisibleImages();
    }, { root: $('#clipList'), rootMargin: '100px' });
  }
  for (const img of watchedImages) {
    if (img.isConnected) continue;
    clipObserver.unobserve(img);
    if (window.toolbox?.mac) releaseClipPreview(img);
    visibleImages.delete(img);
    watchedImages.delete(img);
  }
  for (const id of thumbnailCache.keys()) {
    if (!CLIP_ITEMS.some((item) => item.id === id)) thumbnailCache.delete(id);
  }
  for (const id of previewCache.keys()) {
    if (!CLIP_ITEMS.some((item) => item.id === id)) previewCache.delete(id);
  }
  for (const id of ocrErrors.keys()) {
    if (!CLIP_ITEMS.some((item) => item.id === id)) ocrErrors.delete(id);
  }
  let viewport;
  $$('#clipList [data-thumbnail]').forEach((img) => {
    if (watchedImages.has(img)) return;
    watchedImages.add(img);
    clipObserver.observe(img);
    // WebKit 从被遮挡状态恢复后可能延迟首个交叉通知。只对新增图片检查一次首屏位置。
    viewport ||= $('#clipList').getBoundingClientRect();
    const rect = img.getBoundingClientRect();
    if (rect.height && rect.bottom > viewport.top && rect.top < viewport.bottom) {
      img.dataset.visible = '1';
      visibleImages.add(img);
    }
  });
  if (visibleImages.size) loadVisibleImages();
}

let hoverPreviewEl = null;
let hoverPreviewImg = null;
let hoverPreviewMeta = null;
let hoverPreviewTimer = 0;
let hoverPreviewHideTimer = 0;
let hoverPreviewId = null;
let hoverPreviewToken = 0;
const previewCache = new Map();

/** 桌面端主界面、菜单栏面板与快捷键浮窗都启用；预览尺寸随窗口收缩，不会被裁切。 */
function canHoverPreview() {
  return Boolean(window.ClipNestNative?.isNative());
}

/** 首次悬停时创建固定定位的预览浮层，挂在 body 下避免被列表滚动容器裁切。 */
function ensureHoverPreview() {
  if (hoverPreviewEl) return;
  hoverPreviewEl = document.createElement('div');
  hoverPreviewEl.className = 'clip-preview-pop';
  hoverPreviewEl.setAttribute('aria-hidden', 'true');
  hoverPreviewImg = document.createElement('img');
  hoverPreviewImg.alt = '剪贴板图片大图预览';
  hoverPreviewMeta = document.createElement('div');
  hoverPreviewMeta.className = 'clip-preview-meta';
  hoverPreviewEl.append(hoverPreviewImg, hoverPreviewMeta);
  document.body.appendChild(hoverPreviewEl);
}

/** 隐藏预览并取消等待中的悬停计时；已加载的预览缓存保留供再次悬停复用。 */
function hideHoverPreview() {
  clearTimeout(hoverPreviewTimer);
  clearTimeout(hoverPreviewHideTimer);
  hoverPreviewId = null;
  ++hoverPreviewToken;
  hoverPreviewEl?.classList.remove('show');
}

/** 把预览浮层贴在缩略图右侧，空间不足改到左侧，并在视口内夹紧。 */
function placeHoverPreview(card) {
  const anchor = card.querySelector?.('.clip-thumb') || card;
  const rect = anchor.getBoundingClientRect();
  const gap = 12, margin = 12;
  const width = hoverPreviewEl.offsetWidth, height = hoverPreviewEl.offsetHeight;
  let left = rect.right + gap;
  if (left + width > window.innerWidth - margin) left = rect.left - gap - width;
  left = Math.max(margin, Math.min(left, window.innerWidth - margin - width));
  let top = rect.top + (rect.height - height) / 2;
  top = Math.max(margin, Math.min(top, window.innerHeight - margin - height));
  hoverPreviewEl.style.left = Math.round(left) + 'px';
  hoverPreviewEl.style.top = Math.round(top) + 'px';
}

/** 悬停图片卡片时请求并显示大图预览，离开、滚动或列表刷新都会取消。 */
async function showHoverPreview(card) {
  const id = Number(card.dataset.id);
  const item = CLIP_ITEMS.find((entry) => entry.id === id);
  if (!item || item.kind !== 'image') return;
  const token = ++hoverPreviewToken;
  hoverPreviewId = id;
  try {
    let src = previewCache.get(id);
    if (!src) {
      src = await window.ClipNestNative.call('clipboardPreview', { id });
      if (!src) return;
      previewCache.set(id, src);
      if (previewCache.size > 4) previewCache.delete(previewCache.keys().next().value);
    }
    if (token !== hoverPreviewToken || hoverPreviewId !== id || !card.isConnected) return;
    ensureHoverPreview();
    releaseClipPreview(hoverPreviewImg);
    hoverPreviewImg.onload = () => {
      if (token !== hoverPreviewToken || hoverPreviewId !== id) return;
      hoverPreviewMeta.textContent = item.meta || '';
      hoverPreviewMeta.hidden = !item.meta;
      placeHoverPreview(card);
      hoverPreviewEl.classList.add('show');
    };
    showClipPreview(hoverPreviewImg, src);
  } catch {
    // 单张图片预览失败不影响列表使用，卡片缩略图仍可正常查看。
  }
}

/** 只有鼠标落在图片缩略图上才返回对应卡片；卡片空白和下方按钮区域不触发大图预览。 */
function hoverPreviewTarget(event) {
  const thumb = event.target.closest?.('.clip-thumb');
  if (!thumb) return null;
  const card = thumb.closest?.('.clip-card[data-kind="image"]');
  return card ? {thumb, card} : null;
}

/** 鼠标移入缩略图后稍等再显示，避免快速划过时连续请求大图，也不遮挡卡片下方按钮。 */
function scheduleHoverPreview(event) {
  const target = hoverPreviewTarget(event);
  if (!target || target.thumb.contains(event.relatedTarget)) return;
  clearTimeout(hoverPreviewTimer);
  clearTimeout(hoverPreviewHideTimer);
  hoverPreviewTimer = setTimeout(() => showHoverPreview(target.card), 180);
}

/** 鼠标离开缩略图后短暂保留，再隐藏预览。 */
function scheduleHoverPreviewHide(event) {
  const target = hoverPreviewTarget(event);
  if (!target || target.thumb.contains(event.relatedTarget)) return;
  clearTimeout(hoverPreviewTimer);
  clearTimeout(hoverPreviewHideTimer);
  hoverPreviewHideTimer = setTimeout(hideHoverPreview, 60);
}

/* ---------- 离线 OCR：自动排队识别图片文字并内嵌显示 ---------- */
const ocrQueue = [];
const ocrQueued = new Set();
const ocrErrors = new Map();
let ocrRunning = false;

/** 桌面端启用自动 OCR；网页版没有本机识别能力。 */
function clipOcrEnabled() {
  return Boolean(window.toolbox && window.ClipNestNative?.isNative?.());
}

/** 当前记录应展示的 OCR 区域状态。 */
function clipOcrState(item) {
  if (!clipOcrEnabled() || item.kind !== 'image') return 'off';
  if (ocrQueued.has(item.id)) return item.ocrDone ? 'rerun' : 'pending';
  if (ocrErrors.has(item.id)) return 'error';
  if (!item.ocrDone) return 'pending';
  return item.ocr ? 'done' : 'empty';
}

/** 用于判断卡片内的 OCR 区域是否需要重绘，避免刷新列表时重置用户展开状态。 */
function clipOcrKey(item) {
  const text = item.ocr || '';
  return [clipOcrState(item), text.length, text.slice(0, 24), ocrErrors.get(item.id) || '', clipTrKey(item)].join('|');
}

/** 生成图片卡片内嵌的 OCR 文本、识别中、空结果或失败重试提示。 */
function clipOcrInnerHTML(item) {
  const state = clipOcrState(item);
  if (state === 'off') return '';
  const error = ocrErrors.get(item.id);
  if (state === 'error' && error) {
    return `<div class="clip-ocr-head"><span class="clip-ocr-label">识别文字</span><button class="text-btn" type="button" data-action="ocr" data-id="${item.id}">重试</button></div>
      <div class="clip-ocr-status">识别失败：${esc(error)}</div>`;
  }
  if (state === 'pending' || (state === 'rerun' && !item.ocr)) {
    return `<div class="clip-ocr-head"><span class="clip-ocr-label">识别文字</span></div>
      <div class="clip-ocr-status">正在识别图片中的文字…</div>`;
  }
  if (state === 'empty') {
    return `<div class="clip-ocr-head"><span class="clip-ocr-label">识别文字</span></div>
      <div class="clip-ocr-status">未在图片中识别到文字</div>`;
  }
  const text = item.ocr || '';
  const long = text.length > 140 || text.includes('\n');
  return `<div class="clip-ocr-head">
      <span class="clip-ocr-label">识别文字</span>
      <button class="text-btn" type="button" data-action="copy-ocr" data-id="${item.id}">复制文字</button>
    </div>
    <div class="clip-ocr-text">${esc(text)}</div>
    ${long ? `<button class="text-btn clip-ocr-more" type="button" data-action="ocr-more" data-id="${item.id}">展开全文</button>` : ''}`;
}

/** 生成完整的 OCR 区域节点，供卡片初次构建使用。 */
function clipOcrHTML(item) {
  const state = clipOcrState(item);
  if (state === 'off') return '';
  return `<div class="clip-ocr" data-state="${state}" data-key="${esc(clipOcrKey(item))}">${clipOcrInnerHTML(item)}${clipTrHTML(item)}</div>`;
}

/** 把记录最新的 OCR 状态同步到已有卡片，并更新卡片底部按钮文字与禁用状态。 */
function syncClipOcr(card, item) {
  const state = clipOcrState(item);
  let block = $('.clip-ocr', card);
  if (state === 'off') block?.remove();
  else {
    const key = clipOcrKey(item);
    if (!block) {
      $('.clip-body', card)?.insertAdjacentHTML('afterend', clipOcrHTML(item));
    } else if (block.dataset.key !== key || block.dataset.state !== state) {
      block.dataset.state = state;
      block.dataset.key = key;
      block.innerHTML = clipOcrInnerHTML(item) + clipTrHTML(item);
    }
  }
  const button = $('.clip-actions [data-action="ocr"]', card);
  if (button && item.kind === 'image' && clipOcrEnabled()) {
    const pending = ocrQueued.has(item.id);
    button.disabled = pending;
    setClipText(button, pending ? '识别中…' : item.ocrDone ? '重新识别' : '识别文字');
  }
}

/** 把卡片对应的 OCR 状态变化刷新到页面；卡片已被移除或隐藏时忽略。 */
function refreshClipOcrCard(id) {
  const item = CLIP_ITEMS.find((entry) => entry.id === id);
  if (!item) return;
  const card = $('#clipList')?.querySelector?.(`.clip-card[data-id="${id}"]`);
  if (card) syncClipOcr(card, item);
}

/** 执行一次 OCR：可选强制重跑；成功后写回记录，失败时记录错误并保留重试入口。 */
async function runClipOcr(id, force = false) {
  ocrQueued.add(id);
  ocrErrors.delete(id);
  // 重新识别会改变原文，旧的译文不再对应，一并清掉等待用户重新翻译。
  if (force) clipTr.delete(id);
  refreshClipOcrCard(id);
  try {
    const text = await window.ClipNestNative.call('clipboardOcr', { id, force: Boolean(force) });
    const item = CLIP_ITEMS.find((entry) => entry.id === id);
    if (item) {
      const next = typeof text === 'string' ? text : '';
      if (item.ocr !== next) clipTr.delete(id);
      item.ocr = next;
      item.ocrDone = true;
    }
    ocrErrors.delete(id);
    return item?.ocr || '';
  } catch (error) {
    const message = error && error.message ? String(error.message) : '文字识别失败';
    ocrErrors.set(id, message);
    throw new Error(message);
  } finally {
    ocrQueued.delete(id);
    refreshClipOcrCard(id);
  }
}

/** 自动 OCR 串行队列：一次只识别一张图片，避免多张截图同时解码占满内存。 */
async function pumpClipOcr() {
  if (ocrRunning) return;
  ocrRunning = true;
  try {
    while (ocrQueue.length) {
      const id = ocrQueue.shift();
      const item = CLIP_ITEMS.find((entry) => entry.id === id);
      if (!item || item.kind !== 'image' || item.ocrDone) {
        ocrQueued.delete(id);
        continue;
      }
      if (window.toolbox && !window.toolbox.active?.('clipboard')) {
        // 离开剪贴页时暂停自动识别，重新进入并渲染后再次排队，已完成的结果仍从历史读取。
        ocrQueued.delete(id);
        continue;
      }
      try {
        await runClipOcr(id, false);
      } catch {
        // 错误已记录在对应卡片上，自动队列不反复重试，等待用户点击重试或重新识别。
      }
    }
  } finally {
    ocrRunning = false;
  }
}

/**
 * 将尚未识别的图片排入自动识别队列；已排队、已完成或已失败等待手动重试的不会重复入队。
 * @param {object} item 图片历史记录。
 * @param {boolean} [front] 是否插到队首优先识别（刚复制的新截图不应排在历史积压之后）。
 */
function queueClipOcr(item, front = false) {
  if (!clipOcrEnabled() || !item || item.kind !== 'image' || item.ocrDone) return;
  if (ocrQueued.has(item.id) || ocrErrors.has(item.id) || ocrQueue.includes(item.id)) return;
  ocrQueued.add(item.id);
  if (front) ocrQueue.unshift(item.id);
  else ocrQueue.push(item.id);
  refreshClipOcrCard(item.id);
  pumpClipOcr();
}

/** 复制识别出的文字并提示；剪贴板异步接口不可用时退回选区复制。 */
async function copyRecognizedText(text) {
  if (!text) { showToast('没有可复制的识别文字'); return; }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  showToast('已复制识别出的文字');
}

/* ---------- 卡片翻译：OCR 完成后翻译并在卡片内显示译文，只发送识别出的文字 ---------- */
const clipTr = new Map();
let clipTrSeq = 0;

/** 当前记录应展示的译文区域状态：idle 未翻译、pending 翻译中、done 已出译文、error 失败。 */
function clipTrState(item) {
  if (!clipOcrEnabled() || item.kind !== 'image' || !item.ocrDone || !item.ocr || !item.ocr.trim()) return 'off';
  const entry = clipTr.get(item.id);
  return entry ? entry.state : 'idle';
}

/** 译文区域的重绘签名：状态、译文、错误或展开状态变化时才重建该区域。 */
function clipTrKey(item) {
  const entry = clipTr.get(item.id);
  if (!entry) return '';
  return [entry.state, entry.full ? 1 : 0, (entry.text || '').length, (entry.text || '').slice(0, 16), entry.error || ''].join('|');
}

/** 生成卡片内嵌的译文区域：未翻译显示入口，翻译中显示进度，成功后显示译文及复制、重新翻译、展开/收起操作。 */
function clipTrHTML(item) {
  const state = clipTrState(item);
  if (state === 'off') return '';
  const entry = clipTr.get(item.id) || {};
  const id = item.id;
  if (state === 'pending') {
    return `<div class="clip-tr" data-state="pending">
      <div class="clip-tr-head"><span class="clip-tr-label">译文</span><span class="clip-tr-status">正在翻译…</span></div>
    </div>`;
  }
  if (state === 'error') {
    return `<div class="clip-tr" data-state="error">
      <div class="clip-tr-head">
        <span class="clip-tr-label">译文</span>
        <span class="clip-tr-actions">
          <button class="text-btn" type="button" data-action="translate" data-id="${id}">重试</button>
          <button class="text-btn" type="button" data-action="tr-close" data-id="${id}">关闭</button>
        </span>
      </div>
      <div class="clip-tr-status">翻译失败：${esc(entry.error || '请稍后重试')}</div>
    </div>`;
  }
  if (state === 'idle') {
    return `<div class="clip-tr" data-state="idle">
      <div class="clip-tr-head">
        <span class="clip-tr-label">译文</span>
        <button class="text-btn clip-tr-run" type="button" data-action="translate" data-id="${id}">${icon('translate', 'icon-12')}翻译</button>
      </div>
    </div>`;
  }
  const text = entry.text || '';
  const long = text.length > 140 || text.includes('\n');
  return `<div class="clip-tr" data-state="done">
    <div class="clip-tr-head">
      <span class="clip-tr-label">译文</span>
      <span class="clip-tr-actions">
        <button class="text-btn" type="button" data-action="copy-translation" data-id="${id}">复制译文</button>
        <button class="text-btn" type="button" data-action="translate" data-id="${id}">重新翻译</button>
        <button class="text-btn" type="button" data-action="tr-close" data-id="${id}">关闭</button>
      </span>
    </div>
    <div class="clip-tr-text${entry.full ? ' expanded' : ''}">${esc(text)}</div>
    ${long ? `<button class="text-btn clip-ocr-more" type="button" data-action="tr-more" data-id="${id}">${entry.full ? '收起' : '展开全文'}</button>` : ''}
  </div>`;
}

/** 翻译图片识别出的文字并写入卡片译文区域；不传目标语言，沿用设置页配置（自动时中英互译）。 */
async function translateClipItem(id) {
  const item = CLIP_ITEMS.find((entry) => entry.id === id);
  if (!item || !clipOcrEnabled()) { showToast('此功能需要在桌面版中使用'); return; }
  if (ocrQueued.has(id)) { showToast('正在识别图片中的文字…'); return; }
  const text = item.ocr || '';
  if (!item.ocrDone || !text.trim()) { showToast('请先识别图片中的文字'); return; }
  const previous = clipTr.get(id);
  const entry = { state: 'pending', text: '', error: '', full: previous?.full || false, seq: ++clipTrSeq };
  clipTr.set(id, entry);
  refreshClipOcrCard(id);
  try {
    const result = await window.ClipNestNative.call('translateText', {
      segments: text.split('\n'),
      source: null,
      target: null,
    });
    if (clipTr.get(id) !== entry) return;
    const translated = Array.isArray(result?.segments) ? result.segments.join('\n') : '';
    if (!translated.trim()) throw new Error('翻译服务没有返回译文');
    entry.state = 'done';
    entry.text = translated;
  } catch (error) {
    if (clipTr.get(id) !== entry) return;
    entry.state = 'error';
    entry.error = error && error.message ? String(error.message) : '翻译失败，请稍后重试';
  }
  refreshClipOcrCard(id);
}

/** 复制译文到系统剪贴板并提示。 */
async function copyTranslatedText(text) {
  if (!text) { showToast('没有可复制的译文'); return; }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  showToast('已复制译文');
}

/** 先订阅再获取初始历史，防止启动期间漏掉刚复制的记录，网页版不申请剪贴板权限。 */
async function initClipboard() {
  if (!window.ClipNestNative.isNative()) {
    setClipStatus('网页版不监听系统剪贴板');
    return;
  }
  try {
    // 独立浮窗由原生层直接通知刷新，避免依赖工具箱专用的事件订阅权限。
    if (!window.toolbox?.quickPaste) await window.__TAURI__.event.listen('clipboard-changed', refreshClipboard);
    await refreshClipboard();
  } catch (error) { setClipStatus('无法订阅剪贴板变化，请重新打开应用'); }
}

/** 按当前分类、正文和来源筛选记录，固定优先，同组从新到旧排列。 */
function filteredClipItems() {
  let items = CLIP_ITEMS.slice();
  if (state.clipFilter === 'pinned') items = items.filter((item) => item.pinned);
  else if (state.clipFilter !== 'all') items = items.filter((item) => item.kind === state.clipFilter);
  const query = state.clipSearch.trim().toLowerCase();
  if (query) {
    items = items.filter((item) => item.matched || [item.text, item.source, item.meta, item.ocr].join(' ').toLowerCase().includes(query));
  }
  items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.id - a.id);
  return items;
}

/**
 * 统一新建和复用卡片的类型与标题，文件只展示第一条路径的文件名。
 * @param {object} item 本机返回的记录预览。
 * @returns {{kindLabel:string,title:string}} 尚未做 HTML 转义的纯文本。
 */
function clipCardLabels(item) {
  const kindLabel = { text: '文本', image: '图片', link: '链接', file: '文件' }[item.kind] || '内容';
  const title = item.kind === 'file' ? item.text.split('\n', 1)[0].split(/[\\/]/).pop() : kindLabel + ' · ' + item.source;
  return {kindLabel, title};
}

/**
 * 根据原生记录生成历史卡片，外部文本、文件名及应用名均按普通文本转义。
 * @param {object} item 本机返回的记录预览。
 * @returns {string} 包含真实来源、时间和可选缩略图的卡片。
 */
function clipCardHTML(item) {
  const {kindLabel, title} = clipCardLabels(item);
  const textClass = item.kind === 'link' ? 'clip-text link' : 'clip-text';
  const bodyExtra = item.kind === 'image' ? '<img class="clip-thumb" alt="剪贴板图片" data-thumbnail="' + item.id + '">' : '';
  const time = clipTime.format(item.createdAt);
  return `<article class="clip-card ${item.id === state.selectedClipId ? 'selected' : ''}" data-id="${item.id}" data-kind="${esc(item.kind)}">
    <div class="clip-top">
      <div class="clip-kind">
        <span class="source-avatar">${esc(Array.from(item.source)[0])}</span>
        <span class="kind-label">${kindLabel}</span><span class="kind-dot">·</span><span class="source-name">${esc(item.source)}</span>
      </div>
      <div class="clip-top-right">
        <span class="clip-time">${esc(time)}</span>
        <button class="pin-btn ${item.pinned ? 'pinned' : ''}" type="button" data-action="pin" data-id="${item.id}" title="${item.pinned ? '取消固定' : '固定到顶部'}" aria-label="${item.pinned ? '取消固定' : '固定到顶部'}">${icon('pin', 'icon-14')}</button>
      </div>
    </div>
    <div class="clip-body">
      ${bodyExtra}
      <div class="clip-main">
        <div class="clip-title">${esc(title)}</div>
        <div class="${textClass}">${esc(item.text)}</div>
      </div>
    </div>
    ${clipOcrHTML(item)}
    <div class="clip-bottom">
      <span class="clip-meta">${esc(item.meta)}</span>
      <div class="clip-actions">
        <button class="btn primary small" type="button" data-action="copy" data-id="${item.id}">${icon('copy', 'icon-14')}复制</button>
        ${window.toolbox && item.kind === 'image' ? `<button class="btn secondary small" type="button" data-action="ocr" data-id="${item.id}"${ocrQueued.has(item.id) ? ' disabled' : ''}>${ocrQueued.has(item.id) ? '识别中…' : item.ocrDone ? '重新识别' : '识别文字'}</button>` : ''}
        ${window.toolbox ? '' : `<button class="btn secondary small" type="button" data-action="translate" data-id="${item.id}">${icon('translate', 'icon-14')}翻译</button>`}
        <button class="icon-button subtle small" type="button" data-action="delete" data-id="${item.id}" title="删除" aria-label="删除这条记录">${icon('trash', 'icon-14')}</button>
      </div>
    </div>
  </article>`;
}

/**
 * 同次刷新中复用已移出的未固定卡片，保留公共按钮和图标，替换记录内容。
 * @param {Element} card 已从列表移除的未固定卡片。
 * @param {object} item 要显示的新记录。
 * @returns {Element} 更新后的卡片。
 */
function reuseClipCard(card, item) {
  const {kindLabel, title} = clipCardLabels(item);
  card.dataset.id = item.id;
  card.dataset.kind = item.kind;
  $$('[data-action]',card).forEach(button => { button.dataset.id = item.id; });
  setClipText($('.source-avatar',card), Array.from(item.source)[0] || '');
  setClipText($('.source-name',card), item.source);
  setClipText($('.kind-label',card), kindLabel);
  setClipText($('.clip-time',card), clipTime.format(item.createdAt));
  setClipText($('.clip-title',card), title);
  $('.clip-text',card).classList.toggle('link', item.kind === 'link');
  $('.clip-text',card).textContent = item.text;
  $('.clip-meta',card).textContent = item.meta;
  // 旧图片可能仍有在途请求。换用新图片节点，旧回调只能看到已断开的节点。
  $('.clip-thumb',card)?.remove();
  if (item.kind === 'image') {
    const image = document.createElement('img');
    image.className = 'clip-thumb';
    image.dataset.thumbnail = item.id;
    image.alt = '剪贴板图片';
    $('.clip-body',card).prepend(image);
  }
  // 复用卡片时同步增删桌面端的「识别文字」按钮，避免文本/图片互转时按钮缺失或残留。
  const existingOcr = $('.clip-actions [data-action="ocr"]', card);
  if (window.toolbox && item.kind === 'image') {
    if (existingOcr) existingOcr.dataset.id = item.id;
    else {
      const btn = document.createElement('button');
      btn.className = 'btn secondary small';
      btn.type = 'button';
      btn.dataset.action = 'ocr';
      btn.dataset.id = item.id;
      btn.textContent = '识别文字';
      $('.clip-actions [data-action="copy"]', card)?.after(btn);
    }
  } else {
    existingOcr?.remove();
  }
  syncClipOcr(card, item);
  return card;
}

/** 刷新真实历史计数及卡片，区分首次使用、网页不支持及无匹配结果。 */
function renderClipboard() {
  hideHoverPreview();
  const counts = {
    all: CLIP_ITEMS.length,
    text: CLIP_ITEMS.filter((item) => item.kind === 'text').length,
    image: CLIP_ITEMS.filter((item) => item.kind === 'image').length,
    link: CLIP_ITEMS.filter((item) => item.kind === 'link').length,
    file: CLIP_ITEMS.filter((item) => item.kind === 'file').length,
    pinned: CLIP_ITEMS.filter((item) => item.pinned).length
  };
  $$('[data-count]').forEach((el) => setClipText(el, counts[el.dataset.count] || 0));
  setClipText($('#clipCount'), counts.all);

  const matches = filteredClipItems();
  const items = matches.slice(0, clipLimit);
  if (!items.some((item) => item.id === state.selectedClipId)) {
    state.selectedClipId = items.length ? items[0].id : null;
  }
  const query = state.clipSearch.trim();
  setClipText($('#clipSummary'), `共 ${matches.length} 条${query ? ` · 搜索“${query}”` : ''}`);

  if (!items.length) {
    const filtered = query || state.clipFilter !== 'all';
    const hint = window.ClipNestNative.isNative()
      ? '在其他应用中复制文本、链接、图片或文件后，记录会显示在这里。'
      : '请打开 ClipNest 的 macOS 桌面版，自动记录复制历史。';
    $('#clipList').innerHTML = `<div class="clip-empty">
      <div class="empty-orb">${icon('clipboard')}</div>
      <h3>${filtered ? '没有找到匹配的内容' : '暂无剪贴板记录'}</h3>
      <p>${filtered ? '试试其他关键词，或切换上方的类型筛选。' : hint}</p>
    </div>`;
    observeClipImages();
    return;
  }
  // 一条记录的正文和时间不会改变，复用现有卡片，持续复制时只构建新增和固定状态变化的节点。
  const list = $('#clipList');
  const existing = new Map($$('.clip-card', list).map((node) => [Number(node.dataset.id), node]));
  const wanted = new Set(items.map((item) => item.id));
  // 只在单次刷新内复用，不跨查询缓存离屏卡片。固定状态变化仍重新生成。
  const recycled = [];
  for (const [id, node] of existing) {
    if (wanted.has(id)) continue;
    node.remove();
    if (!$('.pin-btn.pinned',node)) recycled.push(node);
  }
  $('.clip-empty', list)?.remove();
  items.forEach((item, index) => {
    let card = existing.get(item.id);
    if (!card && !item.pinned && recycled.length) card = reuseClipCard(recycled.pop(),item);
    if (!card || $('.pin-btn', card).classList.contains('pinned') !== item.pinned) {
      card?.remove();
      const template = document.createElement('div');
      template.innerHTML = clipCardHTML(item);
      card = template.firstElementChild;
    }
    card.classList.toggle('selected', item.id === state.selectedClipId);
    if (list.children[index] !== card) list.insertBefore(card, list.children[index] || null);
    syncClipOcr(card, item);
  });
  for (const item of items) queueClipOcr(item);
  observeClipImages();
}

/**
 * 按编号回写完整原文、图像或文件引用，成功后才显示复制提示。
 * @param {object} item 被选中的历史记录。
 * @param {boolean} paste 快捷键唤起后是否返回原窗口粘贴。
 */
/**
 * 手动识别或重新识别图片文字。结果直接写回卡片内嵌的 OCR 区域，不再依赖弹窗展示。
 * @param {object} item 图片历史记录。
 * @param {HTMLButtonElement} button 触发识别的按钮。
 */
async function recognizeClipImage(item, button) {
  if (!clipOcrEnabled()) { showToast('此功能需要在桌面版中使用'); return; }
  if (ocrQueued.has(item.id)) { showToast('正在识别图片中的文字…'); return; }
  button.disabled = true;
  button.textContent = '识别中…';
  try {
    const text = await runClipOcr(item.id, true);
    showToast(text.trim() ? `识别完成，共 ${text.length} 个字符` : '未在图片中识别到文字');
  } catch (error) {
    showToast(error.message || '文字识别失败');
  }
}

async function copyClipItem(item, paste = false) {
  try {
    await window.ClipNestNative.call('clipboardCopy', { id: item.id });
    if (paste) {
      await window.ClipNestNative.call('pasteSelection');
      return;
    }
    showToast('已复制到剪贴板，按 ' + (window.toolbox?.mac === false ? 'Ctrl+V' : '⌘V') + ' 粘贴');
  } catch (error) { showToast(error.message); }
}

/**
 * 根据列表移动高亮。桌面浮窗与主界面都是单列列表，四个方向均可逐条移动。
 * @param {KeyboardEvent} event 当前键盘事件，组合键及搜索框内的文本编辑优先。
 * @returns {boolean} 是否已处理，防止回车同时触发控件默认动作。
 */
function handleClipKey(event) {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false;
  const {code, target} = event;
  const enter = code === 'Enter' || code === 'NumpadEnter';
  if (!enter && !['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(code)) return false;
  if (target.closest?.('button') && enter) return false;
  if (target === $('#clipSearch') && target.value && ['ArrowLeft','ArrowRight'].includes(code)) return false;
  event.preventDefault();
  const items = filteredClipItems();
  const index = items.findIndex(item => item.id === state.selectedClipId);
  if (index < 0 || (clipLoading && state.clipSearch)) return true;
  if (enter) {
    if (!event.repeat) {
      const card = $('#clipList .clip-card.selected');
      if (window.clipnestPopupMode === 'clipboard') card?.click();
      else card?.querySelector('[data-action="copy"]')?.click();
    }
    return true;
  }
  // 桌面浮窗与主界面都是单列列表，四个方向均逐条移动。
  const step = {ArrowUp:-1, ArrowDown:1, ArrowLeft:-1, ArrowRight:1}[code];
  let next = index + step;
  if (next < 0 || next >= items.length) return true;
  if (next >= clipLimit) clipLimit += 16;
  state.selectedClipId = items[next].id;
  renderClipboard();
  $('#clipList .clip-card.selected')?.scrollIntoView({block:'nearest'});
  return true;
}

/** 供浮窗快捷键 ⌘P 使用：切换当前高亮记录的固定状态。 */
window.toggleSelectedClipPin = function toggleSelectedClipPin() {
  if (state.selectedClipId == null) return;
  togglePin(state.selectedClipId);
};

/**
 * 请求原生层设置固定状态，避免整表回写覆盖同时到达的新记录。
 * @param {number} id 记录编号。
 */
async function togglePin(id) {
  const item = CLIP_ITEMS.find((entry) => entry.id === id);
  if (!item) return;
  try {
    await window.ClipNestNative.call('clipboardPin', { id, pinned: !item.pinned });
    await refreshClipboard();
    showToast(item.pinned ? '已取消固定' : '已固定到顶部');
  } catch (error) { showToast(error.message); }
}

/**
 * 删除指定编号并刷新列表，多个清理入口均以确认时的编号为准。
 * @param {number[]} ids 用户选定的记录编号。
 * @param {boolean} unpinnedOnly 是否仅清理仍未固定的记录。
 */
async function deleteClipItems(ids, unpinnedOnly = false) {
  try {
    const count = await window.ClipNestNative.call('clipboardRemove', { ids, unpinnedOnly });
    await refreshClipboard();
    showToast(`已删除 ${count} 条剪贴板记录`);
  } catch (error) { showToast(error.message); }
}

/** 确认后清理本次选中的未固定记录，不受当前搜索和分类影响。 */
function clearUnpinned() {
  const ids = CLIP_ITEMS.filter((item) => !item.pinned).map((item) => item.id);
  if (!ids.length) { showToast('没有可清理的未固定记录'); return; }
  openConfirm({
    title: '清空未固定记录？',
    message: `将删除 ${ids.length} 条未固定内容，已固定的记录会保留。`,
    confirmText: '清空',
    onConfirm: () => deleteClipItems(ids, true)
  });
}

/** 在设置页二次确认后，删除当前全部记录，包括已固定的内容。 */
function clearAllHistory() {
  const ids = CLIP_ITEMS.map((item) => item.id);
  if (!ids.length) { showToast('剪贴板历史已经是空的'); return; }
  openConfirm({
    title: '清空全部剪贴板历史？',
    message: `将删除全部 ${ids.length} 条记录，包括已固定内容，操作不可撤销。`,
    confirmText: '清空全部',
    onConfirm: () => deleteClipItems(ids)
  });
}

/** 只在首次加载时绑定搜索、分类、卡片和清理操作。滚到末尾时才补齐更多记录。 */
function bindClipboard() {
  $('#clipList').addEventListener('scroll', ({currentTarget: list}) => {
    if (clipLimit < CLIP_ITEMS.length && list.scrollHeight - list.scrollTop - list.clientHeight < 300) {
      clipLimit += 16;
      renderClipboard();
    }
  });
  // clipboard
  $('#clipTabs').addEventListener('click', (event) => {
    const tab = event.target.closest('.seg-item');
    if (!tab) return;
    clipLimit = 16;
    state.clipFilter = tab.dataset.kind;
    $$('.seg-item').forEach((item) => item.classList.toggle('active', item === tab));
    renderClipboard();
  });
  $('#clipSearch').addEventListener('input', (event) => {
    clipLimit = 16;
    state.clipSearch = event.target.value;
    state.selectedClipId = null;
    if (window.ClipNestNative.isNative()) refreshClipboard();
    else renderClipboard();
  });
  let pasting = false;
  $('#clipList').addEventListener('click', (event) => {
    if (pasting) return;
    const card = event.target.closest('.clip-card');
    if (!card) return;
    const id = Number(card.dataset.id);
    const actionButton = event.target.closest('[data-action]');
    if (actionButton) {
      const action = actionButton.dataset.action;
      const item = CLIP_ITEMS.find((entry) => entry.id === id);
      if (!item) return;
      if (action === 'pin') togglePin(id);
      else if (action === 'copy') copyClipItem(item);
      else if (action === 'ocr') recognizeClipImage(item, actionButton);
      else if (action === 'copy-ocr') copyRecognizedText(item.ocr || '');
      else if (action === 'ocr-more') {
        const textEl = actionButton.closest('.clip-ocr')?.querySelector('.clip-ocr-text');
        const expanded = textEl?.classList.toggle('expanded');
        setClipText(actionButton, expanded ? '收起' : '展开全文');
      }
      else if (action === 'translate') translateClipItem(id);
      else if (action === 'copy-translation') copyTranslatedText(clipTr.get(id)?.text || '');
      else if (action === 'tr-more') {
        const entry = clipTr.get(id);
        if (entry) { entry.full = !entry.full; refreshClipOcrCard(id); }
      }
      else if (action === 'tr-close') {
        if (clipTr.delete(id)) refreshClipOcrCard(id);
      }
      else if (action === 'delete') deleteClipItems([id]);
      return;
    }
    // 允许选中或点击内嵌的识别文字，不触发整行复制/粘贴。
    if (event.target.closest('.clip-ocr')) return;
    if (window.clipnestPopupMode === 'clipboard') {
      const item = CLIP_ITEMS.find(entry => entry.id === id);
      if (!item) return;
      pasting = true;
      copyClipItem(item, true).finally(() => { pasting = false; });
      return;
    }
    state.selectedClipId = id;
    renderClipboard();
  });
  $('#clearUnpinned').addEventListener('click', clearUnpinned);
  if (canHoverPreview()) {
    const list = $('#clipList');
    list.addEventListener('pointerover', scheduleHoverPreview);
    list.addEventListener('pointerout', scheduleHoverPreviewHide);
    list.addEventListener('scroll', hideHoverPreview, {passive: true});
    list.addEventListener('pointerdown', hideHoverPreview);
    window.addEventListener('blur', hideHoverPreview);
    window.addEventListener('resize', hideHoverPreview);
  }
}
