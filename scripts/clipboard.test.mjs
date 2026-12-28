// 用独立上下文验证页面状态，不读取开发机上的真实剪贴板或浏览器存储。
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = ['ui.js', 'clipboard.js', 'app.js'].map(file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')).join('\n');

/**
 * 模拟旧版已保存的偏好，在应用初始化前提供本地数据并读取指定表达式的结果。
 * @param {object|null} saved 旧版本地数据，首次打开时为 null。
 * @param {string} expression 需要验证的页面状态。
 * @returns {unknown} 页面实际计算结果。
 */
function readState(saved, expression) {
  return runInNewContext(source + '\nloadLocalData();\n' + expression, {
    window: {},
    document: { addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } },
    localStorage: { getItem() { return JSON.stringify(saved); } }
  });
}

test('首次打开剪贴板从零条开始', () => {
  assert.equal(readState(null, 'CLIP_ITEMS.length'), 0);
});

test('已固定的旧示例不再出现，账号收藏和保留天数仍然恢复', () => {
  const saved = {
    version: 1, systems: [{ id: 'kept', accounts: [{ favorite: true }] }],
    clipboardItems: [{ id: 2, time: '12-18 11:33:01', pinned: true }],
    settings: { retentionDays: 7 }
  };
  assert.equal(readState(saved, 'CLIP_ITEMS.length'), 0);
  assert.equal(readState(saved, 'SYSTEMS[0].accounts[0].favorite && state.retentionDays'), 7);
});

test('普通偏好保存不会把原生历史再次写入网页存储', () => {
  assert.doesNotMatch(readState(null, 'CLIP_ITEMS = [{text:"PRIVATE_CLIP"}]; JSON.stringify(localDataPayload())'), /PRIVATE_CLIP/);
});

test('Tauri 安装包隐藏演示栏，检查更新、文件工具和历史命令走桌面接口', async () => {
  const classes = new Set();
  const ctx = {
    location: { hostname: '', pathname: '/' },
    document: { documentElement: { classList: { add(value) { classes.add(value); } } },
      readyState: 'loading', addEventListener() {} },
    window: { CLIPNEST_CONFIG: { version: '0.6.0', repo: 'test/project' },
      __TAURI__: { core: { async invoke(name, args) {
        if (name === 'fetch_version' && args.url === 'https://test.github.io/project/version.json') return { version: '0.7.0' };
        if (name === 'file_tool' && args.action === 'hashFile' && args.path === '/file') return { size: 123 };
        if (name === 'clipboard_list' && args.query === '关键词') return { items: [] };
        throw new Error('桌面命令或参数不匹配');
      } } } }
  };
  for (const file of ['release.js','tools.js']) {
    runInNewContext(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), ctx);
  }
  const { ClipNestNative, ClipNestRelease } = ctx.window;
  assert.ok(classes.has('native-app'));
  assert.equal((await ClipNestRelease.checkUpdate()).hasUpdate, true);
  assert.equal((await ClipNestNative.call('hashFile', { path: '/file' })).size, 123);
  assert.equal((await ClipNestNative.call('clipboardList', { query: '关键词' })).items.length, 0);
});

test('固定项排在最前，其他记录最新优先，全文搜索可匹配预览之后的文字', () => {
  const saved = { version: 1, systems: [] };
  const rows = [
    { id: 1, pinned: true, text: '较早' },
    { id: 2, pinned: false, text: '预览', matched: true },
    { id: 3, pinned: false, text: '较新' }
  ];
  const init = 'CLIP_ITEMS = ' + JSON.stringify(rows) + ';';
  const result = 'filteredClipItems().map(item => item.id).join(",")';
  assert.equal(readState(saved, init + result), '1,3,2');
  assert.equal(readState(saved, init + 'state.clipSearch="长文末尾";' + result), '2');
});

test('真实正文、来源名和路径只能按文本显示，图片不再使用假聊天截图', () => {
  const content = { id: 3, kind: 'image', source: '<b>来源</b>', text: '<img onerror=evil()>',
    thumbnail: 'data:image/png;base64,AA==', meta: '1 × 1', createdAt: 1000 };
  const html = readState(null, 'clipCardHTML(' + JSON.stringify(content) + ')');
  assert.ok(html.includes('data-thumbnail="3"'));
  assert.ok(!html.includes(content.thumbnail));
  assert.ok(html.includes('&lt;b&gt;来源'));
  assert.ok(!html.includes('<img onerror='));
});

