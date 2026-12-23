#!/usr/bin/env node
// 在一次性浏览器配置中验证截图选区、标注编辑与桌面固定页面的交互。
// 测试桥只存在于临时副本，不访问真实屏幕、剪贴板或文件系统。
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../build/desktop', import.meta.url));
const browser = process.env.CHROMIUM || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].find((file) => existsSync(file));
assert.ok(browser, '找不到用于界面测试的浏览器，请指定 CHROMIUM');

/** 在临时页面注入虚构的原生命令，返回固定尺寸的测试 PNG。 */
function bridge() {
  const fixture = window.fixture = {
    calls: [], listeners: {}, ready: false, editor: null, pin: null, copy: null, save: null,
    closePin: null, movePin: null, resizePin: null, resizeCount: 0, swapPin: null, topPin: null,
    throughPin: null, menuPin: null, close: null, cancelled: 0
  };
  function makePng(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f4f6fb';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#dbe6ff';
    ctx.fillRect(width * 0.08, height * 0.1, width * 0.84, height * 0.32);
    ctx.fillStyle = '#2f7bff';
    ctx.fillRect(width * 0.08, height * 0.52, width * 0.4, height * 0.34);
    ctx.fillStyle = '#34c759';
    ctx.fillRect(width * 0.54, height * 0.52, width * 0.38, height * 0.34);
    ctx.fillStyle = '#111827';
    ctx.font = '600 28px sans-serif';
    ctx.fillText('ClipNest 截图测试', width * 0.12, height * 0.3);
    return canvas.toDataURL('image/png');
  }
  window.__TAURI__ = {
    event: { listen: async (name, callback) => { fixture.listeners[name] = callback; } },
    core: {
      invoke: async (cmd, args) => {
        fixture.calls.push(cmd);
        switch (cmd) {
          // 选区窗口的截图与窗口同尺寸，等价于真实环境里整屏截图按显示比例铺满窗口。
          case 'shot_source': return makePng(window.innerWidth, window.innerHeight);
          case 'shot_overlay_ready': fixture.ready = true; return;
          case 'shot_open_editor': fixture.editor = args; return;
          case 'shot_pin': fixture.pin = args; return '1';
          case 'shot_copy': fixture.copy = args; return;
          case 'shot_cancel': fixture.cancelled += 1; return;
          case 'shot_close': fixture.close = args; return;
          case 'shot_editor_image': return makePng(600, 400);
          case 'shot_save': fixture.save = args; return '/tmp/ClipNest-截图.png';
          case 'shot_pin_image': return makePng(300, 200);
          case 'shot_close_pin': fixture.closePin = args; return;
          case 'shot_pin_bounds': return { x: 100, y: 120, width: 300, height: 200 };
          case 'shot_move_pin': fixture.movePin = args; return;
          case 'shot_resize_pin': fixture.resizePin = args; fixture.resizeCount += 1; return;
          case 'shot_swap_pin': fixture.swapPin = args; return;
          case 'shot_pin_top': fixture.topPin = args; return;
          case 'shot_pin_through': fixture.throughPin = args; return;
          case 'shot_pin_menu': fixture.menuPin = args; return;
          default: throw Error('意外调用 ' + cmd);
        }
      }
    }
  };
}

