// 截图窗口的纯几何计算：选区归一化、工具栏定位、裁剪像素映射、选区调整、放大镜与标注图形变换。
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

/**
 * 翻译结果卡片放在选区旁：优先右侧，右侧放不下再放左侧（都放不下时选空间较大的一侧并夹回窗口内）；
 * 竖直方向与选区顶部对齐并限制在窗口内，若与工具栏重叠则挪到工具栏上方或下方。
 */
export function cardPlacement(rect, winW, winH, cardW, cardH, bar, gap = 8, margin = 8) {
  const clamp = (value, lo, hi) => Math.max(lo, Math.min(value, hi));
  const maxX = Math.max(margin, winW - cardW - margin);
  const maxY = Math.max(margin, winH - cardH - margin);
  const rightX = rect.x + rect.width + gap;
  const leftX = rect.x - gap - cardW;
  let x;
  if (rightX + cardW <= winW - margin) x = rightX;
  else if (leftX >= margin) x = leftX;
  else x = (winW - margin - rightX) >= (leftX - margin) ? rightX : leftX;
  x = clamp(x, margin, maxX);
  let y = clamp(rect.y, margin, maxY);
  if (bar) {
    const hitsBar = (top) => x < bar.x + bar.width && x + cardW > bar.x && top < bar.y + bar.height && top + cardH > bar.y;
    if (hitsBar(y)) {
      const below = bar.y + bar.height + gap;
      const above = bar.y - cardH - gap;
      if (below <= maxY) y = below;
      else if (above >= margin) y = above;
      else y = bar.y + bar.height / 2 < winH / 2 ? clamp(below, margin, maxY) : clamp(above, margin, maxY);
    }
  }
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

/** 把窗口坐标下的选区映射为原图像素裁剪框；view 是图片在窗口中的显示区域（整屏选区时即整个窗口）。 */
export function cropView(rect, view, naturalW, naturalH) {
  const ratioX = naturalW / Math.max(1, view.width);
  const ratioY = naturalH / Math.max(1, view.height);
  const left = Math.max(0, rect.x - view.x);
  const top = Math.max(0, rect.y - view.y);
  const right = Math.min(view.width, rect.x + rect.width - view.x);
  const bottom = Math.min(view.height, rect.y + rect.height - view.y);
  const sx = Math.max(0, Math.min(naturalW - 1, Math.round(left * ratioX)));
  const sy = Math.max(0, Math.min(naturalH - 1, Math.round(top * ratioY)));
  const sw = Math.max(1, Math.min(naturalW - sx, Math.round(Math.max(0, right - left) * ratioX)));
  const sh = Math.max(1, Math.min(naturalH - sy, Math.round(Math.max(0, bottom - top) * ratioY)));
  return { sx, sy, sw, sh };
}

/** 绕 center 旋转点（屏幕坐标，角度为弧度）。 */
export function rotatePoint(point, center, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = point.x - center.x;
  const dy = point.y - center.y;
  return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos };
}

/** 按住 Shift 绘制时的约束：矩形/椭圆变为正方形，直线/箭头吸附到 45° 方向。 */
export function constrainShape(origin, point, type, shift) {
  if (!shift) return { x: point.x, y: point.y };
  const dx = point.x - origin.x;
  const dy = point.y - origin.y;
  if (type === 'rect' || type === 'ellipse') {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: origin.x + (dx < 0 ? -side : side), y: origin.y + (dy < 0 ? -side : side) };
  }
  if (type === 'line' || type === 'arrow') {
    const length = Math.hypot(dx, dy);
    if (!length) return { x: point.x, y: point.y };
    const step = Math.PI / 4;
    const angle = Math.round(Math.atan2(dy, dx) / step) * step;
    return { x: origin.x + Math.cos(angle) * length, y: origin.y + Math.sin(angle) * length };
  }
  return { x: point.x, y: point.y };
}

/** 拖动直线/箭头的单个端点，返回新对象。 */
export function moveLineEndpoint(shape, which, x, y) {
  const next = JSON.parse(JSON.stringify(shape));
  if (which === 'p1') {
    next.x1 = x;
    next.y1 = y;
  } else {
    next.x2 = x;
    next.y2 = y;
  }
  return next;
}

