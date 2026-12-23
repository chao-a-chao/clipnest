// 截图窗口几何与标注变换测试：选区归一化、工具栏定位、裁剪映射、选区调整、放大镜与贴图窗口位置。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRect, toolbarPlacement, cropBox, pinPlacement, resizeRectByHandle, moveRect,
  magnifierPlacement, shapeBox, translateShape, resizeShape
} from '../desktop/shot-geom.mjs';

test('选区归一化支持任意拖动方向并限制在窗口内', () => {
  assert.deepEqual(normalizeRect(10, 20, 110, 80, 1000, 800), { x: 10, y: 20, width: 100, height: 60 });
  assert.deepEqual(normalizeRect(110, 80, 10, 20, 1000, 800), { x: 10, y: 20, width: 100, height: 60 });
  assert.deepEqual(normalizeRect(-20, -10, 50, 900, 1000, 800), { x: 0, y: 0, width: 50, height: 800 });
  assert.deepEqual(normalizeRect(50, 50, 50, 50, 1000, 800), { x: 50, y: 50, width: 0, height: 0 });
});

test('工具栏优先放在选区下方，空间不足时翻转并始终留在窗口内', () => {
  const bar = { w: 300, h: 40 };
  assert.deepEqual(toolbarPlacement({ x: 100, y: 100, width: 200, height: 100 }, 1200, 800, bar.w, bar.h),
    { x: 8, y: 208 });
  // 靠近右下角：下方放不下，翻到选区上方；右侧越界时左移。
  assert.deepEqual(toolbarPlacement({ x: 1000, y: 700, width: 150, height: 80 }, 1200, 800, bar.w, bar.h),
    { x: 850, y: 652 });
  assert.deepEqual(toolbarPlacement({ x: 1190, y: 700, width: 10, height: 80 }, 1200, 800, bar.w, bar.h),
    { x: 892, y: 652 });
  // 选区几乎占满窗口：上下都放不下，贴在选区内底部但仍留在窗口内。
  const inside = toolbarPlacement({ x: 0, y: 0, width: 1200, height: 800 }, 1200, 800, bar.w, bar.h);
  assert.ok(inside.x >= 8 && inside.x + bar.w <= 1200 - 8);
  assert.ok(inside.y >= 8 && inside.y + bar.h <= 800 - 8);
});

test('裁剪框按显示比例映射回原图像素并限制边界', () => {
  // Retina 截图：窗口 CSS 1000×800，原图 2000×1600。
  assert.deepEqual(cropBox({ x: 10.4, y: 20, width: 300, height: 150 }, 2000, 1600, 1000, 800),
    { sx: 21, sy: 40, sw: 600, sh: 300 });
  const edge = cropBox({ x: 990, y: 790, width: 50, height: 50 }, 2000, 1600, 1000, 800);
  assert.deepEqual(edge, { sx: 1980, sy: 1580, sw: 20, sh: 20 });
  const tiny = cropBox({ x: 0, y: 0, width: 0.2, height: 0.2 }, 100, 100, 1000, 1000);
  assert.ok(tiny.sw >= 1 && tiny.sh >= 1);
});

test('选区手柄调整只移动对应边，保持最小尺寸并限制在窗口内', () => {
  const base = { x: 100, y: 100, width: 200, height: 150 };
  assert.deepEqual(resizeRectByHandle(base, 'se', 400, 350, 1200, 800), { x: 100, y: 100, width: 300, height: 250 });
  assert.deepEqual(resizeRectByHandle(base, 'nw', 50, 60, 1200, 800), { x: 50, y: 60, width: 250, height: 190 });
  assert.deepEqual(resizeRectByHandle(base, 'n', 500, 20, 1200, 800), { x: 100, y: 20, width: 200, height: 230 });
  assert.deepEqual(resizeRectByHandle(base, 'e', 900, 500, 1200, 800), { x: 100, y: 100, width: 800, height: 150 });
  // 反向拖动超过另一边时保持最小尺寸。
  const flipped = resizeRectByHandle(base, 'w', 500, 100, 1200, 800, 4);
  assert.equal(flipped.x + flipped.width, 300);
  assert.equal(flipped.width, 4);
  // 拖出窗口时限制在窗口内。
  const clamped = resizeRectByHandle(base, 'se', 5000, 5000, 1200, 800);
  assert.equal(clamped.x + clamped.width, 1200);
  assert.equal(clamped.y + clamped.height, 800);
});