/** 三个截图页面的交互检查，结果写入 body[data-test]。 */
async function exercise() {
  const f = window.fixture;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const check = (condition, reason) => { if (!condition) throw Error(reason); };
  const $ = (selector) => document.querySelector(selector);
  const mouse = (target, type, x, y, extra = {}) => target.dispatchEvent(new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...extra
  }));
  const key = (target, name, extra = {}) => target.dispatchEvent(new KeyboardEvent('keydown', {
    key: name, bubbles: true, cancelable: true, ...extra
  }));
  // 虚拟时间会把 setTimeout 立刻快进，导致等待真实图片解码时提前超时；
  // 用 MessageChannel 让出任务（不推进虚拟时钟），在真实时间里轮询直到条件成立。
  const yieldTask = () => new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(0);
  });
  async function waitFor(condition, reason, spins = 200000) {
    for (let i = 0; i < spins; i += 1) {
      if (condition()) return;
      await yieldTask();
    }
    throw Error(reason);
  }
  const pngSize = (url) => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => reject(Error('PNG 无法解码'));
    image.src = url;
  });
  const scenario = window.__SHOT_TEST || { page: 'capture', action: 'edit' };

  try {
    await sleep(120);
    if (scenario.page === 'capture') {
      await waitFor(() => f.ready, '选区截图未加载');
      const body = document.body;
      mouse(body, 'mousedown', 100, 120, { detail: 1 });
      mouse(body, 'mousemove', 250, 220);
      mouse(body, 'mouseup', 400, 320);
      await sleep(30);
      const sel = $('#sel');
      check(!sel.classList.contains('hidden'), '拖动后未显示选区');
      check(sel.offsetWidth === 300 && sel.offsetHeight === 200, '选区尺寸错误 ' + sel.offsetWidth + 'x' + sel.offsetHeight);
      check($('#selSize').textContent === '300 × 200', '选区尺寸标签错误 ' + $('#selSize').textContent);
      check($('#shade').classList.contains('hidden'), '选区出现后遮罩未隐藏');
      const bar = $('#bar');
      check(!bar.classList.contains('hidden') && bar.offsetWidth > 0, '选区后未显示操作栏');
      const barRect = bar.getBoundingClientRect();
      check(barRect.left >= 0 && barRect.top >= 0 && barRect.right <= window.innerWidth && barRect.bottom <= window.innerHeight,
        '操作栏超出窗口');

      if (scenario.action === 'edit') {
        // 单击选区内部不重置，双击进入编辑。
        mouse(body, 'mousedown', 200, 200, { detail: 1 });
        mouse(body, 'mouseup', 200, 200);
        check(!sel.classList.contains('hidden') && !f.editor, '单击选区误重置或误编辑');
        mouse(body, 'mousedown', 200, 200, { detail: 2 });
        await sleep(40);
        check(f.editor && f.editor.dataUrl.startsWith('data:image/png;base64,'), '双击未触发编辑');
        const edited = await pngSize(f.editor.dataUrl);
        check(edited.width === 300 && edited.height === 200, '双击未按选区裁剪 ' + edited.width + 'x' + edited.height);
        check(f.editor.width >= 620 && f.editor.height >= 220, '编辑窗口尺寸异常');
        check(Number.isFinite(f.editor.x) && Number.isFinite(f.editor.y), '编辑窗口缺少位置');
      } else if (scenario.action === 'pin') {
        $('#shotPin').click();
        await sleep(40);
        check(f.pin && f.pin.width === 300 && f.pin.height === 200, '固定未传入选区尺寸');
        check(f.pin.x === Math.round(window.screenX + 100) && f.pin.y === Math.round(window.screenY + 120), '固定位置错误');
        const pinned = await pngSize(f.pin.dataUrl);
        check(pinned.width === 300 && pinned.height === 200, '固定图片尺寸错误 ' + pinned.width + 'x' + pinned.height);
      } else if (scenario.action === 'copy') {
        $('#shotCopy').click();
        await sleep(40);
        check(f.copy?.dataUrl.startsWith('data:image/png;base64,'), '复制未发送图片');
        const copied = await pngSize(f.copy.dataUrl);
        check(copied.width === 300 && copied.height === 200, '复制图片尺寸错误');
        check($('#toast').textContent.includes('已复制'), '复制后未提示');
        await sleep(500);
        check(f.cancelled >= 1, '复制后未关闭选区');
      } else if (scenario.action === 'cancel') {
        $('#shotReset').click();
        check(sel.classList.contains('hidden') && bar.classList.contains('hidden') && !$('#shade').classList.contains('hidden'), '重选未恢复初始状态');
        mouse(body, 'mousedown', 200, 200);
        mouse(body, 'mouseup', 201, 201);
        check(sel.classList.contains('hidden'), '过小的选区未被忽略');
        key(window, 'Escape');
        await sleep(20);
        check(f.cancelled >= 1, 'Esc 未取消截图');
      }
    } else if (scenario.page === 'editor') {
      const canvas = $('#canvas');
      await waitFor(() => canvas.width === 600 && canvas.height === 400, '编辑图片未加载');
      check(canvas.getBoundingClientRect().width > 0, '画布不可见');
      const before = canvas.toDataURL('image/png');
      const rect = () => canvas.getBoundingClientRect();
      const at = (x, y) => {
        const r = rect();
        return { x: r.left + x * r.width / canvas.width, y: r.top + y * r.height / canvas.height };
      };
      const drag = async (x0, y0, x1, y1) => {
        const a = at(x0, y0), b = at(x1, y1);
        mouse(canvas, 'mousedown', a.x, a.y);
        mouse(window, 'mousemove', (a.x + b.x) / 2, (a.y + b.y) / 2);
        mouse(window, 'mousemove', b.x, b.y);
        mouse(window, 'mouseup', b.x, b.y);
        await sleep(15);
      };

      check($('#editorUndo').disabled && $('#editorRedo').disabled, '初始撤销状态错误');
      await drag(40, 40, 160, 120);
      check(!$('#editorUndo').disabled, '矩形绘制后无法撤销');
      check(canvas.toDataURL('image/png') !== before, '矩形未绘制到画布');

      $('#editorTools [data-tool="ellipse"]').click();
      check($('#editorTools [data-tool="ellipse"]').getAttribute('aria-pressed') === 'true' && canvas.dataset.tool === 'ellipse', '工具切换失败');
      await drag(200, 50, 320, 130);

      $('#editorTools [data-tool="arrow"]').click();
      await drag(40, 160, 180, 240);

      $('#editorTools [data-tool="pen"]').click();
      const p0 = at(240, 170), p1 = at(270, 200), p2 = at(310, 190);
      mouse(canvas, 'mousedown', p0.x, p0.y);
      mouse(window, 'mousemove', p1.x, p1.y);
      mouse(window, 'mousemove', p2.x, p2.y);
      mouse(window, 'mouseup', p2.x, p2.y);

      $('#editorTools [data-tool="line"]').click();
      await drag(340, 60, 460, 120);
      const beforeMarker = canvas.toDataURL('image/png');
      $('#editorTools [data-tool="marker"]').click();
      const m0 = at(350, 150), m1 = at(420, 160), m2 = at(470, 150);
      mouse(canvas, 'mousedown', m0.x, m0.y);
      mouse(window, 'mousemove', m1.x, m1.y);
      mouse(window, 'mousemove', m2.x, m2.y);
      mouse(window, 'mouseup', m2.x, m2.y);
      await sleep(15);
      check(canvas.toDataURL('image/png') !== beforeMarker, '马克笔未绘制');
      $('#editorTools [data-tool="blur"]').click();
      await drag(360, 250, 500, 320);

      $('#editorTools [data-tool="mosaic"]').click();
      await drag(400, 220, 540, 330);

      $('#editorColors [data-color="#2f7bff"]').click();
      $('#editorWidths [data-width="7"]').click();
      $('#editorTools [data-tool="text"]').click();
      const tp = at(60, 300);
      mouse(canvas, 'mousedown', tp.x, tp.y);
      await sleep(30);
      const input = $('#textInput');
      check(!input.classList.contains('hidden') && input.style.color === 'rgb(47, 123, 255)', '文字输入框未打开或颜色未应用');
      input.value = '问题在这里';
      key(input, 'Enter');
      await sleep(20);
      check(input.classList.contains('hidden'), '文字确认后输入框未隐藏');

      // 撤销与重做
      const withText = canvas.toDataURL('image/png');
      $('#editorUndo').click();
      check(canvas.toDataURL('image/png') !== withText && !$('#editorRedo').disabled, '撤销未生效');
      $('#editorRedo').click();
      check(canvas.toDataURL('image/png') === withText && $('#editorRedo').disabled, '重做未恢复');

      // 空拖拽不产生图形
      $('#editorTools [data-tool="rect"]').click();
      const emptyBefore = canvas.toDataURL('image/png');
      await drag(500, 60, 501, 61);
      check(canvas.toDataURL('image/png') === emptyBefore, '过小的拖动产生了图形');

      // 橡皮擦擦除标注，并可撤销与重做
      $('#editorTools [data-tool="eraser"]').click();
      const withShapes = canvas.toDataURL('image/png');
      const e0 = at(100, 10), e1 = at(100, 160);
      mouse(canvas, 'mousedown', e0.x, e0.y);
      mouse(window, 'mousemove', e1.x, e1.y);
      mouse(window, 'mouseup', e1.x, e1.y);
      await sleep(15);
      const erased = canvas.toDataURL('image/png');
      check(erased !== withShapes && !$('#editorUndo').disabled, '橡皮擦未擦除标注');
      $('#editorUndo').click();
      check(canvas.toDataURL('image/png') === withShapes, '撤销未恢复被擦除的标注');
      $('#editorRedo').click();
      check(canvas.toDataURL('image/png') === erased, '重做未再次擦除');
      $('#editorUndo').click();
      check(canvas.toDataURL('image/png') === withShapes, '再次撤销未恢复');

      $('#editorCopy').click();
      await sleep(40);
      check(f.copy?.dataUrl.startsWith('data:image/png;base64,') && !$('#editorCopy').disabled, '复制未发送图片');
      $('#editorSave').click();
      await sleep(40);
      check(/^截图-\d{8}-\d{6}\.png$/.test(f.save?.name || ''), '保存默认文件名错误 ' + f.save?.name);
      check(f.save.dataUrl.startsWith('data:image/png;base64,'), '保存内容不是 PNG');
      check($('#toast').textContent.includes('已保存到'), '保存后未提示路径');
      $('#editorPin').click();
      await sleep(40);
      check(f.pin?.fromEditor === true && f.pin.width > 0 && f.pin.height > 0, '固定未传入尺寸');
      check(f.pin.dataUrl.startsWith('data:image/png;base64,'), '固定内容不是 PNG');
      $('#editorClose').click();
      await sleep(20);
      check(f.close?.label === 'editor', '关闭未通知原生层');
    } else if (scenario.page === 'pin') {
      const img = $('#pinImg');
      await waitFor(() => img.src.startsWith('data:image/png;base64,'), '固定图片未加载');
      check(img.naturalWidth === 300 && img.naturalHeight === 200, '固定图片尺寸错误');
      if (scenario.action === 'escape') {
        key(window, 'Escape');
        await sleep(20);
        check(f.closePin?.id === '7' && !f.movePin, 'Esc 未关闭固定窗口');
      } else if (scenario.action === 'menu') {
        await waitFor(() => f.listeners['pin-menu'] && f.listeners['pin-restore'], '未监听固定窗口事件');
        window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
        await sleep(20);
        check(f.menuPin?.id === '7' && f.menuPin.opacity === 100 && f.menuPin.top === true,
          '右键菜单未打开 ' + JSON.stringify(f.menuPin));
        const menu = (action) => f.listeners['pin-menu']({ payload: action });
        menu('rotate');
        await sleep(20);
        check(f.swapPin?.id === '7' && img.style.transform.includes('rotate(90deg)'), '旋转未生效 ' + img.style.transform);
        menu('opacity:50');
        await sleep(10);
        check(img.style.opacity === '0.5', '不透明度未生效 ' + img.style.opacity);
        menu('fliph');
        await sleep(10);
        check(img.style.transform.includes('scale(-1, 1)'), '水平翻转未生效 ' + img.style.transform);
        menu('flipv');
        await sleep(10);
        check(img.style.transform.includes('scale(-1, -1)'), '垂直翻转未生效 ' + img.style.transform);
        menu('top');
        await sleep(20);
        check(f.topPin?.id === '7' && f.topPin.top === false, '置顶切换未生效 ' + JSON.stringify(f.topPin));
        menu('through');
        await sleep(20);
        check(f.throughPin?.id === '7' && f.throughPin.through === true, '鼠标穿透未生效 ' + JSON.stringify(f.throughPin));
        f.listeners['pin-restore']({ payload: null });
        await sleep(10);
        check($('#pinHint').textContent.includes('恢复鼠标操作'), '恢复鼠标操作后未提示');
        f.copy = null;
        menu('copy');
        await sleep(20);
        check(f.copy?.dataUrl.startsWith('data:image/png;base64,'), '菜单复制未发送图片');
        menu('save');
        await sleep(20);
        check(/^截图-\d{8}-\d{6}\.png$/.test(f.save?.name || '') && f.save.dataUrl.startsWith('data:image/png;base64,'), '菜单另存为未发送图片');
        menu('close');
        await sleep(20);
        check(f.closePin?.id === '7', '菜单关闭未关闭固定窗口');
      } else {
        // 图片必须真正接收鼠标事件：pointer-events:none 会让拖动与双击全部失效。
        const rect = img.getBoundingClientRect();
        check(document.elementFromPoint(rect.width / 2, rect.height / 2) === img, '固定图片无法接收鼠标事件');
        const startX = 500;
        const startY = 400;
        mouse(img, 'mousedown', 50, 50, { screenX: startX, screenY: startY, buttons: 1 });
        await sleep(20);
        check(!f.closePin, '首次按下误关闭');
        mouse(window, 'mousemove', 90, 80, { screenX: startX + 40, screenY: startY + 30, buttons: 1 });
        await sleep(20);
        check(f.movePin?.id === '7' && f.movePin.x === 140 && f.movePin.y === 150,
          '拖动未移动窗口 ' + JSON.stringify(f.movePin));
        mouse(window, 'mouseup', 90, 80, { screenX: startX + 40, screenY: startY + 30, buttons: 0 });
        await sleep(20);
        // 松开后悬停移动不应继续带动窗口。
        f.movePin = null;
        mouse(window, 'mousemove', 120, 100, { screenX: startX + 70, screenY: startY + 50, buttons: 0 });
        await sleep(20);
        check(!f.movePin, '松开鼠标后仍移动窗口');
        // 滚轮：向上放大、向下缩小，并以指针位置为锚点。
        const width = window.innerWidth;
        const height = window.innerHeight;
        window.dispatchEvent(new WheelEvent('wheel', {
          deltaY: -100, clientX: width / 2, clientY: height / 2, bubbles: true, cancelable: true
        }));
        await sleep(40);
        check(f.resizePin?.id === '7' && f.resizePin.factor > 1
          && Math.abs(f.resizePin.anchorX - 0.5) < 0.01 && Math.abs(f.resizePin.anchorY - 0.5) < 0.01,
          '向上滚动未放大 ' + JSON.stringify(f.resizePin));
        f.resizePin = null;
        window.dispatchEvent(new WheelEvent('wheel', {
          deltaY: 100, clientX: width / 4, clientY: height / 4, bubbles: true, cancelable: true
        }));
        await sleep(40);
        check(f.resizePin?.id === '7' && f.resizePin.factor < 1
          && Math.abs(f.resizePin.anchorX - 0.25) < 0.02 && Math.abs(f.resizePin.anchorY - 0.25) < 0.02,
          '向下滚动未缩小或锚点错误 ' + JSON.stringify(f.resizePin));
        // 双击关闭（第二次按下在 380ms 内）。
        await sleep(60);
        mouse(img, 'mousedown', 50, 50, { screenX: startX, screenY: startY, buttons: 1 });
        await sleep(20);
        check(f.closePin?.id === '7', '双击未关闭固定窗口');
      }
    }
    document.body.dataset.test = 'pass';
  } catch (error) {
    document.body.dataset.test = 'fail ' + error.message;
  }
}