/** 以 center 为基准缩放文字：返回新的位置与尺寸（字号由调用方计算后传入）。 */
export function placeTextBox(center, width, height) {
  return { x: center.x - width / 2, y: center.y - height / 2, w: width, h: height };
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

/** 拖动选区手柄调整矩形：按手柄方向移动对应边，保持最小尺寸并限制在窗口内。 */
export function resizeRectByHandle(rect, handle, x, y, winW, winH, min = 4) {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  const px = Math.max(0, Math.min(winW, x));
  const py = Math.max(0, Math.min(winH, y));
  if (handle.includes('w')) left = Math.min(px, right - min);
  if (handle.includes('e')) right = Math.max(px, left + min);
  if (handle.includes('n')) top = Math.min(py, bottom - min);
  if (handle.includes('s')) bottom = Math.max(py, top + min);
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(winW, right);
  bottom = Math.min(winH, bottom);
  if (right - left < min) {
    if (handle.includes('w')) left = right - min;
    else right = left + min;
  }
  if (bottom - top < min) {
    if (handle.includes('n')) top = bottom - min;
    else bottom = top + min;
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** 平移选区但不超过窗口边界。 */
export function moveRect(rect, dx, dy, winW, winH) {
  const x = Math.max(0, Math.min(Math.max(0, winW - rect.width), rect.x + dx));
  const y = Math.max(0, Math.min(Math.max(0, winH - rect.height), rect.y + dy));
  return { x, y, width: rect.width, height: rect.height };
}

/** 放大镜相对鼠标的位置：默认在右下，靠近窗口边缘时翻到另一侧并留在窗口内。 */
export function magnifierPlacement(cx, cy, winW, winH, width = 132, height = 158, offset = 18, margin = 8) {
  let x = cx + offset;
  let y = cy + offset;
  if (x + width > winW - margin) x = cx - width - offset;
  if (y + height > winH - margin) y = cy - height - offset;
  x = Math.max(margin, Math.min(x, winW - width - margin));
  y = Math.max(margin, Math.min(y, winH - height - margin));
  return { x: Math.round(x), y: Math.round(y) };
}

/** 图形在窗口逻辑坐标下的外接矩形，用于选择框、拖拽与缩放。 */
export function shapeBox(shape) {
  if (shape.type === 'line' || shape.type === 'arrow') {
    return {
      x: Math.min(shape.x1, shape.x2),
      y: Math.min(shape.y1, shape.y2),
      width: Math.abs(shape.x2 - shape.x1),
      height: Math.abs(shape.y2 - shape.y1)
    };
  }
  if (shape.points) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const point of shape.points) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
    if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
    const width = shape.width || 4;
    const pad = shape.type === 'mosaic' || shape.type === 'blur'
      ? width / 2
      : shape.type === 'marker' ? width * 1.3 : width / 2;
    return { x: minX - pad, y: minY - pad, width: maxX - minX + pad * 2, height: maxY - minY + pad * 2 };
  }
  return { x: shape.x, y: shape.y, width: shape.w || 0, height: shape.h || 0 };
}

/** 平移图形，返回新对象（选择工具拖动标注）。 */
export function translateShape(shape, dx, dy) {
  const next = JSON.parse(JSON.stringify(shape));
  if (next.type === 'line' || next.type === 'arrow') {
    next.x1 += dx;
    next.y1 += dy;
    next.x2 += dx;
    next.y2 += dy;
  } else if (next.points) {
    for (const point of next.points) {
      point.x += dx;
      point.y += dy;
    }
  } else {
    next.x += dx;
    next.y += dy;
  }
  return next;
}

/** 把图形从原外接框缩放到新外接框，返回新对象（选择工具拖动手柄）。 */
export function resizeShape(shape, from, to) {
  const next = JSON.parse(JSON.stringify(shape));
  const mapX = (x) => (from.width ? to.x + ((x - from.x) / from.width) * to.width : to.x);
  const mapY = (y) => (from.height ? to.y + ((y - from.y) / from.height) * to.height : to.y);
  if (next.type === 'line' || next.type === 'arrow') {
    next.x1 = mapX(next.x1);
    next.y1 = mapY(next.y1);
    next.x2 = mapX(next.x2);
    next.y2 = mapY(next.y2);
  } else if (next.points) {
    for (const point of next.points) {
      point.x = mapX(point.x);
      point.y = mapY(point.y);
    }
  } else {
    next.x = mapX(next.x);
    next.y = mapY(next.y);
    next.w = Math.max(1, to.width);
    next.h = Math.max(1, to.height);
    if (next.type === 'text') {
      next.size = Math.max(8, next.size * (from.height ? to.height / from.height : 1));
    }
  }
  return next;
}
