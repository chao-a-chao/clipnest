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
    /** 每 2 秒采样一次，30 个点正好覆盖近 60 秒。 */
    const HISTORY = 30;
    const cpuHistory = [];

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
      // 趋势由常驻端持续采样，面板未打开的时间段也有记录；首个快照用它兜底当前值。
      const trend = Array.isArray(data?.cpuTrend)
        ? data.cpuTrend.filter(sample => Number.isFinite(sample?.value)) : [];
      const cpu = Number.isFinite(data?.cpu) ? data.cpu : trend.at(-1)?.value;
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

      // 常驻端历史覆盖面板隐藏期间，直接替换本地缓存；缺失时退回本页采样，读取失败则清空。
      if (trend.length) {
        cpuHistory.length = 0;
        for (const sample of trend.slice(-HISTORY)) cpuHistory.push(sample.value);
      } else if (Number.isFinite(cpu)) {
        cpuHistory.push(cpu);
        if (cpuHistory.length > HISTORY) cpuHistory.shift();
      } else if (error || !data) {
        cpuHistory.length = 0;
      }
      renderCpuTrend();

      const memTotalValid = Number.isFinite(memTotal) && memTotal > 0;
      const diskTotalValid = Number.isFinite(diskTotal) && diskTotal > 0;
      text($id('hw-uptime'), formatUptime(data?.uptimeSeconds));
      const cores = device.cpuCores, threads = device.cpuThreads;
      const cpuParts = [
        device.cpuBrand,
        cores ? cores + ' 核' + (threads && threads > cores ? ' ' + threads + ' 线程' : '') : (threads ? threads + ' 线程' : '')
      ].filter(Boolean);
      const cpuInfo = $id('hw-cpuinfo');
      text(cpuInfo, cpuParts.join(' · ') || pending);
      cpuInfo.title = cpuParts.join(' · ');
      text($id('hw-memtotal'), memTotalValid ? decimal(memTotal / 2 ** 30) + ' GiB' : '—');
      text($id('hw-disktotal'), diskTotalValid ? decimal(diskTotal / 2 ** 30) + ' GiB' : '—');
    }

    /** 运行时长只保留两级单位，避免在窄卡片里换行。 */
    function formatUptime(seconds) {
      if (!Number.isFinite(seconds) || seconds <= 0) return '—';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 1) return '不到 1 分钟';
      const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60);
      if (days > 0) return days + ' 天 ' + hours + ' 小时';
      return hours > 0 ? hours + ' 小时 ' + (minutes % 60) + ' 分' : minutes + ' 分钟';
    }

    /** 把最近 30 个 CPU 样本画成靠右对齐的折线，新数据从右侧进入。 */
    function renderCpuTrend() {
      const line = $id('hwTrendLine'), area = $id('hwTrendArea'), stats = $id('hwTrendStats');
      const count = cpuHistory.length;
      if (!count) {
        line.setAttribute('points', '');
        area.setAttribute('points', '');
        text(stats, '');
        return;
      }
      const step = 300 / (HISTORY - 1);
      const coords = cpuHistory.map((value, index) => [
        300 - (count - 1 - index) * step,
        62 - Math.max(0, Math.min(100, value)) / 100 * 58
      ]);
      const points = coords.map(([x, y]) => x.toFixed(1) + ',' + y.toFixed(1)).join(' ');
      line.setAttribute('points', points);
      area.setAttribute('points', coords[0][0].toFixed(1) + ',64 ' + points + ' ' + coords[count - 1][0].toFixed(1) + ',64');
      text(stats, '峰值 ' + Math.round(Math.max(...cpuHistory)) + '%');
    }

    const hardware = window.toolbox.createSampler(() => native.call('systemSnapshot'), renderHardware);

    // ---- 风扇与温度（仅 macOS） ----
    const labels = { auto: '系统自动', manual: '手动', curve: '智能曲线' };
    const modeHints = {
      auto: '由系统按负载与温度自动调速，无需设置。',
      manual: '风扇保持固定目标转速，适合长时间高负载。',
      curve: '按 CPU、GPU、SoC 中的最高温度调节转速。高温时提高转速下限，热压力临界时交还系统。'
    };
    const serviceHint = {
      unsigned: '应用或助手签名无法验证，请使用完整安装包。',
      available: '首次使用需要管理员授权。',
      update: '应用版本已更新或位置已变化，请重新授权以同步温控助手。',
      repair: '温控助手未响应，可重新授权修复。'
    };
    let thermal = null;
    let sample = {}, mode = 'auto', dirty = false, busy = false, signature = '', hadPlan = false, draft = { manual: [50], curve: [15, 35, 65, 100] };
    /** 前两个风扇的转速历史、CPU 温度历史与记录中的风扇数量，用于温度与转速趋势。 */
    const fanHistory = [[], []];
    const tempHistory = [];
    let trendFanCount = 0;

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
      text($id('popupFanModeHint'), modeHints[mode] || '');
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
      const needsAuth = ['available', 'update', 'repair'].includes(service);
      const kept = !plan && sample.savedPlan && JSON.stringify(draftPlan) === JSON.stringify(sample.savedPlan);
      let message = serviceHint[service] || '';
      if (blocked) message = '检测到已有手动控制，ClipNest 不会接管。' + message;
      if (fans?.length && !supported) message = '缺少必要的温度或风扇数据，无法安全调速。';
      if (invalid) message = '升温时转速不能降低，请调整曲线。';
      // 记住的设置会在重新授权/修复后自动应用；这里先说明，避免误以为设置丢了。
      if (needsAuth && sample.savedPlan && message) message += '上次记住的设置会在授权后自动恢复。';
      if (!message && kept && service === 'enabled') message = '已记住上次的设置，点击应用即可重新接管。';
      const preview = service !== 'enabled' || blocked || !supported;
      const apply = $id('popupFanApply'), auto = $id('popupFanAuto'), auth = $id('popupFanAuth');
      apply.textContent = busy ? '处理中…' : mode === 'manual' ? '应用手动' : '应用曲线';
      apply.classList.toggle('hidden', !changed || preview);
      apply.disabled = busy || Boolean(invalid) || Boolean(error);
      auto.classList.toggle('hidden', service !== 'enabled' || !(plan || error));
      auto.disabled = busy;
      $$('#popupFanModes button, #popupFanEditor input').forEach((input) => { input.disabled = busy; });
      auth.classList.toggle('hidden', !needsAuth);
      auth.textContent = busy ? '处理中…' : service === 'available' ? '授权温控助手' : '重新授权';
      auth.disabled = busy;
      text($id('popupFanMessage'), message);
    }

    /** 渲染温度、风扇转速与控制状态；定时读数不覆盖正在拖动的滑块。 */
    function renderThermal(data, failure) {
      sample = data || { error: failure?.message || '读取失败' };
      // 硬件页与风扇页各有一组温度卡，共用同一份温控读数与等级配色。
      for (const key of ['cpu', 'gpu', 'soc', 'battery']) {
        const value = sample[key], valid = Number.isFinite(value);
        for (const prefix of ['hw-temp-', 'pf-temp-']) {
          const node = $id(prefix + key);
          if (!node) continue;
          text(node, valid ? value.toFixed(1) + '°C' : '—');
          const card = node.closest('span');
          if (!card) continue;
          if (valid) card.dataset.level = value < 60 ? 'cool' : value < 80 ? 'warm' : 'hot';
          else delete card.dataset.level;
        }
      }
      // CPU 温度与转速共用同一时间轴，便于对照风扇是否随温度升高而提速。
      if (Number.isFinite(sample.cpu)) {
        tempHistory.push(sample.cpu);
        if (tempHistory.length > HISTORY) tempHistory.shift();
      }
      const { fans, plan, error, notice } = sample;
      const next = JSON.stringify([fans?.length, plan, sample.savedPlan]);
      if (signature !== next) {
        // 策略被助手交还系统后草稿已失效，即使改过滑块也必须复位；
        // 当前没有生效策略时显示上次记住的设置，应用或重新授权后由助手接管。
        if (!dirty || signature === '' || (hadPlan && !plan) || (plan && !hadPlan)) resetDraft(plan || sample.savedPlan);
        hadPlan = Boolean(plan);
        signature = next;
        buildEditor();
      }
      if (data?.restored) showToast('已恢复上次记住的风扇设置');
      text($id('popupFanState'), !fans ? '未读到风扇信息' : !fans.length ? '此机型没有内置风扇' :
        error ? '控制状态待确认' : plan ? labels[plan.mode] + ' · 已启用' : fans.some((fan) => fan.manual) ? '外部手动控制' :
          fans.every((fan) => fan.manual === false) ? sample.savedPlan ? labels.auto + ' · 已记住' + labels[sample.savedPlan.mode] : labels.auto : '控制状态未知');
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
            '<div class="monitor-track"><i></i></div>' +
            '<div class="pfan-meta"><span class="pfan-percent"></span><span class="pfan-range"></span></div>';
          meters.append(meter);
        });
      }
      fans?.forEach((fan, index) => {
        const meter = meters.children[index];
        $('b', meter).textContent = fan.rpm ?? '—';
        const percent = fan.max && Number.isFinite(fan.rpm) ? Math.max(0, Math.min(100, 100 * fan.rpm / fan.max)) : NaN;
        $('i', meter).style.width = (Number.isFinite(percent) ? percent : 0) + '%';
        $('.pfan-percent', meter).textContent = Number.isFinite(percent) ? Math.round(percent) + '%' : '—';
        $('.pfan-range', meter).textContent = Number.isFinite(fan.min) && Number.isFinite(fan.max) ? fan.min + '–' + fan.max + ' RPM' : '';
      });
      recordFanHistory(fans, !data);
      renderFanTrend();
      text($id('popupFanNotice'), error || notice || (fans?.length > 2 ? '当前机型仅支持读取转速。' : ''));
      actions();
    }

    /** 只记录前两个风扇的转速；数量变化或读取失败时清空，避免把不同风扇的读数连在一起。 */
    function recordFanHistory(fans, failed) {
      const count = !failed && fans ? Math.min(fans.length, 2) : 0;
      if (count !== trendFanCount || failed) {
        trendFanCount = count;
        fanHistory.forEach((values) => { values.length = 0; });
        tempHistory.length = 0;
      }
      for (let index = 0; index < count; index++) {
        const rpm = fans[index].rpm, values = fanHistory[index];
        if (!Number.isFinite(rpm)) continue;
        values.push(rpm);
        if (values.length > HISTORY) values.shift();
      }
    }

    /** 把前两个风扇的转速按各自最高转速归一化，CPU 温度按 30–100 °C 归一化，共用同一时间轴。 */
    function renderFanTrend() {
      const card = $id('popupFanTrend'), legend = $id('pfanLegend');
      const count = trendFanCount;
      card.classList.toggle('hidden', count === 0);
      if (!count) { legend.replaceChildren(); return; }
      const step = 300 / (HISTORY - 1);
      /** 最新样本靠右，早期样本按 2 秒间隔向左延伸。 */
      const project = (values, floor, ceiling) => values.map((value, position) => {
        const ratio = Math.max(0, Math.min(1, (value - floor) / (ceiling - floor)));
        return (300 - (values.length - 1 - position) * step).toFixed(1) + ',' + (62 - ratio * 58).toFixed(1);
      }).join(' ');
      $$('.pfan-line').forEach((line) => {
        if (line.dataset.temp) {
          line.setAttribute('points', tempHistory.length ? project(tempHistory, 30, 100) : '');
          return;
        }
        const index = Number(line.dataset.fan), values = fanHistory[index] || [];
        line.style.display = index < count ? '' : 'none';
        if (index >= count || !values.length) { line.setAttribute('points', ''); return; }
        const ceiling = sample.fans?.[index]?.max > 0 ? sample.fans[index].max : 1;
        line.setAttribute('points', project(values, 0, ceiling));
      });
      if (legend.children.length === count + 1) return;
      legend.replaceChildren();
      for (let index = 0; index <= count; index++) {
        const item = document.createElement('span');
        item.className = 'pfan-legend-item';
        const dot = document.createElement('i');
        if (index < count) {
          dot.dataset.fan = String(index);
          item.append(dot, '风扇 ' + (index + 1));
        } else {
          dot.dataset.temp = '1';
          item.append(dot, 'CPU 温度');
        }
        legend.append(item);
      }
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
        if (!result.error && (request.action !== 'register' || result.plan)) {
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
        submit({ action: 'auto' }, '已交还系统并清除记住的设置');
      };
      $id('popupFanAuth').onclick = () => {
        if (busy) return;
        openConfirm({
          title: '授权温控助手？',
          message: 'macOS 将请求管理员验证，安装本机专用温控助手。首次授权后需另行应用风扇策略；若已记住设置，授权后会自动恢复。更新应用后助手源码变化时需要再次授权。',
          confirmText: '继续',
          onConfirm: () => submit({ action: 'register' }, '温控助手已授权')
        });
      };
      $id('popupFanFull').onclick = () => native.call('openMain', { view: 'thermal' }).catch((error) => showToast(error.message));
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
        // 收起后丢弃趋势历史，重新打开时从当前读数开始画。
        cpuHistory.length = 0;
        fanHistory.forEach((values) => { values.length = 0; });
        tempHistory.length = 0;
        trendFanCount = 0;
        renderCpuTrend();
        renderFanTrend();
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
