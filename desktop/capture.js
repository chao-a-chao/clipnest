// 截图选区与标注（Snipaste 式）：在冻结的整屏截图上直接框选并标注。
// 选区带 8 个手柄可调整、空格拖动或方向键移动，放大镜显示像素坐标与颜色；
// 工具栏吸附在选区下方，提供 10 种标注工具（含笔刷式马赛克 / 高斯模糊与橡皮擦）、
// 选择 / 移动 / 缩放标注、撤销重做、复制、保存与贴图。
import {
  normalizeRect, toolbarPlacement, cropBox, pinPlacement, resizeRectByHandle, moveRect,
  magnifierPlacement, shapeBox, translateShape, resizeShape
} from './shot-geom.mjs';

const native = window.ClipNestNative;
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const img = $('#shot');
const annot = $('#annot');
const actx = annot.getContext('2d');
const shade = $('#shade');
const sel = $('#sel');
const selSize = $('#selSize');
const hint = $('#hint');
const bar = $('#bar');
const toast = $('#toast');
const magnifier = $('#magnifier');
const magCanvas = $('#magCanvas');
const magCtx = magCanvas.getContext('2d');
const magPos = $('#magPos');
const magColor = $('#magColor');
const magColorDot = $('#magColorDot');
const magSize = $('#magSize');
const textInput = $('#textInput');
const shapeSel = $('#shapeSel');
const colorPop = $('#colorPop');
const widthPop = $('#widthPop');
const colorDot = $('#colorDot');
const widthDot = $('#widthDot');

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const MIN_SIZE = 4;
const TOOL_KEYS = {
  v: 'select', r: 'rect', o: 'ellipse', l: 'line', a: 'arrow', p: 'pen',
  h: 'marker', t: 'text', m: 'mosaic', b: 'blur', e: 'eraser'
};
const COLORS = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#2f7bff', '#af52de', '#ffffff', '#111827'];
const WIDTHS = [2, 4, 7];

let ready = false;
let phase = 'idle'; // idle | selecting | ready
let rect = null;
let drag = null; // { mode: 'create' | 'resize' | 'move', ... }
let tool = 'rect';
let color = '#ff3b30';
let stroke = 4;
let shapes = [];
let history = [[]];
let historyIndex = 0;
let drawing = null;
let selectedIndex = -1;
let shapeDrag = null;
let pendingText = null;
let spaceDown = false;
let busy = false;
let toastTimer = null;
let hintTimer = null;
let ratio = 1;
let naturalW = 0;
let naturalH = 0;
let lastPointer = { x: 0, y: 0 };

const baseCanvas = document.createElement('canvas');
const mosaicFull = document.createElement('canvas');
const blurFull = document.createElement('canvas');
const tempCanvas = document.createElement('canvas');
const sampleCanvas = document.createElement('canvas');
sampleCanvas.width = 1;
sampleCanvas.height = 1;
const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
const measureCtx = document.createElement('canvas').getContext('2d');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2400);
}

function inside(point) {
  return Boolean(rect) && point.x >= rect.x && point.x <= rect.x + rect.width
    && point.y >= rect.y && point.y <= rect.y + rect.height;
}

function textSize() {
  return 14 + stroke * 2;
}

function brushWidth() {
  return 10 + stroke * 4;
}

function measureText(text, size) {
  measureCtx.font = `600 ${size * ratio}px ${FONT}`;
  return measureCtx.measureText(text).width / ratio;
}

/** 预生成整屏马赛克与高斯模糊底图，笔刷描边时按笔迹形状裁剪取用。 */
function buildBrushSources() {
  const block = Math.max(2, Math.round(10 * ratio));
  const sw = Math.max(1, Math.ceil(naturalW / block));
  const sh = Math.max(1, Math.ceil(naturalH / block));
  const small = document.createElement('canvas');
  small.width = sw;
  small.height = sh;
  const sctx = small.getContext('2d');
  sctx.imageSmoothingEnabled = true;
  sctx.drawImage(baseCanvas, 0, 0, sw, sh);
  mosaicFull.width = naturalW;
  mosaicFull.height = naturalH;
  const mctx = mosaicFull.getContext('2d');
  mctx.imageSmoothingEnabled = false;
  mctx.drawImage(small, 0, 0, sw, sh, 0, 0, naturalW, naturalH);

  const factor = Math.max(2, Math.round(10 * ratio));
  const bw = Math.max(1, Math.ceil(naturalW / factor));
  const bh = Math.max(1, Math.ceil(naturalH / factor));
  const bsmall = document.createElement('canvas');
  bsmall.width = bw;
  bsmall.height = bh;
  const bctx = bsmall.getContext('2d');
  bctx.imageSmoothingEnabled = true;
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(baseCanvas, 0, 0, bw, bh);
  blurFull.width = naturalW;
  blurFull.height = naturalH;
  const fctx = blurFull.getContext('2d');
  fctx.imageSmoothingEnabled = true;
  fctx.imageSmoothingQuality = 'high';
  fctx.drawImage(bsmall, 0, 0, bw, bh, 0, 0, naturalW, naturalH);
}

