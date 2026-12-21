#!/usr/bin/env node
// 在一次性浏览器配置中验证桌面交互。测试桥只存在于临时副本，禁止读写真实系统剪贴板。
import {cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL, fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../build/desktop',import.meta.url));
const browser = process.env.CHROMIUM || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome'
].find(file=>existsSync(file));
assert.ok(browser,'找不到用于界面测试的浏览器，请指定 CHROMIUM');

/** 在临时页面注入虚构的原生命令，只允许测试用到的几种调用。 */
function bridge(mac) {
  Object.defineProperty(navigator,'platform',{value:mac?'MacIntel':'Win32'});
  const listeners = {};
  const binding = 'Control+Alt+Space';
  window.fixture = {mac,listeners,samples:0,queries:0};
  window.__TAURI__ = {
    event:{listen:async(name,fn)=>{listeners[name]=fn;}},
    core:{invoke:async(cmd,args)=>{
      switch(cmd) {
        case 'get_login_item': return {enabled:false};
        case 'get_shortcut': return {binding};
        case 'set_shortcut': listeners['shortcut-changed']({payload:{binding:args.binding}});return;
        case 'system_snapshot':
          ++window.fixture.samples;
          return {cpu:24,memoryTotal:8*2**30,memoryUsed:2**30,diskTotal:64*2**30,diskUsed:20*2**30};
        case 'clipboard_thumbnail':
          return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=#'+args.id;
        case 'clipboard_list':
          ++window.fixture.queries;
          if (args.afterId === 100) return {items:[{kind:'text',text:'<img onerror=evil()>',source:'新来源',meta:'新内容',
            createdAt:1700000001000,id:101,pinned:false,matched:true}],retained:Array.from({length:99},(_,i)=>[i+2,false,true])};
          return {items:Array.from({length:100},(_,i)=>({kind:'text',text:'虚构内容 '+i,source:'测试',meta:'文本',
            createdAt:1700000000000,id:i+1,pinned:false,matched:true}))};
        default: throw Error('意外调用 '+cmd);
      }
    }}
  };
}

