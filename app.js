/* ClipNest high-fidelity prototype — vanilla JS, no dependencies */

const DEFAULT_SYSTEMS = [
  {
    id: 'wecom', name: '企业微信', mark: '企', color: '#2f7cf6', category: '协同办公',
    tags: ['生产', '协同办公'], targetText: '企业微信 macOS · work.weixin.qq.com',
    loginSub: '使用账号密码登录管理后台',
    accounts: [
      { id: 'wecom-admin', role: '管理员', tone: 'red', avatar: '林', username: 'admin@clipnest', password: 'Calm@2026!WeCom', totpCodes: ['482193', '731904'], note: '用于审批与后台管理；每 90 天轮换一次。', tags: ['生产', '高权限'], favorite: true, requireBiometric: true, requireConfirm: true, lastUsed: '今天 10:42', changed: '2026-11-02', rotation: 90 },
      { id: 'wecom-kefu', role: '普通成员', tone: 'teal', avatar: '客', username: 'kefu@clipnest', password: 'Kefu#2026', totpCodes: ['920481', '615207'], note: '客服坐席共用，禁止用于后台管理。', tags: ['生产', '客服'], favorite: false, requireBiometric: false, requireConfirm: false, lastUsed: '昨天 17:20', changed: '2026-12-01', rotation: 90 },
      { id: 'wecom-ops', role: '普通成员', tone: 'teal', avatar: '运', username: 'ops@clipnest', password: 'Ops@2026!', totpCodes: ['308774', '942116'], note: '运营活动配置与数据查看。', tags: ['生产', '运营'], favorite: false, requireBiometric: false, requireConfirm: false, lastUsed: '12-16 09:08', changed: '2026-10-18', rotation: 90 }
    ]
  },
  {
    id: 'yonyou', name: '用友 U8', mark: '用', color: '#1f6feb', category: '财务系统',
    tags: ['财务', '生产'], targetText: '用友 U8 客户端 · u8.example.com',
    loginSub: '使用账号密码登录 U8 企业门户',
    accounts: [
      { id: 'yonyou-lead', role: '账套主管', tone: 'purple', avatar: '财', username: 'caiwu@clipnest', password: 'Yonyou@2026', totpCodes: ['114920', '773305'], note: '账套 003 · 负责月末结账与凭证审核。', tags: ['财务', '高权限'], favorite: true, requireBiometric: true, requireConfirm: true, lastUsed: '今天 09:15', changed: '2026-11-20', rotation: 60 },
      { id: 'yonyou-maker', role: '制单员', tone: 'blue', avatar: '制', username: 'zhijian@clipnest', password: 'Zhijian#88', totpCodes: ['552014', '830927'], note: '日常凭证录入，仅限工作日使用。', tags: ['财务'], favorite: false, requireBiometric: false, requireConfirm: false, lastUsed: '昨天 16:40', changed: '2026-12-05', rotation: 90 },
      { id: 'yonyou-audit', role: '审核员', tone: 'gray', avatar: '审', username: 'shenhe@clipnest', password: 'Shenhe$2026', totpCodes: ['663190', '208441'], note: '只读审核，不可修改凭证。', tags: ['财务', '只读'], favorite: false, requireBiometric: false, requireConfirm: false, lastUsed: '12-15 11:02', changed: '2026-09-12', rotation: 90 }
    ]
  },
  {
    id: 'kingdee', name: '金蝶云星空', mark: '金', color: '#d99a00', category: '财务系统',
    tags: ['财务', '生产'], targetText: '金蝶云星空网页版 · kingdee.example.com',
    loginSub: '使用账号密码登录金蝶云星空',
    accounts: [
      { id: 'kingdee-lead', role: '财务主管', tone: 'amber', avatar: '金', username: 'finance@clipnest', password: 'Kingdee@2026', totpCodes: ['740182', '392650'], note: '负责报表与结账，需二次确认。', tags: ['财务', '高权限'], favorite: true, requireBiometric: true, requireConfirm: true, lastUsed: '12-17 14:30', changed: '2026-12-08', rotation: 60 },
      { id: 'kingdee-cashier', role: '出纳', tone: 'green', avatar: '出', username: 'cashier@clipnest', password: 'Cashier#2026', totpCodes: ['518309', '276041'], note: '银行付款与日记账。', tags: ['财务'], favorite: false, requireBiometric: false, requireConfirm: false, lastUsed: '12-17 10:05', changed: '2026-11-15', rotation: 90 }
    ]
  },
  {
    id: 'oa', name: '公司 OA', mark: 'OA', color: '#7c5cfc', category: '协同办公',
    tags: ['OA', '日常'], targetText: '公司 OA 网页版 · oa.example.com',
    loginSub: '使用账号密码登录公司 OA',
    accounts: [
      { id: 'oa-hr', role: '人事专员', tone: 'purple', avatar: '人', username: 'hr@clipnest', password: 'OA@Hr2026', totpCodes: ['209731', '845026'], note: '员工入转调离与假勤管理。', tags: ['OA', '人事'], favorite: false, requireBiometric: false, requireConfirm: false, lastUsed: '12-16 15:22', changed: '2026-10-30', rotation: 90 },
      { id: 'oa-reader', role: '只读账号', tone: 'gray', avatar: '读', username: 'guest@clipnest', password: 'Guest#Read2026', totpCodes: ['330912', '774103'], note: '仅查看公告与制度，无审批权限。', tags: ['OA', '只读'], favorite: false, requireBiometric: false, requireConfirm: false, lastUsed: '12-10 08:45', changed: '2026-08-21', rotation: 180 }
    ]
  },
  {
    id: 'mail', name: '邮箱', mark: '@', color: '#5b6472', category: '个人工具',
    tags: ['日常'], targetText: 'Safari · mail.example.com',
    loginSub: '登录个人邮箱',
    accounts: [
      { id: 'mail-personal', role: '个人邮箱', tone: 'blue', avatar: '邮', username: 'lin@clipnest.app', password: 'Mail@2026!', totpCodes: ['918204', '406573'], note: '个人邮箱，仅在本机保存。', tags: ['日常'], favorite: false, requireBiometric: false, requireConfirm: false, lastUsed: '昨天 08:10', changed: '2026-12-02', rotation: 180 }
    ]
  }
];

const TAGS = ['财务', '生产', 'OA', '日常', '高权限', '只读'];
const STORAGE_KEY = 'clipnest.local.v1';

let SYSTEMS = [];
let CLIP_ITEMS = [];
let SAVED_SWITCHES = [];

function normalizeSystems() {
  SYSTEMS.forEach((system) => system.accounts.forEach((account) => { account.systemId = system.id; }));
}

function useDefaultData() {
  SYSTEMS = JSON.parse(JSON.stringify(DEFAULT_SYSTEMS));
  CLIP_ITEMS = JSON.parse(JSON.stringify(DEFAULT_CLIP_ITEMS));
  normalizeSystems();
  SAVED_SWITCHES = [];
}

function loadLocalData() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (error) { saved = null; }
  if (saved && saved.version === 1 && Array.isArray(saved.systems) && Array.isArray(saved.clipboardItems)) {
    SYSTEMS = saved.systems;
    CLIP_ITEMS = saved.clipboardItems;
    normalizeSystems();
    const settings = saved.settings || {};
    state.retentionDays = Number(settings.retentionDays) || 30;
    SAVED_SWITCHES = Array.isArray(settings.switches) ? settings.switches : [];
  } else {
    useDefaultData();
  }
}

function collectSwitchStates() {
  return $$('.switch').filter((toggle) => toggle.id !== 'loginItemToggle').map((toggle) => toggle.getAttribute('aria-checked') === 'true');
}

function localDataPayload() {
  const retention = $('#retentionSelect');
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    systems: SYSTEMS,
    clipboardItems: CLIP_ITEMS,
    settings: {
      retentionDays: retention ? Number(retention.value) : (state.retentionDays || 30),
      switches: collectSwitchStates()
    }
  };
}

function updateStorageStatus() {
  const retention = $('#retentionLabel');
  if (retention) retention.textContent = `历史保留 ${state.retentionDays || 30} 天`;
  const usage = $('#storageUsage');
  if (!usage) return;
  let bytes = 0;
  try { bytes = new Blob([JSON.stringify(localDataPayload())]).size; } catch (error) { bytes = 0; }
  const size = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
  usage.textContent = `本地已保存 ${CLIP_ITEMS.length} 条记录 · ${size}`;
}

function saveLocalData() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(localDataPayload()));
    updateStorageStatus();
    return true;
  } catch (error) {
    showToast('本地保存失败：浏览器存储空间不足或被禁用');
    return false;
  }
}

