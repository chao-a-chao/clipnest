// 截图窗口的纯几何计算：选区归一化、工具栏定位、裁剪像素映射、编辑与固定窗口布局。
// 不依赖 DOM，可在 Node 测试中直接验证。

/** 把拖动起止点归一化为窗口内矩形，并限制在窗口边界内。 */
export function normalizeRect(x0, y0, x1, y1, width, height) {
  const left = Math.max(0, Math.min(x0, x1));
  const top = Math.max(0, Math.min(y0, y1));
  const right = Math.min(width, Math.max(x0, x1));
  const bottom = Math.min(height, Math.max(y0, y1));
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** 选区下方放置工具栏；空间不足时放到选区上方，仍不够则贴在选区内底部并始终留在窗口内。 */
export function toolbarPlacement(rect, winW, winH, barW, barH, gap = 8) {
  let x = rect.x + rect.width - barW;
  let y = rect.y + rect.height + gap;
  if (y + barH > winH) y = rect.y - barH - gap;
  if (y < gap) y = rect.y + rect.height - barH - gap;
  x = Math.max(gap, Math.min(x, winW - barW - gap));
  y = Math.max(gap, Math.min(y, winH - barH - gap));
  return { x: Math.round(x), y: Math.round(y) };
}

/** 把窗口 CSS 坐标映射为原图像素裁剪框，保证不越过图像边界且至少 1 像素。 */
export function cropBox(rect, naturalW, naturalH, displayW, displayH) {
  const ratioX = naturalW / Math.max(1, displayW);
  const ratioY = naturalH / Math.max(1, displayH);
  const sx = Math.max(0, Math.min(naturalW - 1, Math.round(rect.x * ratioX)));
  const sy = Math.max(0, Math.min(naturalH - 1, Math.round(rect.y * ratioY)));
  const sw = Math.max(1, Math.min(naturalW - sx, Math.round(rect.width * ratioX)));
  const sh = Math.max(1, Math.min(naturalH - sy, Math.round(rect.height * ratioY)));
  return { sx, sy, sw, sh };
}

/** 编辑窗口顶部工具栏高度（逻辑像素），与 src-tauri/src/shot.rs 的窗口尺寸约定一致。 */
export const TOOLBAR_HEIGHT = 46;

/**
 * 计算标注编辑窗口的尺寸与位置：优先按图片原始逻辑尺寸显示，超出屏幕可用区域时等比缩小；
 * 宽度不足时保留最小工具栏宽度（容纳十种标注工具、颜色、线宽与操作按钮），高度至少容纳工具栏与一段画布。
 */
export function editorPlacement(rect, imageW, imageH, dpr, availW, availH, toolbar = TOOLBAR_HEIGHT, gap = 10) {
  const maxW = Math.max(320, availW * 0.92);
  const maxH = Math.max(240, availH * 0.92);
  const naturalW = imageW / dpr;
  const naturalH = imageH / dpr + toolbar;
  const fit = Math.min(1, maxW / naturalW, maxH / naturalH);
  const minW = Math.min(780, maxW);
  const width = Math.max(minW, Math.min(Math.round(maxW), Math.round(naturalW * fit)));
  const height = Math.max(220, Math.min(Math.round(maxH), Math.round(naturalH * fit)));
  let x = rect.x;
  let y = rect.y + rect.height + gap;
  if (y + height > availH) y = rect.y - height - gap;
  x = Math.max(0, Math.min(x, availW - width));
  y = Math.max(0, Math.min(y, availH - height));
  return { x: Math.round(x), y: Math.round(y), width, height };
}

/** 固定窗口按截图的显示尺寸创建，并限制在屏幕可用区域内。 */
export function pinPlacement(x, y, width, height, availW, availH) {
  const w = Math.max(40, Math.min(Math.round(width), availW));
  const h = Math.max(40, Math.min(Math.round(height), availH));
  return {
    x: Math.max(0, Math.min(Math.round(x), availW - w)),
    y: Math.max(0, Math.min(Math.round(y), availH - h)),
    width: w,
    height: h
  };
}
