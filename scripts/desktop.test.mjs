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
    'popupBar','popupMain','popupPin','popupStatus','popupExtra','hw-cpu','popupFan','popupFanModes',
    'popupTabs','view-notes','notesList','noteSearch','noteForm','noteTitle','noteUsername','notePassword',
    'noteMode','noteSubmit','noteFill','noteDelete','noteNew','noteFolder',
    'view-hardware','view-fan','popupFoot','popupSettings','popupQuit','quickFoot','quickPinKey',
    'hardwareTitle','fanTitle','popupDevice','hwTemps','popupFanEditor','popupFanApply','popupFanAuto',
    'shotStart','shotShortcut','shotShortcutRecord','shotShortcutHint','shotPermissionRow','shotPermission','shotPermissionStatus'])assert.ok(page.includes('id="'+id+'"'),'desktop page missing '+id);
  assert.ok(page.includes('src="popup.js"') && page.includes('src="notes.js"'));
  assert.ok(page.includes('data-nav="notes"') && page.includes('data-tab="notes"'));
  assert.ok(page.includes('data-tab="hardware"') && page.includes('data-tab="fan"'));
  assert.ok(page.includes('data-shot') && page.includes('data-shot-key'));
});

test('悬浮窗分为快捷键剪贴板与菜单栏完整面板，原生层提供磨砂、深链与退出', async ()=>{
  const desktop=await readFile(new URL('../build/desktop/desktop.mjs',import.meta.url),'utf8');
  for(const token of ["clipnestPopupMode === 'full'", "mode-", 'mac-glass', "code === 'KeyP'", 'toggleSelectedClipPin','takeLaunchView','launcher-open'])
    assert.ok(desktop.includes(token),'desktop.mjs missing '+token);
  const popup=await readFile(new URL('../build/desktop/popup.js',import.meta.url),'utf8');
  for(const token of ['popupSettings', 'quitApp', "openMain', { view: null }", "openMain', { view: 'settings' }", "openMain', { view: 'thermal' }", 'popupFanFull', 'showStatus', 'hw-bar'])
    assert.ok(popup.includes(token),'popup.js missing '+token);
  const clipboard=await readFile(new URL('../build/desktop/clipboard.js',import.meta.url),'utf8');
  assert.ok(clipboard.includes("clipnestPopupMode === 'clipboard'") && clipboard.includes('toggleSelectedClipPin'),'clipboard.js missing popup shortcuts');
  assert.ok(clipboard.includes('const step = {ArrowUp:-1, ArrowDown:1, ArrowLeft:-1, ArrowRight:1}'),'clipboard.js should navigate single column');
  const css=await readFile(new URL('../build/desktop/desktop.css',import.meta.url),'utf8');
  for(const rule of ['.mode-clipboard .clip-card.selected', '.mode-full .popup-tabs', '.quick-foot', '.popup-foot', 'html.mac-glass body.quick-popup'])
    assert.ok(css.includes(rule),'desktop.css missing '+rule);
  const panel=await readFile(new URL('../src-tauri/src/panel.rs',import.meta.url),'utf8');
  for(const token of ['CLIPBOARD_SIZE','FULL_PANEL_SIZE','window.clipnestPopupMode = \'full\'','window.clipnestPopupMode = \'clipboard\'',
    'struct LaunchView','fn open_main','fn take_launch_view','fn quit_app','apply_vibrancy','transparent(true)','launcher-open','"clipboard" | "thermal"'])
    assert.ok(panel.includes(token),'panel.rs missing '+token);
  const macos=await readFile(new URL('../src-tauri/src/macos.rs',import.meta.url),'utf8');
  assert.ok(macos.includes('pub fn apply_vibrancy') && macos.includes('NSVisualEffectMaterial::Popover'),'macos.rs missing vibrancy');
  const windows=await readFile(new URL('../src-tauri/src/windows.rs',import.meta.url),'utf8');
  assert.ok(windows.includes('pub fn apply_vibrancy'),'windows.rs missing apply_vibrancy stub');
  const cargo=await readFile(new URL('../src-tauri/Cargo.toml',import.meta.url),'utf8');
  assert.ok(cargo.includes('window-vibrancy'),'Cargo.toml missing window-vibrancy');
});