test('剪贴板通知高频到达时仅保留一个在途请求和一次最新刷新', async () => {
  const requests = [];
  const ctx = {
    window: {ClipNestNative: {isNative: () => true, call: (_, args) => new Promise(resolve => requests.push({args,resolve}))}},
    document: {addEventListener() {}, querySelector() {return null;}, querySelectorAll() {return [];}}
  };
  runInNewContext(source + `
    setClipStatus = updateStorageStatus = renderClipboard = () => {};
    this.refresh = refreshClipboard;
    this.stateRef = state;
    this.getItems = () => CLIP_ITEMS;`, ctx);
  const pending = ctx.refresh();
  for (let i=0; i<100; ++i) {
    ctx.stateRef.clipSearch = String(i);
    ctx.refresh();
  }
  assert.equal(requests.length, 1);
  requests[0].resolve({items: [{id:1}]});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].args.query, '99');
  requests[1].resolve({items: [{id:2}]});
  await pending;
  assert.equal(ctx.getItems()[0].id, 2);
});

test('连续刷新只接收新增预览，已知正文复用而固定状态仍采用最新值', async () => {
  const ctx = {
    window: {ClipNestNative: {isNative: () => true, async call(name, args) {
      assert.equal(name, 'clipboardList');
      assert.equal(args.afterId, 8);
      return {items: [{id:8,text:'',pinned:true}, {id:9,text:'新内容',pinned:false}]};
    }}},
    document: {addEventListener() {}, querySelector() {return null;}, querySelectorAll() {return [];}}
  };
  await runInNewContext(source + `
    setClipStatus = updateStorageStatus = renderClipboard = () => {};
    CLIP_ITEMS = [{id:5,text:'应被移除'}, {id:8,text:'保留原文',pinned:false}];
    this.items = () => CLIP_ITEMS;
    refreshClipboard();`, ctx);
  const items = ctx.items();
  assert.equal(items.length, 2);
  assert.equal(items[0].text, '保留原文');
  assert.ok(items[0].pinned);
  assert.equal(items[1].text, '新内容');
});

test('桌面端离开剪贴页后不查询，重新进入只合并仍存在的预览与最新标记', async () => {
  let active = false, calls = 0;
  const ctx = {
    window: {toolbox: {active: () => active}, ClipNestNative: {isNative: () => true, async call(_,args) {
      ++calls;
      assert.equal(args.compact, true);
      return {items:[{id:9,text:'新增',pinned:false}],retained:[[8,true,false]]};
    }}},
    document: {addEventListener() {}, querySelector() {return null;}, querySelectorAll() {return [];}}
  };
  runInNewContext(source + `
    setClipStatus = updateStorageStatus = renderClipboard = () => {};
    CLIP_ITEMS = [{id:5,text:'过期'}, {id:8,text:'已有',pinned:false,matched:true}];
    this.items = () => CLIP_ITEMS;
    this.refresh = refreshClipboard;`,ctx);
  await ctx.refresh();
  assert.equal(calls,0);
  active = true;
  await ctx.refresh();
  assert.equal(calls,1);
  assert.equal(JSON.stringify(ctx.items()),JSON.stringify([{id:9,text:'新增',pinned:false},{id:8,text:'已有',pinned:true,matched:false}]));
});

test('图片仍在屏幕内时，重复可见通知不会因缓存淘汰而再次请求缩略图', async () => {
  const calls = [];
  const ctx = {
    window: {ClipNestNative: {isNative: () => true, async call(name, {id}) {
      assert.equal(name, 'clipboardThumbnail');
      calls.push(id);
      return 'data:image/png;base64,AA==#' + id;
    }}},
    document: {addEventListener() {}}
  };
  const images = Array.from({length:16}, (_,i) => ({
    dataset:{thumbnail:String(i+1),visible:'1'}, isConnected:true,
    getAttribute(name) { return this[name] ?? null; }
  }));
  ctx.images = images;
  runInNewContext(source + `
    CLIP_ITEMS = images.map(img => ({id:Number(img.dataset.thumbnail)}));
    this.load = () => {
      for (const img of images) visibleImages.add(img);
      return loadVisibleImages();
    };
    this.cacheSize = () => thumbnailCache.size;`,ctx);
  await ctx.load();
  assert.equal(ctx.cacheSize(),12);
  await ctx.load();
  assert.equal(calls.length,16);
  // 第一张已离开缓存，真正移除 src 再进入时仍需重新取图。
  delete images[0].src;
  await ctx.load();
  assert.deepEqual(calls.slice(16),[1]);
  assert.equal(ctx.cacheSize(),12);
});