function applySavedSettings() {
  const retentionSelect = $('#retentionSelect');
  if (retentionSelect) retentionSelect.value = String(state.retentionDays || 30);
  $$('.switch').filter((toggle) => toggle.id !== 'loginItemToggle').forEach((toggle, index) => {
    if (typeof SAVED_SWITCHES[index] === 'boolean' && toggle.getAttribute('aria-disabled') !== 'true') {
      toggle.setAttribute('aria-checked', String(SAVED_SWITCHES[index]));
      toggle.classList.toggle('on', SAVED_SWITCHES[index]);
    }
  });
}

function exportLocalData() {
  const blob = new Blob([JSON.stringify(localDataPayload(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'clipnest-local-data.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('已导出 clipnest-local-data.json');
}

function resetLocalData() {
  openConfirm({
    title: '恢复演示数据？',
    message: '会清空本机保存的剪贴板历史、收藏和偏好，并恢复初始演示数据。',
    confirmText: '恢复演示数据',
    onConfirm: () => {
      try { localStorage.removeItem(STORAGE_KEY); } catch (error) { /* ignore */ }
      window.location.reload();
    }
  });
}

/* ---------- release & update ---------- */
function releaseApi() { return window.ClipNestRelease || null; }

function initReleaseUI() {
  const api = releaseApi();
  const current = api ? api.currentVersion : '0.6.0';
  const versionEl = $('#appVersion');
  if (versionEl) versionEl.textContent = `v${current}`;
  const aboutVersion = $('#aboutVersion');
  if (aboutVersion) aboutVersion.textContent = current;
  const aboutPlatform = $('#aboutPlatform');
  if (aboutPlatform) {
    aboutPlatform.textContent = api && api.native
      ? 'macOS 安装包 · 本机工具可用'
      : '网页版 · 文件工具需安装包';
  }
  const link = $('#downloadUpdateBtn');
  if (link) {
    const urls = api ? api.urls() : { configured: false };
    if (urls.configured) {
      link.href = urls.dmg || urls.latest;
      link.title = `下载 ClipNest v${current} macOS 安装包 .dmg（${urls.repo}）`;
    } else {
      link.href = '#';
      link.title = '尚未配置 GitHub 仓库：在 config.js 填写 repo';
    }
  }
}

function handleDownloadClick(event) {
  const api = releaseApi();
  const urls = api ? api.urls() : { configured: false };
  if (!urls.configured) {
    event.preventDefault();
    showToast('尚未配置发布仓库：在 config.js 填写 repo 后即可直链下载');
    return;
  }
  showToast(`正在下载 ClipNest v${api.currentVersion} macOS 安装包（.dmg）…`);
}

async function checkForUpdate() {
  const button = $('#checkUpdateBtn');
  const status = $('#updateStatus');
  const api = releaseApi();
  if (!api || !button || !status) return;
  if (button.getAttribute('aria-busy') === 'true') return;
  button.setAttribute('aria-busy', 'true');
  const original = button.innerHTML;
  button.innerHTML = `${icon('refresh', 'icon-14')}检查中…`;
  status.textContent = '正在检查更新…';
  try {
    const result = await api.checkUpdate();
    if (result.hasUpdate) {
      status.textContent = `发现新版本 v${result.remote}`;
      const link = $('#downloadUpdateBtn');
      const urls = api.urls();
      if (link && urls.configured) link.href = urls.latest;
      showToast(`发现新版本 v${result.remote}，可点击「下载更新」`);
    } else {
      status.textContent = `已是最新版本 v${result.current}`;
      showToast(`当前已是最新版本 v${result.current}`);
    }
  } catch (error) {
    status.textContent = `当前 v${api.currentVersion} · 离线或本地预览`;
    showToast('无法获取更新信息：本地预览或离线环境');
  } finally {
    button.removeAttribute('aria-busy');
    button.innerHTML = original;
  }
}

const DEFAULT_CLIP_ITEMS = [
  { id: 1, kind: 'image', source: '企业微信', appMark: '企', appColor: '#2f7cf6', time: '12-18 11:33:32', pinned: false, title: '图片 · 企业微信', text: '该平台暂未开通线下转账支付服务 请联系平台确认', meta: '38 字符 · 5 行' },
  { id: 2, kind: 'text', source: 'Weworkmac', appMark: 'W', appColor: '#2f7cf6', time: '12-18 11:33:01', pinned: true, title: '纯文本 · Weworkmac（2 次复制）', text: '13999309605', meta: '11 字符 · 1 行', strong: true },
  { id: 3, kind: 'link', source: 'Safari', appMark: 'S', appColor: '#1d8ff2', time: '12-18 11:20:14', pinned: false, title: '链接 · Safari', text: 'https://work.weixin.qq.com/wework_admin/frame#apps', meta: '58 字符 · 1 行', link: true },
  { id: 4, kind: 'text', source: '备忘录', appMark: '记', appColor: '#f5b800', time: '12-18 10:58:09', pinned: false, title: '纯文本 · 备忘录', text: 'Q4 对账：用友 U8 账套 003，截止 12 月 31 日。', meta: '31 字符 · 1 行' },
  { id: 5, kind: 'file', source: 'Finder', appMark: 'F', appColor: '#3b82f6', time: '12-18 10:41:27', pinned: true, title: '文件 · Finder', text: 'Q4_财务对账表.xlsx', meta: '1.8 MB · 修改时间 今天 10:40' },
  { id: 6, kind: 'text', source: '企业微信', appMark: '企', appColor: '#2f7cf6', time: '12-17 18:22:03', pinned: false, title: '纯文本 · 企业微信', text: '明天上午 10 点，用友 U8 账套升级评审，请提前准备测试账套。', meta: '33 字符 · 1 行' }
];

const state = {
  view: 'clipboard',
  clipFilter: 'all',
  clipSearch: '',
  selectedClipId: 1,
  vaultUnlocked: true,
  selectedSystemId: 'wecom',
  selectedAccountId: 'wecom-admin',
  systemSearch: '',
  activeTag: null,
  fillSystemId: 'wecom',
  lastFillAccountId: 'wecom-admin',
  hudQuery: '',
  hudIndex: 0,
  hudVisibleIds: [],
  hudConfirmAccountId: null,
  captcha: { codes: ['7K9P', 'R4M8', '2X6Q', '9H3D', 'B8F2'], index: 0, confidence: 92 },
  captchaAccountId: 'wecom-admin',
  captchaSystemId: 'wecom',
  captchaFromFill: false,
  confirmCallback: null,
  retentionDays: 30,
  fillFailed: false,
  hudManualAccountId: null,
  manualReveal: false
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const esc = (value = '') => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

let toastTimer = null;
function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2900);
}

async function copyText(text, message) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  } catch (error) {
    /* 原型环境剪贴板不可用时仍给出反馈 */
  }
  if (message) showToast(message);
}

function getSystem(id) { return SYSTEMS.find((system) => system.id === id); }
function getAccount(id) {
  for (const system of SYSTEMS) {
    const account = system.accounts.find((item) => item.id === id);
    if (account) return account;
  }
  return null;
}
function accountsOf(systemId) { return (getSystem(systemId) || { accounts: [] }).accounts; }
function formatTotp(code) { return `${code.slice(0, 3)} ${code.slice(3)}`; }
function getTotp(account) {
  const slot = Math.floor(Date.now() / 30000);
  const offset = Array.from(account.id).reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
  const codes = account.totpCodes || ['482193'];
  return codes[(slot + offset) % codes.length];
}
function roleIcon(role) {
  if (role.includes('管理员') || role.includes('主管')) return icon('shield', 'icon-12');
  if (role.includes('只读') || role.includes('审核')) return icon('eye', 'icon-12');
  if (role.includes('财务') || role.includes('出纳')) return icon('key', 'icon-12');
  return '';
}

/* ---------- clipboard ---------- */
function filteredClipItems() {
  let items = CLIP_ITEMS.slice();
  if (state.clipFilter === 'pinned') items = items.filter((item) => item.pinned);
  else if (state.clipFilter !== 'all') items = items.filter((item) => item.kind === state.clipFilter);
  const query = state.clipSearch.trim().toLowerCase();
  if (query) {
    items = items.filter((item) => [item.title, item.text, item.source, item.meta].join(' ').toLowerCase().includes(query));
  }
  items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.id - b.id);
  return items;
}

function clipThumbHTML() {
  return `<div class="clip-thumb" aria-hidden="true">
    <div class="thumb-top"><span></span><span></span><span></span></div>
    <div class="thumb-chat"><div class="thumb-avatar"></div><div class="thumb-bubble">企微支付</div></div>
    <div class="thumb-line w70"></div><div class="thumb-line w45"></div>
  </div>`;
}

