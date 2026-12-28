// 截图选区与标注（Snipaste 式）：在冻结的整屏截图上直接框选并标注，也用于二次编辑桌面贴图。
// 选区带 8 个手柄可调整、空格拖动或方向键移动，放大镜显示像素坐标与颜色；
// 工具栏吸附在选区下方，提供 10 种标注工具（含笔刷式马赛克 / 高斯模糊与橡皮擦）。
// 标注可像 Snipaste 一样二次编辑：鼠标悬停或点击已有标注即可选中，拖动移动、拖动手柄缩放，
// 直线 / 箭头可拖端点，文字可双击再编辑、拖动上方圆点旋转、拖四角缩放字号；
// 选中后修改颜色或粗细直接作用于该标注，Delete 删除，方向键微调，全部操作可撤销重做。
import {
  normalizeRect, toolbarPlacement, cardPlacement, cropView, pinPlacement, resizeRectByHandle, moveRect,
  magnifierPlacement, shapeBox, translateShape, resizeShape, constrainShape, moveLineEndpoint,
  placeTextBox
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
const trCard = $('#trCard');
const trBody = $('#trBody');
const trStatus = $('#trStatus');
const trCopy = $('#trCopy');
const trCopySource = $('#trCopySource');
const trRetry = $('#trRetry');
const trButton = $('#shotTranslate');

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const MIN_SIZE = 4;
const TOOL_KEYS = {
  r: 'rect', o: 'ellipse', l: 'line', a: 'arrow', p: 'pen',
  h: 'marker', t: 'text', m: 'mosaic', b: 'blur', e: 'eraser'
};
const COLORS = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#2f7bff', '#af52de', '#ffffff', '#111827'];
const WIDTHS = [2, 4, 7];
const BRUSH_TOOLS = new Set(['eraser', 'mosaic', 'blur']);

let ready = false;
let editing = false;
let phase = 'idle'; // idle | selecting | ready
let rect = null;
let view = { x: 0, y: 0, width: 0, height: 0 };
let drag = null; // { mode: 'create' | 'resize' | 'move', ... }
let tool = 'rect';
let color = '#ff3b30';
let stroke = 4;
let shapes = [];
let history = [[]];
let historyIndex = 0;
let drawing = null;
let selectedIndex = -1;
let hoverIndex = -1;
let shapeDrag = null;
let pendingText = null;
let spaceDown = false;
let lastShift = false;
let busy = false;
let toastTimer = null;
let ratio = 1;
let naturalW = 0;
let naturalH = 0;
let lastPointer = { x: 0, y: 0 };
// 截图翻译状态：trOpen 卡片是否显示，trAuto 设置里的自动翻译，trMode 本次是否以翻译模式打开，
// trState: idle | ocr | translate | done | empty | error，trSeq 用于丢弃旧选区或已关闭卡片的在途结果。
let trOpen = false;
let trAuto = false;
let trTarget = 'auto';
let trMode = false;
let trCardMode = 'compare';
let trSeq = 0;
let trTimer = null;
let trState = 'idle';
let trSourceText = '';
let trTargetText = '';
let trDetected = '';
let trProvider = '';
let trError = '';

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

/** 按当前字号与内容计算文字外框尺寸。 */
function textMetrics(lines, size) {
  const w = Math.max(...lines.map((line) => measureText(line || ' ', size)), 8);
  return { w, h: Math.max(1, lines.length) * size * 1.25 };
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
    const w = shape.w || 0;
    const h = shape.h || lines.length * shape.size * 1.25;
    if (shape.rot) {
      ctx.save();
      ctx.translate(shape.x + w / 2, shape.y + h / 2);
      ctx.rotate(shape.rot);
      ctx.translate(-w / 2, -h / 2);
      lines.forEach((line, index) => ctx.fillText(line, 0, index * shape.size * 1.25));
      ctx.restore();
    } else {
      lines.forEach((line, index) => ctx.fillText(line, shape.x, shape.y + index * shape.size * 1.25));
    }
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

/** 只重绘选区范围内的标注，选区外的内容在导出时被裁剪掉；编辑贴图时画布与图片区域对齐。 */
function renderAnnotations() {
  if (!ready) return;
  actx.setTransform(1, 0, 0, 1, 0, 0);
  actx.clearRect(0, 0, naturalW, naturalH);
  if (!rect) return;
  actx.save();
  actx.beginPath();
  actx.rect((rect.x - view.x) * ratio, (rect.y - view.y) * ratio, rect.width * ratio, rect.height * ratio);
  actx.clip();
  actx.setTransform(ratio, 0, 0, ratio, -view.x * ratio, -view.y * ratio);
  for (const shape of shapes) drawShape(actx, shape);
  if (drawing && drawing.type === 'eraser') drawEraserCursor(actx, drawing);
  else if (drawing) drawShape(actx, drawing);
  actx.restore();
  actx.setTransform(1, 0, 0, 1, 0, 0);
}

function paint() {
  document.body.dataset.phase = phase;
  document.body.dataset.tool = tool;
  document.body.dataset.edit = editing ? '1' : '0';
  if (!rect || rect.width < 1 || rect.height < 1) {
    sel.classList.add('hidden');
    shade.classList.remove('hidden');
    return;
  }
  shade.classList.add('hidden');
  sel.classList.remove('hidden');
  sel.classList.toggle('dragging', Boolean(drag && drag.mode === 'create'));
  sel.classList.toggle('ready', phase === 'ready' && !editing);
  sel.classList.toggle('edit', editing);
  sel.style.left = rect.x + 'px';
  sel.style.top = rect.y + 'px';
  sel.style.width = rect.width + 'px';
  sel.style.height = rect.height + 'px';
  if (editing) {
    selSize.textContent = '';
    return;
  }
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
  positionTrCard();
}

/* ---------- 截图翻译：选区离线 OCR 后在线翻译，结果卡片贴在选区旁 ---------- */
const TR_LANGS = { 'zh-Hans': '简体中文', 'zh-Hant': '繁体中文', en: '英语', ja: '日语', ko: '韩语', fr: '法语', de: '德语', es: '西班牙语', ru: '俄语' };
const TR_PROVIDERS = { free: '免密钥通道', openai: 'OpenAI 兼容', deepl: 'DeepL', baidu: '百度翻译' };

function trEscape(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function trLangLabel(code) {
  return code ? (TR_LANGS[code] || code) : '';
}

/** 取消尚未触发的自动翻译定时器。 */
function cancelTrTimer() {
  if (trTimer) {
    clearTimeout(trTimer);
    trTimer = null;
  }
}

/** 把翻译卡片放到选区旁并避开工具栏；选区移动、缩放或卡片内容变化后重新定位。 */
function positionTrCard() {
  if (!trOpen || !rect) return;
  const barW = bar.offsetWidth;
  const barH = bar.offsetHeight;
  const barPlace = toolbarPlacement(rect, window.innerWidth, window.innerHeight, barW, barH);
  const barRect = bar.classList.contains('hidden') ? null : { x: barPlace.x, y: barPlace.y, width: barW, height: barH };
  const cardW = trCard.offsetWidth || 340;
  const cardH = trCard.offsetHeight || 220;
  const place = cardPlacement(rect, window.innerWidth, window.innerHeight, cardW, cardH, barRect);
  trCard.style.left = place.x + 'px';
  trCard.style.top = place.y + 'px';
}

/** 按当前状态重绘翻译卡片：原文与译文分块显示，仅译文模式隐藏原文。 */
function renderTr() {
  trButton.setAttribute('aria-pressed', trOpen ? 'true' : 'false');
  if (!trOpen) {
    trCard.classList.add('hidden');
    return;
  }
  trCard.classList.remove('hidden');
  trCard.dataset.state = trState;
  trCard.dataset.mode = trCardMode;
  $('#trModeCompare').setAttribute('aria-pressed', String(trCardMode === 'compare'));
  $('#trModeTranslated').setAttribute('aria-pressed', String(trCardMode === 'translated'));
  let html = '';
  if (trSourceText) {
    const lang = trState === 'done' && trDetected ? ' · ' + trEscape(trLangLabel(trDetected)) : '';
    html += `<div class="tr-block tr-src"><div class="tr-label">原文${lang}</div><div class="tr-text">${trEscape(trSourceText)}</div></div>`;
  }
  if (trState === 'ocr') {
    html += '<div class="tr-block tr-dst"><div class="tr-label">译文</div><div class="tr-text tr-placeholder">正在识别选区中的文字…</div></div>';
  } else if (trState === 'empty') {
    html += '<div class="tr-block tr-dst"><div class="tr-text tr-placeholder">未在选区中识别到文字</div></div>';
  } else if (trState === 'translate') {
    html += '<div class="tr-block tr-dst"><div class="tr-label">译文</div><div class="tr-text tr-placeholder">正在翻译…</div></div>';
  } else if (trState === 'error') {
    html += `<div class="tr-block tr-dst"><div class="tr-label">译文</div><div class="tr-text tr-error">${trEscape(trError || '翻译失败，请稍后重试')}</div></div>`;
  } else if (trState === 'done') {
    html += `<div class="tr-block tr-dst"><div class="tr-label">译文</div><div class="tr-text tr-result">${trEscape(trTargetText)}</div></div>`;
  }
  trBody.innerHTML = html;
  trBody.scrollTop = 0;
  let status = '';
  if (trState === 'done') {
    const provider = TR_PROVIDERS[trProvider] || '';
    status = '已翻译' + (provider ? ' · ' + provider : '');
  } else if (trState === 'error') status = '翻译未完成';
  trStatus.textContent = status;
  const pending = trState === 'ocr' || trState === 'translate';
  trCopy.disabled = trState !== 'done' || !trTargetText.trim();
  trCopySource.disabled = !trSourceText.trim();
  trRetry.disabled = pending || busy;
  positionTrCard();
}

/** 关闭翻译卡片并使其在途结果失效；保留本次截图的翻译模式，重新框选后会再次自动翻译。 */
function closeTrCard() {
  cancelTrTimer();
  const wasOpen = trOpen;
  trOpen = false;
  trSeq += 1;
  trState = 'idle';
  renderTr();
  return wasOpen;
}

/** 新选区或重新框选时清空翻译状态并关闭卡片。 */
function resetTr() {
  cancelTrTimer();
  trSeq += 1;
  trOpen = false;
  trState = 'idle';
  trSourceText = '';
  trTargetText = '';
  trDetected = '';
  trProvider = '';
  trError = '';
  trCard.classList.add('hidden');
  trButton.setAttribute('aria-pressed', 'false');
}

/** 把识别文字按行拆成片段；超过后端 80 段上限时把剩余行合并到第 80 段，避免丢字。 */
function trSegments(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 80) return lines;
  return [...lines.slice(0, 79), lines.slice(79).join('\n')];
}

/** 复制原文或译文；剪贴板接口不可用时退回选区复制。 */
async function copyTrText(text, label) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    if (!ok) { showToast('复制失败，请手动选择文字复制'); return; }
  }
  showToast(label);
}