/**
 * 用可见性通知驱动真实预览逻辑，只给测试进程提供可计数的对象地址。
 * @param {boolean} mac 模拟 macOS 桌面入口，其它入口继续使用原有数据地址。
 * @returns {object} 图片、引用计数和可控的交叉观察回调。
 */
function previewFixture(mac = true) {
  const sourceURL = 'data:image/png;base64,iVBORw0KGgo=';
  const created = [], revoked = [], calls = [];
  const img = {
    isConnected:true, dataset:{thumbnail:'1'},
    /** 读取图片当前属性，不存在时按 DOM 约定返回空值。 */
    getAttribute(name) { return this[name] ?? null; },
    /** 删除指定属性，模拟离屏。 */
    removeAttribute(name) { delete this[name]; },
    /** 让初次测量的图片落在测试视口内。 */
    getBoundingClientRect() { return {height:10,top:1,bottom:11}; }
  };
  let callback;
  const ctx = {
    Blob, atob,
    URL:{
      /** 记录 PNG 内容并按申请次序返回唯一地址。 */
      createObjectURL(blob) { created.push(blob); return 'blob:test-' + created.length; },
      /** 保留撤销次序，以便识别重复释放。 */
      revokeObjectURL(url) { revoked.push(url); }
    },
    IntersectionObserver:class {
      /** 保存产品观察回调，供测试驱动进入和离开视口。 */
      constructor(cb) { callback = cb; }
      /** 测试手工推进可见性，不连接系统观察器。 */
      observe() {}
      /** 注销后由用例检查节点引用已释放。 */
      unobserve() {}
    },
    window:{
      toolbox:{mac,active:()=>true},
      ClipNestNative:{isNative:()=>true,
      /** 仅允许获取虚构 PNG，记录请求编号。 */
      async call(name, {id}) {
        assert.equal(name,'clipboardThumbnail');
        calls.push(id);
        return sourceURL;
      }}
    },
    document:{
      /** 隔离应用初始化事件。 */
      addEventListener() {},
      /** 返回固定的测试视口。 */
      querySelector() { return {getBoundingClientRect:()=>({top:0,bottom:100})}; },
      /** 仅返回仍在测试列表中的图片。 */
      querySelectorAll() { return img.isConnected ? [img] : []; }
    }
  };
  runInNewContext(source + `
    CLIP_ITEMS = [{id:1}];
    this.observe = observeClipImages;
    this.empty = () => { CLIP_ITEMS = []; observeClipImages(); };
    this.cached = () => thumbnailCache.size;`,ctx);
  return {ctx,img,sourceURL,created,revoked,calls,notify:isIntersecting=>callback([{target:img,isIntersecting}])};
}

test('macOS 缩略图在离屏和移除时释放，回到屏内复用缓存并建立新地址', async () => {
  const {ctx,img,notify,created,revoked,calls} = previewFixture();
  ctx.observe();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(img.src,'blob:test-1');
  assert.equal(created[0].type,'image/png');
  assert.deepEqual(new Uint8Array(await created[0].arrayBuffer()),Uint8Array.of(137,80,78,71,13,10,26,10));
  const oldError = img.onerror;
  notify(true);
  assert.equal(created.length,1);
  notify(false);
  notify(false);
  assert.deepEqual(revoked,['blob:test-1']);
  assert.equal(img.src,undefined);
  notify(true);
  oldError();
  assert.equal(img.src,'blob:test-2');
  assert.deepEqual(calls,[1]);
  img.isConnected=false;
  ctx.empty();
  ctx.empty();
  assert.deepEqual(revoked,['blob:test-1','blob:test-2']);
  assert.equal(ctx.cached(),0);
  assert.equal(img.src,undefined);
});

