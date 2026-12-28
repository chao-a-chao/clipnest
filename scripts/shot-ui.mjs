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
    throughPin: null, menuPin: null, cancelled: 0,
    editPin: null, editDone: null, editCancel: 0, closePins: 0, closeFailed: false, pinImages: 0,
    ocrCalls: 0, ocrText: 'Hello world\nSecond line', ocrError: '', translateCalls: [], translateError: ''
  };
  const action = window.__SHOT_TEST?.action || '';
  const editing = action.startsWith('edit');
  // 截图翻译场景：translateauto 模拟设置里开启「框选后自动翻译」，translatemode 模拟以翻译模式打开截图窗口。
  fixture.translateMode = action === 'translatemode';
  fixture.translateConfig = action === 'translateauto'
    ? { autoTranslate: true, target: 'zh-Hans', defaultMode: 'translated' }
    : { autoTranslate: false, target: 'auto', defaultMode: 'compare' };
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
          case 'shot_source': return editing ? makePng(400, 300) : makePng(window.innerWidth, window.innerHeight);
          case 'shot_overlay_ready': fixture.ready = true; return;
          case 'shot_edit_state': return editing ? { editing: true, width: 400, height: 300 } : { editing: false, width: 0, height: 0 };
          case 'shot_edit_pin': fixture.editPin = args; return;
          case 'shot_edit_done': fixture.editDone = args; return;
          case 'shot_edit_cancel': fixture.editCancel += 1; return;
          case 'shot_close_pins': fixture.closePins += 1; return;
          case 'shot_pin': fixture.pin = args; return '1';
          case 'shot_copy': fixture.copy = args; return;
          case 'shot_cancel': fixture.cancelled += 1; return;
          case 'shot_save': fixture.save = args; return '/tmp/ClipNest-截图.png';
          case 'shot_pin_image': fixture.pinImages += 1; return makePng(300, 200);
          case 'shot_close_pin':
            if (action === 'closefail' && !fixture.closeFailed) {
              fixture.closeFailed = true;
              throw Error('窗口暂时无法关闭，请再试一次');
            }
            fixture.closePin = args; return;
          case 'shot_pin_bounds': return { x: 100, y: 120, width: 300, height: 200 };
          case 'shot_move_pin': fixture.movePin = args; return;
          case 'shot_resize_pin': fixture.resizePin = args; fixture.resizeCount += 1; return;
          case 'shot_swap_pin': fixture.swapPin = args; return;
          case 'shot_pin_top': fixture.topPin = args; return;
          case 'shot_pin_through': fixture.throughPin = args; return;
          case 'shot_pin_menu': fixture.menuPin = args; return;
          // 翻译相关命令只在测试桥里返回虚构结果，不访问网络。
          case 'translate_config_get': return fixture.translateConfig;
          case 'shot_translate_mode': return Boolean(fixture.translateMode);
          case 'shot_ocr': {
            fixture.ocrCalls += 1;
            fixture.ocrImage = args.dataUrl;
            if (fixture.ocrError) throw Error(fixture.ocrError);
            return fixture.ocrText;
          }
          case 'shot_translate': {
            fixture.translateCalls.push(args);
            if (fixture.translateError) throw Error(fixture.translateError);
            return { segments: args.segments.map((text) => '译文：' + text), detectedSource: 'en', provider: 'free' };
          }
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
  const pixelAt = (url, x, y) => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      resolve(Array.from(ctx.getImageData(x, y, 1, 1).data));
    };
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
      } else if (scenario.action === 'translate' || scenario.action === 'translateauto' || scenario.action === 'translatemode') {
        const card = $('#trCard');
        const trBtn = $('#shotTranslate');
        check(trBtn && !trBtn.disabled, '工具条缺少可用的翻译按钮');
        check(f.translateCalls.length === 0 && card.classList.contains('hidden'), '进入选区前不应显示翻译卡片');
        await select(100, 120, 400, 320);
        check(body.dataset.phase === 'ready' && sel.offsetWidth === 300 && sel.offsetHeight === 200, '选区未就绪');
        if (scenario.action === 'translate') {
          // 未开启自动翻译：框选完成不会自动识别或翻译，卡片保持隐藏。
          await sleep(400);
          check(f.ocrCalls === 0 && f.translateCalls.length === 0 && card.classList.contains('hidden'), '未开启自动翻译时不应自动翻译');
          check($('#trCopy').disabled && $('#trCopySource').disabled && !$('#trRetry').disabled, '未翻译时按钮状态错误');
          check(trBtn.getAttribute('aria-pressed') === 'false', '未翻译时按钮不应处于按下状态');

          // 点工具条「翻译」：先离线 OCR，再把识别出的文字发给翻译服务。
          trBtn.click();
          check(trBtn.getAttribute('aria-pressed') === 'true', '翻译按钮未显示按下状态');
          check(!card.classList.contains('hidden'), '点击翻译后未显示结果卡片');
          await waitFor(() => card.dataset.state === 'done', '点击翻译按钮后卡片未完成翻译');
          check(f.ocrCalls === 1 && typeof f.ocrImage === 'string' && f.ocrImage.startsWith('data:image/png;base64,'), '未把选区图片交给离线 OCR');
          const ocrSize = await pngSize(f.ocrImage);
          check(ocrSize.width === 300 && ocrSize.height === 200, 'OCR 应使用不含标注的选区原图 ' + JSON.stringify(ocrSize));
          check(f.translateCalls.length === 1, '翻译请求次数错误');
          const req = f.translateCalls[0];
          check(JSON.stringify(req.segments) === JSON.stringify(['Hello world', 'Second line']) && req.source === 'auto' && req.target === 'auto',
            '翻译请求参数错误 ' + JSON.stringify(req));

          // 卡片内容：原文、译文、语言标签与状态栏。
          check(card.dataset.mode === 'compare' && $('#trModeCompare').getAttribute('aria-pressed') === 'true' && $('#trModeTranslated').getAttribute('aria-pressed') === 'false',
            '默认显示模式按钮状态错误');
          check(card.querySelector('.tr-src .tr-text').textContent === 'Hello world\nSecond line', '原文显示错误');
          check(card.querySelector('.tr-dst .tr-text').textContent === '译文：Hello world\n译文：Second line', '译文显示错误');
          check(card.querySelector('.tr-src .tr-label').textContent.includes('英语'), '原文语言标签错误 ' + card.querySelector('.tr-src .tr-label').textContent);
          check($('#trStatus').textContent.includes('已翻译') && $('#trStatus').textContent.includes('免密钥通道'), '状态栏未显示翻译服务 ' + $('#trStatus').textContent);
          check(!$('#trCopy').disabled && !$('#trCopySource').disabled && !$('#trRetry').disabled, '翻译完成后操作按钮应可用');

          // 卡片贴在选区右侧，留在窗口内并避开工具栏。
          const cardRect = card.getBoundingClientRect();
          const barRect = bar.getBoundingClientRect();
          check(Math.round(cardRect.left) === 408, '翻译卡片未贴在选区右侧 ' + Math.round(cardRect.left));
          check(cardRect.left >= 0 && cardRect.top >= 0 && cardRect.right <= window.innerWidth && cardRect.bottom <= window.innerHeight, '翻译卡片超出窗口');
          check(Math.abs(cardRect.top - 120) < 2 || Math.abs(cardRect.top - (barRect.bottom + 8)) < 2 || Math.abs(cardRect.bottom - (barRect.top - 8)) < 2,
            '翻译卡片未对齐选区或避开工具栏 ' + JSON.stringify({ top: cardRect.top, barTop: barRect.top, barBottom: barRect.bottom }));
          check(cardRect.left >= barRect.right || cardRect.right <= barRect.left || cardRect.top >= barRect.bottom || cardRect.bottom <= barRect.top,
            '翻译卡片与工具栏重叠');

          // 复制译文与复制原文：只写入剪贴板并提示，不关闭卡片。
          let copied = '';
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied = text; } } });
          $('#trCopy').click();
          await sleep(15);
          check(copied === '译文：Hello world\n译文：Second line' && $('#toast').textContent === '已复制译文', '复制译文内容或提示错误 ' + copied);
          $('#trCopySource').click();
          await sleep(15);
          check(copied === 'Hello world\nSecond line' && $('#toast').textContent === '已复制原文', '复制原文内容或提示错误 ' + copied);
          check(!card.classList.contains('hidden') && !f.copy, '复制译文不应关闭卡片或复制截图');

          // 卡片内的点击、双击与右键不改变选区，也不创建标注或弹出截图菜单。
          const annotBefore = annot.toDataURL('image/png');
          const trBody = card.querySelector('.tr-body');
          const bodyRect = trBody.getBoundingClientRect();
          mouse(trBody, 'mousedown', bodyRect.left + 20, bodyRect.top + 10);
          mouse(window, 'mouseup', bodyRect.left + 20, bodyRect.top + 10);
          trBody.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: bodyRect.left + 20, clientY: bodyRect.top + 10 }));
          await sleep(25);
          check(body.dataset.phase === 'ready' && sel.style.left === '100px' && sel.style.top === '120px', '点击翻译卡片不应重置选区 ' + sel.style.left + ',' + sel.style.top);
          check(annot.toDataURL('image/png') === annotBefore && !f.copy && f.cancelled === 0, '卡片内点击不应产生标注、复制截图或取消');
          const ctx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: bodyRect.left + 20, clientY: bodyRect.top + 10 });
          trBody.dispatchEvent(ctx);
          await sleep(20);
          check(!ctx.defaultPrevented && body.dataset.phase === 'ready' && !card.classList.contains('hidden'), '卡片内右键不应被拦截或取消选区');
          // 卡片外的右键仍按原逻辑重置选区。
          const outside = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 900, clientY: 700 });
          window.dispatchEvent(outside);
          await sleep(15);
          check(outside.defaultPrevented && body.dataset.phase === 'idle' && card.classList.contains('hidden'), '卡片外右键应重置选区并关闭卡片');
          await select(100, 120, 400, 320);
          trBtn.click();
          await waitFor(() => card.dataset.state === 'done', '重新框选后无法再次翻译');

          // 对照 / 仅译文切换：仅译文时隐藏原文并重新适配位置与高度。
          const compareRect = card.getBoundingClientRect();
          $('#trModeTranslated').click();
          check(card.dataset.mode === 'translated' && $('#trModeTranslated').getAttribute('aria-pressed') === 'true' && $('#trModeCompare').getAttribute('aria-pressed') === 'false', '仅译文模式未生效');
          check(getComputedStyle(card.querySelector('.tr-src')).display === 'none', '仅译文模式仍显示原文');
          const onlyRect = card.getBoundingClientRect();
          check(onlyRect.height < compareRect.height && onlyRect.top >= 0 && onlyRect.bottom <= window.innerHeight && onlyRect.right <= window.innerWidth, '仅译文模式高度或位置错误');
          $('#trModeCompare').click();
          check(card.dataset.mode === 'compare' && getComputedStyle(card.querySelector('.tr-src')).display !== 'none', '切回对照模式失败');

          // Esc 先关闭卡片，再按一次才取消截图。
          key(window, 'Escape');
          await sleep(20);
          check(card.classList.contains('hidden') && trBtn.getAttribute('aria-pressed') === 'false', 'Esc 应先关闭翻译卡片');
          check(body.dataset.phase === 'ready' && sel.style.left === '100px' && f.cancelled === 0, '关闭卡片时不应取消选区');

          // Ctrl+T 重新识别并翻译；失败时显示原因并可重试。
          const ocrBefore = f.ocrCalls;
          const translateBefore = f.translateCalls.length;
          key(window, 't', { ctrlKey: true });
          await waitFor(() => !card.classList.contains('hidden') && card.dataset.state === 'done', 'Ctrl+T 未重新打开并完成翻译');
          check(f.ocrCalls === ocrBefore + 1 && f.translateCalls.length === translateBefore + 1, 'Ctrl+T 应重新识别并翻译');
          f.translateError = '翻译请求超时，请检查网络后重试';
          key(window, 't', { ctrlKey: true });
          await waitFor(() => card.dataset.state === 'error', '翻译失败时卡片未显示错误状态');
          check(card.querySelector('.tr-error').textContent === '翻译请求超时，请检查网络后重试', '错误信息未显示');
          check($('#trStatus').textContent === '翻译未完成' && $('#trCopy').disabled && !$('#trRetry').disabled, '失败状态按钮或状态栏错误');
          check(card.querySelector('.tr-src .tr-text').textContent.startsWith('Hello world'), '失败时应保留原文');
          f.translateError = '';
          $('#trRetry').click();
          await waitFor(() => card.dataset.state === 'done' && card.querySelector('.tr-dst .tr-text').textContent.includes('译文：'), '重试翻译未恢复');
          // OCR 失败显示原因；重新点击翻译可重试。
          f.ocrError = '无法读取选区图片';
          key(window, 't', { ctrlKey: true });
          await waitFor(() => card.dataset.state === 'error', 'OCR 失败时卡片未显示错误');
          check(card.querySelector('.tr-error').textContent === '无法读取选区图片', 'OCR 错误信息未显示');
          f.ocrError = '';
          // 选区里没有文字：给出提示、禁用复制，也不请求翻译。
          f.ocrText = '';
          const translateBeforeEmpty = f.translateCalls.length;
          $('#trRetry').click();
          await waitFor(() => card.dataset.state === 'empty', '无文字选区未显示空结果提示');
          check(card.querySelector('.tr-placeholder').textContent === '未在选区中识别到文字', '空结果提示错误');
          check($('#trCopy').disabled && $('#trCopySource').disabled, '空结果时复制按钮应禁用');
          check(f.translateCalls.length === translateBeforeEmpty, '没有识别到文字时不应请求翻译');
          // 第一次 Esc 关闭卡片，第二次 Esc 取消截图。
          key(window, 'Escape');
          await sleep(20);
          check(card.classList.contains('hidden') && body.dataset.phase === 'ready', 'Esc 应先关闭卡片');
          key(window, 'Escape');
          await sleep(20);
          check(f.cancelled === 1, '再按 Esc 应取消截图');
        } else {
          // 自动翻译：设置里开启自动翻译，或以「截图翻译」快捷键进入，框选后无需点击即可出译文。
          const auto = scenario.action === 'translateauto';
          await waitFor(() => !card.classList.contains('hidden') && card.dataset.state === 'done', '框选后未自动翻译');
          check(f.ocrCalls === 1 && f.translateCalls.length === 1, '自动翻译请求次数错误');
          const req = f.translateCalls[0];
          check(JSON.stringify(req.segments) === JSON.stringify(['Hello world', 'Second line']) && req.source === 'auto' && req.target === (auto ? 'zh-Hans' : 'auto'),
            '自动翻译参数错误 ' + JSON.stringify(req));
          check(card.dataset.mode === (auto ? 'translated' : 'compare'), '默认显示方式未按设置应用 ' + card.dataset.mode);
          check(card.querySelector('.tr-dst .tr-text').textContent === '译文：Hello world\n译文：Second line', '自动翻译译文错误');
          if (auto) {
            check(getComputedStyle(card.querySelector('.tr-src')).display === 'none', '仅译文默认模式未隐藏原文');
            check(trBtn.getAttribute('aria-pressed') === 'true', '自动翻译后翻译按钮应处于按下状态');
          }
          const rect = card.getBoundingClientRect();
          check(rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight, '自动翻译卡片超出窗口');
          check(body.dataset.phase === 'ready' && f.cancelled === 0, '自动翻译不应改变选区阶段');
          // 调整选区大小后卡片重新定位，仍留在窗口内。
          mouse(body, 'mousedown', 100, 120);
          mouse(window, 'mouseup', 100, 120);
          await sleep(20);
          const stillReady = body.dataset.phase === 'ready' && sel.style.left === '100px' && sel.style.top === '120px';
          check(stillReady && !card.classList.contains('hidden'), '点击选区内部不应关闭翻译卡片或移动选区');
          key(window, 'Escape');
          await sleep(20);
          check(card.classList.contains('hidden') && body.dataset.phase === 'ready' && f.cancelled === 0, '关闭自动翻译卡片时不应取消选区');
          key(window, 'Escape');
          await sleep(20);
          check(f.cancelled === 1, '再次 Esc 应取消截图');
        }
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

        // 就地文字：点击位置直接输入，Enter 换行，⌘/Ctrl+Enter 或 Esc 提交。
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
        await sleep(15);
        check(!input.classList.contains('hidden'), 'Enter 应插入换行而不是提交文字');
        key(input, 'Enter', { metaKey: true });
        await sleep(20);
        check(input.classList.contains('hidden'), '文字确认后输入框未隐藏');
        check(annot.toDataURL('image/png') !== beforeText, '文字未绘制到标注层');
        check(!$('#shapeSel').classList.contains('hidden') && $('#shapeSel').dataset.kind === 'text', '文字提交后应选中并显示旋转/缩放手柄');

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

        // 无需切换选择工具：任何绘制工具下悬停或点击已有标注即可选中、拖动、Delete 删除，均可撤销。
        $('#shotTools [data-tool="rect"]').click();
        check(body.dataset.tool === 'rect', '工具切换失败');
        mouse(window, 'mousemove', 380, 490);
        await sleep(15);
        check(!$('#shapeSel').classList.contains('hidden') && body.dataset.hover === 'shape', '悬停已有标注未显示选择框');
        check(!$('#shapeSel').classList.contains('selected'), '仅悬停不应标记为选中');
        mouse(body, 'mousedown', 380, 490);
        check(!$('#shapeSel').classList.contains('hidden') && $('#shapeSel').classList.contains('selected'), '点选标注后未选中');
        mouse(window, 'mousemove', 392, 502);
        mouse(window, 'mouseup', 392, 502);
        await sleep(15);
        const moved = annot.toDataURL('image/png');
        check(moved !== withShapes, '拖动未移动标注');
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
      } else if (scenario.action === 'shapes') {
        await select(100, 120, 600, 520);
        // Shift 绘制约束为正方形。
        $('#shotTools [data-tool="rect"]').click();
        mouse(body, 'mousedown', 420, 340);
        mouse(window, 'mousemove', 500, 380, { shiftKey: true });
        mouse(window, 'mouseup', 500, 380, { shiftKey: true });
        await sleep(15);
        check($('#shapeSel').style.width === '80px' && $('#shapeSel').style.height === '80px',
          'Shift 未约束为正方形 ' + $('#shapeSel').style.width + 'x' + $('#shapeSel').style.height);
        key(window, 'Delete');
        await sleep(15);

        // 矩形：悬停显示手柄，拖动移动，拖手柄缩放，选中改色，方向键微调。
        await drag(150, 160, 300, 260);
        check($('#shapeSel').style.width === '150px' && $('#shapeSel').style.height === '100px', '矩形尺寸错误');
        mouse(window, 'mousemove', 150, 210);
        await sleep(15);
        check(body.dataset.hover === 'shape' && !$('#shapeSel').classList.contains('hidden'), '悬停描边未显示手柄');
        const beforeMove = annot.toDataURL('image/png');
        mouse(body, 'mousedown', 150, 210);
        mouse(window, 'mousemove', 160, 220);
        mouse(window, 'mousemove', 170, 230);
        mouse(window, 'mouseup', 170, 230);
        await sleep(15);
        check($('#shapeSel').classList.contains('selected'), '拖动后未保持选中');
        check($('#shapeSel').style.left === '170px' && $('#shapeSel').style.top === '180px',
          '拖动位置错误 ' + $('#shapeSel').style.left + ',' + $('#shapeSel').style.top);
        check(annot.toDataURL('image/png') !== beforeMove, '拖动未改变画面');
        const se = $('#shapeSel [data-shape-handle="se"]');
        mouse(se, 'mousedown', 320, 280);
        mouse(window, 'mousemove', 340, 300);
        mouse(window, 'mousemove', 360, 320);
        mouse(window, 'mouseup', 360, 320);
        await sleep(15);
        check($('#shapeSel').style.width === '190px' && $('#shapeSel').style.height === '140px',
          '手柄缩放错误 ' + $('#shapeSel').style.width + 'x' + $('#shapeSel').style.height);
        const beforeColor = annot.toDataURL('image/png');
        $('#toolColor').click();
        $('#shotColors [data-color="#34c759"]').click();
        check(annot.toDataURL('image/png') !== beforeColor, '改颜色未作用于选中标注');
        check($('#shapeSel').classList.contains('selected'), '改颜色后应保持选中');
        key(window, 'ArrowRight');
        key(window, 'ArrowRight');
        await sleep(10);
        check($('#shapeSel').style.left === '172px', '方向键未微调选中标注 ' + $('#shapeSel').style.left);
        // 拖动手柄中途按 Esc 取消，恢复原状。
        const beforeCancel = annot.toDataURL('image/png');
        mouse(se, 'mousedown', 362, 320);
        mouse(window, 'mousemove', 420, 380);
        key(window, 'Escape');
        mouse(window, 'mouseup', 420, 380);
        await sleep(15);
        check(annot.toDataURL('image/png') === beforeCancel, 'Esc 未取消缩放');
        check($('#shapeSel').style.width === '190px', 'Esc 取消后选择框未复位 ' + $('#shapeSel').style.width);

        // 箭头：拖动端点手柄改变方向。
        $('#shotTools [data-tool="arrow"]').click();
        await drag(400, 200, 480, 260);
        check($('#shapeSel').dataset.kind === 'line', '箭头应显示端点手柄 ' + $('#shapeSel').dataset.kind);
        const p2 = $('#shapeSel [data-shape-handle="p2"]');
        mouse(p2, 'mousedown', 480, 260);
        mouse(window, 'mousemove', 520, 300);
        mouse(window, 'mouseup', 520, 300);
        await sleep(15);
        check($('#shapeSel').style.width === '120px' && $('#shapeSel').style.height === '100px',
          '拖动端点后外框错误 ' + $('#shapeSel').style.width + 'x' + $('#shapeSel').style.height);

        // 文字：Enter 换行、⌘Enter 提交；双击再次编辑；拖圆点旋转；拖角缩放字号。
        $('#shotTools [data-tool="text"]').click();
        mouse(body, 'mousedown', 180, 420);
        await sleep(30);
        const input = $('#textInput');
        check(!input.classList.contains('hidden'), '文字输入框未打开');
        input.value = '第一行';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        key(input, 'Enter');
        await sleep(10);
        check(!input.classList.contains('hidden'), 'Enter 不应提交文字');
        input.value = '第一行\n第二行';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        key(input, 'Enter', { metaKey: true });
        await sleep(20);
        check(input.classList.contains('hidden'), '⌘Enter 未提交文字');
        check($('#shapeSel').dataset.kind === 'text', '文字应显示旋转与缩放手柄 ' + $('#shapeSel').dataset.kind);
        // 文字工具直接点击已有文字即可再次编辑（不必双击）。
        mouse(body, 'mousedown', 190, 430);
        await sleep(30);
        check(!input.classList.contains('hidden') && input.value === '第一行\n第二行', '文字工具点击已有文字未进入编辑');
        key(input, 'Escape');
        await sleep(20);
        check(input.classList.contains('hidden'), 'Esc 未提交文字编辑');
        mouse(body, 'dblclick', 190, 430);
        await sleep(30);
        check(!input.classList.contains('hidden') && input.value === '第一行\n第二行', '双击未进入文字再次编辑');
        const beforeEditText = annot.toDataURL('image/png');
        input.value = '改好了';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        key(input, 'Enter', { metaKey: true });
        await sleep(20);
        check(input.classList.contains('hidden'), '再次编辑后输入框未隐藏');
        check(annot.toDataURL('image/png') !== beforeEditText, '再次编辑未更新文字');
        const selStyle = () => ({
          left: parseFloat($('#shapeSel').style.left),
          top: parseFloat($('#shapeSel').style.top),
          width: parseFloat($('#shapeSel').style.width),
          height: parseFloat($('#shapeSel').style.height)
        });
        const box1 = selStyle();
        const center1 = { x: box1.left + box1.width / 2, y: box1.top + box1.height / 2 };
        const arm = box1.height / 2 + 28;
        const rotate = $('#shapeSel [data-shape-handle="rotate"]');
        mouse(rotate, 'mousedown', center1.x, box1.top - 28);
        mouse(window, 'mousemove', center1.x + arm * Math.SQRT1_2, center1.y - arm * Math.SQRT1_2);
        mouse(window, 'mouseup', center1.x + arm * Math.SQRT1_2, center1.y - arm * Math.SQRT1_2);
        await sleep(15);
        const turned = $('#shapeSel').style.transform.match(/rotate\(([-\d.]+)rad\)/);
        check(turned && Math.abs(parseFloat(turned[1]) - Math.PI / 4) < 0.03, '拖圆点旋转角度错误 ' + $('#shapeSel').style.transform);
        const corner = $('#shapeSel [data-shape-handle="se"]');
        mouse(corner, 'mousedown', box1.left + box1.width, box1.top + box1.height);
        mouse(window, 'mousemove', box1.left + box1.width * 1.5, box1.top + box1.height * 1.5);
        mouse(window, 'mouseup', box1.left + box1.width * 1.5, box1.top + box1.height * 1.5);
        await sleep(15);
        const box2 = selStyle();
        // 鼠标坐标取整会带来少量误差，按中心拖动约放大 2 倍字号即可。
        const grow = box2.height / box1.height;
        check(grow > 1.8 && grow < 2.2 && Math.abs(box2.width / box1.width - grow) < 0.15,
          '拖角缩放字号错误 ' + box1.width + 'x' + box1.height + ' -> ' + box2.width + 'x' + box2.height);
      } else if (scenario.action === 'edit') {
        const body = document.body;
        const sel = $('#sel');
        const bar = $('#bar');
        const annot = $('#annot');
        check(body.dataset.edit === '1', '贴图编辑模式未生效');
        check(sel.classList.contains('edit') && !sel.classList.contains('ready'), '贴图编辑选区样式错误');
        check($('#selSize').textContent === '', '编辑模式不应显示选区尺寸');
        check($('#shotPin').disabled && !$('#shotDone').disabled, '编辑模式按钮状态错误');
        check(!bar.classList.contains('hidden') && $('#hint').classList.contains('hidden'), '编辑模式工具栏或提示状态错误');
        const maxW = Math.max(120, window.innerWidth - 96);
        const maxH = Math.max(120, window.innerHeight - 160);
        const scale = Math.min(1, maxW / 400, maxH / 300);
        const viewW = Math.max(40, Math.round(400 * scale));
        const viewH = Math.max(40, Math.round(300 * scale));
        const viewX = Math.round((window.innerWidth - viewW) / 2);
        const viewY = Math.max(24, Math.round((window.innerHeight - viewH) / 2) - 16);
        check(sel.offsetLeft === viewX && sel.offsetTop === viewY && sel.offsetWidth === viewW && sel.offsetHeight === viewH,
          '编辑区域未居中显示 ' + sel.offsetLeft + ',' + sel.offsetTop + ' ' + sel.offsetWidth + 'x' + sel.offsetHeight);
        // 在图片外点击不重置编辑区域。
        mouse(body, 'mousedown', 40, 40);
        mouse(window, 'mouseup', 40, 40);
        await sleep(15);
        check(body.dataset.phase === 'ready' && !sel.classList.contains('hidden'), '编辑模式点击外部不应重置');
        await drag(viewX + 50, viewY + 46, viewX + 150, viewY + 146);
        check(!$('#shapeSel').classList.contains('hidden'), '编辑模式绘制后未选中新标注');
        window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: viewX + 50, clientY: viewY + 46 }));
        await sleep(15);
        check(!$('#shapeSel').classList.contains('selected'), '右键未取消选中');
        key(window, 'Enter');
        await sleep(40);
        check(f.editDone?.dataUrl.startsWith('data:image/png;base64,'), '完成编辑未写回贴图');
        const done = await pngSize(f.editDone.dataUrl);
        check(done.width === viewW && done.height === viewH, '写回贴图尺寸错误 ' + done.width + 'x' + done.height);
        // 标注已合成到写回的贴图中：矩形左边框位于输出坐标 (50, 96)。
        const stroke = await pixelAt(f.editDone.dataUrl, 50, 96);
        check(stroke[0] > 200 && stroke[1] < 120 && stroke[2] < 120, '写回的贴图未包含标注 ' + stroke.join(','));
        check(!f.cancelled && f.editCancel === 0, '编辑完成不应取消截图');
      } else if (scenario.action === 'editcancel') {
        const body = document.body;
        check(body.dataset.edit === '1', '贴图编辑模式未生效');
        const maxW = Math.max(120, window.innerWidth - 96);
        const maxH = Math.max(120, window.innerHeight - 160);
        const scale = Math.min(1, maxW / 400, maxH / 300);
        const viewW = Math.max(40, Math.round(400 * scale));
        const viewH = Math.max(40, Math.round(300 * scale));
        const viewX = Math.round((window.innerWidth - viewW) / 2);
        const viewY = Math.max(24, Math.round((window.innerHeight - viewH) / 2) - 16);
        await drag(viewX + 50, viewY + 46, viewX + 150, viewY + 146);
        window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: viewX + 50, clientY: viewY + 46 }));
        await sleep(15);
        check(!$('#shapeSel').classList.contains('selected') && f.editCancel === 0, '第一次右键应只取消选中');
        key(window, 'Escape');
        await sleep(30);
        check(f.editCancel === 1 && !f.editDone && !f.cancelled, 'Esc 未放弃贴图编辑 ' + JSON.stringify({ cancel: f.editCancel, done: Boolean(f.editDone), cancelled: f.cancelled }));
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
      } else if (scenario.action === 'closefail') {
        key(window, 'Escape');
        await sleep(20);
        check(!f.closePin && hint.textContent.includes('窗口暂时无法关闭'), '关闭失败时未提示或误关闭 ' + hint.textContent);
        key(window, 'Escape');
        await sleep(20);
        check(f.closePin?.id === '7', '关闭失败后无法再次关闭');
      } else if (scenario.action === 'edit') {
        // 固定后默认隐藏工具条：悬停不弹出，右键唤醒后才随悬停显示。
        mouse(window, 'mousemove', 160, 120);
        await sleep(20);
        check(bar.classList.contains('hidden'), '固定后默认应隐藏工具条');
        check(hint.textContent.includes('右键'), '固定后未提示右键显示工具条 ' + hint.textContent);
        window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
        await sleep(20);
        check(!bar.classList.contains('hidden') && !f.menuPin, '右键未唤醒工具条或误弹菜单 ' + JSON.stringify(f.menuPin));
        check(hint.textContent.includes('工具条已显示'), '右键唤醒未提示 ' + hint.textContent);
        mouse(window, 'mousemove', 150, 110);
        await sleep(15);
        check(!bar.classList.contains('hidden'), '唤醒后工具条应保持显示');
        $('#pinBar [data-action="edit"]').click();
        await sleep(20);
        check(f.editPin?.id === '7', '工具条编辑贴图未通知原生层 ' + JSON.stringify(f.editPin));
        check(bar.classList.contains('hidden'), '进入编辑后工具条未隐藏');
      } else if (scenario.action === 'toolbar') {
        mouse(window, 'mousemove', 160, 120);
        await sleep(20);
        check(bar.classList.contains('hidden'), '固定后默认应隐藏工具条');
        window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
        await sleep(20);
        check(!bar.classList.contains('hidden') && !f.menuPin, '右键未唤醒工具条或误弹菜单');
        mouse(window, 'mousemove', 150, 110);
        await sleep(15);
        check(!bar.classList.contains('hidden') && bar.offsetWidth > 0, '唤醒后悬停未显示贴图工具条');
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
        // 默认隐藏工具条：第一次右键唤醒工具条，第二次右键才打开原生菜单。
        window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
        await sleep(20);
        check(!bar.classList.contains('hidden') && !f.menuPin, '第一次右键应只唤醒工具条 ' + JSON.stringify(f.menuPin));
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
        // 编辑完成或取消后收到 pin-reload：重新读取贴图并刷新。
        f.listeners['pin-reload']({ payload: null });
        await waitFor(() => hint.textContent.includes('贴图已更新'), '收到 pin-reload 后未刷新贴图');
        check(f.pinImages >= 2, '刷新贴图未重新读取图片');
        check(img.style.transform.includes('rotate(90deg)') && img.style.opacity === '0.5', '刷新贴图后变换或透明度丢失 ' + img.style.transform);
        f.copy = null;
        menu('copy');
        await sleep(20);
        check(f.copy?.dataUrl.startsWith('data:image/png;base64,'), '菜单复制未发送图片');
        menu('save');
        await sleep(20);
        check(/^截图-\d{8}-\d{6}\.png$/.test(f.save?.name || '') && f.save.dataUrl.startsWith('data:image/png;base64,'), '菜单另存为未发送图片');
        menu('edit');
        await sleep(20);
        check(f.editPin?.id === '7', '菜单编辑贴图未通知原生层 ' + JSON.stringify(f.editPin));
        check(bar.classList.contains('hidden'), '进入编辑后工具条未隐藏');
        menu('close');
        await sleep(20);
        check(f.closePin?.id === '7', '菜单关闭未关闭贴图窗口');
      } else if (scenario.action === 'double') {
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
        // 拖动过之后紧接着再点一下不应被误判为双击关闭。
        await sleep(60);
        mouse(img, 'mousedown', 50, 50, { screenX: startX, screenY: startY, buttons: 1 });
        await sleep(20);
        check(!f.closePin, '拖动后快速再点被误判为双击关闭');
        mouse(window, 'mouseup', 50, 50, { screenX: startX, screenY: startY, buttons: 0 });
        await sleep(30);
        // 380ms 内连续两次按下（未拖动）关闭。
        mouse(img, 'mousedown', 50, 50, { screenX: startX, screenY: startY, buttons: 1 });
        await sleep(20);
        check(f.closePin?.id === '7', '连续两次点击未关闭贴图窗口');
      } else if (scenario.action === 'dblclick') {
        // 系统双击（第二次按下 detail = 2）关闭。
        mouse(img, 'mousedown', 50, 50, { screenX: 500, screenY: 400, buttons: 1, detail: 1 });
        await sleep(20);
        mouse(window, 'mouseup', 50, 50, { screenX: 500, screenY: 400, buttons: 0 });
        await sleep(30);
        mouse(img, 'mousedown', 50, 50, { screenX: 500, screenY: 400, buttons: 1, detail: 2 });
        await sleep(20);
        check(f.closePin?.id === '7', '系统双击未关闭贴图窗口');
      } else if (scenario.action === 'keys') {
        key(window, 'e');
        await sleep(20);
        check(f.editPin?.id === '7', '快捷键 E 未进入编辑贴图');
        key(window, 'Delete');
        await sleep(20);
        check(f.closePin?.id === '7', 'Delete 未关闭贴图窗口');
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
  { page: 'capture', action: 'shapes', size: '1200,800', budget: 20000 },
  { page: 'capture', action: 'edit', size: '1200,800', budget: 10000 },
  { page: 'capture', action: 'editcancel', size: '1200,800', budget: 8000 },
  { page: 'capture', action: 'translate', size: '1200,800', budget: 20000 },
  { page: 'capture', action: 'translateauto', size: '1200,800', budget: 10000 },
  { page: 'capture', action: 'translatemode', size: '1200,800', budget: 10000 },
  { page: 'pin', action: 'double', size: '320,240', budget: 6000 },
  { page: 'pin', action: 'dblclick', size: '320,240', budget: 5000 },
  { page: 'pin', action: 'toolbar', size: '320,240', budget: 6000 },
  { page: 'pin', action: 'menu', size: '320,240', budget: 8000 },
  { page: 'pin', action: 'edit', size: '320,240', budget: 6000 },
  { page: 'pin', action: 'keys', size: '320,240', budget: 5000 },
  { page: 'pin', action: 'closefail', size: '320,240', budget: 6000 },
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
