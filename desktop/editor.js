// 标注编辑窗口：在裁剪后的截图上绘制矩形、椭圆、线条、箭头、铅笔、马克笔、文字、
// 马赛克、高斯模糊，并可用橡皮擦擦除标注；支持撤销/重做，完成后复制、保存为 PNG 或固定到桌面。
const native = window.ClipNestNative;
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const canvas = $('#canvas');
const ctx = canvas.getContext('2d');
const stage = $('#stage');
const textInput = $('#textInput');
const toast = $('#toast');
const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

const baseCanvas = document.createElement('canvas');
const mosaicCanvas = document.createElement('canvas');
const mosaicCtx = mosaicCanvas.getContext('2d');
const blurCanvas = document.createElement('canvas');
const blurCtx = blurCanvas.getContext('2d');

let ready = false;
let shapes = [];
// 历史记录保存每次提交后的图形快照，橡皮擦擦除同样进入撤销/重做。
let history = [[]];
let historyIndex = 0;
let drawing = null;
let pendingText = null;
let tool = 'rect';
let color = '#ff3b30';
let stroke = 4;
let busy = false;
let toastTimer = null;

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

/** 当前画布 1 个显示像素对应的原图像素数，保证线宽、字号随缩放一致。 */
function unit() {
  const rect = canvas.getBoundingClientRect();
  return canvas.width / Math.max(1, rect.width);
}

function normalizeBox(x0, y0, x1, y1) {
  return {
    x: Math.min(x0, x1),
    y: Math.min(y0, y1),
    w: Math.abs(x1 - x0),
    h: Math.abs(y1 - y0)
  };
}

function strokePath(points) {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  ctx.stroke();
}