test('macOS 临时地址创建或加载失败时，仍用原预览且不重复申请', async () => {
  for (const failure of ['create','assign','load']) {
    const {ctx,img,notify,sourceURL,revoked,calls} = previewFixture();
    if (failure==='create') ctx.URL.createObjectURL = () => { throw Error('模拟不支持'); };
    if (failure==='assign') {
      Object.defineProperty(img,'src',{
        configurable:true,
        /** 模拟图片属性拒绝对象地址，但允许回退到数据地址。 */
        set(value) {
          if (value.startsWith('blob:')) throw Error('模拟赋值失败');
          Object.defineProperty(img,'src',{value,configurable:true});
        }
      });
    }
    ctx.observe();
    await new Promise(resolve=>setImmediate(resolve));
    if (failure==='load') {
      assert.equal(img.src,'blob:test-1');
      img.onerror();
      assert.equal(img.onerror,null);
    }
    assert.equal(img.src,sourceURL);
    notify(false);
    assert.deepEqual(revoked,failure==='create' ? [] : ['blob:test-1']);
    assert.deepEqual(calls,[1]);
  }
});

test('非 macOS 桌面继续使用原预览地址', async () => {
  const {ctx,img,notify,created,sourceURL,revoked} = previewFixture(false);
  ctx.observe();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(img.src,sourceURL);
  notify(false);
  assert.deepEqual(created,[]);
  assert.deepEqual(revoked,[]);
});

test('仅在鼠标悬停图片缩略图时显示大图预览，悬停卡片空白处不触发并保持下方按钮可用', async () => {
  const calls = [], listeners = {};
  const classes = new Set();
  const previewEl = {
    className:'', style:{}, children:[],
    classList:{ add(name){ classes.add(name); }, remove(name){ classes.delete(name); } },
    append(...nodes){ this.children.push(...nodes); },
    setAttribute(){},
    offsetWidth:300, offsetHeight:220
  };
  const metaEl = { textContent:'', hidden:false };
  const imgEl = {
    alt:'', src:null, onload:null, onerror:null,
    getAttribute(name){ return this[name] ?? null; },
    removeAttribute(name){ delete this[name]; }
  };
  const card = {
    dataset:{id:'7'}, isConnected:true,
    querySelector(selector){ return selector === '.clip-thumb' ? thumb : null; },
    contains(node){ return node === thumb; },
    getBoundingClientRect(){ return {left:300, right:520, top:200, height:120, width:220}; }
  };
  const thumb = {
    dataset:{thumbnail:'7'},
    closest(selector){
      if (selector === '.clip-thumb') return thumb;
      if (selector === '.clip-card[data-kind="image"]') return card;
      return null;
    },
    contains(node){ return node === thumb; },
    getBoundingClientRect(){ return {left:310, right:408, top:240, height:78, width:98}; }
  };
  const body = {
    closest(){ return null; },
    contains(){ return false; }
  };
  const list = { addEventListener(type, fn){ listeners[type] = fn; } };
  const stub = { addEventListener(){} };
  const created = [previewEl, metaEl];
  const ctx = {
    setTimeout, clearTimeout,
    URL:{ createObjectURL(){ return 'blob:preview'; }, revokeObjectURL(){} },
    IntersectionObserver:class { observe(){} unobserve(){} },
    window:{
      innerWidth:1200, innerHeight:800,
      toolbox:{mac:false, quickPaste:true},
      clipnestPopupMode:'full',
      ClipNestNative:{ isNative:()=>true, async call(name, args){
        assert.equal(name, 'clipboardPreview');
        calls.push(args.id);
        return 'data:image/png;base64,AAAA';
      }},
      addEventListener(){}
    },
    document:{
      addEventListener(){},
      createElement(tag){ return tag === 'img' ? imgEl : created.shift(); },
      body:{ appendChild(){} },
      querySelector(sel){ return sel === '#clipList' ? list : stub; },
      querySelectorAll(){ return []; }
    }
  };
  runInNewContext(source + `
    CLIP_ITEMS = [{id:7, kind:'image', meta:'320 × 240 · 12 KB'}];
    this.bind = bindClipboard;
    this.observe = observeClipImages;
    this.setItems = (items) => { CLIP_ITEMS = items; };
    this.cacheKeys = () => [...previewCache.keys()];`, ctx);
  ctx.bind();
  // 悬停卡片正文/按钮区域（不在缩略图上）不显示预览，也不请求大图。
  listeners.pointerover({ target: body, relatedTarget:null });
  await new Promise(resolve => setTimeout(resolve, 230));
  assert.deepEqual(calls, []);
  assert.ok(!classes.has('show'));
  // 悬停缩略图后才请求大图，并贴缩略图右侧显示。
  listeners.pointerover({ target: thumb, relatedTarget:null });
  await new Promise(resolve => setTimeout(resolve, 230));
  imgEl.onload();
  assert.deepEqual(calls, [7]);
  assert.ok(classes.has('show'));
  assert.equal(metaEl.textContent, '320 × 240 · 12 KB');
  assert.equal(previewEl.style.left, '420px');
  assert.equal(previewEl.style.top, '169px');
  // 鼠标从缩略图移到卡片正文时收起预览。
  listeners.pointerout({ target: thumb, relatedTarget: body });
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.ok(!classes.has('show'));
  // 再次悬停卡片正文仍然不会弹出预览。
  listeners.pointerover({ target: body, relatedTarget:null });
  await new Promise(resolve => setTimeout(resolve, 230));
  assert.deepEqual(calls, [7]);
  assert.ok(!classes.has('show'));
  ctx.setItems([]);
  ctx.observe();
  assert.equal(ctx.cacheKeys().length, 0);
});

