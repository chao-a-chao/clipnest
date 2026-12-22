import { normalizeRect, toolbarPlacement, cropBox, editorPlacement, pinPlacement } from './shot-geom.mjs';

// 选区窗口：整屏显示冻结的截图，拖动选择区域后进入编辑、固定或复制。
const native = window.ClipNestNative;
const $ = (selector) => document.querySelector(selector);
const img = $('#shot');
const shade = $('#shade');
const sel = $('#sel');
const selSize = $('#selSize');
const hint = $('#hint');
const bar = $('#bar');
const toast = $('#toast');
const MIN_SIZE = 4;
const dpr = window.devicePixelRatio || 1;

let rect = null;
let drag = null;
let busy = false;
let toastTimer = null;

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2200);
}

/** 更新选区框、尺寸标签和选区外遮罩。 */
function paint() {
  if (!rect || rect.width < 1 || rect.height < 1) {
    sel.classList.add('hidden');
    shade.classList.remove('hidden');
    return;
  }
  shade.classList.add('hidden');
  sel.classList.remove('hidden');
  sel.classList.toggle('dragging', Boolean(drag));
  sel.style.left = rect.x + 'px';
  sel.style.top = rect.y + 'px';
  sel.style.width = rect.width + 'px';
  sel.style.height = rect.height + 'px';
  selSize.textContent = Math.round(rect.width * dpr) + ' × ' + Math.round(rect.height * dpr);
}

function hideBar() {
  bar.classList.add('hidden');
}

/** 工具栏优先放在选区下方，空间不足时移到上方或选区内，并始终留在窗口内。 */
function placeBar() {
  if (!rect) return;
  bar.classList.remove('hidden');
  const barW = bar.offsetWidth || 300;
  const barH = bar.offsetHeight || 40;
  const place = toolbarPlacement(rect, window.innerWidth, window.innerHeight, barW, barH);
  bar.style.left = place.x + 'px';
  bar.style.top = place.y + 'px';
}

function resetSelection() {
  rect = null;
  drag = null;
  hideBar();
  hint.classList.remove('hidden');
  paint();
}

function inside(point) {
  return Boolean(rect) && point.x >= rect.x && point.x <= rect.x + rect.width
    && point.y >= rect.y && point.y <= rect.y + rect.height;
}

/** 把当前选区从原图裁剪为 PNG data URL 和像素尺寸。 */
function cropped() {
  const box = cropBox(rect, img.naturalWidth, img.naturalHeight, window.innerWidth, window.innerHeight);
  const canvas = document.createElement('canvas');
  canvas.width = box.sw;
  canvas.height = box.sh;
  canvas.getContext('2d').drawImage(img, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
  return { dataUrl: canvas.toDataURL('image/png'), width: box.sw, height: box.sh };
}

async function confirmEdit() {
  if (!rect || busy) return;
  busy = true;
  try {
    const { dataUrl, width, height } = cropped();
    const place = editorPlacement(rect, width, height, dpr, window.screen.availWidth, window.screen.availHeight);
    await native.call('shotOpenEditor', { dataUrl, ...place });
  } catch (error) {
    busy = false;
    showToast(error.message);
  }
}

async function pinNow() {
  if (!rect || busy) return;
  busy = true;
  try {
    const { dataUrl, width, height } = cropped();
    const place = pinPlacement(
      window.screenX + rect.x,
      window.screenY + rect.y,
      rect.width,
      rect.height,
      window.screen.availWidth,
      window.screen.availHeight
    );
    await native.call('shotPin', { dataUrl, x: place.x, y: place.y, width: place.width, height: place.height });
  } catch (error) {
    busy = false;
    showToast(error.message);
  }
}

async function copyNow() {
  if (!rect || busy) return;
  busy = true;
  try {
    const { dataUrl } = cropped();
    await native.call('shotCopy', { dataUrl });
    showToast('已复制到剪贴板');
    setTimeout(() => native.call('shotCancel').catch(() => {}), 360);
  } catch (error) {
    busy = false;
    showToast(error.message);
  }
}

function cancel() {
  if (busy) return;
  native.call('shotCancel').catch((error) => showToast(error.message));
}

window.addEventListener('mousedown', (event) => {
  if (event.button !== 0 || busy) return;
  if (event.target.closest('#bar')) return;
  const point = { x: event.clientX, y: event.clientY };
  // 在已选区域内双击直接进入编辑；单击不重置选区，避免误触。
  if (inside(point)) {
    if (event.detail >= 2) confirmEdit();
    return;
  }
  drag = point;
  rect = null;
  hideBar();
  hint.classList.add('hidden');
  paint();
});

window.addEventListener('mousemove', (event) => {
  if (!drag) return;
  rect = normalizeRect(drag.x, drag.y, event.clientX, event.clientY, window.innerWidth, window.innerHeight);
  paint();
});

window.addEventListener('mouseup', (event) => {
  if (!drag || event.button !== 0) return;
  const start = drag;
  drag = null;
  rect = normalizeRect(start.x, start.y, event.clientX, event.clientY, window.innerWidth, window.innerHeight);
  if (rect.width < MIN_SIZE || rect.height < MIN_SIZE) {
    resetSelection();
    return;
  }
  paint();
  placeBar();
});

window.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  if (busy) return;
  if (rect) resetSelection();
  else cancel();
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    cancel();
  } else if (event.key === 'Enter' || event.key === 'NumpadEnter') {
    event.preventDefault();
    confirmEdit();
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c') {
    event.preventDefault();
    copyNow();
  }
});

$('#shotEdit').onclick = confirmEdit;
$('#shotPin').onclick = pinNow;
$('#shotCopy').onclick = copyNow;
$('#shotReset').onclick = () => { if (!busy) resetSelection(); };
$('#shotCancel').onclick = cancel;

/** 等待原生层提供截图并解码完成后再显示窗口，避免出现白屏或未着色的选区。 */
async function start() {
  if (!native?.isNative()) {
    showToast('截图功能需要在 ClipNest 桌面版中使用');
    return;
  }
  try {
    img.src = await native.call('shotSource');
    await img.decode();
    await native.call('shotOverlayReady');
  } catch (error) {
    showToast(error.message);
    native.call('shotCancel').catch(() => {});
  }
}

start();