function drawShape(shape) {
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = shape.color || '#ff3b30';
  ctx.fillStyle = shape.color || '#ff3b30';
  ctx.lineWidth = shape.width || 4;
  if (shape.type === 'rect') {
    ctx.strokeRect(shape.x, shape.y, shape.w, shape.h);
  } else if (shape.type === 'ellipse') {
    ctx.beginPath();
    ctx.ellipse(shape.x + shape.w / 2, shape.y + shape.h / 2, shape.w / 2, shape.h / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (shape.type === 'line') {
    ctx.beginPath();
    ctx.moveTo(shape.x1, shape.y1);
    ctx.lineTo(shape.x2, shape.y2);
    ctx.stroke();
  } else if (shape.type === 'arrow') {
    const angle = Math.atan2(shape.y2 - shape.y1, shape.x2 - shape.x1);
    const head = 10 * shape.k + shape.width * 2.2;
    ctx.beginPath();
    ctx.moveTo(shape.x1, shape.y1);
    ctx.lineTo(shape.x2, shape.y2);
    ctx.moveTo(shape.x2, shape.y2);
    ctx.lineTo(shape.x2 - head * Math.cos(angle - 0.42), shape.y2 - head * Math.sin(angle - 0.42));
    ctx.moveTo(shape.x2, shape.y2);
    ctx.lineTo(shape.x2 - head * Math.cos(angle + 0.42), shape.y2 - head * Math.sin(angle + 0.42));
    ctx.stroke();
  } else if (shape.type === 'pen') {
    strokePath(shape.points);
  } else if (shape.type === 'marker') {
    // 马克笔：半透明粗笔画，叠加在文字或图形上仍能看清底层内容。
    ctx.globalAlpha = 0.36;
    ctx.lineWidth = (shape.width || 4) * 2.6;
    strokePath(shape.points);
    ctx.globalAlpha = 1;
  } else if (shape.type === 'text') {
    ctx.font = `600 ${shape.size}px ${FONT}`;
    ctx.textBaseline = 'top';
    ctx.fillText(shape.text, shape.x, shape.y);
  } else if (shape.type === 'mosaic') {
    const block = Math.max(4, shape.block || 12);
    if (shape.w < 1 || shape.h < 1) {
      ctx.restore();
      return;
    }
    const sw = Math.max(1, Math.round(shape.w / block));
    const sh = Math.max(1, Math.round(shape.h / block));
    mosaicCanvas.width = sw;
    mosaicCanvas.height = sh;
    mosaicCtx.imageSmoothingEnabled = false;
    mosaicCtx.clearRect(0, 0, sw, sh);
    mosaicCtx.drawImage(baseCanvas, shape.x, shape.y, shape.w, shape.h, 0, 0, sw, sh);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(mosaicCanvas, 0, 0, sw, sh, shape.x, shape.y, shape.w, shape.h);
    ctx.imageSmoothingEnabled = true;
  } else if (shape.type === 'blur') {
    // 高斯模糊：先缩小采样再平滑放大，得到柔和的模糊过渡，不依赖 ctx.filter。
    const block = Math.max(6, shape.block || 10);
    if (shape.w < 1 || shape.h < 1) {
      ctx.restore();
      return;
    }
    const sw = Math.max(1, Math.round(shape.w / block));
    const sh = Math.max(1, Math.round(shape.h / block));
    blurCanvas.width = sw;
    blurCanvas.height = sh;
    blurCtx.imageSmoothingEnabled = true;
    blurCtx.imageSmoothingQuality = 'high';
    blurCtx.clearRect(0, 0, sw, sh);
    blurCtx.drawImage(baseCanvas, shape.x, shape.y, shape.w, shape.h, 0, 0, sw, sh);
    ctx.save();
    ctx.beginPath();
    ctx.rect(shape.x, shape.y, shape.w, shape.h);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(blurCanvas, 0, 0, sw, sh, shape.x, shape.y, shape.w, shape.h);
    ctx.restore();
  }
  ctx.restore();
}

function render() {
  if (!ready) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(baseCanvas, 0, 0);
  for (const shape of shapes) drawShape(shape);
  if (drawing && drawing.type === 'eraser') {
    const last = drawing.points[drawing.points.length - 1];
    ctx.save();
    ctx.beginPath();
    ctx.arc(last.x, last.y, drawing.radius, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(0, 0, 0, .7)';
    ctx.lineWidth = 2.5 * drawing.k;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255, 255, 255, .95)';
    ctx.lineWidth = 1.2 * drawing.k;
    ctx.stroke();
    ctx.restore();
  } else if (drawing) {
    drawShape(drawing);
  }
}

function updateButtons() {
  const empty = !ready || busy;
  $('#editorUndo').disabled = empty || historyIndex <= 0;
  $('#editorRedo').disabled = empty || historyIndex >= history.length - 1;
  $('#editorCopy').disabled = empty;
  $('#editorSave').disabled = empty;
  $('#editorPin').disabled = empty;
}

/** 把当前图形列表记为一次可撤销的提交。 */
function commit() {
  history = history.slice(0, historyIndex + 1);
  history.push(shapes.slice());
  historyIndex = history.length - 1;
  render();
  updateButtons();
}

function push(shape) {
  shapes.push(shape);
  commit();
}

function undo() {
  if (historyIndex <= 0 || busy) return;
  historyIndex -= 1;
  shapes = history[historyIndex].slice();
  render();
  updateButtons();
}

function redo() {
  if (historyIndex >= history.length - 1 || busy) return;
  historyIndex += 1;
  shapes = history[historyIndex].slice();
  render();
  updateButtons();
}

function selectTool(next) {
  commitText();
  tool = next;
  canvas.dataset.tool = tool;
  $$('#editorTools [data-tool]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  });
}

/** 把鼠标位置换算为原图像素坐标。 */
function point(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * canvas.width / Math.max(1, rect.width),
    y: (event.clientY - rect.top) * canvas.height / Math.max(1, rect.height)
  };
}

function openText(event, p, k) {
  commitText();
  const stageRect = stage.getBoundingClientRect();
  pendingText = { p, k };
  textInput.value = '';
  textInput.style.color = color;
  textInput.style.left = Math.max(0, event.clientX - stageRect.left) + 'px';
  textInput.style.top = Math.max(0, event.clientY - stageRect.top) + 'px';
  textInput.classList.remove('hidden');
  setTimeout(() => textInput.focus(), 0);
}

/** 提交正在输入的文字；空白内容直接丢弃。 */
function commitText() {
  if (!pendingText) return;
  const { p, k } = pendingText;
  pendingText = null;
  const value = textInput.value.trim();
  textInput.value = '';
  textInput.classList.add('hidden');
  if (value) {
    const size = 17 * k;
    ctx.save();
    ctx.font = `600 ${size}px ${FONT}`;
    const width = ctx.measureText(value).width;
    ctx.restore();
    push({ type: 'text', x: p.x, y: p.y, text: value, color, size, w: width });
  }
}

function meaningful(shape) {
  if (shape.type === 'pen' || shape.type === 'marker') return shape.points.length >= 2;
  if (shape.type === 'arrow' || shape.type === 'line') {
    return Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1) >= 4 * shape.k;
  }
  return shape.w >= 4 * shape.k && shape.h >= 4 * shape.k;
}

function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / length)) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 橡皮擦命中判断：碰到图形轮廓或范围即擦除整个标注。 */
function shapeHit(shape, p, radius) {
  if (shape.type === 'pen' || shape.type === 'marker') {
    const limit = radius + (shape.width || 4) * (shape.type === 'marker' ? 1.3 : 0.6);
    for (let i = 1; i < shape.points.length; i++) {
      const a = shape.points[i - 1];
      const b = shape.points[i];
      if (distanceToSegment(p.x, p.y, a.x, a.y, b.x, b.y) <= limit) return true;
    }
    const first = shape.points[0];
    return Math.hypot(p.x - first.x, p.y - first.y) <= limit;
  }
  if (shape.type === 'line' || shape.type === 'arrow') {
    return distanceToSegment(p.x, p.y, shape.x1, shape.y1, shape.x2, shape.y2) <= radius + (shape.width || 4);
  }
  if (shape.type === 'text') {
    const width = shape.w || shape.text.length * shape.size;
    return p.x >= shape.x - radius && p.x <= shape.x + width + radius
      && p.y >= shape.y - radius && p.y <= shape.y + shape.size * 1.25 + radius;
  }
  return p.x >= shape.x - radius && p.x <= shape.x + shape.w + radius
    && p.y >= shape.y - radius && p.y <= shape.y + shape.h + radius;
}