function clipCardHTML(item) {
  const kindLabel = { text: '文本', image: '图片', link: '链接', file: '文件' }[item.kind] || '内容';
  const textClass = ['clip-text', item.strong ? 'strong' : '', item.link ? 'link' : ''].filter(Boolean).join(' ');
  const bodyExtra = item.kind === 'image' ? clipThumbHTML() : '';
  return `<article class="clip-card ${item.id === state.selectedClipId ? 'selected' : ''}" data-id="${item.id}">
    <div class="clip-top">
      <div class="clip-kind">
        <span class="source-avatar" style="--app:${item.appColor}">${esc(item.appMark)}</span>
        <span class="kind-label">${kindLabel}</span><span class="kind-dot">·</span><span class="source-name">${esc(item.source)}</span>
      </div>
      <div class="clip-top-right">
        <span class="clip-time">${esc(item.time)}</span>
        <button class="pin-btn ${item.pinned ? 'pinned' : ''}" type="button" data-action="pin" data-id="${item.id}" title="${item.pinned ? '取消固定' : '固定到顶部'}" aria-label="${item.pinned ? '取消固定' : '固定到顶部'}">${icon('pin', 'icon-14')}</button>
      </div>
    </div>
    <div class="clip-body">
      ${bodyExtra}
      <div class="clip-main">
        <div class="clip-title">${esc(item.title)}</div>
        <div class="${textClass}">${esc(item.text)}</div>
      </div>
    </div>
    <div class="clip-bottom">
      <span class="clip-meta">${esc(item.meta)}</span>
      <div class="clip-actions">
        <button class="btn primary small" type="button" data-action="copy" data-id="${item.id}">${icon('copy', 'icon-14')}复制</button>
        <button class="btn secondary small" type="button" data-action="translate" data-id="${item.id}">${icon('translate', 'icon-14')}翻译</button>
        <button class="icon-button subtle small" type="button" data-action="delete" data-id="${item.id}" title="删除" aria-label="删除这条记录">${icon('trash', 'icon-14')}</button>
      </div>
    </div>
  </article>`;
}

function renderClipboard() {
  const counts = {
    all: CLIP_ITEMS.length,
    text: CLIP_ITEMS.filter((item) => item.kind === 'text').length,
    image: CLIP_ITEMS.filter((item) => item.kind === 'image').length,
    link: CLIP_ITEMS.filter((item) => item.kind === 'link').length,
    file: CLIP_ITEMS.filter((item) => item.kind === 'file').length,
    pinned: CLIP_ITEMS.filter((item) => item.pinned).length
  };
  $$('[data-count]').forEach((el) => { el.textContent = counts[el.dataset.count] || 0; });
  $('#clipCount').textContent = counts.all;

  const items = filteredClipItems();
  if (!items.some((item) => item.id === state.selectedClipId)) {
    state.selectedClipId = items.length ? items[0].id : null;
  }
  const query = state.clipSearch.trim();
  $('#clipSummary').textContent = `共 ${items.length} 条${query ? ` · 搜索“${query}”` : ''}`;

  if (!items.length) {
    $('#clipList').innerHTML = `<div class="clip-empty">
      <div class="empty-orb">${icon('clipboard')}</div>
      <h3>没有找到匹配的内容</h3>
      <p>试试其他关键词，或切换上方的类型筛选。</p>
    </div>`;
    return;
  }
  $('#clipList').innerHTML = items.map(clipCardHTML).join('');
}

function copyClipItem(item) {
  const text = item.kind === 'image' ? `${item.title}：${item.text}` : item.text;
  copyText(text, '已复制到剪贴板，30 秒后自动清除（演示）');
}

function togglePin(id) {
  const item = CLIP_ITEMS.find((entry) => entry.id === id);
  if (!item) return;
  item.pinned = !item.pinned;
  saveLocalData();
  renderClipboard();
  showToast(item.pinned ? '已固定到顶部' : '已取消固定');
}

function deleteClipItem(id) {
  const index = CLIP_ITEMS.findIndex((entry) => entry.id === id);
  if (index === -1) return;
  CLIP_ITEMS.splice(index, 1);
  saveLocalData();
  renderClipboard();
  showToast('已删除这条剪贴板记录');
}

function openConfirm({ title, message, confirmText = '确认', onConfirm }) {
  $('#confirmTitle').textContent = title;
  $('#confirmMessage').textContent = message;
  $('#confirmOk').textContent = confirmText;
  state.confirmCallback = onConfirm;
  $('#confirmModal').classList.remove('hidden');
  $('#confirmModal').setAttribute('aria-hidden', 'false');
  setTimeout(() => $('#confirmOk').focus(), 30);
}

function closeConfirm() {
  $('#confirmModal').classList.add('hidden');
  $('#confirmModal').setAttribute('aria-hidden', 'true');
  state.confirmCallback = null;
}

function openDonate() {
  const modal = $('#donateModal');
  if (!modal) return;
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');
  setTimeout(() => $('#donateClose')?.focus(), 30);
}

function closeDonate() {
  const modal = $('#donateModal');
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden', 'true');
  const trigger = $('#donateBtn');
  if (trigger) trigger.focus();
}

function clearUnpinned() {
  const unpinned = CLIP_ITEMS.filter((item) => !item.pinned);
  if (!unpinned.length) { showToast('没有可清理的未固定记录'); return; }
  openConfirm({
    title: '清空未固定记录？',
    message: `将删除 ${unpinned.length} 条未固定内容，已固定的记录会保留。`,
    confirmText: '清空',
    onConfirm: () => {
      for (let i = CLIP_ITEMS.length - 1; i >= 0; i -= 1) {
        if (!CLIP_ITEMS[i].pinned) CLIP_ITEMS.splice(i, 1);
      }
      saveLocalData();
      renderClipboard();
      showToast(`已清理 ${unpinned.length} 条未固定记录`);
    }
  });
}

function clearAllHistory() {
  if (!CLIP_ITEMS.length) { showToast('剪贴板历史已经是空的'); return; }
  openConfirm({
    title: '清空全部剪贴板历史？',
    message: `将删除全部 ${CLIP_ITEMS.length} 条记录，包括已固定内容，操作不可撤销。`,
    confirmText: '清空全部',
    onConfirm: () => {
      CLIP_ITEMS.length = 0;
      state.selectedClipId = null;
      saveLocalData();
      renderClipboard();
      showToast('剪贴板历史已清空');
    }
  });
}

/* ---------- vault ---------- */
function updateSidebarStatus() {
  const navStatus = $('#vaultNavStatus');
  if (navStatus) {
    navStatus.textContent = '已就绪';
    navStatus.classList.add('unlocked');
  }

  const dot = $('#vaultCardDot');
  if (dot) dot.classList.add('unlocked');
  const accountCount = SYSTEMS.reduce((sum, system) => sum + system.accounts.length, 0);
  const cardTitle = $('#vaultCardTitle');
  if (cardTitle) cardTitle.textContent = '账号保险箱';
  const cardText = $('#vaultCardText');
  if (cardText) cardText.textContent = `已保存 ${SYSTEMS.length} 个系统 · ${accountCount} 个账号，点开即用，无需登录。`;
  const cardBtn = $('#vaultCardBtn');
  if (cardBtn) cardBtn.textContent = '打开保险箱';
}

function renderVault() {
  const unlocked = $('#vaultUnlocked');
  if (unlocked) unlocked.classList.remove('hidden');
  renderSystems();
  renderAccounts();
  renderDetail();
  updateSidebarStatus();
}

function getVisibleSystems() {
  const query = state.systemSearch.trim().toLowerCase();
  return SYSTEMS.filter((system) => {
    const tagMatch = !state.activeTag
      || system.tags.includes(state.activeTag)
      || system.accounts.some((account) => account.tags.includes(state.activeTag));
    const queryMatch = !query
      || system.name.toLowerCase().includes(query)
      || system.category.toLowerCase().includes(query);
    return tagMatch && queryMatch;
  });
}

function ensureSelectionVisible() {
  const visible = getVisibleSystems();
  if (!visible.length) return;
  if (!visible.some((system) => system.id === state.selectedSystemId)) {
    state.selectedSystemId = visible[0].id;
    state.selectedAccountId = visible[0].accounts[0].id;
    renderAccounts();
    renderDetail();
  }
}

function renderTagCloud() {
  $('#tagCloud').innerHTML = TAGS.map((tag) => `<button class="tag-chip ${state.activeTag === tag ? 'active' : ''}" type="button" data-tag="${esc(tag)}">#${esc(tag)}</button>`).join('');
}

function renderSystems() {
  const visible = getVisibleSystems();
  $('#systemCount').textContent = visible.length;
  if (!visible.length) {
    $('#systemList').innerHTML = '<div class="hud-empty">没有匹配的系统</div>';
  } else {
    $('#systemList').innerHTML = visible.map((system) => {
      const roleCount = new Set(system.accounts.map((account) => account.role)).size;
      return `<button class="system-row ${system.id === state.selectedSystemId ? 'active' : ''}" type="button" data-system="${system.id}">
        <span class="sys-avatar" style="--sys:${system.color}">${esc(system.mark)}</span>
        <span class="sys-info"><span class="sys-name">${esc(system.name)}</span><span class="sys-meta">${system.accounts.length} 账号 · ${roleCount} 权限</span></span>
        ${icon('chevron', 'icon-14')}
      </button>`;
    }).join('');
  }
  renderTagCloud();
}