test('图片卡片内嵌 OCR 文本、识别中、空结果与失败重试状态，并转义识别内容', () => {
  const item = { id: 3, kind: 'image', source: '<b>截图</b>', text: '12 KB', meta: '100 × 50 像素',
    createdAt: 1000, thumbnail: 'data:image/png;base64,AA==' };
  const desktop = 'window.toolbox={mac:true};window.ClipNestNative={isNative:()=>true};';
  const done = readState(null, desktop + 'clipCardHTML(' + JSON.stringify({...item, ocr: '发票 <script> 12345', ocrDone: true}) + ')');
  assert.ok(done.includes('data-state="done"'));
  assert.ok(done.includes('发票 &lt;script&gt; 12345'));
  assert.ok(done.includes('data-action="copy-ocr"'));
  assert.ok(done.includes('重新识别'));
  assert.ok(done.indexOf('class="clip-body"') < done.indexOf('class="clip-ocr"'));
  assert.ok(done.indexOf('class="clip-ocr"') < done.indexOf('class="clip-bottom"'));
  const pending = readState(null, desktop + 'clipCardHTML(' + JSON.stringify({...item, ocr: '', ocrDone: false}) + ')');
  assert.ok(pending.includes('data-state="pending"'));
  assert.ok(pending.includes('正在识别图片中的文字'));
  assert.ok(pending.includes('data-action="ocr"') && !pending.includes('重新识别'));
  const empty = readState(null, desktop + 'clipCardHTML(' + JSON.stringify({...item, ocr: '', ocrDone: true}) + ')');
  assert.ok(empty.includes('data-state="empty"'));
  assert.ok(empty.includes('未在图片中识别到文字'));
  const failed = readState(null, desktop + 'ocrErrors.set(3, "系统<失败>");clipCardHTML(' + JSON.stringify({...item, ocr: '', ocrDone: false}) + ')');
  assert.ok(failed.includes('data-state="error"'));
  assert.ok(failed.includes('识别失败：系统&lt;失败&gt;'));
  assert.ok(failed.includes('data-action="ocr"') && failed.includes('重试'));
  const web = readState(null, 'clipCardHTML(' + JSON.stringify({...item, ocr: '网页不显示', ocrDone: true}) + ')');
  assert.ok(!web.includes('clip-ocr') && !web.includes('data-action="ocr"'));
});