/** 对当前选区执行离线 OCR 并翻译：原文先显示，译文返回后替换占位；过期结果会被丢弃。 */
async function runTranslate() {
  if (!ready || editing || phase !== 'ready' || !rect || busy) return;
  cancelTrTimer();
  const seq = ++trSeq;
  trOpen = true;
  trState = 'ocr';
  trSourceText = '';
  trTargetText = '';
  trDetected = '';
  trProvider = '';
  trError = '';
  renderTr();
  let text;
  try {
    text = await native.call('shotOcr', { dataUrl: exportRawPng() });
  } catch (error) {
    if (seq !== trSeq || !trOpen) return;
    trState = 'error';
    trError = (error && error.message) || '文字识别失败，请稍后重试';
    renderTr();
    return;
  }
  if (seq !== trSeq || !trOpen || phase !== 'ready') return;
  trSourceText = typeof text === 'string' ? text.trim() : '';
  if (!trSourceText) {
    trState = 'empty';
    renderTr();
    return;
  }
  trState = 'translate';
  renderTr();
  try {
    const result = await native.call('shotTranslate', { segments: trSegments(trSourceText), source: 'auto', target: trTarget });
    if (seq !== trSeq || !trOpen) return;
    const translated = Array.isArray(result?.segments) ? result.segments.join('\n') : '';
    if (!translated.trim()) throw new Error('翻译服务没有返回译文');
    trTargetText = translated;
    trDetected = result?.detectedSource || '';
    trProvider = result?.provider || '';
    trState = 'done';
  } catch (error) {
    if (seq !== trSeq || !trOpen) return;
    trState = 'error';
    trError = (error && error.message) || '翻译失败，请稍后重试';
  }
  renderTr();
}

