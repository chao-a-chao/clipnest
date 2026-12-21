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
  const binding = mac ? 'Alt+KeyV' : 'Control+Alt+Space';
  window.fixture = {mac,listeners,samples:0,queries:0};
  window.__TAURI__ = {
    event:{listen:async(name,fn)=>{listeners[name]=fn;}},
    core:{invoke:async(cmd,args)=>{
      switch(cmd) {
        case 'paste_permission': return Boolean(args.request);
        case 'close_popup': fixture.closed=true; return;
        case 'clipboard_copy': fixture.copied=args.id; return;
        case 'paste_selection': fixture.pastes=(fixture.pastes || 0)+1; return;
        case 'open_main': fixture.main=(fixture.main || 0)+1; return;
        case 'set_popup_pinned': fixture.pinned=args.pinned; return;
        case 'set_popup_hold': fixture.hold=args.hold; return;
        case 'get_login_item': return {enabled:false};
        case 'get_shortcut': return {binding};
        case 'set_shortcut': listeners['shortcut-changed']({payload:{binding:args.binding}});return;
        case 'check_update': return fixture.update ?? null;
        case 'install_update':
          fixture.installVersion = args.version;
          await new Promise(resolve=>setTimeout(resolve,30));
          if (fixture.installError) throw Error('更新包签名验证失败');
          return;
        case 'thermal_control': {
          if (!mac) throw Error('Windows 不能调用 AppleSMC');
          const fixture = window.fixture;
          (fixture.thermal ||= []).push(args.request.action);
          if (args.request.action==='apply') fixture.plan=args.request.plan;
          if (args.request.action==='auto') fixture.plan=undefined;
          if (args.request.action==='register') fixture.service='enabled';
          if (args.request.action==='uninstall') { fixture.service='available'; fixture.plan=undefined; }
          return {service:fixture.service || 'enabled', cpu:49.6, gpu:41.5, soc:47.2, battery:32.7,
            plan:fixture.plan, fans:fixture.fans ?? [{rpm:1840,min:1200,max:5600,manual:!!fixture.plan},
              {rpm:1710,min:1100,max:5100,manual:!!fixture.plan}]};
        }
        case 'system_snapshot':
          ++window.fixture.samples;
          return {cpu:window.fixture.samples===1 ? null : 24, memoryTotal:8*2**30,memoryUsed:2**30,
            diskTotal:64*2**30,diskUsed:20*2**30,network:window.fixture.samples===1 ? null :
              {downloadBytesPerSecond:13000,uploadBytesPerSecond:72000},
            device:{hostName:'Test-Mac',osName:'macOS 15.1',cpuBrand:'Apple M3',cpuCores:10,cpuArch:'arm64'}};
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
    if (window.clipnestPopup) {
      await sleep(300);
      const list=$('#clipList');
      const first=list.firstElementChild;
      check($('#view-clipboard.active') && !$('.sidebar').offsetWidth,'浮窗显示了工具箱');
      check($('.popup-bar').offsetWidth>0 && $('#popupMain').offsetWidth>0 && $('#popupPin').offsetWidth>0,'悬浮窗缺少主界面或固定按钮');
      check($('#popupExtra').offsetWidth>0 && $('#hw-cpu').offsetWidth>0,'悬浮窗未显示本机硬件');
      check(first && first.offsetTop===list.children[1].offsetTop && list.children[2].offsetTop>first.offsetTop,'浮窗双列布局错误');
      check(first.getBoundingClientRect().left>=0 && list.children[1].getBoundingClientRect().right<=500,'卡片超出浮窗');
      check(list.children[3].getBoundingClientRect().bottom<=list.getBoundingClientRect().bottom,'第二行卡片未完整显示');
      check($('#popupExtra').getBoundingClientRect().bottom<=700,'硬件与风扇区域超出悬浮窗');
      first.querySelector('[data-action="copy"]').click();
      await sleep(20);
      check(fixture.copied===Number(first.dataset.id) && !fixture.pastes,'复制按钮误触发粘贴');
      for (const [direction,index] of [['Right',1],['Down',3],['Left',2],['Up',0]]) {
        key('Arrow'+direction);
        check(list.children[index].classList.contains('selected'),'选中位置错误 '+direction);
      }
      for(let i=0;i<8;i++) key('ArrowDown');
      check(list.children[16]?.classList.contains('selected') && list.scrollTop>0,'跨批次移动失败');
      key('Enter'); key('Enter');
      await sleep(20);
      check(fixture.pastes===1 && fixture.copied===Number(list.children[16].dataset.id),'未粘贴选中记录或重复粘贴');

      // 顶栏：主界面与固定悬浮窗
      $('#popupMain').click(); await sleep(10);
      check(fixture.main===1,'主界面按钮未请求打开主窗口');
      $('#popupPin').click(); await sleep(10);
      check(fixture.pinned===true && $('#popupPin').getAttribute('aria-pressed')==='true','固定悬浮窗未通知原生层');
      fixture.listeners['popup-pinned']({payload:false});
      check($('#popupPin').getAttribute('aria-pressed')==='false','固定状态未跟随原生层复位');
      $('#popupPin').click(); await sleep(10);
      check(fixture.pinned===true && $('#popupPin').getAttribute('aria-pressed')==='true','复位后无法再次固定');
      $('#popupPin').click(); await sleep(10);
      check(fixture.pinned===false && $('#popupPin').getAttribute('aria-pressed')==='false','无法取消固定悬浮窗');

      // 本机硬件：首个样本等待基线，第二个样本给出 CPU 与网速
      check($('#hw-memory strong').textContent==='12.5%','内存占比');
      check($('#popupDevice').textContent.includes('Test-Mac') && $('#popupDevice').textContent.includes('macOS 15.1'),'设备信息');
      await sleep(2200);
      check($('#hw-cpu strong').textContent==='24%' && $('#hw-cpu small').textContent==='Apple M3','CPU 采样');
      check($('#hw-network strong').textContent.includes('13 KB/s') && $('#hw-network small').textContent.includes('72 KB/s'),'网络速率');

      if (fixture.mac) {
        check($('#hw-temp-cpu').textContent==='49.6°C' && $('#hw-temp-gpu').textContent==='41.5°C','芯片温度');
        check($('#popupFans').children.length===2 && $('#popupFanState').textContent==='系统自动','风扇读数');
        $('#popupFanModes [data-mode="manual"]').click();
        check($$('#popupFanEditor input').length===1,'手动模式滑块数量');
        const slider=$('#popupFanEditor input');
        slider.value='60'; slider.dispatchEvent(new Event('input'));
        check(!$('#popupFanApply').classList.contains('hidden'),'修改转速后未显示应用按钮');
        $('#popupFanApply').click(); await sleep(80);
        check(fixture.plan?.mode==='manual' && fixture.plan.rows.length===1 && fixture.plan.rows[0][0]===60,'应用手动转速');
        check($('#popupFanState').textContent.includes('手动') && !$('#popupFanAuto').classList.contains('hidden'),'已应用手动策略');
        $('#popupFanAuto').click(); await sleep(80);
        check(!fixture.plan && $('#popupFanState').textContent==='系统自动','交还系统自动');
        $('#popupFanModes [data-mode="curve"]').click();
        check($$('#popupFanEditor input').length===4,'曲线节点数量');
        const firstKnot=$('#popupFanEditor input');
        firstKnot.value='80'; firstKnot.dispatchEvent(new Event('input'));
        check($('#popupFanApply').disabled,'非法曲线不能写入');
        firstKnot.value='20'; firstKnot.dispatchEvent(new Event('input'));
        $('#popupFanApply').click(); await sleep(80);
        check(fixture.plan?.mode==='curve' && fixture.plan.rows[0][0]===20,'应用智能曲线');
      } else {
        check(!$('#popupFan').offsetWidth && !$('#hwTemps').offsetWidth,'非 macOS 不应显示风扇调节');
        check(!fixture.thermal,'非 macOS 不应读取温控');
      }

      // 隐藏后暂停采样，重新显示恢复
      const samples=fixture.samples;
      fixture.listeners['popup-active']({payload:false});
      await sleep(2300);
      check(fixture.samples===samples,'悬浮窗隐藏后仍在采样');
      fixture.listeners['popup-active']({payload:true});
      await sleep(100);
      check(fixture.samples>samples,'悬浮窗重新显示后未恢复采样');

      key('Escape');
      check(fixture.closed,'没有关闭浮窗');
      document.body.dataset.test='pass';
      return;
    }
    check(!$('#popupBar').offsetWidth && !$('#popupExtra').offsetWidth,'主界面不应显示悬浮窗组件');
    check(document.querySelectorAll('.tool-row').length===(fixture.mac?4:3),'未载入平台工具入口');
    const thermalRow = '#results [data-nav="thermal"]';
    check(Boolean($(thermalRow))===fixture.mac,'温控未按平台显示在主页列表');
    if (fixture.mac) {
      const footer = $('.row-foot').getBoundingClientRect();
      check(footer.bottom <= $('#launcher').getBoundingClientRect().bottom,'主页四项工具未在最小窗口内显示');
    }
    check(!window.initClipboard && !fixture.queries && !fixture.samples,'首页提前读取数据');
    check(document.querySelector('#binding').textContent===(fixture.mac?'⌥V':'Ctrl + Alt + Space'),'平台组合键');
    key('ArrowDown'); key('Enter');
    await sleep(250);
    check(document.querySelector('#view-tools.active') && document.querySelector('#pwdOutput').textContent.length>8,'常用工具未初始化');
    key('Digit3',true);
    await sleep(500);
    check(document.querySelectorAll('#metrics .metric').length===4,'监控应有四张资源卡');
    check(document.querySelector('#metric-cpu strong').textContent==='—','首个样本不应显示虚构 CPU 占比');
    check(document.querySelector('#metric-network strong').textContent==='—','首次采样不显示虚构网速');
    await sleep(4100);
    check(fixture.samples===3,'定时采样 '+fixture.samples);
    check(document.querySelector('#metric-memory strong').textContent==='12.5%','内存占比');
    check(document.querySelector('#metric-network strong').textContent==='13KB/s' &&
      document.querySelector('#metric-network small').textContent.includes('72 KB/s'),'下载和上传速率');
    check(document.querySelector('#metric-cpu .monitor-bars').children.length===30,'最近一分钟柱状图');
    check(document.querySelector('#cpuTrendLine').getAttribute('points').split(' ').length===2,'只绘制真实 CPU 样本');
    check(document.querySelector('#cpuTrendStats').textContent.includes('24%'),'CPU 趋势统计');
    check(document.querySelector('#view-monitor').scrollHeight<=document.querySelector('#view-monitor').clientHeight+1,'监控页在最小窗口溢出');
    fixture.listeners['panel-active']({payload:false});
    check(!document.querySelector('#cpuTrendLine').hasAttribute('points'),'隐藏后清空曲线');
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
    await sleep(20);
    $('#update').click(); await sleep(20);
    check($('#updateStatus').textContent === '已经是最新版本' && !fixture.installVersion,'当前版本误触发更新');
    fixture.update = {version:'9.1.0'};
    $('#update').click(); await sleep(60);
    check($('#confirmTitle').textContent.includes('9.1.0') && !fixture.installVersion,'确认前启动了下载');
    $('#confirmCancel').click();
    check(!fixture.installVersion,'取消后仍启动了下载');
    fixture.installError = true;
    $('#update').click(); await sleep(60);
    $('#confirmOk').click();
    check($('#update').disabled && $('#updateStatus').textContent.includes('正在下载'),'下载过程中可重复点击');
    await sleep(60);
    check(fixture.installVersion === '9.1.0' && !$('#update').disabled && $('#updateStatus').textContent.includes('签名'),
      '失败后未显示原因或无法重试');
    check($('#pastePermissionRow').classList.contains('hidden')!==fixture.mac,'授权提示平台不符');
    if (fixture.mac) {
      check(!$('#pastePermission').disabled && $('#pastePermissionStatus').textContent.includes('尚未授权'),'缺少授权指引');
      $('#pastePermission').click();
      await sleep(20);
      check($('#pastePermission').disabled && $('#pastePermission').textContent==='已授权','授权状态未更新');
    }
    document.querySelector('#shortcutRecord').click();
    key('KeyG',true);
    check(document.querySelector('#binding').textContent===(fixture.mac?'⌘G':'Ctrl + G'),'快捷键未更新');
    check(!fixture.thermal,'未进入温控页就开始读取硬件');
    check(!$('#view-settings [data-nav="thermal"]'),'设置页仍有温控入口');
    if (fixture.mac) {
      nav('launcher');
      // 从默认列表用方向键及回车打开，搜索前后通过同一注册项定位工具。
      key('ArrowUp'); key('Enter');
      await sleep(400);
      check($('#probe-gpu').textContent==='41.5°C' && $('#fanMeters').children.length===2,'温度及双风扇');
      check(document.activeElement.id==='thermalTitle','打开温控后焦点仍留在主页');
      $('#fanModes [data-mode="curve"]').click();
      $('#linkFans input').click();
      check($$('#fanEditor input').length===8,'双风扇独立曲线');
      const point=$('#fanEditor input');
      check($('#fanApply').getBoundingClientRect().bottom <= $('#view-thermal').getBoundingClientRect().bottom,
        '最小窗口看不到应用曲线按钮');
      point.value='80'; point.dispatchEvent(new Event('input'));
      check($('#fanApply').disabled && !fixture.plan,'非法曲线不能写入');
      point.value='20'; point.dispatchEvent(new Event('input'));
      $('#fanApply').click(); await sleep(80);
      check(fixture.plan?.rows.length===2 && fixture.plan.rows[0][0]===20 && fixture.plan.rows[1][0]===15,'应用独立曲线');
      check($('#fanApply').classList.contains('hidden') && !$('#fanAuto').classList.contains('hidden'),'已生效曲线仍要求应用或无法直接交还');
      $('#fanModes [data-mode="manual"]').click();
      check($('#fanState').textContent.includes('智能曲线') && $('#strategyLabel').textContent==='待应用策略','草稿覆盖了当前温控状态');
      $('#linkFans input').click();
      $('#fanApply').click(); await sleep(80);
      check(fixture.plan?.mode==='manual' && fixture.plan.rows.length===1,'联动手动');
      $('#fanAuto').click(); await sleep(80);
      check(!fixture.plan && $('#fanState').textContent==='系统自动','恢复系统自动');
      fixture.service='available';
      fixture.listeners['panel-active']({payload:false});
      fixture.listeners['panel-active']({payload:true}); await sleep(50);
      check(!$('#thermalAuthorize').classList.contains('hidden'),'ad-hoc 授权入口');
      $('#thermalAuthorize').click();
      check(!fixture.thermal.includes('register'),'确认前未安装助手');
      $('#confirmOk').click(); await sleep(80);
      check(fixture.service==='enabled' && !fixture.plan && !$('#thermalUninstall').classList.contains('hidden'),'授权后没有自动调速');
      fixture.service='update';
      fixture.listeners['panel-active']({payload:false});
      fixture.listeners['panel-active']({payload:true}); await sleep(50);
      check($('#thermalAuthorize').textContent==='重新授权','升级后重新授权');
      $('#thermalAuthorize').click(); $('#confirmOk').click(); await sleep(80);
      $('#thermalUninstall').click(); $('#confirmOk').click(); await sleep(80);
      check(fixture.service==='available' && fixture.thermal.includes('uninstall'),'移除温控助手');
      fixture.service='unsigned';
      fixture.listeners['panel-active']({payload:false});
      fixture.listeners['panel-active']({payload:true}); await sleep(50);
      $('#fanModes [data-mode="manual"]').click();
      check($('#fanApply').classList.contains('hidden') && $('#fanMessage').textContent.includes('签名') &&
        $('#strategyLabel').textContent==='策略预览','未签名禁写');
      fixture.fans=[];
      fixture.listeners['panel-active']({payload:false});
      fixture.listeners['panel-active']({payload:true}); await sleep(50);
      check($('.fan-controls').classList.contains('hidden') && $('#fanState').textContent.includes('没有内置风扇'),'无风扇');
      nav('launcher');
      const calls = fixture.thermal.length;
      await sleep(2100);
      check(calls===fixture.thermal.length,'离开后仍在读取温度');
      const search = $('#toolSearch');
      search.value = '风扇';
      search.dispatchEvent(new Event('input'));
      check($$('#results button').length===1 && $(thermalRow),'主页搜索无法找到温控');
      $(thermalRow).click(); await sleep(80);
      check($('#view-thermal').classList.contains('active'),'主页工具列表无法点击打开温控');
    }
    nav('settings');
    fixture.installError = false;
    $('#update').click(); await sleep(60);
    $('#confirmOk').click(); await sleep(60);
    check($('#update').disabled && $('#updateStatus').textContent.includes('正在重启'),'安装成功时未显示重启状态');
    document.body.dataset.test='pass';
  } catch(error) { document.body.dataset.test='fail '+error.message; }
}

for (const mac of [true,false]) for (const popup of [false,true]) {
  const temp = mkdtempSync(path.join(tmpdir(),'clipnest-ui-'));
  try {
    const app = path.join(temp,'desktop');
    cpSync(root,app,{recursive:true});
    const page = path.join(app,'index.html');
    const content = readFileSync(page,'utf8')
      .replace('</head>',popup?'<style>body { width:500px; height:700px; }</style></head>':'</head>')
      .replace('<script src="release.js">','<script>window.clipnestPopup='+popup+';('+bridge.toString()+')('+mac+')</script><script src="release.js">')
      .replace('</body>',()=>'<script>window.addEventListener("load",'+exercise.toString()+')</script></body>');
    writeFileSync(page,content);
    const result=spawnSync(browser,['--headless','--disable-background-networking','--no-first-run','--disable-sync',
      '--disable-extensions','--allow-file-access-from-files',popup?'--window-size=500,700':'--window-size=980,660','--virtual-time-budget=21000',
      '--user-data-dir='+path.join(temp,'profile'),'--dump-dom',pathToFileURL(page).href],{encoding:'utf8',timeout:35000});
    const status = result.stdout?.match(/<body[^>]*data-test="([^"]+)"/)?.[1];
    assert.equal(status,'pass',status || result.error?.message || result.stderr.slice(-400));
    console.log('界面模拟通过',mac?'macOS':'Windows',popup?'浮窗':'工具箱');
  } finally { rmSync(temp,{recursive:true,force:true,maxRetries:3}); }
}