test('自动 OCR 串行识别图片并写回记录，失败保留重试入口且不反复自动重试', async () => {
  const calls = [];
  let releaseFirst;
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
  const ctx = {
    window: {
      toolbox: {mac: true, active: () => true},
      ClipNestNative: {
        isNative: () => true,
        call(name, args) {
          assert.equal(name, 'clipboardOcr');
          calls.push(args);
          if (args.id === 11) return new Promise((resolve) => { releaseFirst = () => resolve('图片十一的文字'); });
          if (args.id === 10 && !args.force) return Promise.reject(new Error('无法解码图片'));
          return Promise.resolve('图片' + args.id + '的文字');
        }
      }
    },
    document: {addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }}
  };
  runInNewContext(source + `
    setClipStatus = updateStorageStatus = renderClipboard = () => {};
    CLIP_ITEMS = [
      {id:11, kind:'image', ocr:'', ocrDone:false},
      {id:12, kind:'image', ocr:'', ocrDone:false},
      {id:10, kind:'image', ocr:'', ocrDone:false},
      {id:13, kind:'text', ocr:'', ocrDone:true}
    ];
    this.items = () => CLIP_ITEMS;
    this.errors = () => [...ocrErrors.entries()];
    this.run = runClipOcr;
    this.queued = () => [...ocrQueued];
    this.running = () => ocrRunning;
    this.retry = (id) => queueClipOcr(CLIP_ITEMS.find(item => item.id === id));
    for (const item of CLIP_ITEMS) queueClipOcr(item);`, ctx);
  // 同一时刻只发出一个 OCR 请求，其余排队等待。
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 11);
  assert.equal(calls[0].force, false);
  assert.equal(ctx.items().find(item => item.id === 11).ocrDone, false);
  releaseFirst();
  await flush();
  assert.deepEqual(calls.map(call => call.id), [11, 12, 10]);
  assert.ok(calls.every(call => call.force === false));
  const items = ctx.items();
  assert.equal(items.find(item => item.id === 11).ocr, '图片十一的文字');
  assert.equal(items.find(item => item.id === 11).ocrDone, true);
  assert.equal(items.find(item => item.id === 12).ocr, '图片12的文字');
  assert.equal(items.find(item => item.id === 12).ocrDone, true);
  assert.equal(items.find(item => item.id === 10).ocrDone, false);
  assert.equal(JSON.stringify(ctx.errors()), JSON.stringify([[10, '无法解码图片']]));
  assert.equal(ctx.running(), false);
  assert.equal(JSON.stringify(ctx.queued()), '[]');
  // 已失败的图片不会自动再次排队，避免每次刷新重复请求。
  ctx.retry(10);
  assert.equal(calls.length, 3);
  // 手动强制重试成功后写入结果并清除错误。
  await ctx.run(10, true);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].id, 10);
  assert.equal(calls[3].force, true);
  assert.equal(items.find(item => item.id === 10).ocr, '图片10的文字');
  assert.equal(items.find(item => item.id === 10).ocrDone, true);
  assert.equal(JSON.stringify(ctx.errors()), '[]');
  // 已完成的图片不会被自动队列再次处理。
  ctx.retry(10);
  ctx.retry(11);
  assert.equal(calls.length, 4);
});

test('紧凑刷新从保留元组同步 OCR 结果', async () => {
  const ctx = {
    window: {toolbox: {active: () => true}, ClipNestNative: {isNative: () => true, async call(name) {
      assert.equal(name, 'clipboardList');
      return {items: [{id: 9, kind: 'text', text: '', pinned: false, matched: false, ocr: '', ocrDone: true}],
        retained: [[8, false, false, '旧图识别文字', true]]};
    }}},
    document: {addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }}
  };
  await runInNewContext(source + `
    setClipStatus = updateStorageStatus = renderClipboard = () => {};
    CLIP_ITEMS = [{id:8, kind:'image', text:'旧图', matched:false, ocr:'', ocrDone:false}];
    this.items = () => CLIP_ITEMS;
    refreshClipboard();`, ctx);
  const items = ctx.items();
  assert.equal(items.find(item => item.id === 8).ocr, '旧图识别文字');
  assert.equal(items.find(item => item.id === 8).ocrDone, true);
  assert.equal(items.find(item => item.id === 9).ocr, '');
});

test('较早返回的列表快照不会把已完成的 OCR 状态覆盖回未识别', async () => {
  const ctx = {
    window: {ClipNestNative: {isNative: () => true, async call() {
      return {items: [{id: 8, kind: 'image', text: '', pinned: false, matched: false, ocr: '', ocrDone: false}]};
    }}},
    document: {addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }}
  };
  await runInNewContext(source + `
    setClipStatus = updateStorageStatus = renderClipboard = () => {};
    CLIP_ITEMS = [{id:8, kind:'image', text:'旧图', matched:false, ocr:'已有识别', ocrDone:true}];
    this.items = () => CLIP_ITEMS;
    refreshClipboard();`, ctx);
  const item = ctx.items()[0];
  assert.equal(item.text, '旧图');
  assert.equal(item.ocr, '已有识别');
  assert.equal(item.ocrDone, true);
});