function eraseAt(p, radius) {
  const before = shapes.length;
  shapes = shapes.filter((shape) => !shapeHit(shape, p, radius));
  return shapes.length !== before;
}

canvas.addEventListener('mousedown', (event) => {
  if (event.button !== 0 || busy || !ready) return;
  event.preventDefault();
  const p = point(event);
  const k = unit();
  if (tool === 'text') {
    openText(event, p, k);
    return;
  }
  const width = stroke * k;
  if (tool === 'eraser') {
    drawing = { type: 'eraser', points: [p], radius: 10 * k, k, erased: false };
    drawing.erased = eraseAt(p, drawing.radius);
  } else if (tool === 'pen' || tool === 'marker') {
    drawing = { type: tool, points: [p], color, width, k };
  } else if (tool === 'arrow' || tool === 'line') {
    drawing = { type: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color, width, k };
  } else if (tool === 'mosaic' || tool === 'blur') {
    drawing = { type: tool, ox: p.x, oy: p.y, x: p.x, y: p.y, w: 0, h: 0, block: (tool === 'mosaic' ? 12 : 10) * k };
  } else {
    drawing = { type: tool, ox: p.x, oy: p.y, x: p.x, y: p.y, w: 0, h: 0, color, width, k };
  }
  render();
});

window.addEventListener('mousemove', (event) => {
  if (!drawing) return;
  const p = point(event);
  if (drawing.type === 'pen' || drawing.type === 'marker') {
    const last = drawing.points[drawing.points.length - 1];
    if (Math.hypot(p.x - last.x, p.y - last.y) >= 1.2 * drawing.k) {
      drawing.points.push(p);
      render();
    }
  } else if (drawing.type === 'eraser') {
    const last = drawing.points[drawing.points.length - 1];
    const distance = Math.hypot(p.x - last.x, p.y - last.y);
    if (distance >= 1.5 * drawing.k) {
      // 沿拖动路径采样，快速划过时也能擦到途经的标注。
      const steps = Math.max(1, Math.ceil(distance / Math.max(1, drawing.radius * 0.5)));
      let hit = false;
      for (let i = 1; i <= steps; i++) {
        const sample = {
          x: last.x + (p.x - last.x) * i / steps,
          y: last.y + (p.y - last.y) * i / steps
        };
        if (eraseAt(sample, drawing.radius)) hit = true;
      }
      drawing.points.push(p);
      if (hit) drawing.erased = true;
      render();
    }
  } else if (drawing.type === 'arrow' || drawing.type === 'line') {
    drawing.x2 = p.x;
    drawing.y2 = p.y;
    render();
  } else {
    const box = normalizeBox(drawing.ox, drawing.oy, p.x, p.y);
    drawing.x = box.x;
    drawing.y = box.y;
    drawing.w = box.w;
    drawing.h = box.h;
    render();
  }
});