function strokePath(ctx, points) {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  ctx.stroke();
}

/** 笔刷式马赛克 / 模糊：按笔迹（圆头描边）裁剪对应的整屏处理结果。 */
function drawBrush(ctx, shape) {
  const source = shape.type === 'mosaic' ? mosaicFull : blurFull;
  const box = shapeBox(shape);
  const bx = Math.max(0, Math.floor(box.x * ratio));
  const by = Math.max(0, Math.floor(box.y * ratio));
  const bw = Math.min(naturalW - bx, Math.ceil(box.width * ratio));
  const bh = Math.min(naturalH - by, Math.ceil(box.height * ratio));
  if (bw <= 0 || bh <= 0) return;
  tempCanvas.width = bw;
  tempCanvas.height = bh;
  const tctx = tempCanvas.getContext('2d');
  tctx.clearRect(0, 0, bw, bh);
  tctx.drawImage(source, bx, by, bw, bh, 0, 0, bw, bh);
  tctx.globalCompositeOperation = 'destination-in';
  tctx.fillStyle = '#000';
  tctx.strokeStyle = '#000';
  tctx.lineCap = 'round';
  tctx.lineJoin = 'round';
  tctx.lineWidth = shape.width * ratio;
  const points = shape.points;
  if (points.length === 1) {
    tctx.beginPath();
    tctx.arc(points[0].x * ratio - bx, points[0].y * ratio - by, (shape.width * ratio) / 2, 0, Math.PI * 2);
    tctx.fill();
  } else {
    tctx.beginPath();
    tctx.moveTo(points[0].x * ratio - bx, points[0].y * ratio - by);
    for (let i = 1; i < points.length; i++) {
      tctx.lineTo(points[i].x * ratio - bx, points[i].y * ratio - by);
    }
    tctx.stroke();
  }
  ctx.drawImage(tempCanvas, bx / ratio, by / ratio, bw / ratio, bh / ratio);
}

function drawShape(ctx, shape) {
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
    const head = 10 + shape.width * 2.2;
    ctx.beginPath();
    ctx.moveTo(shape.x1, shape.y1);
    ctx.lineTo(shape.x2, shape.y2);
    ctx.moveTo(shape.x2, shape.y2);
    ctx.lineTo(shape.x2 - head * Math.cos(angle - 0.42), shape.y2 - head * Math.sin(angle - 0.42));
    ctx.moveTo(shape.x2, shape.y2);
    ctx.lineTo(shape.x2 - head * Math.cos(angle + 0.42), shape.y2 - head * Math.sin(angle + 0.42));
    ctx.stroke();
  } else if (shape.type === 'pen') {
    strokePath(ctx, shape.points);
  } else if (shape.type === 'marker') {
    // 马克笔：半透明粗笔画，叠加在文字或图形上仍能看清底层内容。
    ctx.globalAlpha = 0.36;
    ctx.lineWidth = (shape.width || 4) * 2.6;
    strokePath(ctx, shape.points);
    ctx.globalAlpha = 1;
  } else if (shape.type === 'text') {
    ctx.font = `600 ${shape.size}px ${FONT}`;
    ctx.textBaseline = 'top';
    const lines = shape.lines || [shape.text || ''];
    lines.forEach((line, index) => ctx.fillText(line, shape.x, shape.y + index * shape.size * 1.25));
  } else if (shape.type === 'mosaic' || shape.type === 'blur') {
    drawBrush(ctx, shape);
  }
  ctx.restore();
}

function drawEraserCursor(ctx, eraser) {
  const last = eraser.points[eraser.points.length - 1];
  ctx.save();
  ctx.beginPath();
  ctx.arc(last.x, last.y, eraser.radius, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(0, 0, 0, .7)';
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255, 255, 255, .95)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.restore();
}