test('截图页面与资源齐全，就地标注工具栏、放大镜和贴图工具条存在', async ()=>{
  const capture=await readFile(new URL('../build/desktop/capture.html',import.meta.url),'utf8');
  for(const id of ['shot','annot','shade','sel','selSize','shapeSel','magnifier','magCanvas','magPos','magColor','magSize',
    'hint','bar','shotTools','toolColor','toolWidth','colorPop','widthPop','shotColors','shotWidths',
    'shotUndo','shotRedo','shotPin','shotDone','shotSave','shotCopy','shotCancel','textInput','toast'])
    assert.ok(capture.includes('id="'+id+'"'),'capture.html missing '+id);
  // Snipaste 式标注：不再有独立的选择工具，任何绘制工具下都可悬停/点击选中已有标注。
  for(const tool of ['rect','ellipse','line','arrow','pen','marker','text','mosaic','blur','eraser'])
    assert.ok(capture.includes('data-tool="'+tool+'"'),'capture.html missing tool '+tool);
  assert.ok(!capture.includes('data-tool="select"'),'capture.html should not keep a separate select tool');
  for(const handle of ['nw','n','ne','e','se','s','sw','w','p1','p2','rotate'])
    assert.ok(capture.includes('data-shape-handle="'+handle+'"'),'capture.html missing shape handle '+handle);
  assert.ok(capture.includes('src="capture.js"') && capture.includes('href="shot.css"'));
  assert.ok(!capture.includes('editor.js'),'capture.html should not reference a separate editor page');
  const captureScript=await readFile(new URL('../build/desktop/capture.js',import.meta.url),'utf8');
  for(const call of ['shotSource','shotOverlayReady','shotCopy','shotSave','shotPin','shotCancel',
    'shotEditState','shotEditDone','shotEditCancel'])
    assert.ok(captureScript.includes(call),'capture.js missing '+call);
  assert.ok(!captureScript.includes('shotOpenEditor'),'capture.js should annotate in place');
  assert.ok(!captureScript.includes("'select'"),'capture.js should not reference the removed select tool');
  assert.ok(captureScript.includes("tool === 'text' && shapes[index].type === 'text'"),'capture.js text tool should edit existing text on click');
  for(const fn of ['hitShape','beginShapeDrag','updateShapeDrag','applyStyleToSelection','openText','doneEdit','cancelEdit'])
    assert.ok(captureScript.includes('function '+fn),'capture.js missing '+fn);
  const pin=await readFile(new URL('../build/desktop/pin.html',import.meta.url),'utf8');
  for(const id of ['pinImg','pinBar','pinHint','opacityPop','opacityRange','opacityValue','pinTopBtn'])
    assert.ok(pin.includes('id="'+id+'"'),'pin.html missing '+id);
  for(const action of ['rotate','fliph','flipv','opacity','through','top','reset','edit','copy','save','close','collapse'])
    assert.ok(pin.includes('data-action="'+action+'"'),'pin.html missing action '+action);
  assert.ok(pin.includes('src="pin.js"'));
  const pinScript=await readFile(new URL('../build/desktop/pin.js',import.meta.url),'utf8');
  for(const call of ['shotPinBounds','shotMovePin','shotResizePin','shotSwapPin','shotPinTop','shotPinThrough','shotPinMenu','shotClosePin','shotEditPin'])
    assert.ok(pinScript.includes(call),'pin.js missing '+call);
  assert.ok(pinScript.includes('collapseBar') && pinScript.includes('wakeBar'),'pin.js missing toolbar collapse/wake');
  assert.ok(pinScript.includes('pin-reload') && pinScript.includes('function reload'),'pin.js missing reload after editing');
  assert.ok(pinScript.includes('collapsed: true'),'pin.js toolbar should be hidden by default after pinning');
  assert.ok(pinScript.includes("key === 'e'") && pinScript.includes("event.key === 'Delete'"),'pin.js missing edit/delete shortcuts');
  assert.ok(pinScript.includes('lastDown = -Infinity'),'pin.js should reset double-click detection after dragging');
  assert.ok(pin.includes('收起工具条') && pin.includes('右键图片可再次显示'),'pin.html should describe toolbar collapse');
  assert.ok(pin.includes('右键显示工具条') || pinScript.includes('右键显示工具条'),'pin should hint right-click reveals the toolbar');
  const shotCss=await readFile(new URL('../build/desktop/shot.css',import.meta.url),'utf8');
  const pinImgRule=shotCss.match(/#pinImg\s*\{[^}]*\}/)?.[0]||'';
  assert.ok(pinImgRule && !/pointer-events\s*:\s*none/.test(pinImgRule),'#pinImg must receive mouse events');
  assert.ok(/\.pin-bar\s*\{/.test(shotCss) && /\.magnifier\s*\{/.test(shotCss),'shot.css missing pin toolbar or magnifier');
  assert.ok(/\.shape-sel\s*\{/.test(shotCss) && /\.shape-sel\[data-kind="text"\]/.test(shotCss),'shot.css missing shape selection handles');
  assert.ok(/\[data-shape-handle="rotate"\]/.test(shotCss),'shot.css missing text rotate handle');
});

test('原生层提供贴图编辑、关闭全部贴图与托盘兜底', async ()=>{
  const shot=await readFile(new URL('../src-tauri/src/shot.rs',import.meta.url),'utf8');
  for(const fn of ['pub fn shot_edit_state','pub fn shot_edit_pin','pub fn shot_edit_done','pub fn shot_edit_cancel',
    'pub fn shot_close_pins','fn close_pins','fn show_pin','fn capture_window'])
    assert.ok(shot.includes(fn),'shot.rs missing '+fn);
  assert.ok(shot.includes('编辑贴图'),'shot.rs pin menu missing edit entry');
  assert.ok(shot.includes('pin-reload'),'shot.rs missing pin reload event');
  assert.ok(shot.includes('shot_close_pin') && shot.includes('pin-{id}'),'shot.rs missing pin window handling');
  const panel=await readFile(new URL('../src-tauri/src/panel.rs',import.meta.url),'utf8');
  for(const cmd of ['shot_close_pins','shot_edit_state','shot_edit_pin','shot_edit_done','shot_edit_cancel'])
    assert.ok(panel.includes(cmd),'panel.rs missing '+cmd);
  assert.ok(panel.includes('Signal::ClosePins'),'panel.rs missing ClosePins signal');
  const tray=await readFile(new URL('../src-tauri/src/tray.rs',import.meta.url),'utf8');
  assert.ok(tray.includes('关闭全部贴图') && tray.includes('closePins:'),'tray.rs missing close all pins item');
  const winTray=await readFile(new URL('../src-tauri/src/windows_tray.rs',import.meta.url),'utf8');
  assert.ok(winTray.includes('关闭全部贴图') && winTray.includes('close-pins'),'windows_tray.rs missing close all pins item');
  const resident=await readFile(new URL('../src-tauri/src/resident.rs',import.meta.url),'utf8');
  assert.ok(resident.includes('ClosePins'),'resident.rs missing ClosePins signal');
  const macos=await readFile(new URL('../src-tauri/src/macos.rs',import.meta.url),'utf8');
  assert.ok(macos.includes('pub fn activate_app'),'macos.rs missing activate_app');
  assert.ok(/if !has_overlays\(app\) \{\r?\n\s+restore_origin\(app\);/.test(shot),'shot.rs should restore main window only after all overlays close');
  // 贴图同时写入剪贴板并取消主界面恢复，关闭贴图后不再弹回主窗口。
  const pinFn=shot.match(/pub fn shot_pin[\s\S]*?\n\}/)?.[0]||'';
  assert.ok(pinFn.includes('origin_main.store(false'),'shot_pin should cancel main window restore');
  assert.ok(pinFn.includes('Clipboard::write(Content::Image(bytes), crate::WriteMode::Record)'),'shot_pin should copy the pinned image to clipboard');
});
