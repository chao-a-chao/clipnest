// 桌面入口与监控的行为测试，使用虚构数据，无需桌面权限。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { tools, matchTools, keyBinding, keyLabel, createSampler } from '../desktop/registry.mjs';

test('按平台列出工具并支持中文用途和英文查找', () => {
  assert.deepEqual(tools.map(x => x.id), ['clipboard', 'tools', 'monitor']);
  assert.equal(matchTools('  CPU ')[0].id, 'monitor');
  assert.equal(matchTools('解压')[0].id, 'tools');
  assert.equal(matchTools('粘贴')[0].id, 'clipboard');
  assert.equal(matchTools('保险箱').length, 0);
  assert.equal(matchTools('').length, 3);
  assert.deepEqual(matchTools('', true).map(x => x.id), ['clipboard', 'tools', 'monitor', 'thermal']);
  assert.equal(matchTools('fan', true)[0].id, 'thermal');
  assert.equal(matchTools('风扇', false).length, 0);
});

test('按平台显示快捷键，单个字母和纯修饰键不会被保存', () => {
  assert.equal(keyBinding({code:'KeyK'}), null);
  assert.equal(keyBinding({code:'ControlLeft',ctrlKey:true}), null);
  assert.equal(keyBinding({code:'KeyK',metaKey:true,shiftKey:true}), 'Shift+Meta+KeyK');
  assert.equal(keyLabel('Control+Alt+Space',false), 'Ctrl + Alt + Space');
  assert.equal(keyLabel('Shift+Meta+KeyK',true), '⇧⌘K');
});

test('慢采样不重叠，离开后不更新、不续订，重新进入可采样', async () => {
  const pending=[], rendered=[], timers=new Map();
  const monitor=createSampler(() => new Promise(resolve=>pending.push(resolve)), value=>rendered.push(value),
    {setTimeout(fn){timers.set(1,fn);return 1;},clearTimeout(id){timers.delete(id);}});
  monitor.start();
  monitor.start();
  assert.equal(pending.length,1);
  monitor.stop();
  pending.shift()({cpu:12});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(timers.size,0);
  assert.equal(rendered.length,0);
  monitor.start();
  pending.shift()({cpu:21});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rendered[0].cpu,21);
  assert.equal(timers.size,1);
  monitor.stop();
  assert.equal(timers.size,0);
});

test('桌面包不包含保险箱示例、模拟填充入口和演示脚本', async ()=>{
  const page=await readFile(new URL('../build/desktop/index.html',import.meta.url),'utf8');
  assert.doesNotMatch(page,/view-vault|fillOverlay|app\.js|wecom-admin|账号保险箱|captchaOverlay/);
  for(const id of ['launcher','view-clipboard','view-tools','view-monitor','shortcutRecord',
    'popupBar','popupMain','popupPin','popupExtra','hw-cpu','popupFan','popupFanModes',
    'popupTabs','view-notes','notesList','noteSearch','noteForm','noteTitle','noteUsername','notePassword',
    'noteMode','noteSubmit','noteFill','noteDelete','noteNew','noteFolder',
    'shotStart','shotShortcut','shotPermissionRow','shotPermission','shotPermissionStatus'])assert.ok(page.includes('id="'+id+'"'));
  assert.ok(page.includes('src="popup.js"') && page.includes('src="notes.js"'));
  assert.ok(page.includes('data-nav="notes"') && page.includes('data-tab="notes"'));
  assert.ok(page.includes('data-shot') && page.includes('data-shot-key'));
});

test('截图页面与资源齐全，工具栏、画布和固定窗口控件存在', async ()=>{
  const capture=await readFile(new URL('../build/desktop/capture.html',import.meta.url),'utf8');
  for(const id of ['shot','shade','sel','selSize','hint','bar','shotEdit','shotPin','shotCopy','shotReset','shotCancel'])
    assert.ok(capture.includes('id="'+id+'"'),'capture.html missing '+id);
  assert.ok(capture.includes('src="capture.js"') && capture.includes('href="shot.css"'));
  const editor=await readFile(new URL('../build/desktop/editor.html',import.meta.url),'utf8');
  for(const id of ['editorBar','editorTools','editorColors','editorWidths','editorUndo','editorRedo',
    'editorCopy','editorSave','editorPin','editorClose','stage','canvas','textInput'])
    assert.ok(editor.includes('id="'+id+'"'),'editor.html missing '+id);
  for(const tool of ['rect','ellipse','line','arrow','pen','marker','text','mosaic','blur','eraser'])
    assert.ok(editor.includes('data-tool="'+tool+'"'),'editor.html missing tool '+tool);
  assert.ok(editor.includes('src="editor.js"'));
  const pin=await readFile(new URL('../build/desktop/pin.html',import.meta.url),'utf8');
  assert.ok(pin.includes('id="pinImg"') && pin.includes('id="pinHint"') && pin.includes('src="pin.js"'));
  assert.ok(pin.includes('滚轮缩放') && pin.includes('右键'),'pin.html hint should mention wheel zoom and context menu');
  const pinScript=await readFile(new URL('../build/desktop/pin.js',import.meta.url),'utf8');
  for(const call of ['shotPinBounds','shotMovePin','shotResizePin','shotSwapPin','shotPinTop','shotPinThrough','shotPinMenu','shotClosePin'])
    assert.ok(pinScript.includes(call),'pin.js missing '+call);
  const shotCss=await readFile(new URL('../build/desktop/shot.css',import.meta.url),'utf8');
  const pinImgRule=shotCss.match(/#pinImg\s*\{[^}]*\}/)?.[0]||'';
  assert.ok(pinImgRule && !/pointer-events\s*:\s*none/.test(pinImgRule),'#pinImg must receive mouse events');
});