/** 只重绘选区范围内的标注，选区外的内容在导出时被裁剪掉。 */
function renderAnnotations() {
  if (!ready) return;
  actx.setTransform(1, 0, 0, 1, 0, 0);
  actx.clearRect(0, 0, naturalW, naturalH);
  if (!rect) return;
  actx.save();
  actx.beginPath();
  actx.rect(rect.x * ratio, rect.y * ratio, rect.width * ratio, rect.height * ratio);
  actx.clip();
  actx.setTransform(ratio, 0, 0, ratio, 0, 0);
  for (const shape of shapes) drawShape(actx, shape);
  if (drawing && drawing.type === 'eraser') drawEraserCursor(actx, drawing);
  else if (drawing) drawShape(actx, drawing);
  actx.restore();
  actx.setTransform(1, 0, 0, 1, 0, 0);
}

function paint() {
  document.body.dataset.phase = phase;
  document.body.dataset.tool = tool;
  if (!rect || rect.width < 1 || rect.height < 1) {
    sel.classList.add('hidden');
    shade.classList.remove('hidden');
    return;
  }
  shade.classList.add('hidden');
  sel.classList.remove('hidden');
  sel.classList.toggle('dragging', Boolean(drag && drag.mode === 'create'));
  sel.classList.toggle('ready', phase === 'ready');
  sel.style.left = rect.x + 'px';
  sel.style.top = rect.y + 'px';
  sel.style.width = rect.width + 'px';
  sel.style.height = rect.height + 'px';
  selSize.textContent = Math.round(rect.width * ratio) + ' × ' + Math.round(rect.height * ratio);
  selSize.classList.toggle('inside', rect.y < 32);
}

function hideBar() {
  bar.classList.add('hidden');
  closePops();
}

/** 工具栏优先放在选区下方，空间不足时移到上方或选区内，并始终留在窗口内。 */
function placeBar() {
  if (!rect) return;
  bar.classList.remove('hidden');
  const barW = bar.offsetWidth || 520;
  const barH = bar.offsetHeight || 40;
  const place = toolbarPlacement(rect, window.innerWidth, window.innerHeight, barW, barH);
  bar.style.left = place.x + 'px';
  bar.style.top = place.y + 'px';
}

function closePops() {
  colorPop.classList.add('hidden');
  widthPop.classList.add('hidden');
}

function updateButtons() {
  const empty = !ready || busy;
  const canUndo = !empty && !pendingText && historyIndex > 0;
  const canRedo = !empty && !pendingText && historyIndex < history.length - 1;
  const hasSelection = !empty && phase === 'ready';
  $('#shotUndo').disabled = !canUndo;
  $('#shotRedo').disabled = !canRedo;
  $('#shotCopy').disabled = !hasSelection;
  $('#shotSave').disabled = !hasSelection;
  $('#shotPin').disabled = !hasSelection;
}

function snapshot() {
  return shapes.map(clone);
}

/** 把当前图形列表记为一次可撤销的提交；keepSelection 用于选择工具移动/缩放后保留选中。 */
function commit(keepSelection = false) {
  history = history.slice(0, historyIndex + 1);
  history.push(snapshot());
  historyIndex = history.length - 1;
  if (!keepSelection) selectedIndex = -1;
  syncShapeBox();
  renderAnnotations();
  updateButtons();
}

function push(shape) {
  shapes.push(shape);
  commit();
}

function undo() {
  if (pendingText || historyIndex <= 0 || busy) return;
  historyIndex -= 1;
  shapes = history[historyIndex].map(clone);
  selectedIndex = -1;
  syncShapeBox();
  renderAnnotations();
  updateButtons();
}

function redo() {
  if (pendingText || historyIndex >= history.length - 1 || busy) return;
  historyIndex += 1;
  shapes = history[historyIndex].map(clone);
  selectedIndex = -1;
  syncShapeBox();
  renderAnnotations();
  updateButtons();
}

function syncShapeBox() {
  if (tool !== 'select' || selectedIndex < 0 || selectedIndex >= shapes.length || !rect) {
    shapeSel.classList.add('hidden');
    return;
  }
  const box = shapeBox(shapes[selectedIndex]);
  shapeSel.classList.remove('hidden');
  shapeSel.style.left = box.x + 'px';
  shapeSel.style.top = box.y + 'px';
  shapeSel.style.width = Math.max(6, box.width) + 'px';
  shapeSel.style.height = Math.max(6, box.height) + 'px';
}