/** 通过页面事件验证两种键位、懒加载、菜单切换、监控停采和剪贴列表增量渲染。 */
async function exercise() {
  const fixture = window.fixture;
  const sleep = ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const check = (condition,reason)=>{if(!condition) throw Error(reason);};
  const key = (code,modifier=false)=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{
    bubbles:true,code,ctrlKey:modifier&&!fixture.mac,metaKey:modifier&&fixture.mac
  }));
  const nav = id=>document.querySelector('[data-nav="'+id+'"]').click();
  try {
    await sleep(150);
    check(document.querySelectorAll('.tool-row').length===3,'未载入工具入口');
    check(!window.initClipboard && !fixture.queries && !fixture.samples,'首页提前读取数据');
    check(document.querySelector('#binding').textContent===(fixture.mac?'⌃⌥Space':'Ctrl + Alt + Space'),'平台组合键');
    key('ArrowDown'); key('Enter');
    await sleep(250);
    check(document.querySelector('#view-tools.active') && document.querySelector('#pwdOutput').textContent.length>8,'常用工具未初始化');
    key('Digit3',true);
    await sleep(4600);
    check(fixture.samples===3,'定时采样 '+fixture.samples);
    check(document.querySelector('#metric-memory strong').textContent==='12.5%','内存占比');
    fixture.listeners['panel-active']({payload:false});
    await sleep(4400);
    check(fixture.samples===3,'隐藏时仍在采样');
    fixture.listeners['panel-active']({payload:true});
    await sleep(50);
    check(fixture.samples===4,'重新打开后未恢复采样');
    fixture.listeners['launcher-open']({});
    check(document.activeElement.id==='toolSearch','未聚焦搜索');
    key('Digit1',true);
    await sleep(500);
    check(document.querySelector('#clipCount').textContent==='100','完整历史计数');
    check(document.querySelectorAll('.clip-card').length===16,'历史未分批展示');
    const list=document.querySelector('#clipList');
    const previous=list.lastElementChild;
    await fixture.listeners['clipboard-changed']({});
    await sleep(60);
    check(list.firstElementChild===previous && previous.dataset.id==='101','没有复用移出可视列表的文本节点');
    check(previous.querySelector('.clip-text').textContent==='<img onerror=evil()>' && !previous.querySelector('.clip-text img'),'不可信文本被解析为 HTML');
    check(previous.querySelector('.source-name').textContent==='新来源' && previous.querySelector('.clip-meta').textContent==='新内容','复用后残留旧数据');
    // 只保留一个卡片位置，反复改变种类，检查旧缩略图、链接样式和操作编号不会串到新记录。
    const saved=window.CLIP_ITEMS;
    let card;
    for(const [i,kind] of ['text','image','file','link','image','text'].entries()){
      const id=200+i, text=kind==='file'?'示例/<文件>.txt\n另一个文件':'<示例> '+i;
      window.CLIP_ITEMS=[{id,kind,text,source:'虚构',meta:'记录 '+i,createdAt:1700000000000,pinned:false}];
      window.renderClipboard();
      const current=list.firstElementChild;
      check(!card || current===card,'混合记录没有复用已移出的卡片');
      card=current;
      check(card.dataset.kind===kind && +card.dataset.id===id,'复用后类型或编号错误');
      check([...card.querySelectorAll('[data-action]')].every(b=>+b.dataset.id===id),'按钮仍指向旧记录');
      check(card.querySelector('.clip-text').textContent===text && !card.querySelector('.clip-text *'),'复用时解析了正文标签');
      check(Boolean(card.querySelector('.clip-text.link'))===(kind==='link'),'链接样式残留');
      check((card.querySelector('img')?.dataset.thumbnail || '')===(kind==='image'?String(id):''),'图片引用残留');
      if(kind==='file')check(card.querySelector('.clip-title').textContent==='<文件>.txt','多路径文件标题');
    }
    const unchanged=new MutationObserver(()=>{});
    for(const node of document.querySelectorAll('#clipSummary,#clipCount,[data-count]'))unchanged.observe(node,{childList:true});
    window.renderClipboard();
    check(unchanged.takeRecords().length===0,'重复渲染改写了相同的计数或摘要');
    unchanged.disconnect();
    window.CLIP_ITEMS=saved;
    window.renderClipboard();
    list.scrollTop=list.scrollHeight;
    list.dispatchEvent(new Event('scroll'));
    check(document.querySelectorAll('.clip-card').length>=32,'没有加载下一批历史');
    key('KeyK',true);
    const before=fixture.queries;
    fixture.listeners['clipboard-changed']({});
    await sleep(2300);
    check(fixture.queries===before && fixture.samples===4,'非活动页面仍在查询');
    nav('settings');
    document.querySelector('#shortcutRecord').click();
    key('KeyG',true);
    check(document.querySelector('#binding').textContent===(fixture.mac?'⌘G':'Ctrl + G'),'快捷键未更新');
    document.body.dataset.test='pass';
  } catch(error) { document.body.dataset.test='fail '+error.message; }
}

for (const mac of [true,false]) {
  const temp = mkdtempSync(path.join(tmpdir(),'clipnest-ui-'));
  try {
    const app = path.join(temp,'desktop');
    cpSync(root,app,{recursive:true});
    const page = path.join(app,'index.html');
    const content = readFileSync(page,'utf8')
      .replace('<script src="release.js">','<script>('+bridge.toString()+')('+mac+')</script><script src="release.js">')
      .replace('</body>','<script>window.addEventListener("load",'+exercise.toString()+')</script></body>');
    writeFileSync(page,content);
    const result=spawnSync(browser,['--headless','--disable-background-networking','--no-first-run','--disable-sync',
      '--disable-extensions','--allow-file-access-from-files','--window-size=980,660','--virtual-time-budget=18000',
      '--user-data-dir='+path.join(temp,'profile'),'--dump-dom',pathToFileURL(page).href],{encoding:'utf8',timeout:35000});
    const status = result.stdout?.match(/<body[^>]*data-test="([^"]+)"/)?.[1];
    assert.equal(status,'pass',status || result.error?.message || result.stderr.slice(-400));
    console.log('界面模拟通过',mac?'macOS':'Windows');
  } finally { rmSync(temp,{recursive:true,force:true,maxRetries:3}); }
}