/** 进入选区后按设置或翻译模式自动开始翻译；延迟片刻等待选区稳定。 */
function scheduleAutoTranslate() {
  cancelTrTimer();
  if (editing || !(trAuto || trMode)) return;
  trTimer = setTimeout(() => {
    trTimer = null;
    if (phase === 'ready' && rect && !trOpen && ready && !busy) runTranslate();
  }, 240);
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
  $('#shotPin').disabled = !hasSelection || editing;
  $('#shotDone').disabled = !hasSelection || !editing;
  trCopy.disabled = busy || trState !== 'done' || !trTargetText.trim();
  trCopySource.disabled = busy || !trSourceText.trim();
  trRetry.disabled = busy || trState === 'ocr' || trState === 'translate';
}

function snapshot() {
  return shapes.map(clone);
}

/** 把当前图形列表记为一次可撤销的提交；keepSelection 用于移动/缩放/改样式后保留选中。 */
function commit(keepSelection = false) {
  history = history.slice(0, historyIndex + 1);
  history.push(snapshot());
  historyIndex = history.length - 1;
  if (!keepSelection) selectedIndex = -1;
  if (selectedIndex >= shapes.length) selectedIndex = -1;
  syncShapeBox();
  renderAnnotations();
  updateButtons();
}

function undo() {
  if (pendingText || historyIndex <= 0 || busy) return;
  historyIndex -= 1;
  shapes = history[historyIndex].map(clone);
  selectedIndex = -1;
  hoverIndex = -1;
  syncShapeBox();
  renderAnnotations();
  updateButtons();
}

function redo() {
  if (pendingText || historyIndex >= history.length - 1 || busy) return;
  historyIndex += 1;
  shapes = history[historyIndex].map(clone);
  selectedIndex = -1;
  hoverIndex = -1;
  syncShapeBox();
  renderAnnotations();
  updateButtons();
}

/** 当前应显示手柄的标注：优先已选中的，其次是鼠标悬停的。 */
function activeShapeIndex() {
  if (phase !== 'ready') return -1;
  if (selectedIndex >= 0 && selectedIndex < shapes.length) return selectedIndex;
  if (hoverIndex >= 0 && hoverIndex < shapes.length) return hoverIndex;
  return -1;
}

