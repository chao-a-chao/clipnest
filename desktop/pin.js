(() => {
  // 桌面固定窗口：按住拖动移动，滚轮缩放，右键菜单支持旋转、翻转、半透明、置顶与鼠标穿透，双击或 Esc 关闭。
  const native = window.ClipNestNative;
  const id = String(window.__SHOT_ID || '');
  const img = document.getElementById('pinImg');
  const hint = document.getElementById('pinHint');
  const DEFAULT_HINT = '拖动移动 · 滚轮缩放 · 右键更多 · 双击关闭';
  const state = { rotation: 0, flipH: false, flipV: false, opacity: 1, top: true, through: false };
  let baseSize = { width: 0, height: 0 };
  let sourceUrl = '';
  let lastDown = -Infinity;
  let closing = false;
  let drag = null;
  let zoom = 1;
  let zooming = false;
  let anchor = { x: 0.5, y: 0.5 };
  let hintTimer = null;

  /** 短暂显示提示文字（菜单动作反馈、穿透状态等），随后淡出。 */
  function flashHint(text, duration = 2600) {
    hint.textContent = text;
    hint.classList.remove('fade');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hint.classList.add('fade'), duration);
  }

  function applyView() {
    if (!img.naturalWidth) return;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const swapped = state.rotation % 180 !== 0;
    img.style.width = (swapped ? height : width) + 'px';
    img.style.height = (swapped ? width : height) + 'px';
    img.style.opacity = String(state.opacity);
    img.style.transform = `translate(-50%, -50%) rotate(${state.rotation}deg) scale(${state.flipH ? -1 : 1}, ${state.flipV ? -1 : 1})`;
  }

  function close() {
    if (closing) return;
    closing = true;
    drag = null;
    native.call('shotClosePin', { id }).catch(() => {});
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
    event.preventDefault();
    const now = performance.now();
    // 380ms 内的第二次按下视为双击，直接关闭；第一次按下开始拖动。
    if (now - lastDown < 380) {
      close();
      return;
    }
    lastDown = now;
    hint.classList.add('fade');
    beginDrag(event);
  });

  window.addEventListener('mousemove', (event) => {
    if (!drag) return;
    // 松开鼠标后若漏掉 mouseup，不再继续吸附移动。
    if (event.buttons !== undefined && (event.buttons & 1) === 0) {
      drag = null;
      return;
    }
    drag.dx = event.screenX - drag.startX;
    drag.dy = event.screenY - drag.startY;
    moveDrag(drag);
  });

  function endDrag() {
    drag = null;
  }
  window.addEventListener('mouseup', endDrag);
  window.addEventListener('blur', endDrag);
  window.addEventListener('dblclick', (event) => {
    event.preventDefault();
    close();
  });

  // 滚轮向上放大、向下缩小，以指针位置为锚点；连续事件合并为串行调用，避免并发改尺寸。
  window.addEventListener('wheel', (event) => {
    event.preventDefault();
    if (closing) return;
    const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 300 : 1;
    const delta = event.deltaY * unit;
    if (!delta) return;
    const step = Math.max(0.8, Math.min(1.25, Math.exp(-delta * 0.005)));
    zoom *= step;
    anchor = {
      x: event.clientX / Math.max(1, window.innerWidth),
      y: event.clientY / Math.max(1, window.innerHeight)
    };
    hint.classList.add('fade');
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
    state.opacity = Math.max(0.1, Math.min(1, Math.round(value * 10) / 10));
    img.style.opacity = String(state.opacity);
    flashHint(`不透明度 ${Math.round(state.opacity * 100)}%`);
  }

  async function toggleTop() {
    const next = !state.top;
    try {
      await native.call('shotPinTop', { id, top: next });
      state.top = next;
      flashHint(next ? '已恢复始终置顶' : '已取消置顶');
    } catch (error) {
      flashHint(error.message);
    }
  }

  async function toggleThrough() {
    try {
      await native.call('shotPinThrough', { id, through: true });
      state.through = true;
      flashHint('鼠标穿透已开启，可在托盘菜单「恢复鼠标穿透的截图」关闭', 3600);
    } catch (error) {
      flashHint(error.message);
    }
  }

  async function resetZoom() {
    const swapped = state.rotation % 180 !== 0;
    const baseWidth = swapped ? baseSize.height : baseSize.width;
    const current = window.innerWidth || baseWidth;
    if (!baseWidth || !current) return;
    const factor = baseWidth / current;
    if (Math.abs(factor - 1) < 1e-3) return;
    try {
      await native.call('shotResizePin', { id, factor, anchorX: 0.5, anchorY: 0.5 });
      applyView();
      flashHint('已重置缩放');
    } catch (error) {
      flashHint(error.message);
    }
  }

  function handleMenu(action) {
    if (action === 'copy') return copySource();
    if (action === 'save') return saveSource();
    if (action === 'rotate') return rotate();
    if (action === 'fliph') return flip('flipH');
    if (action === 'flipv') return flip('flipV');
    if (action === 'through') return toggleThrough();
    if (action === 'top') return toggleTop();
    if (action === 'reset') return resetZoom();
    if (action === 'close') return close();
    if (action.startsWith('opacity:')) return setOpacity(Number(action.split(':')[1]) / 100);
    return undefined;
  }

  window.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (closing) return;
    native.call('shotPinMenu', {
      id,
      opacity: Math.round(state.opacity * 100),
      top: state.top
    }).catch((error) => flashHint(error.message));
  });

  window.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (event.key === 'Escape') {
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
      setOpacity(state.opacity - 0.1);
    } else if (key === ']') {
      event.preventDefault();
      setOpacity(state.opacity + 0.1);
    }
  });
  window.addEventListener('resize', applyView);
  setTimeout(() => hint.classList.add('fade'), 2600);

  async function start() {
    if (!native?.isNative()) {
      hint.textContent = '需要在 ClipNest 桌面版中查看';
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
      }
      baseSize = { width: window.innerWidth, height: window.innerHeight };
      sourceUrl = await native.call('shotPinImage', { id });
      img.src = sourceUrl;
      await img.decode();
      applyView();
    } catch (error) {
      hint.textContent = error.message || '截图已失效';
      setTimeout(close, 1200);
    }
  }

  start();
})();
