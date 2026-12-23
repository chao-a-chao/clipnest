#!/usr/bin/env node
// 在一次性浏览器配置中验证截图选区与就地标注、桌面贴图的交互。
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
    calls: [], listeners: {}, ready: false, pin: null, copy: null, save: null,
    closePin: null, movePin: null, resizePin: null, resizeCount: 0, swapPin: null, topPin: null,
    throughPin: null, menuPin: null, cancelled: 0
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
          case 'shot_pin': fixture.pin = args; return '1';
          case 'shot_copy': fixture.copy = args; return;
          case 'shot_cancel': fixture.cancelled += 1; return;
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

/** 截图与贴图页面的交互检查，结果写入 body[data-test]。 */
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
  const keyup = (target, name) => target.dispatchEvent(new KeyboardEvent('keyup', { key: name, bubbles: true }));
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
  const scenario = window.__SHOT_TEST || { page: 'capture', action: 'select' };

  try {
    await sleep(120);
    if (scenario.page === 'capture') {
      await waitFor(() => f.ready, '选区截图未加载');
      const body = document.body;
      const annot = $('#annot');
      const sel = $('#sel');
      const bar = $('#bar');
      const select = async (x0, y0, x1, y1) => {
        mouse(body, 'mousedown', x0, y0);
        mouse(window, 'mousemove', (x0 + x1) / 2, (y0 + y1) / 2);
        mouse(window, 'mousemove', x1, y1);
        mouse(window, 'mouseup', x1, y1);
        await sleep(20);
      };
      const drag = async (x0, y0, x1, y1) => {
        mouse(body, 'mousedown', x0, y0);
        mouse(window, 'mousemove', (x0 + x1) / 2, (y0 + y1) / 2);
        mouse(window, 'mousemove', x1, y1);
        mouse(window, 'mouseup', x1, y1);
        await sleep(15);
      };
      const stroke = async (points) => {
        mouse(body, 'mousedown', points[0].x, points[0].y);
        for (let i = 1; i < points.length; i += 1) mouse(window, 'mousemove', points[i].x, points[i].y);
        const last = points[points.length - 1];
        mouse(window, 'mouseup', last.x, last.y);
        await sleep(15);
      };

      if (scenario.action === 'select') {
        check(body.dataset.phase === 'idle', '初始阶段应为 idle');
        // 放大镜：空闲悬停时显示像素坐标与颜色。
        mouse(window, 'mousemove', 200, 200);
        await sleep(20);
        check(!$('#magnifier').classList.contains('hidden'), '悬停时未显示放大镜');
        check($('#magPos').textContent === '200, 200', '放大镜坐标错误 ' + $('#magPos').textContent);
        check(/^#[0-9A-F]{6}$/.test($('#magColor').textContent), '放大镜未显示颜色 ' + $('#magColor').textContent);
        check($('#magSize').classList.contains('hidden'), '空闲时不应显示选区尺寸');

        await select(100, 120, 400, 320);
        check(!sel.classList.contains('hidden'), '拖动后未显示选区');
        check(sel.offsetWidth === 300 && sel.offsetHeight === 200, '选区尺寸错误 ' + sel.offsetWidth + 'x' + sel.offsetHeight);
        check($('#selSize').textContent === '300 × 200', '选区尺寸标签错误 ' + $('#selSize').textContent);
        check($('#shade').classList.contains('hidden'), '选区出现后遮罩未隐藏');
        check(body.dataset.phase === 'ready', '选区完成后阶段应为 ready');
        check(sel.classList.contains('ready'), '选区完成后应显示手柄');
        const handle = $('.handle[data-handle="se"]');
        check(handle.offsetWidth > 0, '选区手柄不可见');
        check($('#magnifier').classList.contains('hidden'), '进入标注后放大镜应隐藏');
        check(!bar.classList.contains('hidden') && bar.offsetWidth > 0, '选区后未显示标注工具栏');
        const barRect = bar.getBoundingClientRect();
        check(barRect.left >= 0 && barRect.top >= 0 && barRect.right <= window.innerWidth && barRect.bottom <= window.innerHeight,
          '工具栏超出窗口');

        // 拖动右下角手柄调整选区，放大镜重新出现并显示尺寸。
        mouse(handle, 'mousedown', 400, 320);
        mouse(window, 'mousemove', 420, 340);
        mouse(window, 'mousemove', 450, 360);
        check(!$('#magnifier').classList.contains('hidden'), '调整选区时未显示放大镜');
        check($('#magSize').textContent === '350 × 240', '调整选区时放大镜尺寸错误 ' + $('#magSize').textContent);
        mouse(window, 'mouseup', 450, 360);
        await sleep(20);
        check(sel.offsetWidth === 350 && sel.offsetHeight === 240, '手柄调整选区失败 ' + sel.offsetWidth + 'x' + sel.offsetHeight);
        check($('#selSize').textContent === '350 × 240', '手柄调整后尺寸标签错误 ' + $('#selSize').textContent);
        check($('#magnifier').classList.contains('hidden'), '调整结束后放大镜未隐藏');

        // 方向键移动选区：1px，Shift 为 10px。
        key(window, 'ArrowRight');
        key(window, 'ArrowDown', { shiftKey: true });
        await sleep(15);
        check(sel.style.left === '101px' && sel.style.top === '130px', '方向键移动选区错误 ' + sel.style.left + ',' + sel.style.top);

        // 按住空格拖动选区。
        key(window, ' ');
        check(body.classList.contains('space'), '按住空格未进入移动状态');
        mouse(body, 'mousedown', 200, 200);
        mouse(window, 'mousemove', 210, 205);
        mouse(window, 'mouseup', 210, 205);
        keyup(window, ' ');
        await sleep(15);
        check(sel.style.left === '111px' && sel.style.top === '135px', '空格拖动选区错误 ' + sel.style.left + ',' + sel.style.top);
        check(body.dataset.phase === 'ready', '移动选区后阶段不应改变');

        // 右键取消当前选区回到框选状态。
        window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
        await sleep(15);
        check(sel.classList.contains('hidden') && bar.classList.contains('hidden') && !$('#shade').classList.contains('hidden'),
          '右键未重置选区');
        check(body.dataset.phase === 'idle', '右键后阶段应为 idle');
        check(!$('#hint').classList.contains('hidden'), '重置后未恢复提示');

        // 过小的选区被忽略；Esc 取消截图。
        mouse(body, 'mousedown', 200, 200);
        mouse(window, 'mouseup', 201, 201);
        await sleep(15);
        check(sel.classList.contains('hidden'), '过小的选区未被忽略');
        key(window, 'Escape');
        await sleep(20);
        check(f.cancelled >= 1, 'Esc 未取消截图');
      } else if (scenario.action === 'draw') {
        await select(100, 120, 600, 520);
        check(body.dataset.phase === 'ready', '选区未就绪');
        const base = annot.toDataURL('image/png');
        check($('#shotUndo').disabled && $('#shotRedo').disabled, '初始撤销状态错误');
        check($('#shotTools [data-tool="rect"]').getAttribute('aria-pressed') === 'true', '默认工具应为矩形');

        await drag(150, 160, 280, 260);
        check(annot.toDataURL('image/png') !== base, '矩形未绘制到标注层');
        check(!$('#shotUndo').disabled, '矩形绘制后无法撤销');

        $('#shotTools [data-tool="ellipse"]').click();
        check($('#shotTools [data-tool="ellipse"]').getAttribute('aria-pressed') === 'true' && body.dataset.tool === 'ellipse', '工具切换失败');
        await drag(320, 160, 450, 250);

        $('#shotTools [data-tool="arrow"]').click();
        await drag(150, 300, 280, 380);
        $('#shotTools [data-tool="line"]').click();
        await drag(300, 300, 420, 360);

        $('#shotTools [data-tool="pen"]').click();
        await stroke([{ x: 330, y: 420 }, { x: 360, y: 440 }, { x: 400, y: 430 }]);

        const beforeMarker = annot.toDataURL('image/png');
        $('#shotTools [data-tool="marker"]').click();
        await stroke([{ x: 320, y: 480 }, { x: 380, y: 490 }, { x: 430, y: 480 }]);
        check(annot.toDataURL('image/png') !== beforeMarker, '马克笔未绘制');

        // 笔刷式马赛克与高斯模糊：沿拖动轨迹生效。
        const beforeMosaic = annot.toDataURL('image/png');
        $('#shotTools [data-tool="mosaic"]').click();
        await stroke([{ x: 140, y: 180 }, { x: 170, y: 200 }, { x: 200, y: 220 }]);
        check(annot.toDataURL('image/png') !== beforeMosaic, '马赛克笔刷未绘制');
        const beforeBlur = annot.toDataURL('image/png');
        $('#shotTools [data-tool="blur"]').click();
        await stroke([{ x: 210, y: 230 }, { x: 240, y: 250 }, { x: 270, y: 270 }]);
        check(annot.toDataURL('image/png') !== beforeBlur, '高斯模糊笔刷未绘制');

        // 颜色与粗细弹出面板。
        $('#toolColor').click();
        check(!$('#colorPop').classList.contains('hidden'), '颜色面板未打开');
        $('#shotColors [data-color="#2f7bff"]').click();
        check($('#colorPop').classList.contains('hidden'), '选色后颜色面板未关闭');
        check(getComputedStyle($('#colorDot')).backgroundColor === 'rgb(47, 123, 255)', '颜色圆点未更新');
        $('#toolWidth').click();
        check(!$('#widthPop').classList.contains('hidden'), '粗细面板未打开');
        $('#shotWidths [data-width="7"]').click();
        check($('#widthPop').classList.contains('hidden'), '选粗细后未关闭面板');
        check($('#widthDot').style.width === '11px', '粗细指示未更新');

        // 就地文字：点击位置直接输入，Enter 提交。
        $('#shotTools [data-tool="text"]').click();
        const beforeText = annot.toDataURL('image/png');
        mouse(body, 'mousedown', 140, 420);
        await sleep(30);
        const input = $('#textInput');
        check(!input.classList.contains('hidden') && input.style.color === 'rgb(47, 123, 255)', '文字输入框未打开或颜色未应用');
        check(input.style.fontSize === '28px', '文字字号未跟随粗细 ' + input.style.fontSize);
        input.value = '问题在这里';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        key(input, 'Enter');
        await sleep(20);
        check(input.classList.contains('hidden'), '文字确认后输入框未隐藏');
        check(annot.toDataURL('image/png') !== beforeText, '文字未绘制到标注层');

        // 撤销与重做。
        const withText = annot.toDataURL('image/png');
        $('#shotUndo').click();
        check(annot.toDataURL('image/png') !== withText && !$('#shotRedo').disabled, '撤销未生效');
        $('#shotRedo').click();
        check(annot.toDataURL('image/png') === withText && $('#shotRedo').disabled, '重做未恢复');

        // 选区内的空拖拽不产生图形。
        $('#shotTools [data-tool="rect"]').click();
        const emptyBefore = annot.toDataURL('image/png');
        await drag(560, 480, 561, 481);
        check(annot.toDataURL('image/png') === emptyBefore, '过小的拖动产生了图形');

        // 橡皮擦擦除标注，并可撤销与重做。
        $('#shotTools [data-tool="eraser"]').click();
        const withShapes = annot.toDataURL('image/png');
        await stroke([{ x: 180, y: 150 }, { x: 180, y: 300 }]);
        const erased = annot.toDataURL('image/png');
        check(erased !== withShapes && !$('#shotUndo').disabled, '橡皮擦未擦除标注');
        $('#shotUndo').click();
        check(annot.toDataURL('image/png') === withShapes, '撤销未恢复被擦除的标注');
        $('#shotRedo').click();
        check(annot.toDataURL('image/png') === erased, '重做未再次擦除');
        $('#shotUndo').click();
        check(annot.toDataURL('image/png') === withShapes, '再次撤销未恢复');

        // 选择工具：点选标注、拖动移动、Delete 删除，均可撤销。
        $('#shotTools [data-tool="select"]').click();
        check(body.dataset.tool === 'select', '选择工具未激活');
        mouse(body, 'mousedown', 380, 490);
        check(!$('#shapeSel').classList.contains('hidden'), '点选标注后未显示选择框');
        mouse(window, 'mousemove', 392, 502);
        mouse(window, 'mouseup', 392, 502);
        await sleep(15);
        const moved = annot.toDataURL('image/png');
        check(moved !== withShapes, '选择工具拖动未移动标注');
        check(!$('#shapeSel').classList.contains('hidden'), '移动后选择框应保持显示');
        key(window, 'Delete');
        await sleep(15);
        const removed = annot.toDataURL('image/png');
        check(removed !== moved, 'Delete 未删除选中标注');
        $('#shotUndo').click();
        check(annot.toDataURL('image/png') === moved, '撤销未恢复被删除的标注');
        // 点击空白处取消选中。
        mouse(body, 'mousedown', 560, 160);
        mouse(window, 'mouseup', 560, 160);
        await sleep(10);
        check($('#shapeSel').classList.contains('hidden'), '点击空白处未取消选中');

        // 保存 PNG。
        $('#shotSave').click();
        await sleep(40);
        check(/^截图-\d{8}-\d{6}\.png$/.test(f.save?.name || ''), '保存默认文件名错误 ' + f.save?.name);
        check(f.save.dataUrl.startsWith('data:image/png;base64,'), '保存内容不是 PNG');
        const saved = await pngSize(f.save.dataUrl);
        check(saved.width === 500 && saved.height === 400, '保存图片未按选区裁剪 ' + saved.width + 'x' + saved.height);
        check($('#toast').textContent.includes('已保存到'), '保存后未提示路径');

        // 复制并完成。
        $('#shotCopy').click();
        await sleep(40);
        check(f.copy?.dataUrl.startsWith('data:image/png;base64,'), '复制未发送图片');
        const copied = await pngSize(f.copy.dataUrl);
        check(copied.width === 500 && copied.height === 400, '复制图片未按选区裁剪 ' + copied.width + 'x' + copied.height);
        check($('#toast').textContent.includes('已复制'), '复制后未提示');
        await sleep(400);
        check(f.cancelled >= 1, '复制后未关闭选区');
      } else if (scenario.action === 'copy') {
        await select(100, 120, 400, 320);
        await drag(150, 160, 260, 250);
        key(window, 'Enter');
        await sleep(50);
        check(f.copy?.dataUrl.startsWith('data:image/png;base64,'), 'Enter 未复制图片');
        const copied = await pngSize(f.copy.dataUrl);
        check(copied.width === 300 && copied.height === 200, '复制图片尺寸错误 ' + copied.width + 'x' + copied.height);
        await sleep(400);
        check(f.cancelled >= 1, '复制后未关闭选区');
      } else if (scenario.action === 'pin') {
        await select(100, 120, 400, 320);
        await drag(150, 160, 260, 250);
        $('#shotPin').click();
        await sleep(50);
        check(f.pin && f.pin.width === 300 && f.pin.height === 200, '贴图未传入选区尺寸');
        check(f.pin.x === Math.round(window.screenX + 100) && f.pin.y === Math.round(window.screenY + 120), '贴图位置错误');
        const pinned = await pngSize(f.pin.dataUrl);
        check(pinned.width === 300 && pinned.height === 200, '贴图图片尺寸错误 ' + pinned.width + 'x' + pinned.height);
        check(f.pin.fromEditor === undefined, '贴图参数不应包含旧编辑窗口标记');
      } else if (scenario.action === 'cancel') {
        await select(100, 120, 400, 320);
        $('#shotCancel').click();
        await sleep(20);
        check(f.cancelled >= 1, '取消按钮未通知原生层');
      }
    } else if (scenario.page === 'pin') {
      const img = $('#pinImg');
      const bar = $('#pinBar');
      const hint = $('#pinHint');
      await waitFor(() => img.src.startsWith('data:image/png;base64,'), '贴图图片未加载');
      check(img.naturalWidth === 300 && img.naturalHeight === 200, '贴图图片尺寸错误');
      check(bar.classList.contains('hidden'), '贴图工具条初始应隐藏');
      if (scenario.action === 'escape') {
        key(window, 'Escape');
        await sleep(20);
        check(f.closePin?.id === '7' && !f.movePin, 'Esc 未关闭贴图窗口');
      } else if (scenario.action === 'toolbar') {
        mouse(window, 'mousemove', 160, 120);
        await sleep(15);
        check(!bar.classList.contains('hidden') && bar.offsetWidth > 0, '悬停未显示贴图工具条');
        const rect = bar.getBoundingClientRect();
        check(rect.left >= -1 && rect.right <= window.innerWidth + 1, '贴图工具条超出窗口');
        const click = async (action) => {
          $(`#pinBar [data-action="${action}"]`).click();
          await sleep(20);
        };
        await click('rotate');
        check(f.swapPin?.id === '7' && img.style.transform.includes('rotate(90deg)'), '工具条旋转未生效 ' + img.style.transform);
        await click('fliph');
        check(img.style.transform.includes('scale(-1, 1)'), '工具条水平翻转未生效 ' + img.style.transform);
        await click('flipv');
        check(img.style.transform.includes('scale(-1, -1)'), '工具条垂直翻转未生效 ' + img.style.transform);
        await click('opacity');
        check(!$('#opacityPop').classList.contains('hidden'), '不透明度面板未打开');
        const range = $('#opacityRange');
        range.value = '50';
        range.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(15);
        check(img.style.opacity === '0.5' && $('#opacityValue').textContent === '50%', '滑块未调整不透明度 ' + img.style.opacity);
        await click('top');
        check(f.topPin?.id === '7' && f.topPin.top === false && $('#pinTopBtn').getAttribute('aria-pressed') === 'false', '工具条置顶切换未生效');
        await click('copy');
        check(f.copy?.dataUrl.startsWith('data:image/png;base64,'), '工具条复制未发送图片');
        await click('save');
        check(/^截图-\d{8}-\d{6}\.png$/.test(f.save?.name || '') && f.save.dataUrl.startsWith('data:image/png;base64,'), '工具条另存为未发送图片');
        await click('collapse');
        check(bar.classList.contains('hidden') && hint.textContent.includes('右键'), '收起工具条未隐藏或未提示右键唤醒');
        mouse(window, 'mousemove', 150, 110);
        await sleep(20);
        check(bar.classList.contains('hidden'), '收起后悬停不应显示工具条');
        f.menuPin = null;
        window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
        await sleep(20);
        check(!bar.classList.contains('hidden') && !f.menuPin, '收起后右键未唤醒工具条或误弹菜单 ' + JSON.stringify(f.menuPin));
        await click('close');
        check(f.closePin?.id === '7', '工具条关闭未关闭贴图窗口');
      } else if (scenario.action === 'menu') {
        await waitFor(() => f.listeners['pin-menu'] && f.listeners['pin-restore'], '未监听贴图事件');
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
        mouse(window, 'mousemove', 150, 110);
        await sleep(20);
        check(!bar.classList.contains('hidden'), '悬停未显示工具条');
        menu('collapse');
        await sleep(10);
        check(bar.classList.contains('hidden'), '菜单收起工具条未生效');
        menu('through');
        await sleep(20);
        check(f.throughPin?.id === '7' && f.throughPin.through === true, '鼠标穿透未生效 ' + JSON.stringify(f.throughPin));
        check(bar.classList.contains('hidden'), '鼠标穿透后工具条未隐藏');
        check(hint.textContent.includes('鼠标穿透'), '鼠标穿透后未提示恢复方式');
        f.listeners['pin-restore']({ payload: null });
        await sleep(10);
        check(hint.textContent.includes('恢复鼠标操作'), '恢复鼠标操作后未提示');
        f.copy = null;
        menu('copy');
        await sleep(20);
        check(f.copy?.dataUrl.startsWith('data:image/png;base64,'), '菜单复制未发送图片');
        menu('save');
        await sleep(20);
        check(/^截图-\d{8}-\d{6}\.png$/.test(f.save?.name || '') && f.save.dataUrl.startsWith('data:image/png;base64,'), '菜单另存为未发送图片');
        menu('close');
        await sleep(20);
        check(f.closePin?.id === '7', '菜单关闭未关闭贴图窗口');
      } else {
        // 图片必须真正接收鼠标事件：pointer-events:none 会让拖动与双击全部失效。
        const rect = img.getBoundingClientRect();
        check(document.elementFromPoint(rect.width / 2, rect.height / 2) === img, '贴图图片无法接收鼠标事件');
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
        // 滚轮：向上放大、向下缩小，以指针在图片区域内的位置为锚点，并显示缩放百分比。
        const width = window.innerWidth;
        const height = window.innerHeight;
        window.dispatchEvent(new WheelEvent('wheel', {
          deltaY: -100, clientX: width / 2, clientY: height / 2, bubbles: true, cancelable: true
        }));
        await sleep(40);
        check(f.resizePin?.id === '7' && f.resizePin.factor > 1
          && Math.abs(f.resizePin.anchorX - 0.5) < 0.01 && Math.abs(f.resizePin.anchorY - 0.5) < 0.01,
          '向上滚动未放大 ' + JSON.stringify(f.resizePin));
        check(/^\d+%$/.test(hint.textContent), '缩放时未显示百分比 ' + hint.textContent);
        f.resizePin = null;
        window.dispatchEvent(new WheelEvent('wheel', {
          deltaY: 100, clientX: 80, clientY: 70, bubbles: true, cancelable: true
        }));
        await sleep(40);
        // 图片区域为窗口去掉 14px 投影边距：anchor = (client - 14) / (窗口边长 - 28)。
        const expectX = (80 - 14) / (width - 28);
        const expectY = (70 - 14) / (height - 28);
        check(f.resizePin?.id === '7' && f.resizePin.factor < 1
          && Math.abs(f.resizePin.anchorX - expectX) < 0.02 && Math.abs(f.resizePin.anchorY - expectY) < 0.02,
          '向下滚动未缩小或锚点错误 ' + JSON.stringify(f.resizePin));
        // Ctrl + 滚轮调整不透明度。
        window.dispatchEvent(new WheelEvent('wheel', {
          deltaY: 100, clientX: width / 2, clientY: height / 2, ctrlKey: true, bubbles: true, cancelable: true
        }));
        await sleep(20);
        check(img.style.opacity === '0.95', 'Ctrl+滚轮未降低不透明度 ' + img.style.opacity);
        check(hint.textContent.includes('不透明度 95%'), '不透明度变化未提示 ' + hint.textContent);
        window.dispatchEvent(new WheelEvent('wheel', {
          deltaY: -100, clientX: width / 2, clientY: height / 2, ctrlKey: true, bubbles: true, cancelable: true
        }));
        await sleep(20);
        check(img.style.opacity === '1', 'Ctrl+滚轮未提高不透明度 ' + img.style.opacity);
        // 双击关闭（第二次按下在 380ms 内）。
        await sleep(60);
        mouse(img, 'mousedown', 50, 50, { screenX: startX, screenY: startY, buttons: 1 });
        await sleep(20);
        check(f.closePin?.id === '7', '双击未关闭贴图窗口');
      }
    }
    document.body.dataset.test = 'pass';
  } catch (error) {
    document.body.dataset.test = 'fail ' + error.message;
  }
}

const scenarios = [
  { page: 'capture', action: 'select', size: '1200,800', budget: 8000 },
  { page: 'capture', action: 'draw', size: '1200,800', budget: 16000 },
  { page: 'capture', action: 'copy', size: '1200,800', budget: 6000 },
  { page: 'capture', action: 'pin', size: '1200,800', budget: 6000 },
  { page: 'capture', action: 'cancel', size: '1200,800', budget: 6000 },
  { page: 'pin', action: 'double', size: '320,240', budget: 6000 },
  { page: 'pin', action: 'toolbar', size: '320,240', budget: 6000 },
  { page: 'pin', action: 'menu', size: '320,240', budget: 6000 },
  { page: 'pin', action: 'escape', size: '320,240', budget: 4000 }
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
