const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const esc = (value = '') => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

let toastTimer = null;
/** 短暂显示操作结果，连续提示复用同一个定时器。 */
function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2900);
}

/** 展示带标题、提示和一次性操作回调的确认框。 */
function openConfirm({ title, message, confirmText = '确认', onConfirm }) {
  $('#confirmTitle').textContent = title;
  $('#confirmMessage').textContent = message;
  $('#confirmOk').textContent = confirmText;
  state.confirmCallback = onConfirm;
  $('#confirmModal').classList.remove('hidden');
  $('#confirmModal').setAttribute('aria-hidden', 'false');
  setTimeout(() => $('#confirmOk').focus(), 30);
}

/** 收起确认框并丢弃尚未执行的回调。 */
function closeConfirm() {
  $('#confirmModal').classList.add('hidden');
  $('#confirmModal').setAttribute('aria-hidden', 'true');
  state.confirmCallback = null;
}

/** 打开本机打赏说明。 */
function openDonate() {
  const modal = $('#donateModal');
  if (!modal) return;
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');
  setTimeout(() => $('#donateClose')?.focus(), 30);
}

/** 关闭打赏说明并恢复焦点。 */
function closeDonate() {
  const modal = $('#donateModal');
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden', 'true');
  const trigger = $('#donateBtn');
  if (trigger) trigger.focus();
}

/** 跨页面共享确认框，先清理一次性回调再执行用户选择。 */
function bindConfirm() {
  // confirm modal
  $('#confirmCancel').addEventListener('click', closeConfirm);
  $('#confirmBackdrop').addEventListener('click', closeConfirm);
  $('#confirmOk').addEventListener('click', () => {
    const callback = state.confirmCallback;
    closeConfirm();
    if (callback) callback();
  });
}