const scenarios = [
  { page: 'capture', action: 'edit', size: '1200,800', budget: 6000 },
  { page: 'capture', action: 'pin', size: '1200,800', budget: 6000 },
  { page: 'capture', action: 'copy', size: '1200,800', budget: 6000 },
  { page: 'capture', action: 'cancel', size: '1200,800', budget: 6000 },
  { page: 'pin', action: 'double', size: '320,240', budget: 4000 },
  { page: 'pin', action: 'menu', size: '320,240', budget: 4000 },
  { page: 'pin', action: 'escape', size: '320,240', budget: 4000 },
  { page: 'editor', action: 'draw', size: '900,700', budget: 12000 }
];

for (const scenario of scenarios) {
  const temp = mkdtempSync(path.join(tmpdir(), 'clipnest-shot-'));
  try {
    const app = path.join(temp, 'desktop');
    cpSync(root, app, { recursive: true });
    const page = path.join(app, scenario.page + '.html');
    const content = readFileSync(page, 'utf8')
      .replace('<script src="release.js"></script>',
        '<script>window.__SHOT_ID="7";window.__SHOT_TEST=' + JSON.stringify({ page: scenario.page, action: scenario.action }) + ';(' + bridge.toString() + ')();</script><script src="release.js"></script>')
      .replace('</body>', () => '<script>window.addEventListener("load",' + exercise.toString() + ')</script></body>');
    writeFileSync(page, content);
    const result = spawnSync(browser, ['--headless', '--disable-background-networking', '--no-first-run', '--disable-sync',
      '--disable-extensions', '--allow-file-access-from-files', '--no-sandbox', '--disable-gpu',
      '--window-size=' + scenario.size, '--virtual-time-budget=' + scenario.budget,
      '--user-data-dir=' + path.join(temp, 'profile'), '--dump-dom', pathToFileURL(page).href],
      { encoding: 'utf8', timeout: 40000 });
    const status = result.stdout?.match(/<body[^>]*data-test="([^"]+)"/)?.[1];
    assert.equal(status, 'pass', status || result.error?.message || result.stderr.slice(-400));
    console.log('截图界面模拟通过', scenario.page, scenario.action);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