function selectTool(next) {
  if (!next) return;
  commitText();
  tool = next;
  if (tool !== 'select') selectedIndex = -1;
  syncShapeBox();
  $$('#shotTools [data-tool]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  });
  closePops();
  paint();
  renderAnnotations();
}

function setColor(next) {
  if (!/^#[0-9a-f]{6}$/i.test(next)) return;
  color = next.toLowerCase();
  colorDot.style.background = color;
  const custom = $('#customColor');
  if (custom && custom.value.toLowerCase() !== color) custom.value = color;
  $$('#shotColors [data-color]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.color.toLowerCase() === color));
  });
}

function setStroke(next) {
  if (!WIDTHS.includes(next)) return;
  stroke = next;
  const size = stroke === 2 ? 4 : stroke === 4 ? 7 : 11;
  widthDot.style.width = size + 'px';
  widthDot.style.height = size + 'px';
  $$('#shotWidths [data-width]').forEach((button) => {
    button.setAttribute('aria-pressed', String(Number(button.dataset.width) === stroke));
  });
}

function showMagnifier(visible, point, activeRect) {
  if (!visible || !ready || busy) {
    magnifier.classList.add('hidden');
    return;
  }
  const p = point || lastPointer;
  const x = Math.max(0, Math.min(window.innerWidth - 1, p.x));
  const y = Math.max(0, Math.min(window.innerHeight - 1, p.y));
  const place = magnifierPlacement(x, y, window.innerWidth, window.innerHeight, 132, 158, 18, 8);
  magnifier.style.left = place.x + 'px';
  magnifier.style.top = place.y + 'px';
  magnifier.classList.remove('hidden');
  const size = magCanvas.width;
  const zoom = 8;
  const span = size / zoom;
  magCtx.imageSmoothingEnabled = false;
  magCtx.fillStyle = '#000';
  magCtx.fillRect(0, 0, size, size);
  magCtx.drawImage(img, (x - span / 2) * ratio, (y - span / 2) * ratio, span * ratio, span * ratio, 0, 0, size, size);
  magCtx.strokeStyle = 'rgba(255, 60, 48, .9)';
  magCtx.lineWidth = 1;
  magCtx.beginPath();
  magCtx.moveTo(size / 2 + 0.5, 0);
  magCtx.lineTo(size / 2 + 0.5, size);
  magCtx.moveTo(0, size / 2 + 0.5);
  magCtx.lineTo(size, size / 2 + 0.5);
  magCtx.stroke();
  const pixel = Math.max(2, zoom / ratio);
  magCtx.strokeStyle = 'rgba(255, 255, 255, .9)';
  magCtx.strokeRect(Math.round(size / 2 - pixel / 2) + 0.5, Math.round(size / 2 - pixel / 2) + 0.5, Math.round(pixel), Math.round(pixel));
  const nx = Math.max(0, Math.min(naturalW - 1, Math.floor(x * ratio)));
  const ny = Math.max(0, Math.min(naturalH - 1, Math.floor(y * ratio)));
  sampleCtx.clearRect(0, 0, 1, 1);
  sampleCtx.drawImage(img, nx, ny, 1, 1, 0, 0, 1, 1);
  const data = sampleCtx.getImageData(0, 0, 1, 1).data;
  const hex = '#' + [data[0], data[1], data[2]].map((value) => value.toString(16).padStart(2, '0')).join('').toUpperCase();
  magPos.textContent = nx + ', ' + ny;
  magColor.textContent = hex;
  magColorDot.style.background = hex;
  if (activeRect && activeRect.width >= 1) {
    magSize.textContent = Math.round(activeRect.width * ratio) + ' × ' + Math.round(activeRect.height * ratio);
    magSize.classList.remove('hidden');
  } else {
    magSize.textContent = '';
    magSize.classList.add('hidden');
  }
}

function openText(point) {
  commitText();
  pendingText = { x: point.x, y: point.y };
  textInput.value = '';
  textInput.style.color = color;
  textInput.style.fontSize = textSize() + 'px';
  textInput.style.left = point.x + 'px';
  textInput.style.top = point.y + 'px';
  textInput.style.width = '120px';
  textInput.style.height = Math.round(textSize() * 1.25 + 4) + 'px';
  textInput.classList.remove('hidden');
  updateButtons();
  setTimeout(() => {
    textInput.focus();
    autosizeText();
  }, 0);
}

function autosizeText() {
  if (!pendingText) return;
  const size = textSize();
  const lines = textInput.value.split('\n');
  const width = Math.max(60, ...lines.map((line) => measureText(line || ' ', size))) + 14;
  textInput.style.width = Math.min(width, window.innerWidth - pendingText.x - 8) + 'px';
  textInput.style.height = Math.max(1, lines.length) * size * 1.25 + 6 + 'px';
}

/** 提交正在输入的文字；空白内容直接丢弃。 */
function commitText() {
  if (!pendingText) return;
  const { x, y } = pendingText;
  pendingText = null;
  const raw = textInput.value.replace(/\s+$/, '');
  textInput.value = '';
  textInput.classList.add('hidden');
  updateButtons();
  if (!raw) return;
  const size = textSize();
  const lines = raw.split('\n');
  const w = Math.max(...lines.map((line) => measureText(line || ' ', size)));
  const h = lines.length * size * 1.25;
  push({ type: 'text', x, y, text: raw, lines, color, size, w, h });
}

function cancelText() {
  if (!pendingText) return;
  pendingText = null;
  textInput.value = '';
  textInput.classList.add('hidden');
  updateButtons();
}

function meaningful(shape) {
  if (shape.type === 'pen' || shape.type === 'marker') return shape.points.length >= 2;
  if (shape.type === 'mosaic' || shape.type === 'blur') return shape.points.length >= 1;
  if (shape.type === 'arrow' || shape.type === 'line') {
    return Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1) >= 4;
  }
  return shape.w >= 4 && shape.h >= 4;
}

