// 截图窗口几何与布局测试：选区归一化、工具栏定位、裁剪映射、编辑/固定窗口位置。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRect, toolbarPlacement, cropBox, editorPlacement, pinPlacement, TOOLBAR_HEIGHT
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

test('编辑窗口按图片尺寸创建，过宽或过高时等比缩放并避开屏幕边缘', () => {
  // 小截图：宽度至少容纳工具栏，高度为图片加工具栏（并保留最小画布高度）。
  const small = editorPlacement({ x: 100, y: 100, width: 120, height: 80 }, 300, 160, 2, 1440, 900);
  assert.equal(small.width, 780);
  assert.equal(small.height, Math.max(220, 160 / 2 + TOOLBAR_HEIGHT));
  assert.deepEqual({ x: small.x, y: small.y }, { x: 100, y: 190 });
  // 稍高的图片：高度正好是图片逻辑高度加工具栏。
  const medium = editorPlacement({ x: 100, y: 100, width: 200, height: 120 }, 800, 500, 2, 1440, 900);
  assert.equal(medium.height, 500 / 2 + TOOLBAR_HEIGHT);

  // 大截图：限制在可用区域 92% 内并保持比例。
  const large = editorPlacement({ x: 200, y: 200, width: 800, height: 500 }, 4000, 2400, 2, 1440, 900);
  assert.ok(large.width <= Math.round(1440 * 0.92));
  assert.ok(large.height <= Math.round(900 * 0.92));
  // 2000×1246（含工具栏）等比缩放到 1324.8 宽以内。
  const fit = (1440 * 0.92) / 2000;
  assert.equal(large.width, Math.round(2000 * fit));
  assert.equal(large.height, Math.round(1246 * fit));

  // 选区靠底部：窗口翻到选区上方且不越出屏幕。
  const bottom = editorPlacement({ x: 1200, y: 800, width: 200, height: 90 }, 600, 300, 1, 1440, 900);
  assert.ok(bottom.x >= 0 && bottom.x + bottom.width <= 1440);
  assert.ok(bottom.y >= 0 && bottom.y + bottom.height <= 900);
});

test('固定窗口尺寸与位置限制在屏幕可用区域内', () => {
  assert.deepEqual(pinPlacement(100, 120, 300, 200, 1440, 900), { x: 100, y: 120, width: 300, height: 200 });
  assert.deepEqual(pinPlacement(1300, 850, 300, 200, 1440, 900), { x: 1140, y: 700, width: 300, height: 200 });
  assert.deepEqual(pinPlacement(-50, -20, 3000, 2000, 1440, 900), { x: 0, y: 0, width: 1440, height: 900 });
  const tiny = pinPlacement(10, 10, 5, 5, 1440, 900);
  assert.equal(tiny.width, 40);
  assert.equal(tiny.height, 40);
});
