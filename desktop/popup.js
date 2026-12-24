(() => {
  /**
   * 悬浮窗专属逻辑：顶栏按钮（主界面 / 固定 / 关闭）、本机硬件采样与风扇调节。
   * 只在 window.clipnestPopup 模式由 desktop.mjs 调用 initPopup 初始化。
   */
  window.initPopup = function initPopup() {
    const native = window.ClipNestNative;
    const mac = /Mac/i.test(navigator.platform);
    const $id = (id) => document.getElementById(id);
    const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
    const decimal = (value) => String(Number(value.toFixed(1)));
    let active = true, pinned = false, hold = false;

    /** 按需通知原生层暂缓或恢复失焦收起，避免系统验证对话框让浮窗消失。 */
    function setHold(value) {
      if (hold === value) return;
      hold = value;
      native.call('setPopupHold', { hold }).catch(() => {});
    }

    const pin = $id('popupPin');
    function showPin() {
      pin.setAttribute('aria-pressed', String(pinned));
      pin.title = pinned ? '取消固定（失去焦点自动收起）' : '固定悬浮窗（失去焦点不收起）';
      pin.querySelector('span').textContent = pinned ? '已固定' : '固定';
    }
    pin.onclick = () => {
      const next = !pinned;
      pinned = next;
      showPin();
      native.call('setPopupPinned', { pinned }).catch((error) => {
        pinned = !next;
        showPin();
        showToast(error.message);
      });
    };
    $id('popupMain').onclick = () => native.call('openMain', { view: null }).catch((error) => showToast(error.message));
    $id('popupSettings').onclick = () => native.call('openMain', { view: 'settings' }).catch((error) => showToast(error.message));
    $id('popupQuit').onclick = () => native.call('quitApp').catch((error) => showToast(error.message));
    $id('popupClose').onclick = () => native.call('closePopup').catch((error) => showToast(error.message));
    showPin();

    /** 顶栏状态胶囊：正常绿色、需要处理橙色，空状态回到中性色。 */
    function showStatus(label, tone) {
      const badge = $id('popupStatus');
      if (!badge) return;
      text($('b', badge), label);
      badge.dataset.tone = tone || '';
    }

    // ---- 本机硬件（CPU / 内存 / 磁盘 / 网络） ----
    /** 根据每秒字节数选用十进制速率单位。 */
    function rate(bytes) {
      const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
      let index = 0;
      while (bytes >= 1000 && index < units.length - 1) { bytes /= 1000; index++; }
      return decimal(bytes) + ' ' + units[index];
    }

    /** 将单个快照渲染为四张紧凑硬件卡片和一行设备信息。 */
    function renderHardware(data, error) {
      const pending = error ? '暂时不可用' : '正在采样…';
      const device = data?.device || {};
      text($id('popupDevice'), [device.hostName, device.osName].filter(Boolean).join(' · ') ||
        (error ? '无法读取设备信息' : ''));
      const cpu = data?.cpu;
      text($('#hw-cpu strong'), Number.isFinite(cpu) ? Math.round(cpu) + '%' : '—');
      text($('#hw-cpu small'), device.cpuBrand || (device.cpuCores ? device.cpuCores + ' 核' : pending));

      const memUsed = data?.memoryUsed, memTotal = data?.memoryTotal;
      const memValid = Number.isFinite(memTotal) && memTotal > 0 && Number.isFinite(memUsed) && memUsed >= 0 && memUsed <= memTotal;
      text($('#hw-memory strong'), memValid ? decimal(memUsed / memTotal * 100) + '%' : '—');
      text($('#hw-memory small'), memValid ? '已用 ' + decimal(memUsed / 2 ** 30) + ' / ' + decimal(memTotal / 2 ** 30) + ' GiB' : pending);

      const diskUsed = data?.diskUsed, diskTotal = data?.diskTotal;
      const diskValid = Number.isFinite(diskTotal) && diskTotal > 0 && Number.isFinite(diskUsed) && diskUsed >= 0 && diskUsed <= diskTotal;
      text($('#hw-disk strong'), diskValid ? decimal(diskUsed / diskTotal * 100) + '%' : '—');
      text($('#hw-disk small'), diskValid ? '可用 ' + decimal((diskTotal - diskUsed) / 2 ** 30) + ' GiB' : pending);

      const down = data?.network?.downloadBytesPerSecond, up = data?.network?.uploadBytesPerSecond;
      text($('#hw-network strong'), Number.isFinite(down) ? '↓ ' + rate(down) : '—');
      text($('#hw-network small'), Number.isFinite(up) ? '↑ ' + rate(up) : data ? '暂无网络数据' : pending);

      /** 卡片底部进度条：没有有效样本时归零，避免保留上一次宽度。 */
      const fill = (id, percent) => {
        const bar = $('#' + id + ' .hw-bar i');
        if (bar) bar.style.width = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) + '%' : '0%';
      };
      fill('hw-cpu', cpu);
      fill('hw-memory', memValid ? memUsed / memTotal * 100 : NaN);
      fill('hw-disk', diskValid ? diskUsed / diskTotal * 100 : NaN);
    }

    const hardware = window.toolbox.createSampler(() => native.call('systemSnapshot'), renderHardware);

    // ---- 风扇与温度（仅 macOS） ----
    const labels = { auto: '系统自动', manual: '手动', curve: '智能曲线' };
    const serviceHint = {
      unsigned: '应用或助手签名无法验证，请使用完整安装包。',
      available: '首次使用需要管理员授权。',
      update: '应用版本已更新或位置已变化，请重新授权助手。',
      repair: '温控助手未响应，可重新授权修复。'
    };
    let thermal = null;
    let sample = {}, mode = 'auto', dirty = false, busy = false, signature = '', draft = { manual: [50], curve: [15, 35, 65, 100] };

    /** 只用助手已经确认的策略初始化编辑器；默认节点只是待应用草稿。 */
    function resetDraft(plan) {
      mode = plan?.mode || 'auto';
      draft = { manual: [50], curve: [15, 35, 65, 100] };
      const row = plan?.rows?.[0] || [];
      if (plan && mode === 'manual' && Number.isFinite(row[0])) draft.manual = [row[0]];
      if (plan && mode === 'curve' && row.length >= 4) draft.curve = row.slice(0, 4);
      dirty = false;
    }

    /** 将曲线节点投影到 0–100% 范围。 */
    function paint(group, values) {
      const points = values.map((value, index) => (index * 100) + ',' + (100 - value)).join(' ');
      $('polyline', group).setAttribute('points', points);
      $('polygon', group).setAttribute('points', '0,100 ' + points + ' 300,100');
    }

    /** 手动只提供一个目标转速；智能曲线提供 45 / 60 / 75 / 90 °C 四个节点。 */
    function buildEditor() {
      const editor = $id('popupFanEditor');
      editor.replaceChildren();
      $$('#popupFanModes button').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)));
      if (mode === 'auto') return;
      let curve = null;
      if (mode === 'curve') {
        curve = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        curve.setAttribute('class', 'pfan-curve');
        curve.setAttribute('viewBox', '0 0 300 100');
        curve.setAttribute('preserveAspectRatio', 'none');
        curve.setAttribute('aria-hidden', 'true');
        curve.innerHTML = '<polygon fill="currentColor" opacity=".10"/><polyline fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/>';
        paint(curve, draft.curve);
        editor.append(curve);
      }
      const values = draft[mode];
      const temperatures = [45, 60, 75, 90];
      values.forEach((value, index) => {
        const row = document.createElement('label');
        row.className = 'pfan-row';
        const name = document.createElement('span');
        name.textContent = mode === 'curve' ? temperatures[index] + ' °C' : '目标转速';
        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '100';
        slider.setAttribute('aria-label', name.textContent + ' 转速百分比');
        slider.value = value;
        const output = document.createElement('output');
        output.value = value + '%';
        slider.oninput = () => {
          dirty = true;
          values[index] = slider.valueAsNumber;
          output.value = values[index] + '%';
          if (curve) paint(curve, draft.curve);
          actions();
        };
        row.append(name, slider, output);
        editor.append(row);
      });
    }

    /** 双风扇在悬浮窗内联动，独立调节仍可在主界面的「硬件温控」中完成。 */
    function selectedPlan() {
      if (mode === 'auto') return null;
      return { mode, rows: [draft[mode].slice()] };
    }

    /** 根据当前读数与草稿更新按钮、提示与可编辑状态。 */
    function actions() {
      const { service, fans, plan, error } = sample;
      const draftPlan = selectedPlan();
      const blocked = !plan && fans?.some((fan) => fan.manual);
      const invalid = draftPlan?.rows.some((row) => row.some((value, index) => index && value < row[index - 1]));
      const supported = sample.cpu && fans?.length > 0 && fans.length <= 2 &&
        fans.every((fan) => [fan.rpm, fan.min, fan.max].every(Number.isFinite) && typeof fan.manual === 'boolean');
      const changed = draftPlan && (draftPlan.mode !== plan?.mode ||
        JSON.stringify(draftPlan.rows) !== JSON.stringify(plan?.rows));
      let message = serviceHint[service] || '';
      if (blocked) message = '检测到已有手动控制，ClipNest 不会接管。' + message;
      if (fans?.length && !supported) message = '缺少必要的温度或风扇数据，无法安全调速。';
      if (invalid) message = '升温时转速不能降低，请调整曲线。';
      const preview = service !== 'enabled' || blocked || !supported;
      const apply = $id('popupFanApply'), auto = $id('popupFanAuto'), auth = $id('popupFanAuth');
      apply.textContent = busy ? '处理中…' : mode === 'manual' ? '应用手动' : '应用曲线';
      apply.classList.toggle('hidden', !changed || preview);
      apply.disabled = busy || Boolean(invalid) || Boolean(error);
      auto.classList.toggle('hidden', service !== 'enabled' || !(plan || error));
      auto.disabled = busy;
      $$('#popupFanModes button, #popupFanEditor input').forEach((input) => { input.disabled = busy; });
      const needsAuth = ['available', 'update', 'repair'].includes(service);
      auth.classList.toggle('hidden', !needsAuth);
      auth.textContent = busy ? '处理中…' : service === 'available' ? '授权温控助手' : '重新授权';
      auth.disabled = busy;
      text($id('popupFanMessage'), message);
    }

    /** 渲染温度、风扇转速与控制状态；定时读数不覆盖正在拖动的滑块。 */
    function renderThermal(data, failure) {
      sample = data || { error: failure?.message || '读取失败' };
      for (const key of ['cpu', 'gpu', 'soc', 'battery']) {
        const node = $id('hw-temp-' + key), value = sample[key], valid = Number.isFinite(value);
        text(node, valid ? value.toFixed(1) + '°C' : '—');
        const card = node.closest('span');
        if (card) {
          if (valid) card.dataset.level = value < 60 ? 'cool' : value < 80 ? 'warm' : 'hot';
          else delete card.dataset.level;
        }
      }
      const { fans, plan, error, notice } = sample;
      const next = JSON.stringify([fans?.length, plan]);
      if (signature !== next) {
        if (!dirty || signature === '') resetDraft(plan);
        signature = next;
        buildEditor();
      }
      text($id('popupFanState'), !fans ? '未读到风扇信息' : !fans.length ? '此机型没有内置风扇' :
        error ? '控制状态待确认' : plan ? labels[plan.mode] + ' · 已启用' : fans.some((fan) => fan.manual) ? '外部手动控制' :
          fans.every((fan) => fan.manual === false) ? labels.auto : '控制状态未知');
      if (!fans) showStatus('未读到风扇', 'warn');
      else if (!fans.length) showStatus('温度监控中', 'ok');
      else if (error) showStatus('控制状态待确认', 'warn');
      else if (plan) showStatus(labels[plan.mode] + ' · 已启用', 'ok');
      else if (fans.some((fan) => fan.manual)) showStatus('外部手动控制', '');
      else if (fans.every((fan) => fan.manual === false)) showStatus('温控运行中', 'ok');
      else showStatus('控制状态未知', '');
      if (['available', 'update', 'repair'].includes(sample.service)) showStatus('温控助手未授权', 'warn');
      $id('popupFanControls').classList.toggle('hidden',
        !(fans?.length && fans.length <= 2 || sample.service === 'enabled' && (plan || error)));
      const meters = $id('popupFans');
      if (meters.children.length !== (fans?.length || 0)) {
        meters.replaceChildren();
        fans?.forEach((fan, index) => {
          const meter = document.createElement('div');
          meter.className = 'pfan';
          meter.innerHTML = '<div class="pfan-top"><span>风扇 ' + (index + 1) + '</span><b></b><small>RPM</small></div>' +
            '<div class="monitor-track"><i></i></div>';
          meters.append(meter);
        });
      }
      fans?.forEach((fan, index) => {
        const meter = meters.children[index];
        $('b', meter).textContent = fan.rpm ?? '—';
        $('i', meter).style.width = (fan.max && fan.rpm ? Math.min(100, 100 * fan.rpm / fan.max) : 0) + '%';
      });
      text($id('popupFanNotice'), error || notice || (fans?.length > 2 ? '当前机型仅支持读取转速。' : ''));
      actions();
    }

    /** 暂停读数轮询后提交温控请求，期间保持浮窗不因系统验证失焦而收起。 */
    async function submit(request, notice) {
      if (!thermal || busy) return;
      busy = true;
      setHold(true);
      thermal.stop();
      actions();
      try {
        const result = await native.call('thermalControl', { request });
        if (!active) return;
        if (!result.error && request.action !== 'register') {
          resetDraft(result.plan);
          signature = '';
        }
        renderThermal(result);
        if (result.error) showToast(result.error);
        else if (notice) showToast(notice);
      } catch (error) {
        showToast(error.message);
      } finally {
        busy = false;
        actions();
        setHold(false);
        if (active && thermal) thermal.start();
      }
    }

    if (mac) {
      thermal = window.toolbox.createSampler(
        () => native.call('thermalControl', { request: { action: 'read' } }),
        renderThermal
      );
      $id('popupFanModes').onclick = (event) => {
        const button = event.target.closest('button[data-mode]');
        if (!button || busy) return;
        mode = button.dataset.mode;
        dirty = true;
        buildEditor();
        actions();
      };
      $id('popupFanApply').onclick = () => {
        const apply = $id('popupFanApply');
        if (busy || apply.disabled || apply.classList.contains('hidden')) return;
        submit({ action: 'apply', plan: selectedPlan() }, mode === 'manual' ? '已应用手动转速' : '已应用智能曲线');
      };
      $id('popupFanAuto').onclick = () => {
        const auto = $id('popupFanAuto');
        if (busy || auto.disabled || auto.classList.contains('hidden')) return;
        submit({ action: 'auto' }, '已交还系统自动控制');
      };
      $id('popupFanAuth').onclick = () => {
        if (busy) return;
        openConfirm({
          title: '授权温控助手？',
          message: 'macOS 将请求管理员验证，安装本机专用温控助手。授权后需另行应用风扇策略。更新应用后可能需要再次授权。',
          confirmText: '继续',
          onConfirm: () => submit({ action: 'register' }, '温控助手已授权')
        });
      };
    } else {
      $id('view-fan')?.classList.add('hidden');
      $id('popupFan').classList.add('hidden');
      $id('hwTemps').classList.add('hidden');
      showStatus('系统监控', 'ok');
    }

    /** 只在浮窗可见时采样；隐藏后停止定时器，重新显示时恢复。 */
    function sync() {
      if (active) {
        hardware.start();
        thermal?.start();
      } else {
        hardware.stop();
        thermal?.stop();
      }
    }

    if (native.isNative() && window.__TAURI__?.event?.listen) {
      window.__TAURI__.event.listen('popup-active', (event) => {
        active = Boolean(event.payload);
        sync();
      }).catch(() => {});
      window.__TAURI__.event.listen('popup-pinned', (event) => {
        pinned = Boolean(event.payload);
        showPin();
      }).catch(() => {});
    }
    sync();
  };
})();
