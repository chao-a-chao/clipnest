(() => {
  /**
   * 本机密码本：备忘录式列表 + 编辑区；浮窗里只显示列表，点击条目回填到唤起前的输入框。
   * 数据保存在本机 notes.json（明文、不上传），由原生层读写；所有复制都走私有剪贴板，不进入历史。
   */
  const native = window.ClipNestNative;
  const quick = () => Boolean(window.toolbox?.quickPaste);
  const pasteKey = () => (window.toolbox?.mac === false ? 'Ctrl+V' : '⌘V');

  let notes = [];
  let query = '';
  let draft = null;
  let selectedId = null;
  let bound = false;
  let loading = false;
  let timer = null;
  let saveChain = Promise.resolve();
  let filling = false;
  let statusTimer = null;

  let titleEl, userEl, passEl, noteEl, modeEl, submitEl;
  let emptyEl, formEl, statusEl, listEl, searchEl, countEl, hintEl, pathEl;

  const isKey = (event, name) => event.key === name || event.code === name;

  const blankDraft = () => ({ id: '', title: '', username: '', password: '', note: '', mode: 'auto', submit: false });

  /** 只显示“已保存 / 正在保存 / 错误”的短提示，错误使用醒目颜色。 */
  function setStatus(message, error = false) {
    clearTimeout(statusTimer);
    statusEl.textContent = message;
    statusEl.classList.toggle('error', error);
    if (message && !error) statusTimer = setTimeout(() => { if (statusEl.textContent === message) statusEl.textContent = ''; }, 2200);
  }

  /** 把输入框的当前内容同步到草稿，避免保存时读到旧值。 */
  function syncDraft() {
    if (!draft) return;
    draft.title = titleEl.value;
    draft.username = userEl.value;
    draft.password = passEl.value;
    draft.note = noteEl.value;
    draft.mode = modeEl.value;
    draft.submit = submitEl.checked;
  }

  function setPasswordVisible(visible) {
    passEl.type = visible ? 'text' : 'password';
    const toggle = $('#noteTogglePass');
    toggle.setAttribute('aria-pressed', String(visible));
    toggle.title = visible ? '隐藏密码' : '显示密码';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.querySelector('use').setAttribute('href', visible ? '#i-eye-off' : '#i-eye');
  }

  /** 选中或新建条目时载入编辑区；程序赋值期间不触发自动保存。 */
  function loadEditor(note) {
    loading = true;
    draft = {
      id: note.id || '',
      title: note.title || '',
      username: note.username || '',
      password: note.password || '',
      note: note.note || '',
      mode: ['auto', 'both', 'password', 'username'].includes(note.mode) ? note.mode : 'auto',
      submit: Boolean(note.submit),
      updatedAt: note.updatedAt || 0,
      lastUsedAt: note.lastUsedAt || 0
    };
    selectedId = draft.id || null;
    titleEl.value = draft.title;
    userEl.value = draft.username;
    passEl.value = draft.password;
    noteEl.value = draft.note;
    modeEl.value = draft.mode;
    submitEl.checked = draft.submit;
    setPasswordVisible(false);
    setStatus('');
    emptyEl.classList.add('hidden');
    formEl.classList.remove('hidden');
    loading = false;
  }

  function showEmpty() {
    draft = null;
    selectedId = null;
    formEl.classList.add('hidden');
    emptyEl.classList.remove('hidden');
  }

  function filteredNotes() {
    const q = query.trim().toLowerCase();
    return notes
      .filter((note) => !q || [note.title, note.username, note.note].join(' ').toLowerCase().includes(q))
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /** 逐条保存草稿：串行执行，保证新建后立刻回填时已经拿到编号。 */
  function queueSave() {
    clearTimeout(timer);
    timer = null;
    saveChain = saveChain.then(async () => {
      if (!draft) return;
      syncDraft();
      if (!draft.id && !draft.title.trim() && !draft.username.trim() && !draft.password.trim() && !draft.note.trim()) return;
      try {
        setStatus('正在保存…');
        const saved = await native.call('notesSave', { note: { ...draft } });
        draft.id = saved.id;
        draft.updatedAt = saved.updatedAt;
        draft.lastUsedAt = saved.lastUsedAt;
        selectedId = saved.id;
        // 保留用户此刻可能正在输入的内容，只同步后端返回的编号与时间。
        const merged = { ...saved, title: draft.title, username: draft.username, password: draft.password, note: draft.note, mode: draft.mode, submit: draft.submit };
        const index = notes.findIndex((note) => note.id === saved.id);
        if (index >= 0) notes[index] = merged;
        else notes.unshift(merged);
        renderList();
        setStatus('已保存到本机');
      } catch (error) {
        setStatus(error.message, true);
      }
    });
    return saveChain;
  }

  /** 输入后延迟保存；失焦或切换条目时立即落盘。 */
  function scheduleSave() {
    if (loading || !draft) return;
    syncDraft();
    setStatus('编辑中…');
    clearTimeout(timer);
    timer = setTimeout(queueSave, 450);
  }

  function flushSave() {
    if (timer) return queueSave();
    return saveChain;
  }

  function rowHTML(note) {
    const active = note.id === selectedId;
    return `<article class="note-row${active ? ' selected' : ''}" data-id="${esc(note.id)}" role="option" aria-selected="${active}" tabindex="0">
      <span class="note-row-icon">${icon('key', 'icon-14')}</span>
      <span class="note-row-main"><strong class="note-row-title">${esc(note.title || '未命名')}</strong><small class="note-row-sub">${esc(note.username || '未填写账号')}</small></span>
      <button class="btn secondary small note-row-copy" type="button" data-action="copy" title="复制密码" aria-label="复制密码">${icon('copy', 'icon-14')}<span>复制</span></button>
    </article>`;
  }

  function renderList() {
    const items = filteredNotes();
    countEl.textContent = `共 ${notes.length} 条${query.trim() ? ` · 搜索“${query.trim()}”` : ''}`;
    if (!items.length) {
      const empty = !notes.length;
      listEl.innerHTML = `<div class="notes-empty"><strong>${empty ? '还没有密码条目' : '没有找到匹配的条目'}</strong>${empty
        ? (quick() ? '在主界面的「密码本」里新建，之后在这里点一下即可回填。' : '点右上角「新建」，像备忘录一样记下测试账号与密码。')
        : '换个关键词试试。'}</div>`;
      return;
    }
    listEl.innerHTML = items.map(rowHTML).join('');
  }

  function scrollSelected() {
    listEl.querySelector('.note-row.selected')?.scrollIntoView({ block: 'nearest' });
  }

  async function selectNote(id) {
    if (draft?.id === id) {
      selectedId = id;
      renderList();
      return;
    }
    await flushSave();
    const note = notes.find((item) => item.id === id);
    if (!note) return;
    loadEditor(note);
    renderList();
    scrollSelected();
  }

  async function newNote() {
    await flushSave();
    loadEditor(blankDraft());
    renderList();
    titleEl.focus();
  }

  async function copyValue(value, label) {
    if (!value) { showToast(`还没有填写${label}`); return; }
    try {
      await native.call('copyPrivate', { text: value });
      showToast(`已复制${label}，按 ${pasteKey()} 粘贴`);
    } catch (error) { showToast(error.message); }
  }

  /** 原生层会关闭浮窗并把账号、密码依次回填到目标窗口；失败时保留浮窗并提示原因。 */
  async function fillNote(note, submit) {
    if (!note || filling) return;
    filling = true;
    try {
      const message = await native.call('notesFill', { id: note.id, submit: Boolean(submit) });
      if (message) showToast(message);
    } catch (error) {
      showToast(error.message);
    } finally {
      setTimeout(() => { filling = false; }, 400);
    }
  }

  async function fillDraft() {
    if (!draft) return;
    syncDraft();
    if (!draft.username.trim() && !draft.password.trim()) { showToast('请先填写账号或密码'); return; }
    await queueSave();
    if (!draft?.id) return;
    await fillNote({ id: draft.id }, draft.submit);
  }

  function generatePassword() {
    if (!draft) return;
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
    const values = new Uint32Array(16);
    crypto.getRandomValues(values);
    passEl.value = Array.from(values, (value) => chars[value % chars.length]).join('');
    setPasswordVisible(true);
    syncDraft();
    setStatus('已生成新密码');
    queueSave();
  }

  async function deleteDraft() {
    if (!draft) return;
    syncDraft();
    if (!draft.id) {
      showEmpty();
      renderList();
      return;
    }
    const title = draft.title.trim() || '未命名';
    openConfirm({
      title: '删除这条密码记录？',
      message: `将从本机删除「${title}」，操作不可撤销。`,
      confirmText: '删除',
      onConfirm: async () => {
        try {
          clearTimeout(timer);
          timer = null;
          await saveChain;
          const id = draft.id;
          await native.call('notesDelete', { id });
          notes = notes.filter((note) => note.id !== id);
          if (notes.length) loadEditor(notes[0]);
          else showEmpty();
          renderList();
          showToast('已删除');
        } catch (error) { showToast(error.message); }
      }
    });
  }

  function activateRow(row) {
    const note = notes.find((item) => item.id === row.dataset.id);
    if (!note) return;
    if (quick()) {
      selectedId = note.id;
      renderList();
      fillNote(note, note.submit);
    } else {
      selectNote(note.id);
    }
  }

  function bind() {
    if (bound) return;
    bound = true;
    titleEl = $('#noteTitle');
    userEl = $('#noteUsername');
    passEl = $('#notePassword');
    noteEl = $('#noteNote');
    modeEl = $('#noteMode');
    submitEl = $('#noteSubmit');
    emptyEl = $('#noteEmpty');
    formEl = $('#noteForm');
    statusEl = $('#noteStatus');
    listEl = $('#notesList');
    searchEl = $('#noteSearch');
    countEl = $('#noteCount');
    hintEl = $('#noteHint');
    pathEl = $('#notePath');

    $('#noteNew').onclick = () => newNote();
    $('#noteFolder').onclick = () => native.call('notesOpenFolder').catch((error) => showToast(error.message));
    $('#noteCopyUser').onclick = () => { syncDraft(); copyValue(draft?.username, '账号'); };
    $('#noteCopyPass').onclick = () => { syncDraft(); copyValue(draft?.password, '密码'); };
    $('#noteTogglePass').onclick = () => setPasswordVisible(passEl.type === 'password');
    $('#noteGenerate').onclick = generatePassword;
    $('#noteFill').onclick = () => fillDraft();
    $('#noteDelete').onclick = () => deleteDraft();

    searchEl.addEventListener('input', () => {
      query = searchEl.value;
      renderList();
      if (quick()) {
        const first = filteredNotes()[0];
        if (first) { selectedId = first.id; renderList(); scrollSelected(); }
      }
    });
    searchEl.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (isKey(event, 'Enter') || event.code === 'NumpadEnter') {
        event.preventDefault();
        const first = filteredNotes()[0];
        if (!first) return;
        if (quick()) fillNote(first, first.submit);
        else selectNote(first.id);
      } else if (isKey(event, 'ArrowDown')) {
        event.preventDefault();
        listEl.querySelector('.note-row')?.focus();
      }
    });
    listEl.addEventListener('click', (event) => {
      const row = event.target.closest('.note-row');
      if (!row) return;
      const note = notes.find((item) => item.id === row.dataset.id);
      if (!note) return;
      const action = event.target.closest('[data-action]');
      if (action?.dataset.action === 'copy') { copyValue(note.password, '密码'); return; }
      activateRow(row);
    });
    listEl.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      const row = event.target.closest('.note-row');
      if (!row) return;
      if (isKey(event, 'Enter') || event.code === 'NumpadEnter' || isKey(event, ' ') || event.code === 'Space') {
        event.preventDefault();
        event.stopPropagation();
        activateRow(row);
      }
    });

    formEl.addEventListener('input', scheduleSave);
    formEl.addEventListener('change', scheduleSave);
    formEl.addEventListener('focusout', () => { if (timer) queueSave(); });
    // 关闭窗口或隐藏页面前把尚未落盘的编辑立即保存。
    window.addEventListener('pagehide', () => { if (timer) queueSave(); });

    document.addEventListener('keydown', (event) => {
      if (!document.querySelector('#view-notes.active')) return;
      if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const tag = event.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const items = filteredNotes();
      if (!items.length) return;
      if (isKey(event, 'ArrowDown') || isKey(event, 'ArrowUp')) {
        event.preventDefault();
        const index = items.findIndex((note) => note.id === selectedId);
        const down = isKey(event, 'ArrowDown');
        const next = items[Math.min(items.length - 1, Math.max(0, index + (down ? 1 : -1)))];
        if (quick()) { selectedId = next.id; renderList(); scrollSelected(); }
        else selectNote(next.id);
      } else if ((isKey(event, 'Enter') || event.code === 'NumpadEnter') && quick()) {
        const current = items.find((note) => note.id === selectedId) || items[0];
        event.preventDefault();
        fillNote(current, current.submit);
      }
    });
  }

  /** 进入密码本时调用：绑定一次事件并从本机文件刷新列表。 */
  async function show() {
    bind();
    hintEl.textContent = quick() ? '点击条目回填到刚才的输入框' : '点选条目编辑';
    if (!native?.isNative?.()) {
      notes = [];
      renderList();
      return;
    }
    try {
      const items = await native.call('notesList');
      notes = Array.isArray(items) ? items : [];
    } catch (error) {
      notes = [];
      showToast(error.message);
    }
    if (!pathEl.title) {
      native.call('notesLocation').then((location) => {
        if (!location) return;
        pathEl.title = location;
        pathEl.textContent = '仅保存在本机';
      }).catch(() => {});
    }
    if (draft?.id && !notes.some((note) => note.id === draft.id)) {
      draft = null;
      selectedId = null;
    }
    if (!draft) {
      if (notes.length) loadEditor(notes[0]);
      else showEmpty();
    }
    renderList();
    scrollSelected();
  }

  window.Notes = { show, flush: flushSave };
})();