function syncShapeBox() {
  const index = shapeDrag && shapeDrag.index >= 0 ? shapeDrag.index : activeShapeIndex();
  if (index < 0 || index >= shapes.length || !rect || pendingText) {
    shapeSel.classList.add('hidden');
    return;
  }
  const shape = shapes[index];
  const box = shapeBox(shape);
  const kind = shape.type === 'line' || shape.type === 'arrow' ? 'line' : shape.type === 'text' ? 'text' : 'box';
  shapeSel.dataset.kind = kind;
  shapeSel.classList.toggle('selected', index === selectedIndex);
  shapeSel.classList.remove('hidden');
  shapeSel.style.left = box.x + 'px';
  shapeSel.style.top = box.y + 'px';
  shapeSel.style.width = Math.max(6, box.width) + 'px';
  shapeSel.style.height = Math.max(6, box.height) + 'px';
  shapeSel.style.transform = kind === 'text' && shape.rot ? `rotate(${shape.rot}rad)` : '';
  if (kind === 'line') {
    const p1 = shapeSel.querySelector('[data-shape-handle="p1"]');
    const p2 = shapeSel.querySelector('[data-shape-handle="p2"]');
    p1.style.left = shape.x1 - box.x + 'px';
    p1.style.top = shape.y1 - box.y + 'px';
    p2.style.left = shape.x2 - box.x + 'px';
    p2.style.top = shape.y2 - box.y + 'px';
  }
}