test('本地筛选支持按图片 OCR 文字搜索', () => {
  const saved = { version: 1, systems: [] };
  const rows = [{ id: 1, kind: 'image', pinned: false, text: '12 KB', source: '截图', meta: '100 × 50 像素', ocr: '发票号码 888', ocrDone: true }];
  const init = 'CLIP_ITEMS = ' + JSON.stringify(rows) + ';';
  assert.equal(readState(saved, init + 'state.clipSearch="发票";filteredClipItems().map(item => item.id).join(",")'), '1');
  assert.equal(readState(saved, init + 'state.clipSearch="不存在";filteredClipItems().length'), 0);
});

test('刷新列表只优先识别运行期间新到达的图片，不把历史旧图全部排队', async () => {
  const calls = [];
  let release;
  const img = (id) => ({id, kind: 'image', text: '', pinned: false, matched: false, ocr: '', ocrDone: false});
  const ctx = {
    window: {toolbox: {active: () => true}, ClipNestNative: {isNative: () => true, call(name, args) {
      if (name === 'clipboardList') return Promise.resolve(ctx.listResult);
      if (name === 'clipboardOcr') {
        calls.push(args.id);
        return new Promise((resolve) => { release = () => resolve('新图文字'); });
      }
      throw new Error('unexpected ' + name);
    }}},
    document: {addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }}
  };
  await runInNewContext(source + `
    setClipStatus = updateStorageStatus = renderClipboard = () => {};
    CLIP_ITEMS = [];
    this.items = () => CLIP_ITEMS;
    this.refresh = () => refreshClipboard();`, ctx);
  // 首次加载：由 renderClipboard 只挑当前展示的图片识别，refresh 本身不排队历史旧图。
  ctx.listResult = {items: [img(5), img(4), img(3)], retained: []};
  await ctx.refresh();
  assert.equal(calls.length, 0);
  assert.equal(ctx.items().length, 3);
  // 运行期间复制的新截图（id 6）到达：即使列表里带着旧图，也只把新截图优先入队。
  ctx.listResult = {items: [img(6), img(5), img(4), img(3)], retained: []};
  const pending = ctx.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [6]);
  release();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  const items = ctx.items();
  assert.equal(items.find(item => item.id === 6).ocr, '新图文字');
  assert.equal(items.find(item => item.id === 6).ocrDone, true);
  assert.equal(items.find(item => item.id === 5).ocrDone, false);
  assert.equal(calls.length, 1);
});


test('图片卡片内嵌译文区域显示入口、翻译中、译文与失败重试，并转义译文内容', () => {
  const item = { id: 3, kind: 'image', source: '截图', text: '12 KB', meta: '100 × 50 像素', createdAt: 1000,
    ocr: 'Hello world', ocrDone: true };
  const desktop = 'window.toolbox={mac:true};window.ClipNestNative={isNative:()=>true};const ITEM=' + JSON.stringify(item) + ';';
  const offItem = JSON.stringify({...item, ocr: '', ocrDone: false});
  assert.ok(!readState(null, desktop + 'clipOcrHTML(' + offItem + ')').includes('clip-tr'));
  // OCR 完成后才出现「翻译」入口，位于原文下方。
  const idle = readState(null, desktop + 'clipOcrHTML(ITEM)');
  assert.ok(idle.includes('data-action="translate"') && idle.includes('clip-tr-run'));
  assert.ok(idle.indexOf('class="clip-ocr-text"') < idle.indexOf('class="clip-tr"'));
  const pending = readState(null, desktop + 'clipTr.set(3,{state:"pending",text:"",error:"",full:false});clipOcrHTML(ITEM)');
  assert.ok(pending.includes('data-state="pending"') && pending.includes('正在翻译…'));
  const done = readState(null, desktop + 'clipTr.set(3,{state:"done",text:"你好 <b>世界</b>",error:"",full:false});clipOcrHTML(ITEM)');
  assert.ok(done.includes('data-state="done"'));
  assert.ok(done.includes('你好 &lt;b&gt;世界&lt;/b&gt;'));
  assert.ok(!done.includes('<b>世界</b>'));
  assert.ok(done.includes('data-action="copy-translation"') && done.includes('data-action="tr-close"'));
  assert.ok(done.includes('重新翻译'));
  // 未展开的短译文不出现「展开全文」；较长的译文可以通过按钮展开或收起。
  assert.ok(!done.includes('data-action="tr-more"'));
  const long = readState(null, desktop + 'clipTr.set(3,{state:"done",text:"a\\nb",error:"",full:false});clipOcrHTML(ITEM)');
  assert.ok(long.includes('data-action="tr-more"') && long.includes('展开全文'));
  const expanded = readState(null, desktop + 'clipTr.set(3,{state:"done",text:"a\\nb",error:"",full:true});clipOcrHTML(ITEM)');
  assert.ok(expanded.includes('clip-tr-text expanded') && expanded.includes('收起'));
  const failed = readState(null, desktop + 'clipTr.set(3,{state:"error",text:"",error:"网络<失败>",full:false});clipOcrHTML(ITEM)');
  assert.ok(failed.includes('data-state="error"') && failed.includes('翻译失败：网络&lt;失败&gt;') && failed.includes('重试'));
  // 网页版没有原生翻译能力，不显示译文区域。
  const web = readState(null, 'CLIP_ITEMS=[{id:3,kind:"image",ocr:"Hi",ocrDone:true}];clipOcrHTML(CLIP_ITEMS[0])');
  assert.ok(!web.includes('clip-tr'));
});

