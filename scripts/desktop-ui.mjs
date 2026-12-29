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
  const shot = mac ? 'Meta+Shift+KeyA' : 'Control+Alt+KeyA';
  const translate = mac ? 'Alt+Shift+KeyA' : 'Control+Alt+KeyT';
  window.fixture = {mac,listeners,binding,shot,translate,samples:0,queries:0,saved:[],deleted:[],fills:[],copiedText:[],
    pins:[],mainViews:[],closed:0,takeViews:0,launchView:null,ocr:[],translateSecrets:{},savedTranslate:[],translations:0,
    items:Array.from({length:24},(_,i)=>({
      kind:i%7===2?'image':i%7===4?'link':'text',
      text:i%7===2?'截屏 2026-12-24 15.38.41':i%7===4?'https://github.com/chao-eng/CalmBar':'虚构内容 '+i,
      source:i%3===0?'Safari':i%3===1?'终端':'备忘录',meta:'文本',
      createdAt:1700000000000+i*1000,id:i+1,pinned:false,matched:true,
      ocr:'',ocrDone:i%7!==2})),
    notes:[
      {id:'n1',title:'商家后台（测试）',username:'merchant@test.local',password:'Test@123456',note:'测试环境',mode:'auto',submit:false,updatedAt:2000,lastUsedAt:0},
      {id:'n2',title:'微信开发者工具',username:'dev@test.local',password:'Dev#2026',note:'',mode:'both',submit:true,updatedAt:1000,lastUsedAt:0}
    ]};
  // 虚构翻译配置与密钥视图：密钥本身不回传给页面，只给出 hasKey 与末四位提示。
  fixture.translateConfig = {version:1,autoTranslate:false,provider:'free',endpoint:'',model:'',appId:'',source:'auto',target:'auto',timeoutSec:15,defaultMode:'compare'};
  const translateView = () => {
    const config = fixture.translateConfig;
    const secret = fixture.translateSecrets[config.provider];
    return {...config,hasKey:Boolean(secret),keyHint:secret ? '••••' + secret.slice(-4) : ''};
  };
  // 虚构网关配置、密钥与历史：密钥只回传末四位提示，统计由历史实时汇总。
  fixture.gateway = {version:1,enabled:false,port:8317,channels:[],models:[]};
  fixture.gatewaySecrets = {server:'',keys:{},proxy:{}};
  fixture.gatewayStatus = {state:'stopped',port:8317,error:null,updatedAt:0};
  fixture.gatewayHistory = [
    {id:1,createdAt:1700000005000,requestId:'gw-1',endpoint:'/v1/chat/completions',protocol:'chat',isStream:true,
      requestedModel:'deepseek-chat',upstreamModel:'deepseek-chat',channelId:'ch-1',channelName:'DeepSeek 主通道',status:'success',
      errorMessage:null,httpStatus:200,inputTokens:12,outputTokens:30,totalTokens:42,tokenSource:'usage',ttftMs:320,generationMs:900,
      durationMs:1250,outputTps:33.3,speedSource:'usage',retryReason:null,clientCancelled:false},
    {id:2,createdAt:1700000001000,requestId:'gw-2',endpoint:'/v1/responses',protocol:'responses',isStream:false,
      requestedModel:'deepseek-chat',upstreamModel:'deepseek-reasoner',channelId:'ch-1',channelName:'DeepSeek 主通道',status:'failed',
      errorMessage:'上游服务异常（500）',httpStatus:500,inputTokens:8,outputTokens:null,totalTokens:8,tokenSource:'estimated',
      ttftMs:null,generationMs:null,durationMs:420,outputTps:null,speedSource:null,retryReason:'DeepSeek 主通道: 上游服务异常（500）',clientCancelled:false}
  ];
  const gatewayHint = value => value ? (value.length > 4 ? '••••' + value.slice(-4) : '••••') : '';
  const gatewayIssues = config => {
    const issues = [];
    for (const channel of config.channels) {
      if (!channel.name) issues.push({field:'channelName',channelId:channel.id,message:'渠道名称不能为空'});
      if (!/^https?:\/\//.test(channel.baseUrl || '')) issues.push({field:'channelBaseUrl',channelId:channel.id,message:'渠道 Base URL 必须是 http/https 地址'});
      if (!channel.models || !channel.models.length) issues.push({field:'channelModel',channelId:channel.id,message:'至少配置一个上游模型'});
    }
    return issues;
  };
  const gatewayView = () => {
    const config = fixture.gateway;
    const channelSecrets = {};
    for (const channel of config.channels) channelSecrets[channel.id] = {
      hasKey:Boolean(fixture.gatewaySecrets.keys[channel.id]),keyHint:gatewayHint(fixture.gatewaySecrets.keys[channel.id]),
      hasProxyPassword:Boolean(fixture.gatewaySecrets.proxy[channel.id])};
    return {...config,issues:gatewayIssues(config),hasServerKey:Boolean(fixture.gatewaySecrets.server),
      serverKeyHint:gatewayHint(fixture.gatewaySecrets.server),channelSecrets,status:fixture.gatewayStatus,
      endpoint:`http://127.0.0.1:${config.port}/v1`,saved:true};
  };
  window.__TAURI__ = {
    event:{listen:async(name,fn)=>{listeners[name]=fn;}},
    core:{invoke:async(cmd,args)=>{
      switch(cmd) {
        case 'paste_permission': return Boolean(args.request);
        case 'shot_permission': return Boolean(args.request);
        case 'screenshot_capture': fixture.shots=(fixture.shots||0)+1; return;
        case 'close_popup': fixture.closed++; return;
        case 'clipboard_copy': fixture.copied=args.id; return;
        case 'paste_selection': fixture.pastes=(fixture.pastes || 0)+1; return;
        case 'open_main': fixture.mainViews.push(args?.view ?? null); return;
        case 'quit_app': fixture.quit=(fixture.quit || 0)+1; return;
        case 'take_launch_view': {
          fixture.takeViews++;
          const pending = fixture.launchView;
          fixture.launchView = null;
          return pending;
        }
        case 'copy_private': fixture.copiedText.push(args.text); return;
        case 'notes_list': return fixture.notes.slice().sort((a,b)=>b.updatedAt-a.updatedAt);
        case 'notes_save': {
          const note = {...args.note};
          if (!note.id) note.id = 'n' + (fixture.noteSeq = (fixture.noteSeq || 10) + 1);
          note.updatedAt = (fixture.noteClock = (fixture.noteClock || 3000) + 1);
          const index = fixture.notes.findIndex(item=>item.id===note.id);
          if (index >= 0) fixture.notes[index] = note; else fixture.notes.push(note);
          fixture.saved.push(note);
          return note;
        }
        case 'notes_delete': fixture.deleted.push(args.id); fixture.notes = fixture.notes.filter(item=>item.id!==args.id); return;
        case 'notes_location': return '/Users/test/Library/Application Support/app.clipnest.mac/notes/notes.json';
        case 'notes_open_folder': fixture.folder = true; return;
        case 'notes_fill': fixture.fills.push({id:args.id,submit:args.submit}); return '正在回填…';
        case 'set_popup_pinned': fixture.pinned=args.pinned; return;
        case 'set_popup_hold': fixture.hold=args.hold; return;
        case 'get_login_item': return {enabled:false};
        case 'get_shortcut': return {binding:fixture.binding,shot:fixture.shot,translate:fixture.translate};
        case 'set_shortcut': fixture.binding=args.binding;listeners['shortcut-changed']({payload:{binding:fixture.binding,shot:fixture.shot,translate:fixture.translate}});return;
        case 'set_shot_shortcut': fixture.shot=args.binding;listeners['shortcut-changed']({payload:{binding:fixture.binding,shot:fixture.shot,translate:fixture.translate}});return;
        case 'set_translate_shortcut': fixture.translate=args.binding;listeners['shortcut-changed']({payload:{binding:fixture.binding,shot:fixture.shot,translate:fixture.translate}});return;
        case 'shot_translate_mode': return false;
        case 'translate_config_get': return translateView();
        case 'translate_config_set': {
          const config = args.config || {};
          if (!['free','openai','deepl','baidu'].includes(config.provider)) throw Error('不支持的翻译服务');
          if (config.provider==='openai') {
            if (!config.endpoint) throw Error('请填写接口地址');
            if (!/^https:\/\//.test(config.endpoint) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(config.endpoint)) throw Error('接口地址需以 https:// 开头（本机服务可用 http://localhost）');
            if (!config.model) throw Error('请填写模型名称（例如 deepseek-chat）');
          }
          fixture.translateConfig = {...fixture.translateConfig,...config};
          fixture.savedTranslate.push({...config});
          return translateView();
        }
        case 'translate_secret_set': {
          if (!['openai','deepl','baidu'].includes(args.provider)) throw Error('该翻译通道不需要密钥');
          if (!String(args.secret || '').trim()) throw Error('请填写 API Key');
          fixture.translateSecrets[args.provider] = String(args.secret).trim();
          return translateView();
        }
        case 'translate_secret_clear': delete fixture.translateSecrets[args.provider]; return translateView();
        case 'translate_test': {
          const provider = fixture.translateConfig.provider;
          if (provider !== 'free' && !fixture.translateSecrets[provider]) throw Error('翻译服务鉴权失败，请检查 API Key 是否正确');
          return {segments:['你好，这是 ClipNest 翻译测试。'],detectedSource:'en',provider};
        }
        case 'translate_text': {
          fixture.translations++;
          return {segments:(args.segments || []).map(text => '译：' + text),detectedSource:'en',provider:fixture.translateConfig.provider};
        }
        case 'check_update': return fixture.update ?? null;
        case 'install_update':
          fixture.installVersion = args.version;
          await new Promise(resolve=>setTimeout(resolve,30));
          if (fixture.installError) throw Error('更新包签名验证失败');
          return;
        case 'thermal_control': {
          if (!mac) throw Error('Windows 不能调用 AppleSMC');
          const fixture = window.fixture, request = args.request || {};
          (fixture.thermal ||= []).push(request.action);
          const copy = value => value ? JSON.parse(JSON.stringify(value)) : undefined;
          const snapshot = extra => ({service:fixture.service || 'enabled', cpu:49.6, gpu:41.5, soc:47.2, battery:32.7,
            plan:copy(fixture.plan), savedPlan:copy(fixture.savedPlan),
            fans:copy(fixture.fans ?? [{rpm:1840,min:1200,max:5600,manual:!!fixture.plan},
              {rpm:1710,min:1100,max:5100,manual:!!fixture.plan}]), ...extra});
          // 模拟 Rust 侧记住策略：应用成功才保存；交还系统或移除助手时清除；
          // 同一常驻会话内已接管过就不再自动恢复（thermalRestored 相当于本次会话的恢复标记）。
          // 授权/重新授权后的恢复不受会话标记限制（与 Rust 侧 register 分支一致）。
          const restore = (always = false) => {
            if ((fixture.service || 'enabled') !== 'enabled' || fixture.plan || (!always && fixture.thermalRestored) ||
              !fixture.savedPlan || (fixture.fans || []).some(fan => fan.manual)) return null;
            fixture.thermalRestored = true;
            fixture.plan = copy(fixture.savedPlan);
            return {restored: true};
          };
          if (request.action === 'apply') {
            fixture.plan = copy(request.plan);
            fixture.savedPlan = copy(request.plan);
            fixture.thermalRestored = true;
            return snapshot();
          }
          if (request.action === 'auto') {
            fixture.plan = undefined;
            fixture.savedPlan = undefined;
            return snapshot();
          }
          if (request.action === 'uninstall') {
            fixture.service = 'available';
            fixture.plan = undefined;
            fixture.savedPlan = undefined;
            return snapshot();
          }
          if (request.action === 'register') {
            fixture.service = 'enabled';
            return snapshot(restore(true) || {});
          }
          if (request.action === 'read') return snapshot(restore() || {});
          return snapshot();
        }
        case 'system_snapshot':
          ++window.fixture.samples;
          return {cpu:window.fixture.samples===1 ? null : 24, memoryTotal:8*2**30,memoryUsed:2**30,
            diskTotal:64*2**30,diskUsed:20*2**30,uptimeSeconds:93780,network:window.fixture.samples===1 ? null :
              {downloadBytesPerSecond:13000,uploadBytesPerSecond:72000},
            device:{hostName:'Test-Mac',osName:'macOS 15.1',cpuBrand:'Apple M3',cpuCores:10,cpuThreads:10,cpuArch:'arm64'}};
        case 'clipboard_thumbnail':
          return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=#'+args.id;
        case 'clipboard_preview':
          return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=#preview-'+args.id;
        case 'clipboard_ocr': {
          fixture.ocr.push({id:args.id,force:Boolean(args.force)});
          const item = fixture.items.find(entry=>entry.id===args.id);
          if (!item || item.kind!=='image') throw Error('仅支持识别图片中的文字');
          item.ocr = '示例识别文字 '+args.id;
          item.ocrDone = true;
          return item.ocr;
        }
        case 'clipboard_list':
          ++window.fixture.queries;
          if (window.clipnestPopup) {
            const query = String(args.query || '').trim().toLowerCase();
            return {items:window.fixture.items.filter(item=>!query ||
              [item.text,item.source,item.meta,item.ocr].join(' ').toLowerCase().includes(query)).map(item=>({...item})),retained:[]};
          }
          if (args.afterId === 100) return {items:[{kind:'text',text:'<img onerror=evil()>',source:'新来源',meta:'新内容',
            createdAt:1700000001000,id:101,pinned:false,matched:true}],retained:Array.from({length:99},(_,i)=>[i+2,false,true])};
          return {items:Array.from({length:100},(_,i)=>({kind:'text',text:'虚构内容 '+i,source:'测试',meta:'文本',
            createdAt:1700000000000,id:i+1,pinned:false,matched:true}))};
        case 'clipboard_pin': {
          const item = window.fixture.items.find(entry=>entry.id===args.id);
          if (item) item.pinned = Boolean(args.pinned);
          window.fixture.pins.push({id:args.id,pinned:Boolean(args.pinned)});
          return;
        }
        case 'clipboard_remove': {
          const ids = args.ids || [];
          const before = window.fixture.items.length;
          window.fixture.items = window.fixture.items.filter(item=>
            args.unpinnedOnly ? (item.pinned || !ids.includes(item.id)) : !ids.includes(item.id));
          return before - window.fixture.items.length;
        }
        case 'gateway_config_get': return gatewayView();
        case 'gateway_config_set': {
          const config = args.config;
          const issues = gatewayIssues(config);
          if (issues.length) return {...gatewayView(),...config,issues,saved:false};
          fixture.gateway = JSON.parse(JSON.stringify(config));
          return gatewayView();
        }
        case 'gateway_enabled_set': {
          fixture.gateway.enabled = Boolean(args.enabled);
          const issues = gatewayIssues(fixture.gateway);
          fixture.gatewayStatus = fixture.gateway.enabled && !issues.length
            ? {state:'running',port:fixture.gateway.port,error:null,updatedAt:Date.now()}
            : fixture.gateway.enabled ? {state:'failed',port:fixture.gateway.port,error:issues[0].message,updatedAt:Date.now()}
            : {state:'stopped',port:fixture.gateway.port,error:null,updatedAt:Date.now()};
          return gatewayView();
        }
        case 'gateway_status': return fixture.gatewayStatus;
        case 'gateway_secret_set': {
          const secret = String(args.secret || '').trim();
          if (!secret) throw Error('请填写密钥');
          if (args.kind === 'server') fixture.gatewaySecrets.server = secret;
          else if (args.kind === 'apiKey') fixture.gatewaySecrets.keys[args.channelId] = secret;
          else fixture.gatewaySecrets.proxy[args.channelId] = secret;
          return gatewayView();
        }
        case 'gateway_secret_clear': {
          if (args.kind === 'server') fixture.gatewaySecrets.server = '';
          else if (args.kind === 'apiKey') delete fixture.gatewaySecrets.keys[args.channelId];
          else delete fixture.gatewaySecrets.proxy[args.channelId];
          return gatewayView();
        }
        case 'gateway_channel_test': {
          fixture.gatewayTests = (fixture.gatewayTests || 0) + 1;
          if (!/^https?:\/\//.test(args.channel.baseUrl || '')) throw Error('Base URL 无效，无法拼接 /models');
          return {latencyMs:88,models:['deepseek-chat','deepseek-reasoner']};
        }
        case 'gateway_history_list': {
          const query = args.query || {};
          let items = fixture.gatewayHistory.filter(item => (!query.model || item.requestedModel === query.model) &&
            (!query.channel || item.channelName === query.channel) && (!query.status || item.status === query.status));
          const total = items.length;
          if (query.beforeCreatedAt != null) items = items.filter(item => item.createdAt < query.beforeCreatedAt ||
            (item.createdAt === query.beforeCreatedAt && item.id < query.beforeId));
          return {items:items.slice(0, query.limit || 50).map(item => ({...item})),hasMore:false,total};
        }
        case 'gateway_history_facets': return {models:['deepseek-chat'],channels:['DeepSeek 主通道']};
        case 'gateway_history_delete': fixture.gatewayHistory = fixture.gatewayHistory.filter(item => item.id !== args.id); return;
        case 'gateway_history_clear': fixture.gatewayHistory = []; return;
        case 'gateway_stats': {
          const ok = fixture.gatewayHistory.filter(item => item.status !== 'rejected');
          const success = ok.filter(item => item.status === 'success');
          const totalTokens = ok.reduce((sum,item) => sum + (item.totalTokens || 0),0);
          const samples = success.filter(item => item.outputTps != null);
          const avg = samples.length ? samples.reduce((sum,item) => sum + item.outputTps,0) / samples.length : null;
          const buckets = [1700000000000 - 120000,1700000000000 - 60000,1700000000000];
          const series = success.length ? [{key:'DeepSeek 主通道|deepseek-chat',channelName:'DeepSeek 主通道',model:'deepseek-chat',requestCount:success.length}] : [];
          const points = series.length ? [{bucketStart:buckets[1],seriesKey:series[0].key,value:33.3,requestCount:1},
            {bucketStart:buckets[2],seriesKey:series[0].key,value:33.3,requestCount:1}] : [];
          return {range:args.range,metric:args.metric,
            summary:{requestCount:ok.length,successCount:success.length,failureCount:ok.filter(item => item.status === 'failed').length,
              totalTokens,inputTokens:ok.reduce((sum,item) => sum + (item.inputTokens || 0),0),
              outputTokens:ok.reduce((sum,item) => sum + (item.outputTokens || 0),0),averageTps:avg},
            series:{buckets,series,points,metric:args.metric},
            channels:ok.length ? [{key:'DeepSeek 主通道|deepseek-chat',channelName:'DeepSeek 主通道',model:'deepseek-chat',
              requestCount:ok.length,successCount:success.length,totalTokens,averageTps:avg,averageTtft:320}] : []};
        }
        default: throw Error('意外调用 '+cmd);
      }
    }}
  };
}

/** 通过页面事件验证两种悬浮窗、两种键位、懒加载、菜单切换、监控停采和剪贴列表增量渲染。 */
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
      const mode = window.clipnestPopupMode;
      const list=$('#clipList');
      const first=list.firstElementChild;
      check(document.body.classList.contains('quick-popup') && ['clipboard','full'].includes(mode),'悬浮窗缺少模式标记');
      check(first && first.offsetWidth>0,'悬浮窗未显示剪贴板记录');
      if (mode === 'clipboard') {
        // 快捷键唤起：只展示剪贴板内容，接近系统原生剪贴板面板
        check(document.body.classList.contains('mode-clipboard'),'快捷键悬浮窗缺少剪贴板模式类名');
        check($('#view-clipboard.active') && !$('#view-notes.active') && !$('#view-hardware.active') && !$('#view-fan.active'),
          '快捷键悬浮窗显示了非剪贴板视图');
        check(!$('.popup-bar').offsetWidth && !$('.sidebar').offsetWidth && !$('#popupTabs').offsetWidth,'快捷键悬浮窗不应显示顶栏与分区标签');
        check(!$('#popupExtra').offsetWidth && !$('#popupFan').offsetWidth && !$('#popupFoot').offsetWidth,'快捷键悬浮窗不应展示硬件、风扇或底栏');
        check(!$('#view-clipboard .view-title').offsetWidth && !$('#clipTabs').offsetWidth && !$('.status-bar').offsetWidth,
          '快捷键悬浮窗仍显示列表标题、分类或状态栏');
        check($('#quickFoot').offsetWidth>0 && $('#quickFoot').getBoundingClientRect().bottom<=600.5,'快捷键悬浮窗缺少快捷键提示栏');
        check($('#clipSearch')===document.activeElement,'快捷键悬浮窗未聚焦搜索框');
        check($('#quickPinKey').textContent===(fixture.mac?'⌘P':'Ctrl+P'),'固定快捷键提示错误');
        check(first.offsetTop===list.children[1].offsetTop || list.children[1].offsetTop>first.offsetTop,'快捷键剪贴板应为单列布局');
        check(first.getBoundingClientRect().left>=0 && first.getBoundingClientRect().right<=440 && first.getBoundingClientRect().top>=0,'卡片超出快捷键悬浮窗');
        check(first.classList.contains('selected'),'快捷键剪贴板未高亮首条记录');
        check(first.querySelector('.clip-time').offsetWidth>0,'快捷键剪贴板缺少时间');
        check(first.querySelector('.source-avatar').offsetWidth>0,'快捷键剪贴板缺少来源头像');
        // 图片记录自动识别出的文字内嵌显示在图片后面；底部操作栏虽隐藏，文字区仍可复制
        for (let i=0;i<40 && !first.querySelector('.clip-ocr[data-state="done"]');i++) await sleep(25);
        const quickOcr = first.querySelector('.clip-ocr');
        check(quickOcr && quickOcr.dataset.state==='done' &&
          quickOcr.querySelector('.clip-ocr-text').textContent==='示例识别文字 '+first.dataset.id,'快捷键剪贴板未内嵌显示识别文字');
        check(!first.querySelector('.clip-bottom').offsetWidth,'快捷键剪贴板不应显示底部操作栏');
        check(quickOcr.querySelector('[data-action="copy-ocr"]').offsetWidth>0,'快捷键剪贴板缺少复制识别文字按钮');
        for (const [direction,index] of [['Down',1],['Right',2],['Down',3],['Left',2],['Up',1]]) {
          key('Arrow'+direction);
          check(list.children[index].classList.contains('selected'),'快捷键剪贴板选中位置错误 '+direction);
        }
        key('ArrowUp');
        first.querySelector('[data-action="copy"]').click();
        await sleep(20);
        check(fixture.copied===Number(first.dataset.id) && !fixture.pastes,'复制按钮误触发粘贴');
        key('KeyP',true);
        await sleep(60);
        check(fixture.pins.at(-1)?.id===Number(first.dataset.id) && fixture.pins.at(-1)?.pinned===true,'快捷键固定未通知原生层');
        check($('#toast').textContent.includes('已固定'),'固定后缺少提示');
        key('KeyF',true);
        check(document.activeElement.id==='clipSearch','快捷键未聚焦搜索框');
        key('Enter');
        await sleep(30);
        check(fixture.pastes===1 && fixture.copied===Number(list.children[0].dataset.id),'回车未粘贴选中记录');
        check(!fixture.samples && !fixture.thermal,'快捷键剪贴板不应采样系统监控');
        key('Escape');
        check(fixture.closed===1,'没有关闭快捷键悬浮窗');
        document.body.dataset.test='pass';
        return;
      }

      // 菜单栏完整面板：头部状态、胶囊标签栏、分区内容与底栏
      check(document.body.classList.contains('mode-full'),'菜单栏面板缺少完整模式类名');
      check(!$('#quickFoot').offsetWidth,'完整面板不应显示快捷键底栏');
      check($('#view-clipboard.active') && !$('#view-notes.active') && !$('#view-hardware.active') && !$('#view-fan.active'),'完整面板初始未显示剪贴板');
      check($('.popup-bar').offsetWidth>0 && $('.popup-brand').textContent.includes('ClipNest'),'完整面板缺少品牌头部');
      check($('#popupStatus').offsetWidth>0 && $('#popupStatus').textContent.trim().length>0,'完整面板缺少状态徽章');
      check($('#popupMain').offsetWidth>0 && $('#popupPin').offsetWidth>0 && $('#popupClose').offsetWidth>0,'完整面板缺少头部操作按钮');
      const tabs=$$('#popupTabs [data-tab]').filter(tab=>tab.offsetWidth>0);
      check(tabs.length===(fixture.mac?4:3),'完整面板分区数量错误');
      check($('#popupTabs [data-tab="clipboard"]').getAttribute('aria-selected')==='true','默认未选中剪贴板分区');
      check($('#popupFoot').offsetWidth>0 && $('#popupSettings').offsetWidth>0 && $('#popupQuit').offsetWidth>0,'完整面板缺少底栏');
      check($('#popupFoot').getBoundingClientRect().bottom<=660.5,'底栏超出完整面板');
      check(list.children[1].offsetTop>first.offsetTop,'完整面板剪贴板应为单列布局');
      check(first.getBoundingClientRect().left>=0 && first.getBoundingClientRect().right<=380,'卡片超出完整面板');
      check(first.classList.contains('selected'),'完整面板未高亮首条记录');
      check($('#view-clipboard .subtitle').offsetWidth>0 && $('#clipSummary').textContent.includes('条'),'完整面板缺少说明或摘要');
      check(!$('#clipTabs').offsetWidth && !$('.status-bar').offsetWidth,'完整面板仍显示分类或状态栏');
      // 图片记录自动识别文字并内嵌显示在图片与操作按钮之间
      for (let i=0;i<40 && !first.querySelector('.clip-ocr[data-state="done"]');i++) await sleep(25);
      const ocrBox = first.querySelector('.clip-ocr');
      check(ocrBox && ocrBox.dataset.state==='done' &&
        ocrBox.querySelector('.clip-ocr-text').textContent==='示例识别文字 '+first.dataset.id,'完整面板图片卡片未内嵌显示识别文字');
      const cardParts = [...first.children];
      check(cardParts.indexOf(first.querySelector('.clip-body'))<cardParts.indexOf(ocrBox) &&
        cardParts.indexOf(ocrBox)<cardParts.indexOf(first.querySelector('.clip-bottom')),'识别文字未显示在图片与操作按钮之间');
      check(fixture.ocr.some(call=>call.id===Number(first.dataset.id) && call.force===false),'新图片未自动开始识别');
      // 悬停卡片正文或按钮区域不弹出大图预览；只有悬停缩略图才触发，且不超出窗口
      let hoverPop = document.querySelector('.clip-preview-pop');
      first.dispatchEvent(new PointerEvent('pointerover',{bubbles:true,relatedTarget:null}));
      await sleep(260);
      check(!hoverPop || !hoverPop.classList.contains('show'),'悬停卡片空白处不应弹出大图预览');
      const thumb = first.querySelector('.clip-thumb');
      check(thumb && thumb.offsetWidth>0 && thumb.offsetHeight>0,'完整面板缺少图片缩略图');
      thumb.dispatchEvent(new PointerEvent('pointerover',{bubbles:true,relatedTarget:null}));
      await sleep(400);
      hoverPop = document.querySelector('.clip-preview-pop');
      check(hoverPop && hoverPop.classList.contains('show') && hoverPop.querySelector('img').getAttribute('src'),'完整面板悬停缩略图未显示大图预览');
      const hoverRect = hoverPop.getBoundingClientRect();
      check(hoverRect.left>=0 && hoverRect.top>=0 && hoverRect.right<=380.5 && hoverRect.bottom<=660.5,'大图预览超出完整面板');
      // 预览浮层不能盖住卡片下方的复制/重新识别按钮
      const copyRect = first.querySelector('[data-action="copy"]').getBoundingClientRect();
      const actionRect = first.querySelector('[data-action="ocr"]').getBoundingClientRect();
      check(!(hoverRect.left<actionRect.right && hoverRect.right>actionRect.left && hoverRect.top<actionRect.bottom && hoverRect.bottom>actionRect.top),
        '大图预览遮挡了图片卡片下方的识别按钮');
      thumb.dispatchEvent(new PointerEvent('pointerout',{bubbles:true,relatedTarget:null}));
      await sleep(120);
      check(!hoverPop.classList.contains('show'),'移出缩略图后大图预览未收起');
      check(first.querySelector('[data-action="ocr"]').textContent.includes('重新识别'),'识别完成后按钮未变为重新识别');
      first.querySelector('[data-action="copy"]').click();
      await sleep(20);
      check(fixture.copied===Number(first.dataset.id) && !fixture.pastes,'复制按钮误触发粘贴');
      key('Enter');
      await sleep(20);
      check(fixture.copied===Number(first.dataset.id) && !fixture.pastes,'完整面板回车不应粘贴到其他窗口');

      // 头部与底栏动作
      $('#popupMain').click(); await sleep(10);
      check(fixture.mainViews.at(-1)===null,'主界面按钮未请求打开主窗口');
      $('#popupSettings').click(); await sleep(10);
      check(fixture.mainViews.at(-1)==='settings','偏好设置未请求打开设置页');
      $('#popupQuit').click(); await sleep(10);
      check(fixture.quit===1,'退出按钮未请求退出应用');
      $('#popupPin').click(); await sleep(10);
      check(fixture.pinned===true && $('#popupPin').getAttribute('aria-pressed')==='true','固定悬浮窗未通知原生层');
      fixture.listeners['popup-pinned']({payload:false});
      check($('#popupPin').getAttribute('aria-pressed')==='false','固定状态未跟随原生层复位');
      $('#popupPin').click(); await sleep(10);
      check(fixture.pinned===true && $('#popupPin').getAttribute('aria-pressed')==='true','复位后无法再次固定');
      $('#popupPin').click(); await sleep(10);
      check(fixture.pinned===false && $('#popupPin').getAttribute('aria-pressed')==='false','无法取消固定悬浮窗');

      // 密码本分区：点击条目回填、复制密码与搜索过滤
      $('#popupTabs [data-tab="notes"]').click();
      await sleep(100);
      check($('#view-notes.active') && $('#popupTabs [data-tab="notes"]').getAttribute('aria-selected')==='true' && !$('#view-clipboard.active'),'完整面板未切到密码本');
      check(!$('#popupExtra').offsetWidth,'密码本分区不应显示硬件区');
      const noteRows=$$('#notesList .note-row');
      check(noteRows.length===2 && noteRows[0].textContent.includes('商家后台（测试）'),'密码本列表未载入');
      check(!$('#noteEditor').offsetWidth,'浮窗不应显示编辑区');
      check(noteRows[0].querySelector('.note-row-copy').offsetWidth>0,'浮窗条目缺少复制按钮');
      noteRows[0].querySelector('.note-row-copy').click();
      await sleep(20);
      check(fixture.copiedText.at(-1)==='Test@123456' && !fixture.fills.length,'复制密码按钮误触发回填');
      noteRows[0].click();
      await sleep(30);
      check(fixture.fills.length===1 && fixture.fills[0].id==='n1' && fixture.fills[0].submit===false,'点击条目未回填');
      const noteSearch=$('#noteSearch');
      noteSearch.value='微信'; noteSearch.dispatchEvent(new Event('input'));
      await sleep(20);
      check($$('#notesList .note-row').length===1 && $$('#notesList .note-row')[0].dataset.id==='n2','密码本搜索过滤');
      await sleep(420);
      noteSearch.focus(); key('Enter');
      await sleep(30);
      check(fixture.fills.length===2 && fixture.fills[1].id==='n2' && fixture.fills[1].submit===true,'搜索回车未回填并带回车设置');

      // 硬件分区：首个样本等待基线，第二个样本给出 CPU 与网速
      $('#popupTabs [data-tab="hardware"]').click();
      await sleep(100);
      check($('#view-hardware.active') && $('#popupTabs [data-tab="hardware"]').getAttribute('aria-selected')==='true','完整面板未切到硬件');
      check($('#popupExtra').offsetWidth>0 && $('#hw-cpu').offsetWidth>0,'硬件分区未显示指标卡');
      check($('#hw-memory strong').textContent==='12.5%','内存占比');
      check($('#popupDevice').textContent.includes('Test-Mac') && $('#popupDevice').textContent.includes('macOS 15.1'),'设备信息');
      await sleep(2300);
      check($('#hw-cpu strong').textContent==='24%' && $('#hw-cpu small').textContent==='Apple M3','CPU 采样');
      check($('#hw-network strong').textContent.includes('13 KB/s') && $('#hw-network small').textContent.includes('72 KB/s'),'网络速率');
      check($('#hw-cpu .hw-bar i').style.width==='24%' && $('#hw-memory .hw-bar i').style.width==='12.5%' && $('#hw-disk .hw-bar i').style.width==='31.25%','硬件进度条');
      // 硬件分区补充内容：CPU 趋势与设备信息卡
      check($('#hw-uptime').textContent==='1 天 2 小时','运行时长');
      check($('#hw-cpuinfo').textContent==='Apple M3 · 10 核','处理器与核心数');
      check($('#hw-memtotal').textContent==='8 GiB' && $('#hw-disktotal').textContent==='64 GiB','内存与存储总量');
      check($('#hwTrendLine').getAttribute('points').length>0 && $('#hwTrendStats').textContent==='峰值 24%','CPU 趋势');
      check($('#hwTrend').offsetWidth>0 && $('#hwFacts').getBoundingClientRect().bottom<=$('#popupFoot').getBoundingClientRect().top+0.5,'硬件分区超出完整面板');

      if (fixture.mac) {
        check($('#hw-temp-cpu').textContent==='49.6°C' && $('#hw-temp-gpu').textContent==='41.5°C','芯片温度');
        check($('#hw-temp-cpu').closest('span').dataset.level==='cool','温度等级');
        check($('#popupStatus').textContent.includes('温控运行中') && $('#popupStatus').dataset.tone==='ok','状态徽章');
        $('#popupTabs [data-tab="fan"]').click();
        await sleep(100);
        check($('#view-fan.active') && $('#popupTabs [data-tab="fan"]').getAttribute('aria-selected')==='true','完整面板未切到风扇');
        check($('#popupFans').children.length===2 && $('#popupFanState').textContent==='系统自动','风扇读数');
        // 风扇分区补充内容：温度卡、转速区间、模式说明与转速趋势
        check($('#pf-temp-cpu').textContent==='49.6°C' && $('#pf-temp-gpu').textContent==='41.5°C' && $('#pf-temp-cpu').closest('span').dataset.level==='cool','风扇页温度卡');
        check($('#popupFans').children[0].querySelector('.pfan-range').textContent==='1200–5600 RPM' && $('#popupFans').children[0].querySelector('.pfan-percent').textContent==='33%','风扇转速区间');
        check($('#popupFanModeHint').textContent.includes('自动调速'),'系统自动说明');
        check(!$('#popupFanTrend').classList.contains('hidden') && $('#pfanLegend').children.length===3 && $('#pfanLegend').textContent.includes('CPU 温度'),'温度与转速图例');
        check($$('.pfan-line[data-fan="0"]')[0].getAttribute('points').length>0 && $$('.pfan-line[data-temp]')[0].getAttribute('points').length>0,'温度与转速折线');
        check($('#popupFanTrend').getBoundingClientRect().bottom<=$('#popupFoot').getBoundingClientRect().top+0.5,'风扇分区超出完整面板');
        $('#popupFanModes [data-mode="manual"]').click();
        check($('#popupFanModeHint').textContent.includes('固定目标转速'),'手动模式说明');
        check($$('#popupFanEditor input').length===1,'手动模式滑块数量');
        const slider=$('#popupFanEditor input');
        slider.value='60'; slider.dispatchEvent(new Event('input'));
        check(!$('#popupFanApply').classList.contains('hidden'),'修改转速后未显示应用按钮');
        $('#popupFanApply').click(); await sleep(80);
        check(fixture.plan?.mode==='manual' && fixture.plan.rows.length===1 && fixture.plan.rows[0][0]===60,'应用手动转速');
        check($('#popupFanState').textContent.includes('手动') && !$('#popupFanAuto').classList.contains('hidden'),'已应用手动策略');
        check(fixture.savedPlan?.mode==='manual' && fixture.savedPlan.rows[0][0]===60,'悬浮窗应用后未记住设置');
        $('#popupFanAuto').click(); await sleep(80);
        check(!fixture.plan && !fixture.savedPlan && $('#popupFanState').textContent==='系统自动','交还系统自动');
        check($('#toast').textContent.includes('清除记住的设置'),'悬浮窗交还系统后未提示清除记住的设置');
        $('#popupFanModes [data-mode="curve"]').click();
        check($$('#popupFanEditor input').length===4,'曲线节点数量');
        check($('#popupFanModeHint').textContent.includes('高温时提高转速下限') && $('#popupFanModeHint').textContent.includes('热压力临界时交还系统'),'曲线模式说明未与主界面同步');
        const firstKnot=$('#popupFanEditor input');
        firstKnot.value='80'; firstKnot.dispatchEvent(new Event('input'));
        check($('#popupFanApply').disabled,'非法曲线不能写入');
        firstKnot.value='20'; firstKnot.dispatchEvent(new Event('input'));
        $('#popupFanApply').click(); await sleep(80);
        check(fixture.plan?.mode==='curve' && fixture.plan.rows[0][0]===20,'应用智能曲线');
        $('#popupFanFull').click(); await sleep(10);
        check(fixture.mainViews.at(-1)==='thermal','完整温控入口未请求打开温控页');
        $('#popupTabs [data-tab="clipboard"]').click();
        await sleep(40);
        check($('#view-clipboard.active') && !$('#view-fan.active'),'无法切回剪贴板');
      } else {
        check(!$('#popupTabs [data-tab="fan"]').offsetWidth,'非 macOS 不应显示风扇分区');
        check($('#popupStatus').textContent==='系统监控','非 macOS 状态徽章');
        check(!$('#hwTemps').offsetWidth && !$('#popupFan').offsetWidth,'非 macOS 不应显示风扇调节');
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

      $('#popupClose').click(); await sleep(10);
      check(fixture.closed===1,'关闭按钮未关闭面板');
      key('Escape');
      check(fixture.closed===2,'Esc 未关闭完整面板');
      document.body.dataset.test='pass';
      return;
    }

    check(!$('#popupBar').offsetWidth && !$('#popupExtra').offsetWidth && !$('#quickFoot').offsetWidth,'主界面不应显示悬浮窗组件');
    const shotBtn=document.querySelector('[data-shot]');
    check(shotBtn && shotBtn.offsetWidth>0 && shotBtn.textContent.includes('截图'),'侧栏缺少截图入口');
    check(shotBtn.querySelector('[data-shot-key]').textContent===(fixture.mac?'⇧⌘A':'Ctrl+Alt+A'),'截图快捷键提示错误');
    shotBtn.click(); await sleep(10);
    check(fixture.shots===1,'侧栏截图按钮未调用原生截图');
    check(document.querySelectorAll('.tool-row').length===(fixture.mac?4:3),'未载入平台工具入口');
    const thermalRow = '#results [data-nav="thermal"]';
    check(Boolean($(thermalRow))===fixture.mac,'温控未按平台显示在主页列表');
    if (fixture.mac) {
      const footer = $('.row-foot').getBoundingClientRect();
      check(footer.bottom <= $('#launcher').getBoundingClientRect().bottom,'主页四项工具未在最小窗口内显示 '+JSON.stringify({footer:footer.bottom,launcher:$('#launcher').getBoundingClientRect().bottom,win:innerHeight}));
    }
    check(!window.initClipboard && !fixture.queries && !fixture.samples,'首页提前读取数据');
    check(fixture.takeViews>0,'启动时未读取待打开页面');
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
    fixture.listeners['launcher-open']({payload:'settings'});
    await sleep(30);
    check(document.querySelector('#view-settings.active') && document.querySelector('.nav-item[data-nav="settings"]').classList.contains('active'),'launcher-open 未打开指定页面');
    fixture.listeners['launcher-open']({});
    await sleep(30);
    check(document.querySelector('#launcher.active') && document.activeElement.id==='toolSearch','无法回到工具箱');
    // AI 网关：独立侧栏入口，渠道与模型别名编辑、启用状态、统计与历史
    nav('gateway');
    await sleep(150);
    check($('#view-gateway.active') && document.querySelector('.nav-item[data-nav="gateway"]').classList.contains('active'),'侧栏未打开 AI 网关');
    check($('#gwStatusPill').textContent==='未启用' && $('#gwEnabled').getAttribute('aria-checked')==='false','网关初始状态错误');
    check(Boolean($('#gwChannels .gw-empty')) && Boolean($('#gwModels .gw-empty')),'空配置缺少引导文案');
    check($$('#gwHistoryList .gw-record').length===2 && $('#gwHistoryList').textContent.includes('失败'),'请求历史未渲染');
    check($('#gwSummary').textContent.includes('2') && $('#gwChart').querySelectorAll('path').length>=1,'统计卡片或趋势图未渲染');
    check($('#gwLegend').textContent.includes('DeepSeek 主通道') && $('#gwRank').textContent.includes('成功率 50%'),'图例或渠道排行缺失');
    // 新增渠道：空名校验 → 测试连接 → 保存并写入密钥
    $('#gwAddChannel').click();
    check(!$('#gwModal').classList.contains('hidden') && $('#gwModalTitle').textContent==='新增渠道','未打开渠道编辑弹窗');
    $('#gwModalSave').click();
    check($('#gwModalStatus').textContent.includes('渠道名称'),'空渠道名未拦截');
    $('#gwChName').value='DeepSeek 主通道';
    $('#gwChBaseUrl').value='https://api.deepseek.com/v1';
    $('#gwChModels').value='deepseek-chat, deepseek-reasoner';
    $('#gwChKey').value='sk-test-key';
    $('#gwChTest').click();
    await sleep(50);
    check(fixture.gatewayTests===1 && $('#gwModalStatus').textContent.includes('连接成功') && $('#gwModalStatus').textContent.includes('88 ms'),'连接测试结果未显示');
    $('#gwModalSave').click();
    await sleep(90);
    check($('#gwModal').classList.contains('hidden'),'保存渠道后弹窗未关闭：'+$('#gwModalStatus').textContent);
    check($$('#gwChannels .gw-item').length===1 && $('#gwChannels').textContent.includes('DeepSeek 主通道') && $('#gwChannels').textContent.includes('已保存密钥'),'渠道未渲染或密钥状态缺失');
    check(fixture.gatewaySecrets.keys[fixture.gateway.channels[0].id]==='sk-test-key','渠道密钥未保存');
    // 新增模型别名并绑定渠道
    $('#gwAddModel').click();
    check($('#gwModalTitle').textContent==='新增模型别名','未打开模型别名弹窗');
    $('#gwMdAlias').value='deepseek-chat';
    $('#gwMdAddBinding').click();
    check($$('#gwMdBindings .gw-binding-row').length===1,'未添加渠道绑定行');
    $('#gwModalSave').click();
    await sleep(90);
    check($('#gwModal').classList.contains('hidden') && $$('#gwModels .gw-item').length===1 && $('#gwModels').textContent.includes('deepseek-chat'),'模型别名未保存');
    check(fixture.gateway.models[0].bindings[0].channelId===fixture.gateway.channels[0].id,'模型别名未绑定渠道');
    // 启用网关 → 运行状态与端点更新
    $('#gwEnabled').click();
    await sleep(140);
    check(fixture.gateway.enabled && $('#gwEnabled').getAttribute('aria-checked')==='true' && $('#gwStatusPill').textContent.includes('运行中'),'启用后状态未更新');
    check($('#gwEndpoint').textContent==='http://127.0.0.1:8317/v1','端点显示错误');
    // 访问密钥：随机生成 → 保存 → 清除
    $('#gwKeyRandom').click();
    const generated = $('#gwServerKey').value;
    check(generated.length===24,'随机密钥长度错误');
    $('#gwKeySave').click();
    await sleep(60);
    check(fixture.gatewaySecrets.server===generated && $('#gwKeyStatus').textContent.includes('已保存访问密钥') && $('#gwServerKey').value==='','访问密钥未保存或输入框未清空');
    $('#gwKeyClear').click();
    await sleep(60);
    check(fixture.gatewaySecrets.server==='' && $('#gwKeyClear').disabled,'访问密钥未清除');
    // 历史筛选与删除单条记录
    $('#gwFilterStatus').value='failed';
    $('#gwFilterStatus').dispatchEvent(new Event('change'));
    await sleep(80);
    check($$('#gwHistoryList .gw-record').length===1 && $('#gwHistoryList').textContent.includes('上游服务异常'),'历史状态筛选未生效');
    document.querySelector('#gwHistoryList [data-gw-delete-record]').click();
    await sleep(80);
    check(fixture.gatewayHistory.length===1 && $$('#gwHistoryList .gw-record').length===0,'删除单条记录未生效');
    // 编辑弹窗按 Esc 优先关闭弹窗而不返回工具箱
    $('#gwFilterStatus').value='';
    $('#gwFilterStatus').dispatchEvent(new Event('change'));
    await sleep(60);
    $('#gwAddChannel').click();
    key('Escape');
    check($('#gwModal').classList.contains('hidden') && $('#view-gateway.active'),'Esc 未优先关闭网关弹窗');
    // 停用渠道：保存后渠道置灰且开关状态更新
    document.querySelector('#gwChannels [data-gw-toggle-channel]').click();
    await sleep(90);
    check(fixture.gateway.channels[0].enabled===false && $('#gwChannels .gw-item').classList.contains('disabled'),'渠道启停未生效');
    document.querySelector('#gwChannels [data-gw-toggle-channel]').click();
    await sleep(90);
    check(fixture.gateway.channels[0].enabled===true,'渠道未能重新启用');
    // 删除渠道：确认后同时移除模型别名中的绑定
    document.querySelector('#gwChannels [data-gw-delete-channel]').click();
    await sleep(30);
    check($('#confirmMessage').textContent.includes('deepseek-chat'),'删除渠道未提示受影响的模型别名');
    $('#confirmOk').click();
    await sleep(90);
    check(fixture.gateway.channels.length===0 && fixture.gateway.models[0].bindings.length===0 && $$('#gwChannels .gw-item').length===0,'删除渠道未同步清理绑定');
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
    // 图片卡片：离线识别完成后出现「翻译」，点按后译文内嵌显示在同一张卡片里。
    const imageItem={id:900,kind:'image',text:'截屏 2026-12-24',source:'截图',meta:'120 × 60 像素',createdAt:1700000000000,pinned:false,matched:true};
    fixture.items.push(imageItem);
    window.CLIP_ITEMS=[imageItem];
    window.renderClipboard();
    let translateBtn=null;
    for(let i=0;i<60 && !translateBtn;i++){ await sleep(25); translateBtn=document.querySelector('#clipList .clip-card .clip-tr [data-action="translate"]'); }
    check(Boolean(translateBtn),'图片识别完成后卡片内未出现翻译按钮');
    check(!document.querySelector('#clipList .clip-card .clip-tr-text'),'翻译前不应显示译文');
    translateBtn.click();
    let translated='';
    for(let i=0;i<60 && !translated;i++){ await sleep(25); translated=document.querySelector('#clipList .clip-tr[data-state="done"] .clip-tr-text')?.textContent||''; }
    check(translated.includes('译：示例识别文字 900') && (fixture.translations||0)>=1,'图片卡片译文缺失 '+translated);
    check(Boolean(document.querySelector('#clipList .clip-tr [data-action="copy-translation"]')),'译文缺少复制按钮');
    fixture.items=fixture.items.filter(entry=>entry.id!==900);
    window.CLIP_ITEMS=saved;
    window.renderClipboard();
    await sleep(30);
    key('KeyK',true);
    const before=fixture.queries;
    fixture.listeners['clipboard-changed']({});
    await sleep(2300);
    check(fixture.queries===before && fixture.samples===4,'非活动页面仍在查询');
    // 密码本：备忘录式列表 + 编辑区，自动保存、复制、回填、新建与删除
    key('Digit4', true);
    await sleep(150);
    check($('#view-notes.active') && document.querySelector('.nav-item[data-nav="notes"]').classList.contains('active'),'⌘4 未打开密码本');
    check(!$('#noteForm').classList.contains('hidden') && $('#noteTitle').value==='商家后台（测试）','密码本未载入首条记录');
    check($$('#notesList .note-row').length===2 && $('#noteEditor').offsetWidth>0,'密码本列表或编辑区缺失');
    $('#noteUsername').value='new@test.local';
    $('#noteUsername').dispatchEvent(new Event('input',{bubbles:true}));
    await sleep(600);
    check(fixture.notes.find(item=>item.id==='n1').username==='new@test.local','编辑后未自动保存');
    $('#noteCopyPass').click();
    await sleep(20);
    check(fixture.copiedText.at(-1)==='Test@123456','复制密码失败');
    $('#noteNew').click();
    await sleep(40);
    check($('#noteTitle').value==='' && $('#notePassword').value==='','新建未清空编辑区');
    $('#noteTitle').value='新测试账号'; $('#noteTitle').dispatchEvent(new Event('input',{bubbles:true}));
    $('#noteUsername').value='fresh@test.local'; $('#noteUsername').dispatchEvent(new Event('input',{bubbles:true}));
    $('#notePassword').value='Fresh#99'; $('#notePassword').dispatchEvent(new Event('input',{bubbles:true}));
    await sleep(600);
    const fresh=fixture.notes.find(item=>item.title==='新测试账号');
    check(fresh && fresh.password==='Fresh#99','新建条目未保存');
    $('#noteFill').click();
    await sleep(60);
    check(fixture.fills.at(-1)?.id===fresh.id && fixture.fills.at(-1).submit===false,'回填按钮未调用原生回填');
    $('#noteGenerate').click();
    await sleep(30);
    check($('#notePassword').value.length===16 && $('#notePassword').type==='text' && fixture.saved.at(-1).password===$('#notePassword').value,'生成密码未填入或未保存');
    $('#noteTogglePass').click();
    check($('#notePassword').type==='password','无法隐藏密码');
    $('#noteDelete').click();
    await sleep(20);
    check($('#confirmMessage').textContent.includes('新测试账号'),'删除缺少确认');
    $('#confirmOk').click();
    await sleep(150);
    check(fixture.deleted.includes(fresh.id) && fixture.notes.length===2 && $$('#notesList .note-row').length===2,'删除未生效');
    key('Escape');
    await sleep(40);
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
    check($('#shotPermissionRow').classList.contains('hidden')!==fixture.mac,'截图授权提示平台不符');
    if (fixture.mac) {
      check(!$('#shotPermission').disabled && $('#shotPermissionStatus').textContent.includes('尚未授权'),'缺少截图授权指引');
      $('#shotPermission').click();
      await sleep(20);
      check($('#shotPermission').disabled && $('#shotPermission').textContent==='已授权','截图授权状态未更新');
    }
    $('#shotStart').click(); await sleep(10);
    check(fixture.shots===2,'设置页开始截图未调用原生截图');
    document.querySelector('#shortcutRecord').click();
    key('KeyG',true);
    check(document.querySelector('#binding').textContent===(fixture.mac?'⌘G':'Ctrl + G'),'快捷键未更新');
    const shotMod = fixture.mac ? 'Meta' : 'Control';
    const shotLabel = fixture.mac ? '⌘' : 'Ctrl + ';
    document.querySelector('#shotShortcutRecord').click();
    key('KeyJ',true);
    check(fixture.shot===shotMod+'+KeyJ' && document.querySelector('#shotShortcut').textContent===shotLabel+'J','截图快捷键未更新');
    document.querySelector('#shotShortcutRecord').click();
    key('KeyK',true);
    check(fixture.shot===shotMod+'+KeyK' && document.querySelector('#shotShortcutRecord').textContent===shotLabel+'K','截图快捷键按钮未显示新组合');
    // 截图翻译快捷键录入：成功后按钮与说明同步更新。
    const translateRow=id=>document.querySelector(id).closest('.setting-row');
    check(document.querySelector('#translateShortcutRecord').textContent===(fixture.mac?'⌥⇧A':'Ctrl + Alt + T'),'截图翻译快捷键默认值错误');
    document.querySelector('#translateShortcutRecord').click();
    key('KeyU',true);
    check(fixture.translate===shotMod+'+KeyU' && document.querySelector('#translateShortcut').textContent===shotLabel+'U','截图翻译快捷键未更新');
    document.querySelector('#translateShortcutRecord').click();
    key('KeyT',true);
    check(fixture.translate===shotMod+'+KeyT' && document.querySelector('#translateShortcutRecord').textContent===shotLabel+'T','截图翻译快捷键按钮未显示新组合');
    // 翻译设置：默认免密钥通道，密钥输入与专属字段按服务显隐。
    check(document.querySelector('#translateProvider').value==='free' && translateRow('#translateSecret').hidden && translateRow('#translateEndpoint').hidden,'免密钥通道不应显示密钥或接口地址');
    check(!document.querySelector('#translateShortcutHint').classList.contains('error'),'合法快捷键不应显示错误');
    // 自动翻译开关点按即保存。
    document.querySelector('#translateAutoToggle').click();
    await sleep(40);
    check(fixture.savedTranslate.length===1 && fixture.savedTranslate[0].autoTranslate===true && document.querySelector('#translateAutoToggle').getAttribute('aria-checked')==='true','自动翻译开关未即时保存');
    check(document.querySelector('#translateAutoToggle').classList.contains('on'),'自动翻译开关缺少开启样式');
    // 目标语言、显示方式在点按「保存设置」后写入。
    document.querySelector('#translateTarget').value='en';
    document.querySelector('#translateDefaultMode').value='translated';
    document.querySelector('#translateSave').click();
    await sleep(40);
    check(fixture.translateConfig.target==='en' && fixture.translateConfig.defaultMode==='translated' && document.querySelector('#translateSaveStatus').textContent.includes('已保存'),'保存翻译设置失败');
    // 切换到 OpenAI 兼容接口：显示接口地址、模型与密钥，隐藏免密钥说明与百度 APP ID。
    document.querySelector('#translateProvider').value='openai';
    document.querySelector('#translateProvider').dispatchEvent(new Event('change'));
    check(!translateRow('#translateEndpoint').hidden && !translateRow('#translateModel').hidden && !translateRow('#translateSecret').hidden && translateRow('#translateSecret').querySelector('input').disabled===false,'OpenAI 兼容字段未显示');
    check(translateRow('#translateAppId').hidden && translateRow('#translateProvider').hidden===false && document.querySelector('#translateSettings [data-translate-provider="free"]').hidden,'OpenAI 下不应显示免密钥说明或 APP ID');
    // 缺少必填项时保存失败并保留原配置。
    document.querySelector('#translateSave').click();
    await sleep(40);
    check(document.querySelector('#translateSaveStatus').textContent.includes('接口地址') && document.querySelector('#translateSaveStatus').classList.contains('error') && fixture.translateConfig.provider==='free','缺少接口地址时未提示或误保存');
    document.querySelector('#translateEndpoint').value='https://api.deepseek.com/v1';
    document.querySelector('#translateSave').click();
    await sleep(40);
    check(document.querySelector('#translateSaveStatus').textContent.includes('模型名称') && fixture.translateConfig.provider==='free','缺少模型名称时未提示或误保存');
    // 非法地址（非 https 且非本机）被拒绝。
    document.querySelector('#translateEndpoint').value='http://example.com/v1';
    document.querySelector('#translateModel').value='deepseek-chat';
    document.querySelector('#translateSave').click();
    await sleep(40);
    check(document.querySelector('#translateSaveStatus').textContent.includes('https://') && fixture.translateConfig.provider==='free','不安全接口地址未被拒绝');
    document.querySelector('#translateEndpoint').value='https://api.deepseek.com/v1';
    // 空密钥不保存，提示先填写。
    document.querySelector('#translateSecretSave').click();
    await sleep(30);
    check(document.querySelector('#translateKeyStatus').textContent.includes('请先填写') && !fixture.translateSecrets.openai,'空密钥不应保存');
    document.querySelector('#translateSecret').value='sk-test-12345678';
    document.querySelector('#translateSecretSave').click();
    await sleep(60);
    check(fixture.translateSecrets.openai==='sk-test-12345678' && fixture.translateConfig.provider==='openai' && fixture.translateConfig.model==='deepseek-chat','OpenAI 密钥或配置未保存');
    check(document.querySelector('#translateSecret').value==='' && document.querySelector('#translateKeyStatus').textContent.includes('••••5678'),'密钥保存后未清空输入或未显示末四位提示');
    check(!document.querySelector('#translateKeyStatus').textContent.includes('sk-test'),'页面泄露了密钥明文');
    check(!document.querySelector('#translateSecretClear').disabled,'已有密钥时清除按钮应可用');
    // 测试翻译使用已保存配置并展示示例结果。
    document.querySelector('#translateTest').click();
    await sleep(60);
    check(document.querySelector('#translateTestStatus').textContent.includes('翻译成功') && document.querySelector('#translateTestStatus').textContent.includes('你好') && document.querySelector('#translateTestStatus').classList.contains('ok'),'测试翻译未显示结果');
    check(!document.querySelector('#translateTest').disabled,'测试完成后按钮未恢复');
    // 清除密钥后状态恢复，测试翻译失败并显示原因。
    document.querySelector('#translateSecretClear').click();
    await sleep(40);
    check(!fixture.translateSecrets.openai && document.querySelector('#translateKeyStatus').textContent.includes('尚未保存密钥') && document.querySelector('#translateSecretClear').disabled,'清除密钥失败');
    document.querySelector('#translateTest').click();
    await sleep(60);
    check(document.querySelector('#translateTestStatus').textContent.includes('鉴权失败') && document.querySelector('#translateTestStatus').classList.contains('error'),'缺少密钥时测试翻译未提示原因');
    // 改回免密钥通道后，保存并测试成功，接口地址与模型字段重新隐藏。
    document.querySelector('#translateProvider').value='free';
    document.querySelector('#translateProvider').dispatchEvent(new Event('change'));
    check(translateRow('#translateSecret').hidden && !translateRow('#translateProvider').hidden,'切回免密钥通道后密钥行未隐藏');
    document.querySelector('#translateSave').click();
    await sleep(40);
    check(fixture.translateConfig.provider==='free' && document.querySelector('#translateAutoToggle').getAttribute('aria-checked')==='true','切回免密钥通道未保存或自动翻译开关丢失');
    document.querySelector('#translateTest').click();
    await sleep(60);
    check(document.querySelector('#translateTestStatus').textContent.includes('翻译成功') && document.querySelector('#translateTestStatus').textContent.includes('免密钥通道'),'免密钥通道测试翻译失败');
    check(!fixture.thermal,'未进入温控页就开始读取硬件');
    check(!$('#view-settings [data-nav="thermal"]'),'设置页仍有温控入口');
    if (fixture.mac) {
      nav('launcher');
      // 从默认列表用方向键及回车打开，搜索前后通过同一注册项定位工具。
      key('ArrowUp'); key('Enter');
      await sleep(400);
      check($('#probe-gpu').textContent==='41.5°C' && $('#fanMeters').children.length===2,'温度及双风扇');
      check(document.activeElement.id==='thermalTitle','打开温控后焦点仍留在主页');
      // 首次授权：还没有记住的设置时不应自动应用任何风扇策略。
      fixture.service='available';
      fixture.listeners['panel-active']({payload:false});
      fixture.listeners['panel-active']({payload:true}); await sleep(50);
      check(!$('#thermalAuthorize').classList.contains('hidden') && $('#strategyLabel').textContent==='策略预览','首次授权入口');
      $('#thermalAuthorize').click();
      check(!fixture.thermal.includes('register'),'确认前未安装助手');
      $('#confirmOk').click(); await sleep(80);
      check(fixture.service==='enabled' && !fixture.plan && !fixture.savedPlan &&
        $('#fanAuto').classList.contains('hidden') && $('#fanState').textContent==='系统自动','首次授权后不应自动调速');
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
      check(fixture.savedPlan?.rows.length===2 && fixture.savedPlan.rows[1][0]===15 &&
        $('#toast').textContent.includes('已应用并记住'),'应用曲线后未记住或缺少提示');
      check($('#fanApply').classList.contains('hidden') && !$('#fanAuto').classList.contains('hidden'),'已生效曲线仍要求应用或无法直接交还');
      $('#fanModes [data-mode="manual"]').click();
      check($('#fanState').textContent.includes('智能曲线') && $('#strategyLabel').textContent==='待应用策略','草稿覆盖了当前温控状态');
      $('#linkFans input').click();
      $('#fanApply').click(); await sleep(80);
      check(fixture.plan?.mode==='manual' && fixture.plan.rows.length===1,'联动手动');
      $('#fanAuto').click(); await sleep(80);
      check(!fixture.plan && !fixture.savedPlan && $('#fanState').textContent==='系统自动','恢复系统自动');
      check($('#toast').textContent.includes('清除记住的设置'),'交还系统后未提示清除记住的设置');
      // 草稿已修改但尚未应用时，若助手把策略交还系统（如临界热压力、停转），草稿必须复位到上次记住的设置。
      $('#fanModes [data-mode="manual"]').click();
      $('#fanApply').click(); await sleep(80);
      check(fixture.plan?.mode==='manual' && fixture.savedPlan?.mode==='manual','重新应用手动');
      $('#fanModes [data-mode="curve"]').click();
      const draftPoint=$('#fanEditor input');
      draftPoint.value='35'; draftPoint.dispatchEvent(new Event('input'));
      check(!$('#fanApply').classList.contains('hidden'),'修改草稿后未显示应用按钮');
      fixture.plan=undefined;
      fixture.listeners['panel-active']({payload:false});
      fixture.listeners['panel-active']({payload:true}); await sleep(50);
      check($('#fanState').textContent==='系统自动' && $('#strategyLabel').textContent==='已记住的设置' &&
        $('#fanModes [data-mode="manual"]').getAttribute('aria-pressed')==='true' &&
        $$('#fanEditor input').length===1 && $$('#fanEditor input')[0].value==='50' &&
        $('#fanApply').classList.contains('hidden')===false && $('#fanAuto').classList.contains('hidden') &&
        $('#fanMessage').textContent.includes('点击应用'),'策略交还系统后草稿未复位为记住的设置');
      // 需要重新授权时仍显示记住的设置，并说明授权后会自动恢复。
      fixture.service='available';
      fixture.listeners['panel-active']({payload:false});
      fixture.listeners['panel-active']({payload:true}); await sleep(50);
      check(!$('#thermalAuthorize').classList.contains('hidden') && $('#thermalAuthorize').textContent==='授权温控助手' &&
        $('#fanMessage').textContent.includes('上次记住的设置会在授权后自动恢复') &&
        $('#strategyLabel').textContent==='策略预览' && $('#fanApply').classList.contains('hidden') &&
        $('#fanModes [data-mode="manual"]').getAttribute('aria-pressed')==='true','ad-hoc 授权入口或恢复提示');
      $('#thermalAuthorize').click();
      check($('#confirmMessage').textContent.includes('会自动恢复'),'授权确认未说明会自动恢复');
      $('#confirmOk').click(); await sleep(80);
      check(fixture.service==='enabled' && fixture.plan?.mode==='manual' && fixture.plan.rows[0][0]===50,
        '授权后未自动恢复记住的设置');
      check($('#fanState').textContent.includes('手动') && $('#strategyLabel').textContent==='控制策略' &&
        !$('#fanAuto').classList.contains('hidden') && $('#fanApply').classList.contains('hidden') &&
        $('#toast').textContent.includes('已恢复上次记住的风扇设置'),'恢复后界面状态或提示不正确');
      fixture.service='update';
      fixture.listeners['panel-active']({payload:false});
      fixture.listeners['panel-active']({payload:true}); await sleep(50);
      check($('#thermalAuthorize').textContent==='重新授权' &&
        $('#fanMessage').textContent.includes('上次记住的设置会在授权后自动恢复'),'升级后重新授权');
      $('#thermalAuthorize').click(); $('#confirmOk').click(); await sleep(80);
      check(fixture.service==='enabled' && fixture.plan?.mode==='manual','重新授权后未保留已生效策略');
      $('#thermalUninstall').click(); $('#confirmOk').click(); await sleep(80);
      check(fixture.service==='available' && fixture.thermal.includes('uninstall') &&
        !fixture.plan && !fixture.savedPlan,'移除温控助手后未清除记住的设置');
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

for (const mac of [true,false]) for (const popup of ['none','clipboard','full']) {
  if (process.env.UI_FILTER && process.env.UI_FILTER !== `${mac?'mac':'win'}:${popup}`) continue;
  const temp = mkdtempSync(path.join(tmpdir(),'clipnest-ui-'));
  try {
    const app = path.join(temp,'desktop');
    cpSync(root,app,{recursive:true});
    const page = path.join(app,'index.html');
    // 显式固定页面尺寸，避免不同浏览器版本把窗口装饰计入 --window-size 导致布局断言漂移。
    const style = popup==='clipboard' ? '<style>body { width:440px; height:600px; }</style>'
      : popup==='full' ? '<style>body { width:380px; height:660px; }</style>'
      : '<style>body { width:980px; height:660px; }</style>';
    const size = popup==='clipboard' ? '440,600' : popup==='full' ? '380,660' : '980,660';
    const content = readFileSync(page,'utf8')
      .replace('</head>',style+'</head>')
      .replace('<script src="release.js">','<script>window.clipnestPopup='+(popup!=='none')+';window.clipnestPopupMode='+JSON.stringify(popup==='none'?'':popup)+';('+bridge.toString()+')('+mac+')</script><script src="release.js">')
      .replace('</body>',()=>'<script>window.addEventListener("load",'+exercise.toString()+')</script></body>');
    writeFileSync(page,content);
    const result=spawnSync(browser,['--headless','--disable-background-networking','--no-first-run','--disable-sync',
      '--disable-extensions','--allow-file-access-from-files','--window-size='+size,'--virtual-time-budget=28000',
      '--user-data-dir='+path.join(temp,'profile'),'--dump-dom',pathToFileURL(page).href],{encoding:'utf8',timeout:45000});
    const status = result.stdout?.match(/<body[^>]*data-test="([^"]+)"/)?.[1];
    assert.equal(status,'pass',status || result.error?.message || result.stderr.slice(-400));
    console.log('界面模拟通过',mac?'macOS':'Windows',popup==='none'?'工具箱':popup==='clipboard'?'快捷键剪贴板':'菜单栏面板');
  } finally { rmSync(temp,{recursive:true,force:true,maxRetries:3}); }
}