function selectTool(next) {
  if (!next) return;
  commitText();
  tool = next;
  hoverIndex = -1;
  document.body.dataset.hover = '';
  $$('#shotTools [data-tool]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  });
  closePops();
  paint();
  syncShapeBox();
  renderAnnotations();
}

/** 选中标注后修改颜色或粗细时，直接作用在该标注上（Snipaste 的二次编辑）。 */
function applyStyleToSelection() {
  if (pendingText || selectedIndex < 0 || selectedIndex >= shapes.length) return;
  const shape = shapes[selectedIndex];
  let changed = false;
  if (shape.type !== 'mosaic' && shape.type !== 'blur' && shape.type !== 'eraser' && shape.color !== color) {
    shape.color = color;
    changed = true;
  }
  if (shape.type === 'text') {
    const size = textSize();
    if (shape.size !== size) {
      const lines = shape.lines || [shape.text || ''];
      const metrics = textMetrics(lines, size);
      shape.size = size;
      shape.w = metrics.w;
      shape.h = metrics.h;
      changed = true;
    }
  } else if (shape.type === 'mosaic' || shape.type === 'blur') {
    const width = brushWidth();
    if (shape.width !== width) {
      shape.width = width;
      changed = true;
    }
  } else if (shape.type !== 'eraser' && shape.width !== stroke) {
    shape.width = stroke;
    changed = true;
  }
  if (changed) commit(true);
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
  applyStyleToSelection();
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
  applyStyleToSelection();
}

function showMagnifier(visible, point, activeRect) {
  if (!visible || !ready || busy || editing) {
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
  magCtx.drawImage(img, (x - view.x - span / 2) * ratio, (y - view.y - span / 2) * ratio, span * ratio, span * ratio, 0, 0, size, size);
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
  const nx = Math.max(0, Math.min(naturalW - 1, Math.floor((x - view.x) * ratio)));
  const ny = Math.max(0, Math.min(naturalH - 1, Math.floor((y - view.y) * ratio)));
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

function positionTextInput() {
  if (!pendingText) return;
  textInput.style.color = pendingText.color;
  textInput.style.fontSize = pendingText.size + 'px';
  textInput.style.left = pendingText.x + 'px';
  textInput.style.top = pendingText.y + 'px';
  textInput.style.width = '120px';
  textInput.style.height = Math.round(pendingText.size * 1.25 + 6) + 'px';
  textInput.classList.remove('hidden');
}

/** 打开就地文字输入；index >= 0 时表示双击已有文字进入再次编辑。 */
function openText(point, index = -1) {
  commitText();
  shapeDrag = null;
  if (index >= 0 && index < shapes.length && shapes[index].type === 'text') {
    const shape = shapes[index];
    pendingText = { x: shape.x, y: shape.y, index, size: shape.size, color: shape.color, rot: shape.rot || 0 };
    textInput.value = shape.text;
    selectedIndex = -1;
    hoverIndex = -1;
    syncShapeBox();
  } else {
    pendingText = { x: point.x, y: point.y, index: -1, size: textSize(), color, rot: 0 };
    textInput.value = '';
  }
  positionTextInput();
  updateButtons();
  setTimeout(() => {
    textInput.focus();
    autosizeText();
    const end = textInput.value.length;
    textInput.setSelectionRange(end, end);
  }, 0);
}

function autosizeText() {
  if (!pendingText) return;
  const size = pendingText.size;
  const lines = textInput.value.split('\n');
  const width = Math.max(60, ...lines.map((line) => measureText(line || ' ', size))) + 14;
  textInput.style.width = Math.min(width, window.innerWidth - pendingText.x - 8) + 'px';
  textInput.style.height = Math.max(1, lines.length) * size * 1.25 + 6 + 'px';
}

/** 提交正在输入的文字（Enter 换行，Esc / 点击外部 / ⌘Enter 完成）；空白内容直接丢弃或删除原文字。 */
function commitText() {
  if (!pendingText) return;
  const { x, y, index, size, color: textColor, rot } = pendingText;
  pendingText = null;
  const raw = textInput.value.replace(/\s+$/, '');
  textInput.value = '';
  textInput.classList.add('hidden');
  updateButtons();
  if (index >= 0 && index < shapes.length) {
    if (!raw) {
      shapes.splice(index, 1);
      selectedIndex = -1;
      hoverIndex = -1;
      commit();
      return;
    }
    const lines = raw.split('\n');
    const metrics = textMetrics(lines, size);
    shapes[index] = { type: 'text', x, y, text: raw, lines, color: textColor, size, w: metrics.w, h: metrics.h, rot: rot || 0 };
    selectedIndex = index;
    hoverIndex = index;
    commit(true);
    return;
  }
  if (!raw) return;
  const lines = raw.split('\n');
  const metrics = textMetrics(lines, size);
  shapes.push({ type: 'text', x, y, text: raw, lines, color: textColor, size, w: metrics.w, h: metrics.h, rot: 0 });
  selectedIndex = shapes.length - 1;
  hoverIndex = selectedIndex;
  commit(true);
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

/** 命中判断：选择与橡皮擦共用。矩形 / 椭圆只命中描边附近，方便在框内继续绘制新标注；文字命中整个文字框。 */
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
    return distanceToSegment(point.x, point.y, shape.x1, shape.y1, shape.x2, shape.y2) <= radius + (shape.width || 4) * 0.6;
  }
  if (shape.type === 'text') {
    let local = point;
    if (shape.rot) {
      const cx = shape.x + shape.w / 2;
      const cy = shape.y + shape.h / 2;
      const cos = Math.cos(-shape.rot);
      const sin = Math.sin(-shape.rot);
      const dx = point.x - cx;
      const dy = point.y - cy;
      local = { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
    }
    const width = shape.w || shape.text.length * shape.size;
    return local.x >= shape.x - radius && local.x <= shape.x + width + radius
      && local.y >= shape.y - radius && local.y <= shape.y + shape.h + radius;
  }
  if (shape.type === 'rect') {
    const left = shape.x;
    const right = shape.x + shape.w;
    const top = shape.y;
    const bottom = shape.y + shape.h;
    if (point.x < left - radius || point.x > right + radius || point.y < top - radius || point.y > bottom + radius) return false;
    const dx = Math.min(Math.abs(point.x - left), Math.abs(point.x - right));
    const dy = Math.min(Math.abs(point.y - top), Math.abs(point.y - bottom));
    return dx <= radius || dy <= radius;
  }
  if (shape.type === 'ellipse') {
    const rx = shape.w / 2;
    const ry = shape.h / 2;
    if (rx <= 0 || ry <= 0) return false;
    const nx = (point.x - (shape.x + rx)) / rx;
    const ny = (point.y - (shape.y + ry)) / ry;
    const distance = Math.hypot(nx, ny);
    const tolerance = radius / Math.min(rx, ry) + 0.04;
    return Math.abs(distance - 1) <= tolerance;
  }
  return point.x >= shape.x - radius && point.x <= shape.x + shape.w + radius
    && point.y >= shape.y - radius && point.y <= shape.y + shape.h + radius;
}

function hitShape(point, radius = 5) {
  for (let index = shapes.length - 1; index >= 0; index--) {
    if (shapeHit(shapes[index], point, radius)) return index;
  }
  return -1;
}

function eraseAt(point, radius) {
  const before = shapes.length;
  shapes = shapes.filter((shape) => !shapeHit(shape, point, radius));
  if (shapes.length !== before) {
    selectedIndex = -1;
    hoverIndex = -1;
    shapeSel.classList.add('hidden');
  }
  return shapes.length !== before;
}

function startDraw(point) {
  const width = stroke;
  if (tool === 'eraser') {
    drawing = { type: 'eraser', points: [point], radius: 10 + stroke, erased: false };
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
    const end = constrainShape({ x: current.x1, y: current.y1 }, point, current.type, lastShift);
    current.x2 = end.x;
    current.y2 = end.y;
    renderAnnotations();
  } else {
    const end = constrainShape({ x: current.ox, y: current.oy }, point, current.type, lastShift);
    const left = Math.min(current.ox, end.x);
    const top = Math.min(current.oy, end.y);
    current.x = left;
    current.y = top;
    current.w = Math.abs(end.x - current.ox);
    current.h = Math.abs(end.y - current.oy);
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
    shapes.push(shape);
    selectedIndex = shapes.length - 1;
    hoverIndex = selectedIndex;
    commit(true);
  } else {
    renderAnnotations();
  }
}

function updateShapeDrag(point) {
  const current = shapeDrag;
  const shape = shapes[current.index];
  if (!shape) return;
  if (current.mode === 'move') {
    const dx = point.x - current.start.x;
    const dy = point.y - current.start.y;
    if (dx || dy) current.moved = true;
    shapes[current.index] = translateShape(current.original, dx, dy);
  } else if (current.mode === 'rotate') {
    const angle = Math.atan2(point.y - current.center.y, point.x - current.center.x);
    let rot = current.startRot + (angle - current.startAngle);
    if (lastShift) rot = Math.round(rot / (Math.PI / 12)) * (Math.PI / 12);
    if (Math.abs(rot - current.startRot) > 1e-4) current.moved = true;
    shapes[current.index] = { ...current.original, rot };
  } else if (current.mode === 'endpoint') {
    current.moved = true;
    shapes[current.index] = moveLineEndpoint(current.original, current.handle, point.x, point.y);
  } else if (shape.type === 'text') {
    // 文字缩放：以文字中心为基准，按拖动点到中心的距离比例缩放字号。
    const box = shapeBox(current.original);
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const startDist = Math.max(8, Math.hypot(current.start.x - center.x, current.start.y - center.y));
    const dist = Math.hypot(point.x - center.x, point.y - center.y);
    const factor = Math.max(0.2, Math.min(8, dist / startDist));
    const size = Math.max(8, Math.min(240, Math.round(current.original.size * factor)));
    if (size !== current.original.size) current.moved = true;
    const lines = current.original.lines || [current.original.text || ''];
    const metrics = textMetrics(lines, size);
    const box2 = placeTextBox(center, metrics.w, metrics.h);
    shapes[current.index] = { ...current.original, size, w: box2.w, h: box2.h, x: box2.x, y: box2.y };
  } else {
    const to = resizeRectByHandle(current.from, current.handle, point.x, point.y, window.innerWidth, window.innerHeight, 8);
    current.moved = true;
    shapes[current.index] = resizeShape(current.original, current.from, to);
  }
  syncShapeBox();
  renderAnnotations();
}

function finishShapeDrag() {
  const current = shapeDrag;
  shapeDrag = null;
  if (!current) return;
  if (current.moved) commit(true);
  else syncShapeBox();
}

function enterReady() {
  phase = 'ready';
  hint.classList.add('hidden');
  paint();
  placeBar();
  renderAnnotations();
  updateButtons();
  showMagnifier(false);
  scheduleAutoTranslate();
}

function resetSelection() {
  if (editing) return;
  cancelText();
  resetTr();
  cancelTrTimer();
  phase = 'idle';
  rect = null;
  drag = null;
  drawing = null;
  shapeDrag = null;
  shapes = [];
  history = [[]];
  historyIndex = 0;
  selectedIndex = -1;
  hoverIndex = -1;
  document.body.dataset.hover = '';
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
  const box = cropView(rect, view, naturalW, naturalH);
  const out = document.createElement('canvas');
  out.width = box.sw;
  out.height = box.sh;
  const octx = out.getContext('2d');
  octx.drawImage(baseCanvas, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
  octx.drawImage(annot, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
  return out.toDataURL('image/png');
}

/** 把选区原图（不含标注）裁剪为 PNG data URL，供离线 OCR 使用；图片不会离开本机。 */
function exportRawPng() {
  const box = cropView(rect, view, naturalW, naturalH);
  const out = document.createElement('canvas');
  out.width = box.sw;
  out.height = box.sh;
  out.getContext('2d').drawImage(baseCanvas, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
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
    const dataUrl = exportPng();
    await native.call('shotCopy', { dataUrl });
    showToast('已复制到剪贴板');
    if (editing) {
      await native.call('shotEditDone', { dataUrl });
    } else {
      setTimeout(() => native.call('shotCancel').catch(() => {}), 240);
    }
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
  if (!rect || busy || phase !== 'ready' || editing) return;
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

/** 贴图编辑模式：把带标注的图片写回贴图并关闭编辑窗口。 */
async function doneEdit() {
  if (!rect || busy || !editing) return;
  commitText();
  busy = true;
  updateButtons();
  try {
    await native.call('shotEditDone', { dataUrl: exportPng() });
  } catch (error) {
    busy = false;
    updateButtons();
    showToast(error.message);
  }
}

/** 贴图编辑模式：放弃修改，恢复显示原贴图。 */
function cancelEdit() {
  if (busy) return;
  native.call('shotEditCancel').catch((error) => showToast(error.message));
}

function cancelAll() {
  if (busy) return;
  if (editing) {
    cancelEdit();
    return;
  }
  native.call('shotCancel').catch((error) => showToast(error.message));
}

/** Enter / 双击空白处：截图时复制并完成，编辑贴图时写回并完成。 */
function finishPrimary() {
  if (busy || phase !== 'ready') return;
  if (editing) doneEdit();
  else copyAndFinish();
}

function updateDrag(point) {
  if (drag.mode === 'create') {
    const end = constrainShape({ x: drag.startX, y: drag.startY }, point, 'rect', lastShift);
    rect = normalizeRect(drag.startX, drag.startY, end.x, end.y, window.innerWidth, window.innerHeight);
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

/** 开始拖动已有标注：移动、缩放、旋转、拖端点统一入口。 */
function beginShapeDrag(mode, index, extra) {
  selectedIndex = index;
  hoverIndex = index;
  shapeDrag = { mode, index, original: clone(shapes[index]), moved: false, ...extra };
  syncShapeBox();
}

window.addEventListener('mousedown', (event) => {
  if (!ready) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('#textInput')) return;
  if (target?.closest('#trCard')) return;
  if (pendingText) {
    commitText();
    return;
  }
  if (busy || event.button !== 0) return;
  if (target?.closest('#bar')) return;
  const point = { x: event.clientX, y: event.clientY };
  closePops();
  const handle = target?.closest('.handle');
  if (handle && phase === 'ready' && !editing) {
    event.preventDefault();
    drag = { mode: 'resize', handle: handle.dataset.handle, startRect: { ...rect }, startX: point.x, startY: point.y };
    return;
  }
  if (phase === 'idle' || phase === 'selecting') {
    if (editing) return;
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
    if (editing) {
      selectedIndex = -1;
      hoverIndex = -1;
      syncShapeBox();
      return;
    }
    resetSelection();
    phase = 'selecting';
    rect = null;
    drag = { mode: 'create', startX: point.x, startY: point.y };
    hint.classList.add('hidden');
    paint();
    return;
  }
  const active = activeShapeIndex();
  const shapeHandle = target?.closest('[data-shape-handle]');
  if (shapeHandle && active >= 0) {
    event.preventDefault();
    const kind = shapeHandle.dataset.shapeHandle;
    const shape = shapes[active];
    if (kind === 'rotate') {
      const box = shapeBox(shape);
      const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      beginShapeDrag('rotate', active, {
        center,
        startAngle: Math.atan2(point.y - center.y, point.x - center.x),
        startRot: shape.rot || 0
      });
    } else if (kind === 'p1' || kind === 'p2') {
      beginShapeDrag('endpoint', active, { handle: kind });
    } else {
      beginShapeDrag('resize', active, { handle: kind, start: point, from: shapeBox(shape) });
    }
    return;
  }
  if (spaceDown && !editing) {
    event.preventDefault();
    drag = { mode: 'move', startRect: { ...rect }, startX: point.x, startY: point.y };
    return;
  }
  // 任何工具下都可以点选已有标注：画笔类工具（橡皮擦 / 马赛克 / 模糊）直接作用于画面，不拦截。
  const index = BRUSH_TOOLS.has(tool) ? -1 : hitShape(point);
  if (index >= 0) {
    // 文字工具直接点已有文字进入编辑，不必先拖动或双击。
    if (tool === 'text' && shapes[index].type === 'text') {
      openText(point, index);
      return;
    }
    beginShapeDrag('move', index, { start: point });
    return;
  }
  selectedIndex = -1;
  hoverIndex = -1;
  syncShapeBox();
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
  lastShift = event.shiftKey;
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
  if (target?.closest('#trCard')) {
    if (hoverIndex !== -1) {
      hoverIndex = -1;
      syncShapeBox();
      document.body.dataset.hover = '';
    }
    return;
  }
  if (phase !== 'ready' && !target?.closest('#bar')) {
    showMagnifier(true, point, null);
    return;
  }
  if (phase === 'ready' && !pendingText && !target?.closest('#bar') && !target?.closest('#shapeSel')) {
    const index = BRUSH_TOOLS.has(tool) ? -1 : hitShape(point);
    if (index !== hoverIndex) {
      hoverIndex = index;
      syncShapeBox();
    }
    document.body.dataset.hover = index >= 0 ? 'shape' : '';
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
      const end = constrainShape({ x: current.startX, y: current.startY }, point, 'rect', lastShift);
      rect = normalizeRect(current.startX, current.startY, end.x, end.y, window.innerWidth, window.innerHeight);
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
  if (target?.closest('#bar') || target?.closest('#textInput') || target?.closest('#shapeSel') || target?.closest('#trCard')) return;
  const point = { x: event.clientX, y: event.clientY };
  if (!inside(point)) return;
  const index = hitShape(point);
  if (index >= 0) {
    if (shapes[index].type === 'text') {
      event.preventDefault();
      openText(point, index);
    }
    return;
  }
  finishPrimary();
});

window.addEventListener('contextmenu', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  // 翻译卡片内保留系统右键菜单，方便复制或搜索译文。
  if (target?.closest('#trCard')) return;
  event.preventDefault();
  if (!ready) return;
  if (target?.closest('#bar') || target?.closest('#textInput')) return;
  if (pendingText) {
    commitText();
    return;
  }
  if (shapeDrag) {
    if (shapeDrag.index >= 0 && shapeDrag.index < shapes.length) shapes[shapeDrag.index] = shapeDrag.original;
    shapeDrag = null;
    renderAnnotations();
    syncShapeBox();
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
    if (editing) {
      cancelEdit();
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
  // Ctrl+T（macOS 上 Cmd+T 仍是贴图）翻译选区文字；F3 或 Cmd/Ctrl+T 贴图。
  if (event.ctrlKey && !event.metaKey && key === 't') {
    event.preventDefault();
    runTranslate();
    return;
  }
  if ((mod && key === 't') || event.key === 'F3') {
    if (editing) return;
    event.preventDefault();
    pinNow();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    if (drawing) {
      drawing = null;
      renderAnnotations();
      return;
    }
    if (shapeDrag) {
      if (shapeDrag.index >= 0 && shapeDrag.index < shapes.length) shapes[shapeDrag.index] = shapeDrag.original;
      shapeDrag = null;
      renderAnnotations();
      syncShapeBox();
      return;
    }
    // Esc 先关闭翻译卡片，再按一次才取消本次截图。
    if (trOpen) {
      closeTrCard();
      return;
    }
    cancelAll();
    return;
  }
  if (event.key === 'Enter' || event.key === 'NumpadEnter') {
    event.preventDefault();
    finishPrimary();
    return;
  }
  if (event.key === ' ') {
    if (phase === 'ready' && !editing) {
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
      hoverIndex = -1;
      commit();
    }
    return;
  }
  if (event.key.startsWith('Arrow') && phase === 'ready' && !mod) {
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    if (selectedIndex >= 0 && selectedIndex < shapes.length) {
      shapes[selectedIndex] = translateShape(shapes[selectedIndex], dx, dy);
      commit(true);
      return;
    }
    if (editing) return;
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
  lastShift = false;
  document.body.classList.remove('space');
  drag = null;
  if (shapeDrag) {
    if (shapeDrag.index >= 0 && shapeDrag.index < shapes.length) shapes[shapeDrag.index] = shapeDrag.original;
    shapeDrag = null;
    renderAnnotations();
    syncShapeBox();
  }
});

textInput.addEventListener('input', autosizeText);
textInput.addEventListener('keydown', (event) => {
  event.stopPropagation();
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    commitText();
  } else if ((event.key === 'Enter' || event.key === 'NumpadEnter') && (event.metaKey || event.ctrlKey)) {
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
$('#shotDone').onclick = doneEdit;
$('#shotSave').onclick = savePng;
$('#shotPin').onclick = pinNow;
$('#shotCancel').onclick = cancelAll;
trButton.onclick = () => {
  runTranslate();
};
$('#trClose').onclick = () => {
  closeTrCard();
};
$$('#trCard [data-tr-mode]').forEach((button) => {
  button.onclick = () => {
    trCardMode = button.dataset.trMode === 'translated' ? 'translated' : 'compare';
    renderTr();
  };
});
trCopy.onclick = () => copyTrText(trTargetText, '已复制译文');
trCopySource.onclick = () => copyTrText(trSourceText, '已复制原文');
trRetry.onclick = () => {
  runTranslate();
};

/** 等待原生层提供截图并解码完成后再显示窗口，避免出现白屏或未着色的选区。 */
async function start() {
  if (!native?.isNative()) {
    showToast('截图功能需要在 ClipNest 桌面版中使用');
    return;
  }
  try {
    const info = await native.call('shotEditState').catch(() => ({ editing: false, width: 0, height: 0 }));
    editing = Boolean(info?.editing);
    img.src = await native.call('shotSource');
    await img.decode();
    naturalW = img.naturalWidth;
    naturalH = img.naturalHeight;
    // 翻译偏好读取失败不能阻塞截图，退回默认值继续。
    const [config, mode] = editing ? [null, false] : await Promise.all([
      native.call('translateConfigGet').catch(() => null),
      native.call('shotTranslateMode').catch(() => false)
    ]);
    trAuto = Boolean(config?.autoTranslate);
    trTarget = typeof config?.target === 'string' && config.target ? config.target : 'auto';
    trCardMode = config?.defaultMode === 'translated' ? 'translated' : 'compare';
    trMode = !editing && Boolean(mode);
    if (editing) {
      // 贴图编辑：图片居中显示，四周留出工具栏空间，选区固定为整张图片。
      const maxW = Math.max(120, window.innerWidth - 96);
      const maxH = Math.max(120, window.innerHeight - 160);
      const scale = Math.min(1, maxW / Math.max(1, info.width), maxH / Math.max(1, info.height));
      const width = Math.max(40, Math.round(info.width * scale));
      const height = Math.max(40, Math.round(info.height * scale));
      view = {
        x: Math.round((window.innerWidth - width) / 2),
        y: Math.max(24, Math.round((window.innerHeight - height) / 2) - 16),
        width,
        height
      };
      img.style.left = view.x + 'px';
      img.style.top = view.y + 'px';
      img.style.width = view.width + 'px';
      img.style.height = view.height + 'px';
      annot.style.left = view.x + 'px';
      annot.style.top = view.y + 'px';
      annot.style.width = view.width + 'px';
      annot.style.height = view.height + 'px';
    } else {
      view = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
    }
    ratio = naturalW / Math.max(1, view.width);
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
    if (editing) {
      phase = 'ready';
      rect = { ...view };
      hint.classList.add('hidden');
      paint();
      placeBar();
      renderAnnotations();
      updateButtons();
    } else {
      paint();
      renderAnnotations();
      updateButtons();
    }
    await native.call('shotOverlayReady');
  } catch (error) {
    showToast(error.message);
    if (editing) native.call('shotEditCancel').catch(() => {});
    else native.call('shotCancel').catch(() => {});
  }
}

start();