function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / length)) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 命中判断：选择工具与橡皮擦共用，碰到图形轮廓或范围即命中。 */
function shapeHit(shape, point, radius) {
  if (shape.points) {
    const width = shape.width || 4;
    const brush = shape.type === 'mosaic' || shape.type === 'blur';
    const limit = radius + (brush ? width / 2 : width * (shape.type === 'marker' ? 1.3 : 0.6));
    for (let i = 1; i < shape.points.length; i++) {
      const a = shape.points[i - 1];
      const b = shape.points[i];
      if (distanceToSegment(point.x, point.y, a.x, a.y, b.x, b.y) <= limit) return true;
    }
    const first = shape.points[0];
    return Math.hypot(point.x - first.x, point.y - first.y) <= limit;
  }
  if (shape.type === 'line' || shape.type === 'arrow') {
    return distanceToSegment(point.x, point.y, shape.x1, shape.y1, shape.x2, shape.y2) <= radius + (shape.width || 4);
  }
  if (shape.type === 'text') {
    const width = shape.w || shape.text.length * shape.size;
    return point.x >= shape.x - radius && point.x <= shape.x + width + radius
      && point.y >= shape.y - radius && point.y <= shape.y + shape.h + radius;
  }
  return point.x >= shape.x - radius && point.x <= shape.x + shape.w + radius
    && point.y >= shape.y - radius && point.y <= shape.y + shape.h + radius;
}

function hitShape(point) {
  for (let index = shapes.length - 1; index >= 0; index--) {
    if (shapeHit(shapes[index], point, 5)) return index;
  }
  return -1;
}

function eraseAt(point, radius) {
  const before = shapes.length;
  shapes = shapes.filter((shape) => !shapeHit(shape, point, radius));
  if (shapes.length !== before && selectedIndex >= shapes.length) selectedIndex = -1;
  return shapes.length !== before;
}

function startDraw(point) {
  const width = stroke;
  if (tool === 'eraser') {
    drawing = { type: 'eraser', points: [point], radius: 10, erased: false };
    drawing.erased = eraseAt(point, drawing.radius);
  } else if (tool === 'pen' || tool === 'marker') {
    drawing = { type: tool, points: [point], color, width };
  } else if (tool === 'mosaic' || tool === 'blur') {
    drawing = { type: tool, points: [point], width: brushWidth() };
  } else if (tool === 'line' || tool === 'arrow') {
    drawing = { type: tool, x1: point.x, y1: point.y, x2: point.x, y2: point.y, color, width };
  } else {
    drawing = { type: tool, ox: point.x, oy: point.y, x: point.x, y: point.y, w: 0, h: 0, color, width };
  }
  renderAnnotations();
}

function updateDraw(point) {
  const current = drawing;
  if (current.type === 'pen' || current.type === 'marker') {
    const last = current.points[current.points.length - 1];
    if (Math.hypot(point.x - last.x, point.y - last.y) >= 1.2) {
      current.points.push(point);
      renderAnnotations();
    }
  } else if (current.type === 'mosaic' || current.type === 'blur') {
    const last = current.points[current.points.length - 1];
    if (Math.hypot(point.x - last.x, point.y - last.y) >= 2) {
      current.points.push(point);
      renderAnnotations();
    }
  } else if (current.type === 'eraser') {
    const last = current.points[current.points.length - 1];
    const distance = Math.hypot(point.x - last.x, point.y - last.y);
    if (distance >= 1.5) {
      // 沿拖动路径采样，快速划过时也能擦到途经的标注。
      const steps = Math.max(1, Math.ceil(distance / Math.max(1, current.radius * 0.5)));
      let hit = false;
      for (let i = 1; i <= steps; i++) {
        const sample = {
          x: last.x + ((point.x - last.x) * i) / steps,
          y: last.y + ((point.y - last.y) * i) / steps
        };
        if (eraseAt(sample, current.radius)) hit = true;
      }
      current.points.push(point);
      if (hit) current.erased = true;
      renderAnnotations();
    }
  } else if (current.type === 'line' || current.type === 'arrow') {
    current.x2 = point.x;
    current.y2 = point.y;
    renderAnnotations();
  } else {
    const left = Math.min(current.ox, point.x);
    const top = Math.min(current.oy, point.y);
    current.x = left;
    current.y = top;
    current.w = Math.abs(point.x - current.ox);
    current.h = Math.abs(point.y - current.oy);
    renderAnnotations();
  }
}