function selectSystem(id) {
  const system = getSystem(id);
  if (!system) return;
  state.selectedSystemId = id;
  state.selectedAccountId = system.accounts[0] ? system.accounts[0].id : null;
  renderSystems();
  renderAccounts();
  renderDetail();
}

function renderAccounts() {
  const system = getSystem(state.selectedSystemId);
  if (!system) return;
  $('#systemTitle').textContent = system.name;
  const roleCount = new Set(system.accounts.map((account) => account.role)).size;
  $('#systemSub').textContent = `${system.accounts.length} 个账号 · ${roleCount} 种权限`;
  $('#systemTargets').textContent = system.targetText;

  if (!system.accounts.length) {
    $('#accountGroups').innerHTML = '<div class="hud-empty">这个系统还没有账号</div>';
    return;
  }

  const groups = [];
  system.accounts.forEach((account) => {
    let group = groups.find((entry) => entry.role === account.role);
    if (!group) { group = { role: account.role, tone: account.tone, accounts: [] }; groups.push(group); }
    group.accounts.push(account);
  });

  $('#accountGroups').innerHTML = groups.map((group) => `
    <div class="account-group">
      <div class="group-head">
        <span class="badge ${group.tone}">${roleIcon(group.role)}${esc(group.role)}</span>
        <span class="group-count">${group.accounts.length}</span>
      </div>
      ${group.accounts.map((account) => `
        <button class="account-row ${account.id === state.selectedAccountId ? 'active' : ''}" type="button" data-account="${account.id}">
          <span class="avatar ${account.tone}">${esc(account.avatar)}</span>
          <span class="acct-main"><span class="acct-user">${esc(account.username)}</span><span class="acct-sub">上次使用 ${esc(account.lastUsed)}</span></span>
          <span class="acct-flags">
            ${account.favorite ? `<span class="flag-fav" title="已收藏">${icon('star-fill', 'icon-14')}</span>` : ''}
            ${account.requireBiometric ? `<span class="flag-lock" title="填充需 Touch ID 确认">${icon('lock', 'icon-14')}</span>` : ''}
          </span>
        </button>`).join('')}
    </div>`).join('');
}

function selectAccount(id) {
  if (!getAccount(id)) return;
  state.selectedAccountId = id;
  renderAccounts();
  renderDetail();
}

