(() => {
  // 桌面固定窗口：按住拖动移动，双击或 Esc 关闭。
  const native = window.ClipNestNative;
  const id = String(window.__SHOT_ID || '');
  const img = document.getElementById('pinImg');
  const hint = document.getElementById('pinHint');
  let lastDown = -Infinity;
  let closing = false;

  function close() {
    if (closing) return;
    closing = true;
    native.call('shotClosePin', { id }).catch(() => {});
  }

  img.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || closing) return;
    event.preventDefault();
    const now = performance.now();
    // 双击的第二次按下直接关闭；第一次按下交给系统拖动，保持原生移动手感。
    if (now - lastDown < 380) {
      close();
      return;
    }
    lastDown = now;
    hint.classList.add('fade');
    native.call('shotDragPin', { id }).catch(() => {});
  });
  img.addEventListener('dblclick', (event) => {
    event.preventDefault();
    close();
  });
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
      img.src = await native.call('shotPinImage', { id });
    } catch (error) {
      hint.textContent = error.message || '截图已失效';
      setTimeout(close, 1200);
    }
  }

  start();
})();