function finishDraw() {
  const shape = drawing;
  drawing = null;
  if (shape.type === 'eraser') {
    if (shape.erased) commit();
    else renderAnnotations();
  } else if (meaningful(shape)) {
    push(shape);
  } else {
    renderAnnotations();
  }
}

function updateShapeDrag(point) {
  const current = shapeDrag;
  if (current.mode === 'move') {
    const dx = point.x - current.start.x;
    const dy = point.y - current.start.y;
    if (dx || dy) current.moved = true;
    shapes[current.index] = translateShape(current.original, dx, dy);
  } else {
    const to = resizeRectByHandle(current.from, current.handle, point.x, point.y, window.innerWidth, window.innerHeight, 8);
    shapes[current.index] = resizeShape(current.original, current.from, to);
  }
  syncShapeBox();
  renderAnnotations();
}

function finishShapeDrag() {
  const current = shapeDrag;
  shapeDrag = null;
  if (current.mode === 'move' && !current.moved) return;
  commit(true);
}

function enterReady() {
  phase = 'ready';
  hint.classList.add('hidden');
  paint();
  placeBar();
  renderAnnotations();
  updateButtons();
  showMagnifier(false);
}

function resetSelection() {
  cancelText();
  phase = 'idle';
  rect = null;
  drag = null;
  drawing = null;
  shapeDrag = null;
  shapes = [];
  history = [[]];
  historyIndex = 0;
  selectedIndex = -1;
  hideBar();
  shapeSel.classList.add('hidden');
  hint.classList.remove('hidden');
  paint();
  renderAnnotations();
  updateButtons();
  showMagnifier(false);
}