window.addEventListener('mouseup', (event) => {
  if (!drawing || event.button !== 0) return;
  const shape = drawing;
  drawing = null;
  if (shape.type === 'eraser') {
    if (shape.erased) commit();
    else render();
  } else if (meaningful(shape)) {
    push(shape);
  } else {
    render();
  }
});

textInput.addEventListener('keydown', (event) => {
  event.stopPropagation();
  if (event.key === 'Enter') {
    event.preventDefault();
    commitText();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    pendingText = null;
    textInput.value = '';
    textInput.classList.add('hidden');
  }
});
textInput.addEventListener('blur', commitText);

function imageDataUrl() {
  return canvas.toDataURL('image/png');
}

async function copyImage() {
  if (busy || !ready) return;
  busy = true;
  updateButtons();
  try {
    await native.call('shotCopy', { dataUrl: imageDataUrl() });
    showToast('已复制到剪贴板');
  } catch (error) {
    showToast(error.message);
  } finally {
    busy = false;
    updateButtons();
  }
}

function defaultName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `截图-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
}

async function saveImage() {
  if (busy || !ready) return;
  commitText();
  busy = true;
  updateButtons();
  try {
    const path = await native.call('shotSave', { dataUrl: imageDataUrl(), name: defaultName() });
    if (path) showToast('已保存到 ' + path);
  } catch (error) {
    showToast(error.message);
  } finally {
    busy = false;
    updateButtons();
  }
}

async function pinImage() {
  if (busy || !ready) return;
  commitText();
  busy = true;
  updateButtons();
  try {
    const rect = canvas.getBoundingClientRect();
    await native.call('shotPin', {
      dataUrl: imageDataUrl(),
      x: Math.round(window.screenX + rect.left),
      y: Math.round(window.screenY + rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      fromEditor: true
    });
  } catch (error) {
    busy = false;
    updateButtons();
    showToast(error.message);
  }
}

function closeEditor() {
  if (pendingText) {
    pendingText = null;
    textInput.value = '';
    textInput.classList.add('hidden');
  }
  native.call('shotClose', { label: 'editor' }).catch(() => {});
}

$$('#editorTools [data-tool]').forEach((button) => {
  button.onclick = () => selectTool(button.dataset.tool);
});
$$('#editorColors [data-color]').forEach((button) => {
  button.onclick = () => {
    color = button.dataset.color;
    $$('#editorColors [data-color]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
  };
});
$$('#editorWidths [data-width]').forEach((button) => {
  button.onclick = () => {
    stroke = Number(button.dataset.width);
    $$('#editorWidths [data-width]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
  };
});
$('#editorUndo').onclick = undo;
$('#editorRedo').onclick = redo;
$('#editorCopy').onclick = copyImage;
$('#editorSave').onclick = saveImage;
$('#editorPin').onclick = pinImage;
$('#editorClose').onclick = closeEditor;
window.addEventListener('contextmenu', (event) => event.preventDefault());

window.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (mod && key === 'z') {
    event.preventDefault();
    if (event.shiftKey) redo(); else undo();
  } else if (mod && key === 'c') {
    event.preventDefault();
    copyImage();
  } else if (mod && key === 's') {
    event.preventDefault();
    saveImage();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    closeEditor();
  } else if (!mod && !event.altKey) {
    const tools = { r: 'rect', o: 'ellipse', l: 'line', a: 'arrow', p: 'pen', h: 'marker', t: 'text', m: 'mosaic', b: 'blur', e: 'eraser' };
    if (tools[key]) selectTool(tools[key]);
  }
});

async function start() {
  if (!native?.isNative()) {
    showToast('编辑功能需要在 ClipNest 桌面版中使用');
    return;
  }
  try {
    const source = await native.call('shotEditorImage');
    const image = new Image();
    image.src = source;
    await image.decode();
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    baseCanvas.width = image.naturalWidth;
    baseCanvas.height = image.naturalHeight;
    baseCanvas.getContext('2d').drawImage(image, 0, 0);
    ready = true;
    render();
    updateButtons();
  } catch (error) {
    showToast(error.message);
  }
}

start();