test('卡片翻译只发送识别出的文字，成功后写回译文，失败可重试且过期结果被丢弃', async () => {
  const calls = [];
  const replies = [];
  const ctx = {
    window: {
      toolbox: {mac: true, active: () => true},
      ClipNestNative: {
        isNative: () => true,
        call(name, args) {
          if (name === 'translateText') {
            calls.push(args);
            return new Promise((resolve, reject) => replies.push({resolve, reject}));
          }
          throw new Error('unexpected ' + name);
        }
      }
    },
    document: {addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }}
  };
  runInNewContext(source + `
    setClipStatus = updateStorageStatus = renderClipboard = showToast = () => {};
    CLIP_ITEMS = [
      {id:21, kind:'image', ocr:'第一行\\n第二行', ocrDone:true},
      {id:22, kind:'image', ocr:'', ocrDone:false}
    ];
    this.stateOf = (id) => clipTr.get(id)?.state || '';
    this.textOf = (id) => clipTr.get(id)?.text || '';
    this.render = (id) => clipTrHTML(CLIP_ITEMS.find(item => item.id === id));
    this.run = translateClipItem;`, ctx);
  // 未识别出文字的图片不会发起翻译请求。
  await ctx.run(22);
  assert.equal(calls.length, 0);
  // 只把按行拆分后的识别文字发给后端，目标语言留空以沿用设置。
  const first = ctx.run(21);
  assert.equal(calls.length, 1);
  assert.equal(JSON.stringify(calls[0].segments), JSON.stringify(['第一行', '第二行']));
  assert.equal(calls[0].source, null);
  assert.equal(calls[0].target, null);
  assert.equal(ctx.stateOf(21), 'pending');
  assert.ok(ctx.render(21).includes('正在翻译…'));
  // 翻译进行中再次点击「重新翻译」：较早返回的结果必须被丢弃。
  const second = ctx.run(21);
  assert.equal(calls.length, 2);
  replies[0].resolve({segments: ['旧译文', ''], detectedSource: 'zh-Hans', provider: 'free'});
  await first;
  assert.equal(ctx.stateOf(21), 'pending');
  assert.equal(ctx.textOf(21), '');
  replies[1].resolve({segments: ['Line one', 'Line two'], detectedSource: 'zh-Hans', provider: 'free'});
  await second;
  assert.equal(ctx.stateOf(21), 'done');
  assert.equal(ctx.textOf(21), 'Line one\nLine two');
  const html = ctx.render(21);
  assert.ok(html.includes('Line one\nLine two'));
  assert.ok(html.includes('data-action="copy-translation"'));
  // 失败时显示中文错误并保留重试入口。
  const third = ctx.run(21);
  replies[2].reject(new Error('翻译请求超时，请检查网络后重试'));
  await third;
  assert.equal(ctx.stateOf(21), 'error');
  assert.ok(ctx.render(21).includes('翻译失败：翻译请求超时，请检查网络后重试'));
  const retry = ctx.run(21);
  replies[3].resolve({segments: ['Retry ok', ''], detectedSource: 'zh-Hans', provider: 'free'});
  await retry;
  assert.equal(ctx.stateOf(21), 'done');
  assert.equal(ctx.textOf(21), 'Retry ok\n');
});