/** 把当前选区连同标注裁剪为 PNG data URL。 */
function exportPng() {
  const box = cropBox(rect, naturalW, naturalH, window.innerWidth, window.innerHeight);
  const out = document.createElement('canvas');
  out.width = box.sw;
  out.height = box.sh;
  const octx = out.getContext('2d');
  octx.drawImage(baseCanvas, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
  octx.drawImage(annot, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
  return out.toDataURL('image/png');
}

function defaultName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `截图-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
}

async function copyAndFinish() {
  if (!rect || busy || phase !== 'ready') return;
  commitText();
  busy = true;
  updateButtons();
  try {
    await native.call('shotCopy', { dataUrl: exportPng() });
    showToast('已复制到剪贴板');
    setTimeout(() => native.call('shotCancel').catch(() => {}), 240);
  } catch (error) {
    busy = false;
    updateButtons();
    showToast(error.message);
  }
}

async function savePng() {
  if (!rect || busy || phase !== 'ready') return;
  commitText();
  busy = true;
  updateButtons();
  try {
    const path = await native.call('shotSave', { dataUrl: exportPng(), name: defaultName() });
    if (path) showToast('已保存到 ' + path);
  } catch (error) {
    showToast(error.message);
  } finally {
    busy = false;
    updateButtons();
  }
}

async function pinNow() {
  if (!rect || busy || phase !== 'ready') return;
  commitText();
  busy = true;
  updateButtons();
  try {
    const place = pinPlacement(
      window.screenX + rect.x,
      window.screenY + rect.y,
      rect.width,
      rect.height,
      window.screen.availWidth,
      window.screen.availHeight
    );
    await native.call('shotPin', { dataUrl: exportPng(), x: place.x, y: place.y, width: place.width, height: place.height });
  } catch (error) {
    busy = false;
    updateButtons();
    showToast(error.message);
  }
}

function cancelAll() {
  if (busy) return;
  native.call('shotCancel').catch((error) => showToast(error.message));
}

function updateDrag(point) {
  if (drag.mode === 'create') {
    rect = normalizeRect(drag.startX, drag.startY, point.x, point.y, window.innerWidth, window.innerHeight);
    paint();
    showMagnifier(true, point, rect);
  } else if (drag.mode === 'resize') {
    rect = resizeRectByHandle(drag.startRect, drag.handle, point.x, point.y, window.innerWidth, window.innerHeight, MIN_SIZE);
    paint();
    placeBar();
    renderAnnotations();
    showMagnifier(true, point, rect);
  } else if (drag.mode === 'move') {
    rect = moveRect(drag.startRect, point.x - drag.startX, point.y - drag.startY, window.innerWidth, window.innerHeight);
    paint();
    placeBar();
    renderAnnotations();
  }
}

window.addEventListener('mousedown', (event) => {
  if (busy || !ready) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('#bar')) return;
  if (target?.closest('#textInput')) return;
  if (event.button !== 0) return;
  const point = { x: event.clientX, y: event.clientY };
  closePops();
  const handle = target?.closest('.handle');
  if (handle && phase === 'ready') {
    event.preventDefault();
    drag = { mode: 'resize', handle: handle.dataset.handle, startRect: { ...rect }, startX: point.x, startY: point.y };
    return;
  }
  if (phase === 'ready' && tool === 'select') {
    const shapeHandle = target?.closest('[data-shape-handle]');
    if (shapeHandle && selectedIndex >= 0 && selectedIndex < shapes.length) {
      event.preventDefault();
      shapeDrag = {
        mode: 'resize', handle: shapeHandle.dataset.shapeHandle, index: selectedIndex,
        start: point, from: shapeBox(shapes[selectedIndex]), original: clone(shapes[selectedIndex])
      };
      return;
    }
    if (target?.closest('#shapeSel') && selectedIndex >= 0 && selectedIndex < shapes.length) {
      event.preventDefault();
      shapeDrag = { mode: 'move', index: selectedIndex, start: point, original: clone(shapes[selectedIndex]), moved: false };
      return;
    }
  }
  if (phase === 'idle' || phase === 'selecting') {
    phase = 'selecting';
    rect = null;
    drag = { mode: 'create', startX: point.x, startY: point.y };
    hint.classList.add('hidden');
    hideBar();
    shapeSel.classList.add('hidden');
    paint();
    return;
  }
  // phase === 'ready'
  if (!inside(point)) {
    resetSelection();
    phase = 'selecting';
    rect = null;
    drag = { mode: 'create', startX: point.x, startY: point.y };
    hint.classList.add('hidden');
    paint();
    return;
  }
  if (spaceDown) {
    event.preventDefault();
    drag = { mode: 'move', startRect: { ...rect }, startX: point.x, startY: point.y };
    return;
  }
  if (tool === 'select') {
    const index = hitShape(point);
    if (index >= 0) {
      selectedIndex = index;
      syncShapeBox();
      shapeDrag = { mode: 'move', index, start: point, original: clone(shapes[index]), moved: false };
    } else {
      selectedIndex = -1;
      syncShapeBox();
    }
    return;
  }
  if (tool === 'text') {
    openText(point);
    return;
  }
  startDraw(point);
});

window.addEventListener('mousemove', (event) => {
  if (!ready) return;
  const point = { x: event.clientX, y: event.clientY };
  lastPointer = point;
  if (shapeDrag) {
    updateShapeDrag(point);
    return;
  }
  if (drag) {
    updateDrag(point);
    return;
  }
  if (drawing) {
    updateDraw(point);
    return;
  }
  const target = event.target instanceof Element ? event.target : null;
  if (phase !== 'ready' && !target?.closest('#bar')) {
    showMagnifier(true, point, null);
  }
});

window.addEventListener('mouseup', (event) => {
  if (event.button !== 0) return;
  if (shapeDrag) {
    finishShapeDrag();
    return;
  }
  if (drag) {
    const current = drag;
    drag = null;
    if (current.mode === 'create') {
      const point = { x: event.clientX, y: event.clientY };
      rect = normalizeRect(current.startX, current.startY, point.x, point.y, window.innerWidth, window.innerHeight);
      if (rect.width < MIN_SIZE || rect.height < MIN_SIZE) {
        resetSelection();
        return;
      }
      enterReady();
    } else if (current.mode === 'resize' || current.mode === 'move') {
      showMagnifier(false);
      placeBar();
    }
    return;
  }
  if (drawing) finishDraw();
});

window.addEventListener('dblclick', (event) => {
  if (busy || !ready || phase !== 'ready') return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('#bar') || target?.closest('#textInput')) return;
  if (!inside({ x: event.clientX, y: event.clientY })) return;
  if (selectedIndex >= 0) return;
  copyAndFinish();
});

window.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  if (busy || !ready) return;
  if (pendingText) {
    cancelText();
    return;
  }
  if (drawing) {
    drawing = null;
    renderAnnotations();
    return;
  }
  if (drag) {
    drag = null;
    if (phase === 'selecting') resetSelection();
    return;
  }
  if (phase === 'ready') {
    if (selectedIndex >= 0) {
      selectedIndex = -1;
      syncShapeBox();
      renderAnnotations();
      return;
    }
    resetSelection();
    return;
  }
  cancelAll();
});

window.addEventListener('keydown', (event) => {
  if (event.isComposing || !ready) return;
  if (document.activeElement === textInput) return;
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (mod && key === 'z') {
    event.preventDefault();
    if (event.shiftKey) redo(); else undo();
    return;
  }
  if (mod && key === 'y') {
    event.preventDefault();
    redo();
    return;
  }
  if (mod && key === 'c') {
    event.preventDefault();
    copyAndFinish();
    return;
  }
  if (mod && key === 's') {
    event.preventDefault();
    savePng();
    return;
  }
  if ((mod && key === 't') || event.key === 'F3') {
    event.preventDefault();
    pinNow();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    cancelAll();
    return;
  }
  if (event.key === 'Enter' || event.key === 'NumpadEnter') {
    event.preventDefault();
    copyAndFinish();
    return;
  }
  if (event.key === ' ') {
    if (phase === 'ready') {
      event.preventDefault();
      spaceDown = true;
      document.body.classList.add('space');
    }
    return;
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    if (phase === 'ready' && selectedIndex >= 0 && selectedIndex < shapes.length) {
      event.preventDefault();
      shapes.splice(selectedIndex, 1);
      selectedIndex = -1;
      commit();
    }
    return;
  }
  if (event.key.startsWith('Arrow') && phase === 'ready' && selectedIndex < 0 && !mod) {
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    rect = moveRect(rect, dx, dy, window.innerWidth, window.innerHeight);
    paint();
    placeBar();
    renderAnnotations();
    return;
  }
  if (!mod && !event.altKey && TOOL_KEYS[key]) {
    event.preventDefault();
    selectTool(TOOL_KEYS[key]);
  }
});

window.addEventListener('keyup', (event) => {
  if (event.key === ' ') {
    spaceDown = false;
    document.body.classList.remove('space');
  }
});

window.addEventListener('blur', () => {
  spaceDown = false;
  document.body.classList.remove('space');
  drag = null;
  shapeDrag = null;
});

textInput.addEventListener('input', autosizeText);
textInput.addEventListener('keydown', (event) => {
  event.stopPropagation();
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    cancelText();
  } else if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    commitText();
  }
});
textInput.addEventListener('blur', commitText);

$$('#shotTools [data-tool]').forEach((button) => {
  button.onclick = () => selectTool(button.dataset.tool);
});
$$('#shotColors [data-color]').forEach((button) => {
  button.onclick = () => {
    setColor(button.dataset.color);
    closePops();
  };
});
$('#customColor').addEventListener('input', (event) => setColor(event.target.value));
$$('#shotWidths [data-width]').forEach((button) => {
  button.onclick = () => {
    setStroke(Number(button.dataset.width));
    closePops();
  };
});
$('#toolColor').onclick = () => {
  const show = colorPop.classList.contains('hidden');
  closePops();
  if (show) colorPop.classList.remove('hidden');
};
$('#toolWidth').onclick = () => {
  const show = widthPop.classList.contains('hidden');
  closePops();
  if (show) widthPop.classList.remove('hidden');
};
$('#shotUndo').onclick = undo;
$('#shotRedo').onclick = redo;
$('#shotCopy').onclick = copyAndFinish;
$('#shotSave').onclick = savePng;
$('#shotPin').onclick = pinNow;
$('#shotCancel').onclick = cancelAll;

/** 等待原生层提供截图并解码完成后再显示窗口，避免出现白屏或未着色的选区。 */
async function start() {
  if (!native?.isNative()) {
    showToast('截图功能需要在 ClipNest 桌面版中使用');
    return;
  }
  try {
    img.src = await native.call('shotSource');
    await img.decode();
    naturalW = img.naturalWidth;
    naturalH = img.naturalHeight;
    ratio = naturalW / Math.max(1, window.innerWidth);
    annot.width = naturalW;
    annot.height = naturalH;
    baseCanvas.width = naturalW;
    baseCanvas.height = naturalH;
    baseCanvas.getContext('2d').drawImage(img, 0, 0, naturalW, naturalH);
    buildBrushSources();
    ready = true;
    setColor(color);
    setStroke(stroke);
    selectTool(tool);
    paint();
    renderAnnotations();
    updateButtons();
    await native.call('shotOverlayReady');
  } catch (error) {
    showToast(error.message);
    native.call('shotCancel').catch(() => {});
  }
}

start();