function renderDetail() {
  const account = getAccount(state.selectedAccountId);
  const detail = $('#accountDetail');
  if (!account) {
    detail.innerHTML = '<div class="clip-empty"><div class="empty-orb">' + icon('shield') + '</div><h3>选择一个账号</h3><p>账号详情会显示在这里。</p></div>';
    return;
  }
  const system = getSystem(account.systemId);
  const securityBanner = account.requireBiometric
    ? `<div class="security-banner">${icon('shield', 'icon-16')}<span><strong>高权限账号</strong> · 每次填充都需要 Touch ID 确认，且不会自动提交登录表单。</span></div>`
    : `<div class="security-banner neutral">${icon('target', 'icon-16')}<span>仅当当前窗口匹配「${esc(system.name)}」时才能填充；不会自动提交。</span></div>`;

  detail.innerHTML = `
    <div class="detail-head">
      <div class="detail-title">
        <span class="avatar big ${account.tone}">${esc(account.avatar)}</span>
        <div class="detail-title-copy">
          <div class="detail-badges">
            <span class="badge ${account.tone}">${roleIcon(account.role)}${esc(account.role)}</span>
            <span class="badge gray">${icon('target', 'icon-12')}${esc(system.name)}</span>
          </div>
          <h2>${esc(account.username)}</h2>
          <p>${esc(account.role)}账号 · 上次使用 ${esc(account.lastUsed)}</p>
        </div>
      </div>
      <div class="detail-head-actions">
        <button class="icon-button ${account.favorite ? 'flag-fav' : ''}" type="button" data-detail-action="favorite" title="${account.favorite ? '取消收藏' : '收藏账号'}" aria-label="${account.favorite ? '取消收藏' : '收藏账号'}">${icon(account.favorite ? 'star-fill' : 'star', 'icon-16')}</button>
        <button class="icon-button" type="button" data-detail-action="edit" title="编辑账号" aria-label="编辑账号">${icon('pencil', 'icon-16')}</button>
        <button class="icon-button" type="button" data-detail-action="more" title="更多操作" aria-label="更多操作">${icon('ellipsis', 'icon-16')}</button>
      </div>
    </div>
    ${securityBanner}
    <div class="detail-actions">
      <button class="btn primary" type="button" data-detail-action="fill">${icon('bolt', 'icon-16')}填充到当前窗口</button>
      <button class="btn secondary" type="button" data-detail-action="copy-password">${icon('copy', 'icon-14')}复制密码</button>
      <button class="btn ghost" type="button" data-detail-action="copy-username">复制用户名</button>
    </div>
    <div class="manual-hint">${icon('info', 'icon-14')}<span>自动填充不可用时（如小程序、跨域页面）：点「复制用户名 / 复制密码」，到输入框按 <kbd>⌘V</kbd> 粘贴；下方字段也可直接选中复制。</span></div>
    <div class="secret-grid">
      <div class="secret-card">
        <div class="secret-label">用户名</div>
        <div class="secret-value-row">
          <span class="secret-value" title="${esc(account.username)}">${esc(account.username)}</span>
          <span class="secret-actions"><button class="icon-button" type="button" data-detail-action="copy-username" title="复制用户名" aria-label="复制用户名">${icon('copy', 'icon-14')}</button></span>
        </div>
      </div>
      <div class="secret-card">
        <div class="secret-label">密码</div>
        <div class="secret-value-row">
          <span class="secret-value dots" id="pwdValue">••••••••••••</span>
          <span class="secret-actions">
            <button class="icon-button" type="button" id="revealPwd" title="显示密码" aria-label="显示或隐藏密码">${icon('eye', 'icon-14')}</button>
            <button class="icon-button" type="button" data-detail-action="copy-password" title="复制密码" aria-label="复制密码">${icon('copy', 'icon-14')}</button>
          </span>
        </div>
      </div>
      <div class="secret-card">
        <div class="secret-label">验证码 · TOTP</div>
        <div class="secret-value-row">
          <div class="totp-wrap">
            <div class="totp-ring" data-totp-account="${account.id}"><span class="totp-sec">--</span></div>
            <span class="totp-code" data-totp-code="${account.id}">--- ---</span>
          </div>
          <span class="secret-actions"><button class="icon-button" type="button" data-detail-action="copy-totp" title="复制验证码" aria-label="复制验证码">${icon('copy', 'icon-14')}</button></span>
        </div>
      </div>
    </div>
    <div class="info-card">
      <div class="info-row"><span class="info-label">登录入口</span><span class="info-value">${esc(system.targetText)}</span></div>
      <div class="info-row"><span class="info-label">备注</span><span class="info-value muted">${esc(account.note)}</span></div>
      <div class="info-row"><span class="info-label">标签</span><span class="info-value"><span class="info-tags">${account.tags.map((tag) => `<span class="info-tag">#${esc(tag)}</span>`).join('')}</span></span></div>
      <div class="info-row"><span class="info-label">最近使用</span><span class="info-value">${esc(account.lastUsed)}</span></div>
      <div class="info-row"><span class="info-label">上次改密</span><span class="info-value">${esc(account.changed)} · 每 ${account.rotation} 天轮换</span></div>
    </div>
    <details class="history-card">
      <summary><span>历史密码</span><span class="group-count">2 条</span></summary>
      <div class="history-list">
        <div class="history-row"><code>••••••••••••</code><span>2026-08-14 · 手动修改</span></div>
        <div class="history-row"><code>••••••••••••</code><span>2026-05-02 · 轮换</span></div>
      </div>
    </details>
    <div class="detail-footnote">${icon('info', 'icon-14')}<span>填充配方 ${esc(system.name)} v1 · 只在匹配的目标窗口生效；配方不含任何密码。</span></div>
  `;

  const revealBtn = $('#revealPwd');
  const pwdValue = $('#pwdValue');
  if (revealBtn && pwdValue) {
    const setShown = (shown) => {
      pwdValue.textContent = shown ? account.password : '••••••••••••';
      pwdValue.classList.toggle('dots', !shown);
      revealBtn.querySelector('use').setAttribute('href', shown ? '#i-eye-off' : '#i-eye');
      revealBtn.title = shown ? '隐藏密码' : '显示密码';
      revealBtn.setAttribute('aria-label', shown ? '隐藏密码' : '显示密码');
    };
    revealBtn.addEventListener('click', () => setShown(pwdValue.classList.contains('dots')));
  }
  updateTotp();
}

function handleDetailAction(action) {
  const account = getAccount(state.selectedAccountId);
  if (!account) return;
  const system = getSystem(account.systemId);
  if (action === 'fill') { openFillDemo(account.id); return; }
  if (action === 'copy-password') { copyText(account.password, '密码已复制，去登录页按 ⌘V 粘贴 · 30 秒后自动清除剪贴板'); return; }
  if (action === 'copy-username') { copyText(account.username, '用户名已复制，去登录页按 ⌘V 粘贴'); return; }
  if (action === 'copy-totp') { copyText(getTotp(account), '验证码已复制，去登录页按 ⌘V 粘贴'); return; }
  if (action === 'favorite') {
    account.favorite = !account.favorite;
    saveLocalData();
    renderAccounts();
    renderDetail();
    showToast(account.favorite ? `已收藏 ${account.username}` : '已取消收藏');
    return;
  }
  if (action === 'edit') { showToast('编辑表单为简化版；完整字段模型见设计规格'); return; }
  if (action === 'more') { showToast(`账号操作：复制、移动到系统、查看审计记录（演示）`); return; }
  if (action === 'copy-system') { copyText(system.name, '系统名称已复制'); }
}

function updateTotp() {
  const now = Date.now();
  const remaining = 30 - Math.floor(now / 1000) % 30;
  const progress = Math.max(0.02, remaining / 30);
  $$('[data-totp-account]').forEach((ring) => {
    ring.style.setProperty('--p', progress.toFixed(3));
    const seconds = ring.querySelector('.totp-sec');
    if (seconds) seconds.textContent = remaining;
  });
  $$('[data-totp-code]').forEach((codeEl) => {
    const account = getAccount(codeEl.dataset.totpCode);
    if (account) codeEl.textContent = formatTotp(getTotp(account));
  });
  const manualTotp = $('#manualTotp');
  const manualAccount = state.hudManualAccountId ? getAccount(state.hudManualAccountId) : null;
  if (manualTotp && manualAccount) manualTotp.textContent = formatTotp(getTotp(manualAccount));
}

/* ---------- fill HUD ---------- */
function getFillSystem() { return getSystem(state.fillSystemId) || getSystem('wecom'); }

function renderFillTarget(system) {
  $('#fillTargetTitle').textContent = system.name;
  const logo = $('#fillTargetLogo');
  logo.textContent = system.mark;
  logo.style.background = system.color;
  $('#fillTargetHeading').textContent = `登录${system.name}`;
  $('#fillTargetSub').textContent = system.loginSub;

  const hudAvatar = $('#hudSystemAvatar');
  hudAvatar.textContent = system.mark;
  hudAvatar.style.setProperty('--sys', system.color);
  const kicker = $('#hudKicker');
  if (kicker) kicker.textContent = state.fillFailed ? '填充到当前窗口 · 无法自动填充' : '填充到当前窗口 · 已匹配';
  const chip = state.fillFailed
    ? `<span class="hud-flag">${icon('info', 'icon-12')}需手动复制</span>`
    : `<span class="target-ok">${icon('check', 'icon-12')}目标一致</span>`;
  $('#hudSystemName').innerHTML = `${esc(system.name)} ${chip}`;
}

function renderHudList() {
  const system = getFillSystem();
  const query = state.hudQuery.trim().toLowerCase();
  const visible = system.accounts.filter((account) => !query || [account.username, account.role, account.note, account.lastUsed].join(' ').toLowerCase().includes(query));
  state.hudVisibleIds = visible.map((account) => account.id);
  if (!visible.length) {
    state.hudIndex = 0;
    $('#hudList').innerHTML = `<div class="hud-empty">没有匹配「${esc(query)}」的账号</div>`;
    return;
  }
  if (state.hudIndex >= visible.length) state.hudIndex = 0;

  const groups = [];
  visible.forEach((account) => {
    let group = groups.find((entry) => entry.role === account.role);
    if (!group) { group = { role: account.role, tone: account.tone, accounts: [] }; groups.push(group); }
    group.accounts.push(account);
  });

  let runningIndex = -1;
  $('#hudList').innerHTML = groups.map((group) => `
    <div class="hud-group-label"><span class="badge ${group.tone}">${roleIcon(group.role)}${esc(group.role)}</span><span>${group.accounts.length}</span></div>
    ${group.accounts.map((account) => {
      runningIndex += 1;
      const index = runningIndex;
      return `<button class="hud-row ${index === state.hudIndex ? 'selected' : ''}" type="button" data-hud-account="${account.id}">
        <span class="avatar ${account.tone}">${esc(account.avatar)}</span>
        <span class="hud-row-main"><span class="hud-user">${esc(account.username)}</span><span class="hud-meta">上次使用 ${esc(account.lastUsed)}</span></span>
        ${account.requireBiometric ? `<span class="hud-flag">${icon('lock', 'icon-12')}需确认</span>` : ''}
      </button>`;
    }).join('')}
  `).join('');
}

function openFillDemo(accountId, { failed = false } = {}) {
  const account = getAccount(accountId) || getAccount(state.selectedAccountId) || getAccount('wecom-admin');
  if (!account) return;
  const system = getSystem(account.systemId);
  state.fillSystemId = system.id;
  state.lastFillAccountId = account.id;
  state.fillFailed = Boolean(failed);

  closeCaptchaOverlay(true);
  const overlay = $('#fillOverlay');
  overlay.classList.remove('hidden', 'filled');
  overlay.setAttribute('aria-hidden', 'false');
  $('#fillHud').classList.remove('hidden');
  $('#fillHud').classList.remove('manual-open');
  $('#hudConfirm').classList.add('hidden');
  $('#hudManual').classList.add('hidden');
  state.hudConfirmAccountId = null;
  state.hudManualAccountId = null;
  const confirmOk = $('#hudConfirmOk');
  confirmOk.disabled = false;
  confirmOk.innerHTML = `${icon('fingerprint', 'icon-14')}使用 Touch ID 确认`;

  $('#fillTargetWindow').classList.remove('filled');
  $('#fillTargetWindow').classList.toggle('failed', state.fillFailed);
  $('#targetFail').classList.toggle('hidden', !state.fillFailed);
  $('#hudFail').classList.toggle('hidden', !state.fillFailed);
  ['#targetAccount', '#targetPassword', '#targetCaptcha'].forEach((selector) => {
    const input = $(selector);
    input.value = '';
    input.classList.remove('filled');
  });
  $('#fillSuccess').classList.add('hidden');
  $('#targetDoneBtn').classList.add('hidden');
  $('#targetCaptchaImg').textContent = state.captcha.codes[state.captcha.index];

  renderFillTarget(system);
  state.hudQuery = '';
  $('#hudSearch').value = '';
  state.hudIndex = 0;
  renderHudList();
  if (state.fillFailed) {
    openManualCopy(account.id);
  } else {
    setTimeout(() => $('#hudSearch').focus(), 60);
  }
  setActiveDock(failed ? 'fill-fail' : 'fill');
}

function openManualCopy(accountId) {
  const account = getAccount(accountId) || getAccount(state.lastFillAccountId) || getAccount(state.selectedAccountId);
  if (!account) return;
  state.hudManualAccountId = account.id;
  state.manualReveal = false;
  $('#manualTitle').textContent = `${account.username} · ${account.role}`;
  $('#manualUsername').textContent = account.username;
  const pwd = $('#manualPassword');
  pwd.textContent = '••••••••••••';
  pwd.classList.add('dots');
  $('#manualTotp').textContent = formatTotp(getTotp(account));
  const revealUse = $('#manualRevealBtn use');
  if (revealUse) revealUse.setAttribute('href', '#i-eye');
  const revealBtn = $('#manualRevealBtn');
  if (revealBtn) {
    revealBtn.title = '显示密码';
    revealBtn.setAttribute('aria-label', '显示或隐藏密码');
  }
  $('#hudConfirm').classList.add('hidden');
  state.hudConfirmAccountId = null;
  $('#hudManual').classList.remove('hidden');
  $('#fillHud').classList.add('manual-open');
}

function closeManualCopy() {
  $('#hudManual').classList.add('hidden');
  $('#fillHud').classList.remove('manual-open');
  state.hudManualAccountId = null;
  state.manualReveal = false;
}

function toggleManualReveal() {
  const account = getAccount(state.hudManualAccountId);
  if (!account) return;
  state.manualReveal = !state.manualReveal;
  const pwd = $('#manualPassword');
  pwd.textContent = state.manualReveal ? account.password : '••••••••••••';
  pwd.classList.toggle('dots', !state.manualReveal);
  const use = $('#manualRevealBtn use');
  if (use) use.setAttribute('href', state.manualReveal ? '#i-eye-off' : '#i-eye');
  const revealBtn = $('#manualRevealBtn');
  if (revealBtn) {
    revealBtn.title = state.manualReveal ? '隐藏密码' : '显示密码';
    revealBtn.setAttribute('aria-label', state.manualReveal ? '隐藏密码' : '显示密码');
  }
}

function closeFillOverlay(silent = false) {
  const overlay = $('#fillOverlay');
  overlay.classList.add('hidden');
  overlay.classList.remove('filled');
  overlay.setAttribute('aria-hidden', 'true');
  $('#fillHud').classList.remove('hidden');
  $('#fillHud').classList.remove('manual-open');
  $('#hudConfirm').classList.add('hidden');
  $('#hudManual').classList.add('hidden');
  $('#targetFail').classList.add('hidden');
  $('#hudFail').classList.add('hidden');
  $('#fillTargetWindow').classList.remove('failed');
  state.hudConfirmAccountId = null;
  state.hudManualAccountId = null;
  state.fillFailed = false;
  if (!silent) setActiveDock();
}

function chooseHudAccount(accountId) {
  const account = getAccount(accountId);
  if (!account) return;
  if (state.fillFailed) {
    openManualCopy(account.id);
    showToast('当前登录页无法自动填充，已打开手动复制面板');
    return;
  }
  if (account.requireBiometric || account.requireConfirm) {
    state.hudConfirmAccountId = account.id;
    const system = getSystem(account.systemId);
    $('#hudConfirmText').innerHTML = `<strong>${esc(account.username)}</strong> 将填入「${esc(system.name)}」。${esc(account.role)}账号每次填充都需要 Touch ID 确认。`;
    $('#hudConfirm').classList.remove('hidden');
    setTimeout(() => $('#hudConfirmOk').focus(), 30);
    return;
  }
  fillTarget(account);
}

function hideHudConfirm() {
  state.hudConfirmAccountId = null;
  $('#hudConfirm').classList.add('hidden');
  const confirmOk = $('#hudConfirmOk');
  confirmOk.disabled = false;
  confirmOk.innerHTML = `${icon('fingerprint', 'icon-14')}使用 Touch ID 确认`;
}

function confirmHudAccount() {
  const pendingId = state.hudConfirmAccountId;
  const account = getAccount(pendingId);
  if (!account) return;
  const confirmOk = $('#hudConfirmOk');
  confirmOk.disabled = true;
  confirmOk.innerHTML = `${icon('fingerprint', 'icon-14')}Touch ID 验证中…`;
  setTimeout(() => {
    confirmOk.disabled = false;
    confirmOk.innerHTML = `${icon('fingerprint', 'icon-14')}使用 Touch ID 确认`;
    if (state.hudConfirmAccountId !== pendingId) return;
    state.hudConfirmAccountId = null;
    $('#hudConfirm').classList.add('hidden');
    fillTarget(account);
  }, 720);
}

function fillTarget(account) {
  const system = getSystem(account.systemId);
  $('#targetAccount').value = account.username;
  $('#targetPassword').value = account.password;
  $('#targetAccount').classList.add('filled');
  $('#targetPassword').classList.add('filled');
  $('#fillTargetWindow').classList.add('filled');
  $('#fillOverlay').classList.add('filled');
  $('#fillSuccess').classList.remove('hidden');
  const filledCount = $('#targetCaptcha').classList.contains('filled') ? 3 : 2;
  $('#fillSuccessText').textContent = `已填入 ${filledCount} 个字段 · 未自动提交`;
  $('#targetDoneBtn').classList.remove('hidden');
  $('#fillHud').classList.add('hidden');
  state.lastFillAccountId = account.id;
  state.hudConfirmAccountId = null;
  account.lastUsed = '刚刚';
  saveLocalData();
  if (state.vaultUnlocked) { renderAccounts(); renderDetail(); }
  showToast(`已填入「${account.role}」账号到 ${system.name} · 请人工确认后提交`);
}

function moveHud(delta) {
  if (!$('#hudManual').classList.contains('hidden')) return;
  if (!state.hudVisibleIds.length || !$('#hudConfirm').classList.contains('hidden')) return;
  const count = state.hudVisibleIds.length;
  state.hudIndex = (state.hudIndex + delta + count) % count;
  renderHudList();
  const selected = $('#hudList .hud-row.selected');
  if (selected) selected.scrollIntoView({ block: 'nearest' });
}

function chooseSelectedHud() {
  if (!$('#hudManual').classList.contains('hidden')) return;
  if (!$('#hudConfirm').classList.contains('hidden')) return;
  const accountId = state.hudVisibleIds[state.hudIndex];
  if (accountId) chooseHudAccount(accountId);
}

function openFillFromShortcut() {
  openFillDemo(state.selectedAccountId);
}

/* ---------- captcha HUD ---------- */
function captchaSvg(code) {
  const chars = code.split('');
  const step = chars.length > 4 ? 48 : 58;
  const start = 180 - ((chars.length - 1) * step) / 2;
  const rotations = [-9, 7, -6, 10, -8, 6];
  const yPositions = [59, 52, 61, 51, 58, 55];
  const text = chars.map((char, index) => {
    const x = start + index * step;
    const y = yPositions[index % yPositions.length];
    return `<text x="${x}" y="${y}" text-anchor="middle" font-family="'SF Mono', Menlo, Monaco, monospace" font-size="44" font-weight="700" fill="#1d2b4f" transform="rotate(${rotations[index % rotations.length]} ${x} ${y})">${esc(char)}</text>`;
  }).join('');
  const seed = code.split('').reduce((sum, char) => sum + char.charCodeAt(0), 0);
  const dots = Array.from({ length: 20 }, (_, index) => {
    const x = 14 + ((seed * (index + 3) * 17) % 332);
    const y = 10 + ((seed * (index + 7) * 11) % 72);
    const radius = index % 3 === 0 ? 1.6 : 1.1;
    return `<circle cx="${x}" cy="${y}" r="${radius}" fill="#6f86b8" opacity="0.38"/>`;
  }).join('');
  return `<svg viewBox="0 0 360 92" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="360" height="92" fill="#eef3fb"/>
    <path d="M8 66 C 78 20, 152 86, 232 42 S 318 24, 354 52" fill="none" stroke="#8ba2cf" stroke-width="2" opacity="0.55"/>
    <path d="M18 26 C 92 68, 176 12, 258 64 S 330 72, 352 36" fill="none" stroke="#a7b8d9" stroke-width="1.4" opacity="0.7"/>
    <path d="M28 78 C 108 42, 194 88, 268 24" fill="none" stroke="#c2cde3" stroke-width="1.2" opacity="0.75"/>
    ${dots}
    ${text}
  </svg>`;
}

function renderCaptcha(code, confidence, animate = false) {
  state.captcha.confidence = confidence;
  $('#captchaImage').innerHTML = captchaSvg(code);
  $('#capTargetImg').textContent = code;
  $('#targetCaptchaImg').textContent = code;
  $('#ocrInput').value = code;

  const confidenceEl = $('#ocrConfidence');
  const barFill = $('#confBarFill');
  const hint = $('#ocrHint');
  const level = confidence >= 85 ? 'high' : confidence >= 70 ? 'low' : 'bad';
  confidenceEl.className = `confidence ${level === 'high' ? '' : level}`.trim();
  confidenceEl.innerHTML = `<span class="conf-dot"></span>置信度 ${confidence}%`;
  barFill.style.width = `${confidence}%`;
  barFill.className = level === 'high' ? '' : level;
  hint.className = `ocr-hint ${level === 'high' ? '' : 'warn'}`.trim();
  hint.textContent = level === 'high'
    ? '高置信度，可直接填入；如识别有误可先修改。'
    : level === 'low'
      ? '置信度一般，建议先核对再填入。'
      : '置信度偏低，请核对或手动输入；不会自动重试。';

  if (animate) {
    const scan = $('#scanLine');
    scan.classList.remove('scanning');
    void scan.offsetWidth;
    scan.classList.add('scanning');
  }
}

function openCaptchaOverlay({ accountId, fromFill = false } = {}) {
  const account = getAccount(accountId) || getAccount(state.lastFillAccountId) || getAccount('wecom-admin');
  if (!account) return;
  const system = getSystem(account.systemId);
  state.captchaSystemId = system.id;
  state.captchaAccountId = account.id;
  state.captchaFromFill = Boolean(fromFill);

  if (!fromFill) {
    $('#fillOverlay').classList.add('hidden');
    $('#fillOverlay').classList.remove('filled');
  }

  $('#captchaTargetTitle').textContent = system.name;
  const logo = $('#captchaTargetLogo');
  logo.textContent = system.mark;
  logo.style.background = system.color;
  $('#captchaTargetHeading').textContent = `登录${system.name}`;
  $('#captchaTargetAccount').textContent = account.username;
  $('#capTargetInput').value = '';
  $('#capTargetInput').classList.remove('filled');

  const overlay = $('#captchaOverlay');
  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');
  renderCaptcha(state.captcha.codes[state.captcha.index], 92, false);
  setActiveDock('captcha');
  setTimeout(() => { const input = $('#ocrInput'); input.focus(); input.select(); }, 60);
}

function closeCaptchaOverlay(silent = false) {
  const overlay = $('#captchaOverlay');
  overlay.classList.add('hidden');
  overlay.setAttribute('aria-hidden', 'true');
  if (!silent) setActiveDock();
}

function rescanCaptcha() {
  state.captcha.index = (state.captcha.index + 1) % state.captcha.codes.length;
  const confidences = [92, 68, 86, 58, 94];
  const confidence = confidences[state.captcha.index % confidences.length];
  renderCaptcha(state.captcha.codes[state.captcha.index], confidence, true);
  showToast(confidence >= 85 ? '已重新识别，请核对后填入' : '置信度偏低，请核对后再填入');
}

function fillCaptcha() {
  const value = $('#ocrInput').value.trim().replace(/\s+/g, '');
  if (!value) { showToast('请输入或识别验证码'); $('#ocrInput').focus(); return; }
  $('#capTargetInput').value = value;
  $('#capTargetInput').classList.add('filled');
  $('#targetCaptcha').value = value;
  $('#targetCaptcha').classList.add('filled');
  const fromFill = state.captchaFromFill && !$('#fillOverlay').classList.contains('hidden');
  closeCaptchaOverlay(true);
  if (fromFill) {
    $('#fillOverlay').classList.remove('hidden');
    if ($('#fillHud').classList.contains('hidden')) {
      $('#fillSuccess').classList.remove('hidden');
      $('#fillSuccessText').textContent = '已填入验证码 · 请核对后手动提交';
    }
    setActiveDock('fill');
    showToast('验证码已填入，请核对后手动提交');
  } else {
    setActiveDock();
    showToast('验证码已填入模拟窗口，请核对后手动提交');
  }
}

function openCaptchaFromFillOrHud() {
  const accountId = state.hudManualAccountId || state.hudVisibleIds[state.hudIndex] || state.lastFillAccountId || state.selectedAccountId;
  openCaptchaOverlay({ accountId, fromFill: true });
}

function openCaptchaFromShortcut() {
  openCaptchaOverlay({ accountId: state.selectedAccountId, fromFill: false });
}

/* ---------- overlays / navigation ---------- */
function closeAllOverlays() {
  closeConfirm();
  closeCaptchaOverlay(true);
  closeFillOverlay(true);
}

function switchView(view) {
  state.view = view;
  $$('.view').forEach((section) => section.classList.toggle('active', section.id === `view-${view}`));
  $$('.nav-item[data-nav]').forEach((button) => button.classList.toggle('active', button.dataset.nav === view));
  if (view === 'vault') renderVault();
  setActiveDock();
}

function setActiveDock(scene) {
  let active = scene;
  if (!active) {
    if (!$('#captchaOverlay').classList.contains('hidden')) active = 'captcha';
    else if (!$('#fillOverlay').classList.contains('hidden')) active = 'fill';
    else active = state.view;
  }
  $$('.dock-chip[data-scene]').forEach((chip) => chip.classList.toggle('active', chip.dataset.scene === active));
}

function handleDockScene(scene) {
  if (scene === 'clipboard') {
    closeAllOverlays();
    switchView('clipboard');
    return;
  }
  if (scene === 'vault') {
    closeAllOverlays();
    switchView('vault');
    renderVault();
    return;
  }
  if (scene === 'fill') {
    closeAllOverlays();
    if (state.view === 'vault') renderVault();
    openFillDemo(state.selectedAccountId);
    return;
  }
  if (scene === 'fill-fail') {
    closeAllOverlays();
    if (state.view === 'vault') renderVault();
    openFillDemo(state.selectedAccountId, { failed: true });
    return;
  }
  if (scene === 'captcha') {
    closeAllOverlays();
    if (state.view === 'vault') renderVault();
    openCaptchaOverlay({ accountId: state.selectedAccountId, fromFill: false });
  }
}

/* ---------- theme ---------- */
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const use = $('#themeToggle use');
  if (use) use.setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  const button = $('#themeToggle');
  if (button) button.title = theme === 'dark' ? '切换到浅色' : '切换到深色';
  try { localStorage.setItem('clipnest-theme', theme); } catch (error) { /* ignore */ }
}

/* ---------- event bindings ---------- */
function bindEvents() {
  // sidebar nav
  $$('.nav-item[data-nav]').forEach((button) => button.addEventListener('click', () => switchView(button.dataset.nav)));
  $$('.nav-item[data-tool]').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.tool === 'fill') openFillFromShortcut();
    else openCaptchaFromShortcut();
  }));
  $('#vaultCardBtn').addEventListener('click', () => switchView('vault'));

  // clipboard
  $('#clipTabs').addEventListener('click', (event) => {
    const tab = event.target.closest('.seg-item');
    if (!tab) return;
    state.clipFilter = tab.dataset.kind;
    $$('.seg-item').forEach((item) => item.classList.toggle('active', item === tab));
    renderClipboard();
  });
  $('#clipSearch').addEventListener('input', (event) => {
    state.clipSearch = event.target.value;
    state.selectedClipId = null;
    renderClipboard();
  });
  $('#clipList').addEventListener('click', (event) => {
    const card = event.target.closest('.clip-card');
    if (!card) return;
    const id = Number(card.dataset.id);
    const actionButton = event.target.closest('[data-action]');
    if (actionButton) {
      const action = actionButton.dataset.action;
      const item = CLIP_ITEMS.find((entry) => entry.id === id);
      if (!item) return;
      if (action === 'pin') togglePin(id);
      else if (action === 'copy') copyClipItem(item);
      else if (action === 'translate') showToast('翻译完成（演示）：已生成译文预览');
      else if (action === 'delete') deleteClipItem(id);
      return;
    }
    state.selectedClipId = id;
    renderClipboard();
  });
  $('#clearUnpinned').addEventListener('click', clearUnpinned);

  // confirm modal
  $('#confirmCancel').addEventListener('click', closeConfirm);
  $('#confirmBackdrop').addEventListener('click', closeConfirm);
  $('#confirmOk').addEventListener('click', () => {
    const callback = state.confirmCallback;
    closeConfirm();
    if (callback) callback();
  });

  // donate modal
  const donateBtn = $('#donateBtn');
  if (donateBtn) donateBtn.addEventListener('click', openDonate);
  const donateClose = $('#donateClose');
  if (donateClose) donateClose.addEventListener('click', closeDonate);
  const donateBackdrop = $('#donateBackdrop');
  if (donateBackdrop) donateBackdrop.addEventListener('click', closeDonate);

  // vault systems & tags
  $('#systemList').addEventListener('click', (event) => {
    const row = event.target.closest('.system-row');
    if (row) selectSystem(row.dataset.system);
  });
  $('#systemSearch').addEventListener('input', (event) => {
    state.systemSearch = event.target.value;
    renderSystems();
    ensureSelectionVisible();
  });
  $('#tagCloud').addEventListener('click', (event) => {
    const chip = event.target.closest('.tag-chip');
    if (!chip) return;
    state.activeTag = state.activeTag === chip.dataset.tag ? null : chip.dataset.tag;
    renderSystems();
    ensureSelectionVisible();
  });
  $('#accountGroups').addEventListener('click', (event) => {
    const row = event.target.closest('.account-row');
    if (row) selectAccount(row.dataset.account);
  });
  $('#accountDetail').addEventListener('click', (event) => {
    const button = event.target.closest('[data-detail-action]');
    if (!button) return;
    handleDetailAction(button.dataset.detailAction);
  });
  $('#healthBtn').addEventListener('click', () => showToast('建议：优先更新 2 个相似密码，并为高权限账号开启 Touch ID 确认。'));
  $('#addSystemBtn').addEventListener('click', () => showToast('新建系统：当前版本已省略表单，数据结构见设计规格'));
  $('#addAccountBtn').addEventListener('click', () => showToast('新建账号：当前版本已省略表单，数据结构见设计规格'));

  // settings
  $$('.switch').filter((toggle) => toggle.id !== 'loginItemToggle').forEach((toggle) => toggle.addEventListener('click', () => {
    if (toggle.getAttribute('aria-disabled') === 'true') {
      showToast('v1 固定关闭：最终提交始终由用户完成');
      return;
    }
    const on = toggle.getAttribute('aria-checked') !== 'true';
    toggle.setAttribute('aria-checked', String(on));
    toggle.classList.toggle('on', on);
    saveLocalData();
    showToast('设置已保存到本机');
  }));
  $('#retentionSelect').addEventListener('change', (event) => {
    state.retentionDays = Number(event.target.value);
    saveLocalData();
    showToast(`历史保留时长已设为 ${state.retentionDays} 天`);
  });
  $('#clearAllHistory').addEventListener('click', clearAllHistory);
  $('#exportLocalBtn').addEventListener('click', exportLocalData);
  $('#resetLocalBtn').addEventListener('click', resetLocalData);

  // release & update
  $('#checkUpdateBtn').addEventListener('click', checkForUpdate);
  $('#downloadUpdateBtn').addEventListener('click', handleDownloadClick);

  // fill overlay
  $('#fillOverlay').addEventListener('click', (event) => {
    if (event.target.closest('[data-close="fill"]')) closeFillOverlay();
  });
  $('#hudSearch').addEventListener('input', (event) => {
    state.hudQuery = event.target.value;
    state.hudIndex = 0;
    renderHudList();
  });
  $('#hudList').addEventListener('click', (event) => {
    const row = event.target.closest('.hud-row');
    if (row) chooseHudAccount(row.dataset.hudAccount);
  });
  $('#hudConfirmCancel').addEventListener('click', hideHudConfirm);
  $('#hudConfirmOk').addEventListener('click', confirmHudAccount);
  $('#targetDoneBtn').addEventListener('click', () => closeFillOverlay());
  $('#targetLoginBtn').addEventListener('click', () => showToast('不会真正提交登录表单；请由用户手动确认。'));
  $('#openCaptchaFromTarget').addEventListener('click', () => {
    const accountId = state.lastFillAccountId || state.selectedAccountId;
    openCaptchaOverlay({ accountId, fromFill: true });
  });
  $('#hudCaptchaBtn').addEventListener('click', openCaptchaFromFillOrHud);

  // manual copy fallback
  $('#hudManualBtn').addEventListener('click', () => {
    const accountId = state.hudVisibleIds[state.hudIndex] || state.lastFillAccountId || state.selectedAccountId;
    openManualCopy(accountId);
  });
  $('#targetManualBtn').addEventListener('click', () => {
    $('#fillHud').classList.remove('hidden');
    openManualCopy(state.lastFillAccountId || state.selectedAccountId);
  });
  $('#manualCloseBtn').addEventListener('click', closeManualCopy);
  $('#manualRevealBtn').addEventListener('click', toggleManualReveal);
  $('#hudManual').addEventListener('click', (event) => {
    const button = event.target.closest('[data-manual-copy]');
    if (!button) return;
    const account = getAccount(state.hudManualAccountId);
    if (!account) return;
    const kind = button.dataset.manualCopy;
    const value = kind === 'username' ? account.username : kind === 'password' ? account.password : getTotp(account);
    const message = kind === 'username'
      ? '账号已复制，去登录页按 ⌘V 粘贴'
      : kind === 'password'
        ? '密码已复制，去登录页按 ⌘V 粘贴 · 30 秒后自动清除剪贴板'
        : '动态码已复制，去登录页按 ⌘V 粘贴';
    copyText(value, message);
    if (!button.dataset.label) button.dataset.label = button.textContent;
    button.textContent = '已复制';
    button.classList.add('copied');
    clearTimeout(button._copyTimer);
    button._copyTimer = setTimeout(() => {
      button.textContent = button.dataset.label;
      button.classList.remove('copied');
    }, 1400);
  });

  // captcha overlay
  $('#captchaOverlay').addEventListener('click', (event) => {
    if (event.target.closest('[data-close="captcha"]')) closeCaptchaOverlay();
  });
  $('#rescanCaptchaBtn').addEventListener('click', rescanCaptcha);
  $('#refreshCapPreview').addEventListener('click', rescanCaptcha);
  $('#fillCaptchaBtn').addEventListener('click', fillCaptcha);
  $('#copyCaptchaBtn').addEventListener('click', () => {
    const value = $('#ocrInput').value.trim();
    if (!value) { showToast('请先识别或输入验证码，再复制'); $('#ocrInput').focus(); return; }
    copyText(value, '验证码已复制，去登录页按 ⌘V 粘贴');
  });
  $('#manualCaptchaBtn').addEventListener('click', () => { const input = $('#ocrInput'); input.focus(); input.select(); showToast('请手动修改识别结果，再点击“填入验证码”'); });
  $('#capTargetLoginBtn').addEventListener('click', () => showToast('不会真正提交登录表单；请由用户手动确认。'));

  // dock & theme
  $$('.dock-chip[data-scene]').forEach((chip) => chip.addEventListener('click', () => handleDockScene(chip.dataset.scene)));
  $('#themeToggle').addEventListener('click', () => {
    setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  // keyboard
  document.addEventListener('keydown', (event) => {
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && key === 'f') {
      event.preventDefault();
      openFillFromShortcut();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && key === 'v') {
      event.preventDefault();
      openCaptchaFromShortcut();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && key === 'k') {
      event.preventDefault();
      if (state.view === 'clipboard') { $('#clipSearch').focus(); $('#clipSearch').select(); }
      else if (!$('#fillOverlay').classList.contains('hidden') && !$('#fillHud').classList.contains('hidden')) { $('#hudSearch').focus(); $('#hudSearch').select(); }
      return;
    }
    if (event.key === 'Escape') {
      if (!$('#donateModal').classList.contains('hidden')) { closeDonate(); return; }
      if (!$('#confirmModal').classList.contains('hidden')) { closeConfirm(); return; }
      if (!$('#captchaOverlay').classList.contains('hidden')) { closeCaptchaOverlay(); return; }
      if (!$('#fillOverlay').classList.contains('hidden')) {
        if (!$('#hudManual').classList.contains('hidden')) closeManualCopy();
        else if (!$('#hudConfirm').classList.contains('hidden')) hideHudConfirm();
        else if (!$('#fillHud').classList.contains('hidden')) closeFillOverlay();
        else closeFillOverlay();
      }
      return;
    }
    const fillOpen = !$('#fillOverlay').classList.contains('hidden');
    const hudVisible = !$('#fillHud').classList.contains('hidden');
    const captchaOpen = !$('#captchaOverlay').classList.contains('hidden');
    if (fillOpen && hudVisible && !captchaOpen) {
      if (event.key === 'ArrowDown') { event.preventDefault(); moveHud(1); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); moveHud(-1); }
      else if (event.key === 'Enter') { event.preventDefault(); chooseSelectedHud(); }
    }
  });
}

function initLoginItemUI() {
  const toggle = $('#loginItemToggle');
  if (!toggle) return;
  const statusEl = $('#loginItemStatus');
  const api = releaseApi();
  const nativeApi = window.ClipNestNative || null;
  const defaultText = statusEl ? statusEl.textContent : '';
  if (!api || !api.native || !nativeApi) {
    toggle.disabled = true;
    toggle.setAttribute('aria-disabled', 'true');
    if (statusEl) statusEl.textContent = '仅 macOS 安装包可用：开启后随登录在菜单栏后台待命，不弹出面板';
    return;
  }
  const apply = (payload) => {
    const enabled = !!(payload && payload.enabled);
    toggle.setAttribute('aria-checked', String(enabled));
    toggle.classList.toggle('on', enabled);
    if (!statusEl) return;
    if (enabled) statusEl.textContent = '已开启 · 登录后在菜单栏后台待命，不弹出面板';
    else if (payload && payload.status === 'requiresApproval') statusEl.textContent = '等待允许：请在 系统设置 → 通用 → 登录项 中打开 ClipNest';
    else statusEl.textContent = defaultText;
  };
  nativeApi.call('getLoginItem').then(apply).catch(() => {});
  toggle.addEventListener('click', () => {
    if (toggle.disabled || toggle.getAttribute('aria-disabled') === 'true') return;
    const want = toggle.getAttribute('aria-checked') !== 'true';
    toggle.disabled = true;
    nativeApi.call('setLoginItem', { enabled: want }).then((payload) => {
      apply(payload);
      showToast(payload && payload.enabled ? '已开启登录时自动启动：登录后只在菜单栏待命' : '已关闭登录时自动启动');
    }).catch((error) => {
      showToast(error && error.message ? error.message : '设置失败，请稍后重试');
    }).then(() => { toggle.disabled = false; });
  });
}

function init() {
  try {
    const savedTheme = localStorage.getItem('clipnest-theme');
    if (savedTheme === 'dark') setTheme('dark');
  } catch (error) { /* ignore */ }
  loadLocalData();
  applySavedSettings();
  updateStorageStatus();
  initReleaseUI();
  initLoginItemUI();
  bindEvents();
  updateSidebarStatus();
  renderClipboard();
  renderVault();
  updateTotp();
  setInterval(updateTotp, 1000);
  setActiveDock();
}

document.addEventListener('DOMContentLoaded', init);
