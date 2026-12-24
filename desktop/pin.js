(() => {
  // 桌面贴图（Snipaste 式）：带阴影的透明置顶窗口，悬停显示工具条，滚轮缩放（显示百分比），
  // Ctrl+滚轮调不透明度，右键原生菜单，支持旋转、翻转、置顶与鼠标穿透，双击或 Esc 关闭。
  const native = window.ClipNestNative;
  const id = String(window.__SHOT_ID || '');
  const img = document.getElementById('pinImg');
  const bar = document.getElementById('pinBar');
  const hint = document.getElementById('pinHint');
  const opacityPop = document.getElementById('opacityPop');
  const opacityRange = document.getElementById('opacityRange');
  const opacityValue = document.getElementById('opacityValue');
  const topBtn = document.getElementById('pinTopBtn');
  const PAD = 14;
  // 固定后默认隐藏工具条：悬停不自动弹出，右键图片唤醒；唤醒后再恢复悬停显示。
  const state = { rotation: 0, flipH: false, flipV: false, opacity: 1, top: true, through: false, collapsed: true };
  let baseSize = { width: 0, height: 0 };
  let sourceUrl = '';
  let lastDown = -Infinity;
  let closing = false;
  let drag = null;
  let zoom = 1;
  let zoomScale = 1;
  let zooming = false;
  let anchor = { x: 0.5, y: 0.5 };
  let hintTimer = null;
  let barTimer = null;

  function area() {
    return {
      width: Math.max(1, window.innerWidth - PAD * 2),
      height: Math.max(1, window.innerHeight - PAD * 2)
    };
  }

  function baseArea() {
    const swapped = state.rotation % 180 !== 0;
    const width = Math.max(1, (swapped ? baseSize.height : baseSize.width) - PAD * 2);
    const height = Math.max(1, (swapped ? baseSize.width : baseSize.height) - PAD * 2);
    return { width, height };
  }

  /** 短暂显示顶部提示（缩放百分比、不透明度、操作反馈），随后淡出。 */
  function flashHint(text, duration = 2200) {
    hint.textContent = text;
    hint.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hint.classList.remove('show'), duration);
  }

  function applyView() {
    if (!img.naturalWidth) return;
    const box = area();
    const swapped = state.rotation % 180 !== 0;
    img.style.width = (swapped ? box.height : box.width) + 'px';
    img.style.height = (swapped ? box.width : box.height) + 'px';
    img.style.opacity = String(state.opacity);
    img.style.transform = `translate(-50%, -50%) rotate(${state.rotation}deg) scale(${state.flipH ? -1 : 1}, ${state.flipV ? -1 : 1})`;
    topBtn.setAttribute('aria-pressed', String(state.top));
  }

  function showBar() {
    if (state.through || closing || state.collapsed) return;
    bar.classList.remove('hidden');
    clearTimeout(barTimer);
  }

  /** 收起工具条：不再随悬停出现，右键图片可再次显示。 */
  function collapseBar() {
    state.collapsed = true;
    clearTimeout(barTimer);
    bar.classList.add('hidden');
    opacityPop.classList.add('hidden');
    flashHint('工具条已收起，右键图片可再次显示');
  }

  /** 右键唤醒收起的工具条。 */
  function wakeBar() {
    state.collapsed = false;
    bar.classList.remove('hidden');
    clearTimeout(barTimer);
  }

  function hideBarSoon() {
    clearTimeout(barTimer);
    barTimer = setTimeout(() => {
      bar.classList.add('hidden');
      opacityPop.classList.add('hidden');
    }, 650);
  }

  function syncOpacity() {
    const percent = Math.round(state.opacity * 100);
    opacityRange.value = String(percent);
    opacityValue.textContent = percent + '%';
  }

  // 关闭失败（例如原生层短暂无响应）时恢复可关闭状态并提示，避免窗口永远关不掉。
  async function close() {
    if (closing) return;
    closing = true;
    drag = null;
    try {
      await native.call('shotClosePin', { id });
    } catch (error) {
      closing = false;
      flashHint(error.message || '关闭失败，请再试一次');
    }
  }

  function moveDrag(current) {
    if (!current.ready) return;
    native.call('shotMovePin', { id, x: current.originX + current.dx, y: current.originY + current.dy }).catch(() => {});
  }

  // 自行计算屏幕坐标增量并移动窗口：不依赖系统级拖动，鼠标事件始终留在页面里。
  async function beginDrag(event) {
    const current = { startX: event.screenX, startY: event.screenY, dx: 0, dy: 0, originX: 0, originY: 0, ready: false };
    drag = current;
    try {
      const bounds = await native.call('shotPinBounds', { id });
      if (drag !== current) return;
      current.originX = bounds.x;
      current.originY = bounds.y;
      current.ready = true;
      if (current.dx || current.dy) moveDrag(current);
    } catch (error) {
      if (drag === current) drag = null;
    }
  }

  window.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || closing) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('#pinBar') || target?.closest('#opacityPop')) return;
    event.preventDefault();
    opacityPop.classList.add('hidden');
    const now = performance.now();
    // 系统双击（detail >= 2）或 380ms 内的第二次按下都直接关闭；第一次按下开始拖动。
    if (event.detail >= 2 || now - lastDown < 380) {
      lastDown = -Infinity;
      close();
      return;
    }
    lastDown = now;
    beginDrag(event);
  });

  window.addEventListener('mousemove', (event) => {
    if (closing) return;
    showBar();
    if (!drag) return;
    // 松开鼠标后若漏掉 mouseup，不再继续吸附移动。
    if (event.buttons !== undefined && (event.buttons & 1) === 0) {
      drag = null;
      return;
    }
    drag.dx = event.screenX - drag.startX;
    drag.dy = event.screenY - drag.startY;
    // 真正拖动过就不再算作双击的第一下，避免拖完立刻再点一下被误判为双击关闭。
    if (Math.abs(drag.dx) > 3 || Math.abs(drag.dy) > 3) lastDown = -Infinity;
    moveDrag(drag);
  });

  function endDrag() {
    drag = null;
  }
  window.addEventListener('mouseup', endDrag);
  window.addEventListener('blur', endDrag);
  window.addEventListener('mouseleave', hideBarSoon);
  window.addEventListener('mouseenter', showBar);
  window.addEventListener('dblclick', (event) => {
    event.preventDefault();
    close();
  });

  /** 进入贴图二次编辑：原生层隐藏本窗口并打开选区标注界面，完成后写回并重新显示。 */
  async function editPin() {
    if (closing) return;
    try {
      await native.call('shotEditPin', { id });
      bar.classList.add('hidden');
      opacityPop.classList.add('hidden');
    } catch (error) {
      flashHint(error.message);
    }
  }

  /** 编辑完成或取消后重新读取贴图文件，刷新画面。 */
  async function reload() {
    try {
      const url = await native.call('shotPinImage', { id });
      sourceUrl = url;
      img.src = url;
      await img.decode();
      // 编辑写回不改变贴图尺寸与当前缩放，保留原始 baseSize 供「实际大小」复位。
      applyView();
      flashHint('贴图已更新');
    } catch (error) {
      flashHint(error.message || '截图已失效');
    }
  }

  // 滚轮缩放（以指针位置为锚点并显示百分比）；Ctrl / ⌘ + 滚轮调整不透明度。
  window.addEventListener('wheel', (event) => {
    event.preventDefault();
    if (closing) return;
    const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 300 : 1;
    const delta = event.deltaY * unit;
    if (!delta) return;
    if (event.ctrlKey || event.metaKey) {
      setOpacity(state.opacity + (delta < 0 ? 0.05 : -0.05));
      return;
    }
    const step = Math.max(0.8, Math.min(1.25, Math.exp(-delta * 0.005)));
    zoom *= step;
    zoomScale = Math.max(0.1, Math.min(10, zoomScale * step));
    const box = area();
    anchor = {
      x: Math.max(0, Math.min(1, (event.clientX - PAD) / box.width)),
      y: Math.max(0, Math.min(1, (event.clientY - PAD) / box.height))
    };
    flashHint(Math.round(zoomScale * 100) + '%', 1200);
    if (!zooming) flushZoom();
  }, { passive: false });

  async function flushZoom() {
    zooming = true;
    try {
      while (Math.abs(zoom - 1) > 1e-4) {
        const factor = zoom;
        zoom = 1;
        await native.call('shotResizePin', { id, factor, anchorX: anchor.x, anchorY: anchor.y });
      }
    } catch (error) {
      zoom = 1;
    } finally {
      zooming = false;
    }
  }

  function defaultName() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `截图-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
  }

  async function copySource() {
    if (!sourceUrl) return;
    try {
      await native.call('shotCopy', { dataUrl: sourceUrl });
      flashHint('已复制到剪贴板');
    } catch (error) {
      flashHint(error.message);
    }
  }

  async function saveSource() {
    if (!sourceUrl) return;
    try {
      const path = await native.call('shotSave', { dataUrl: sourceUrl, name: defaultName() });
      if (path) flashHint('已保存到 ' + path);
    } catch (error) {
      flashHint(error.message);
    }
  }

  async function rotate() {
    try {
      await native.call('shotSwapPin', { id });
      state.rotation = (state.rotation + 90) % 360;
      applyView();
      flashHint('已旋转 90°');
    } catch (error) {
      flashHint(error.message);
    }
  }

  function flip(axis) {
    state[axis] = !state[axis];
    applyView();
    flashHint(axis === 'flipH' ? '已水平翻转' : '已垂直翻转');
  }

  function setOpacity(value) {
    if (!Number.isFinite(value)) return;
    state.opacity = Math.max(0.1, Math.min(1, Math.round(value * 20) / 20));
    img.style.opacity = String(state.opacity);
    syncOpacity();
    flashHint(`不透明度 ${Math.round(state.opacity * 100)}%`);
  }

  async function toggleTop() {
    const next = !state.top;
    try {
      await native.call('shotPinTop', { id, top: next });
      state.top = next;
      applyView();
      flashHint(next ? '已恢复始终置顶' : '已取消置顶');
    } catch (error) {
      flashHint(error.message);
    }
  }

  async function toggleThrough() {
    try {
      await native.call('shotPinThrough', { id, through: true });
      state.through = true;
      bar.classList.add('hidden');
      opacityPop.classList.add('hidden');
      flashHint('鼠标穿透已开启，可在托盘右键菜单「恢复鼠标穿透的截图」或「关闭全部贴图」处理', 4200);
    } catch (error) {
      flashHint(error.message);
    }
  }

  async function resetZoom() {
    const box = area();
    const swapped = state.rotation % 180 !== 0;
    const current = swapped ? box.height : box.width;
    const base = baseArea();
    const baseWidth = swapped ? base.height : base.width;
    if (!baseWidth || !current) return;
    const factor = baseWidth / current;
    zoomScale = 1;
    if (Math.abs(factor - 1) < 1e-3) {
      flashHint('已是实际大小');
      return;
    }
    try {
      await native.call('shotResizePin', { id, factor, anchorX: 0.5, anchorY: 0.5 });
      applyView();
      flashHint('已重置缩放');
    } catch (error) {
      flashHint(error.message);
    }
  }

  function toggleOpacityPop() {
    const show = opacityPop.classList.contains('hidden');
    opacityPop.classList.toggle('hidden', !show);
    if (show) syncOpacity();
  }

  function handleMenu(action) {
    if (action === 'copy') return copySource();
    if (action === 'save') return saveSource();
    if (action === 'edit') return editPin();
    if (action === 'rotate') return rotate();
    if (action === 'fliph') return flip('flipH');
    if (action === 'flipv') return flip('flipV');
    if (action === 'through') return toggleThrough();
    if (action === 'top') return toggleTop();
    if (action === 'reset') return resetZoom();
    if (action === 'close') return close();
    if (action === 'collapse') return collapseBar();
    if (action === 'opacity') {
      showBar();
      toggleOpacityPop();
      return undefined;
    }
    if (action.startsWith('opacity:')) return setOpacity(Number(action.split(':')[1]) / 100);
    return undefined;
  }

  bar.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!button) return;
    event.stopPropagation();
    handleMenu(button.dataset.action);
  });
  opacityRange.addEventListener('input', () => setOpacity(Number(opacityRange.value) / 100));
  opacityPop.addEventListener('click', (event) => event.stopPropagation());

  window.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (closing) return;
    if (state.collapsed) {
      wakeBar();
      flashHint('工具条已显示，再次右键打开菜单');
      return;
    }
    opacityPop.classList.add('hidden');
    native.call('shotPinMenu', {
      id,
      opacity: Math.round(state.opacity * 100),
      top: state.top
    }).catch((error) => flashHint(error.message));
  });

  window.addEventListener('keydown', (event) => {
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'c') {
      event.preventDefault();
      copySource();
      return;
    }
    if (mod && key === 's') {
      event.preventDefault();
      saveSource();
      return;
    }
    if (mod && key === '0') {
      event.preventDefault();
      resetZoom();
      return;
    }
    if (mod || event.altKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (key === 'e') {
      event.preventDefault();
      editPin();
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      close();
    } else if (key === 'r') {
      event.preventDefault();
      rotate();
    } else if (key === 'h') {
      event.preventDefault();
      flip('flipH');
    } else if (key === 'v') {
      event.preventDefault();
      flip('flipV');
    } else if (key === '[') {
      event.preventDefault();
      setOpacity(state.opacity - 0.05);
    } else if (key === ']') {
      event.preventDefault();
      setOpacity(state.opacity + 0.05);
    }
  });
  window.addEventListener('resize', applyView);

  async function start() {
    if (!native?.isNative()) {
      flashHint('需要在 ClipNest 桌面版中查看');
      return;
    }
    try {
      const listen = window.__TAURI__?.event?.listen;
      if (listen) {
        listen('pin-menu', (event) => handleMenu(String(event.payload || '')));
        listen('pin-restore', () => {
          state.through = false;
          flashHint('已恢复鼠标操作');
        });
        listen('pin-reload', () => reload());
      }
      baseSize = { width: window.innerWidth, height: window.innerHeight };
      sourceUrl = await native.call('shotPinImage', { id });
      img.src = sourceUrl;
      await img.decode();
      applyView();
      syncOpacity();
      flashHint('已固定到桌面 · 右键显示工具条', 2600);
    } catch (error) {
      flashHint(error.message || '截图已失效');
      setTimeout(close, 1200);
    }
  }

  start();
})();
