(() => {
  // 桌面固定窗口：按住拖动移动，滚轮缩放，双击或 Esc 关闭。
  const native = window.ClipNestNative;
  const id = String(window.__SHOT_ID || '');
  const hint = document.getElementById('pinHint');
  let lastDown = -Infinity;
  let closing = false;
  let drag = null;
  let zoom = 1;
  let zooming = false;
  let anchor = { x: 0.5, y: 0.5 };

  function close() {
    if (closing) return;
    closing = true;
    drag = null;
    native.call('shotClosePin', { id }).catch(() => {});
  }

  function moveDrag(state) {
    if (!state.ready) return;
    native.call('shotMovePin', { id, x: state.originX + state.dx, y: state.originY + state.dy }).catch(() => {});
  }

  // 自行计算屏幕坐标增量并移动窗口：不依赖系统级拖动，鼠标事件始终留在页面里。
  async function beginDrag(event) {
    const state = { startX: event.screenX, startY: event.screenY, dx: 0, dy: 0, originX: 0, originY: 0, ready: false };
    drag = state;
    try {
      const bounds = await native.call('shotPinBounds', { id });
      if (drag !== state) return;
      state.originX = bounds.x;
      state.originY = bounds.y;
      state.ready = true;
      if (state.dx || state.dy) moveDrag(state);
    } catch (error) {
      if (drag === state) drag = null;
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

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  });
  window.addEventListener('contextmenu', (event) => event.preventDefault());
  setTimeout(() => hint.classList.add('fade'), 2600);

  async function start() {
    if (!native?.isNative()) {
      hint.textContent = '需要在 ClipNest 桌面版中查看';
      return;
    }
    try {
      document.getElementById('pinImg').src = await native.call('shotPinImage', { id });
    } catch (error) {
      hint.textContent = error.message || '截图已失效';
      setTimeout(close, 1200);
    }
  }

  start();
})();