test('移动选区不越出窗口边界', () => {
  const base = { x: 100, y: 100, width: 200, height: 150 };
  assert.deepEqual(moveRect(base, 30, -20, 1200, 800), { x: 130, y: 80, width: 200, height: 150 });
  assert.deepEqual(moveRect(base, -500, -500, 1200, 800), { x: 0, y: 0, width: 200, height: 150 });
  assert.deepEqual(moveRect(base, 5000, 5000, 1200, 800), { x: 1000, y: 650, width: 200, height: 150 });
});

test('放大镜默认在鼠标右下，靠近边缘时翻到另一侧', () => {
  assert.deepEqual(magnifierPlacement(200, 200, 1200, 800), { x: 218, y: 218 });
  const right = magnifierPlacement(1150, 200, 1200, 800);
  assert.ok(right.x + 132 <= 1200 - 8 && right.x < 1150);
  const bottom = magnifierPlacement(200, 760, 1200, 800);
  assert.ok(bottom.y + 158 <= 800 - 8 && bottom.y < 760);
});

test('标注外接框、平移与缩放保持图形几何关系', () => {
  const rect = { type: 'rect', x: 10, y: 20, w: 100, h: 60 };
  assert.deepEqual(shapeBox(rect), { x: 10, y: 20, width: 100, height: 60 });
  assert.deepEqual(translateShape(rect, 5, -5), { type: 'rect', x: 15, y: 15, w: 100, h: 60 });
  const scaled = resizeShape(rect, shapeBox(rect), { x: 0, y: 0, width: 200, height: 120 });
  assert.deepEqual(scaled, { type: 'rect', x: 0, y: 0, w: 200, h: 120 });

  const line = { type: 'line', x1: 10, y1: 10, x2: 110, y2: 60 };
  assert.deepEqual(shapeBox(line), { x: 10, y: 10, width: 100, height: 50 });
  const movedLine = translateShape(line, 5, 5);
  assert.deepEqual(movedLine, { type: 'line', x1: 15, y1: 15, x2: 115, y2: 65 });
  const scaledLine = resizeShape(line, shapeBox(line), { x: 0, y: 0, width: 200, height: 100 });
  assert.deepEqual(scaledLine, { type: 'line', x1: 0, y1: 0, x2: 200, y2: 100 });

  const pen = { type: 'pen', width: 4, points: [{ x: 10, y: 10 }, { x: 20, y: 30 }] };
  const box = shapeBox(pen);
  assert.deepEqual(box, { x: 8, y: 8, width: 14, height: 24 });
  const movedPen = translateShape(pen, 2, 3);
  assert.deepEqual(movedPen.points, [{ x: 12, y: 13 }, { x: 22, y: 33 }]);
  const resizedPen = resizeShape(pen, box, { x: 0, y: 0, width: 28, height: 48 });
  assert.deepEqual(resizedPen.points, [{ x: 4, y: 4 }, { x: 24, y: 44 }]);

  const text = { type: 'text', x: 10, y: 10, w: 80, h: 20, size: 20, text: '你好' };
  const bigger = resizeShape(text, shapeBox(text), { x: 10, y: 10, width: 160, height: 40 });
  assert.equal(bigger.size, 40);
  assert.equal(bigger.w, 160);
  assert.equal(bigger.h, 40);
});

test('贴图窗口尺寸与位置限制在屏幕可用区域内', () => {
  assert.deepEqual(pinPlacement(100, 120, 300, 200, 1440, 900), { x: 100, y: 120, width: 300, height: 200 });
  assert.deepEqual(pinPlacement(1300, 850, 300, 200, 1440, 900), { x: 1140, y: 700, width: 300, height: 200 });
  assert.deepEqual(pinPlacement(-50, -20, 3000, 2000, 1440, 900), { x: 0, y: 0, width: 1440, height: 900 });
  const tiny = pinPlacement(10, 10, 5, 5, 1440, 900);
  assert.equal(tiny.width, 40);
  assert.equal(tiny.height, 40);
});
