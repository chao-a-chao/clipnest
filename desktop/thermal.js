(() => {
  const editor = $('#fanEditor'), link = $('#linkFans input'), apply = $('#fanApply'), restore = $('#fanAuto');
  const labels = {auto:'系统自动', manual:'手动', curve:'智能曲线'};
  const serviceHint = {
    unsigned:'应用或助手签名无法验证，请使用完整安装包。',
    available:'首次使用需要管理员授权。',
    update:'应用版本已更新或位置已变化，请重新授权以同步温控助手。',
    repair:'温控助手未响应，可重新授权修复。'
  };
  let sample = {}, mode = 'auto', dirty = false, busy = false, signature = '', draft, hadPlan = false;
  const active = () => window.toolbox.active('thermal');
  const send = request => ClipNestNative.call('thermalControl', {request});
  const sampler = window.toolbox.createSampler(() => send({action:'read'}), render);

  /** 只用助手已经确认的策略初始化编辑器。默认节点是待应用的设置，不代表实际采样。 */
  function resetDraft(plan) {
    mode = plan?.mode || 'auto';
    draft = {manual:[[50],[50]], curve:[[15,35,65,100],[15,35,65,100]]};
    link.checked = plan?.rows.length !== 2;
    if (plan) draft[mode] = [plan.rows[0].slice(), (plan.rows[1] || plan.rows[0]).slice()];
    dirty = false;
  }

  /** 将曲线节点投影到 0–100% 范围；更新路径时保留滑块的焦点。 */
  function paint(group, values) {
    const points = values.map((value,i) => [i*100,100-value]);
    $('polyline',group).setAttribute('points',points.map(p=>p.join(',')).join(' '));
    $('polygon',group).setAttribute('points','0,100 '+$('polyline',group).getAttribute('points')+' 300,100');
  }

  /** 手动和智能档位都按自身转速范围取百分比；未点应用前只改变本地草稿。 */
  function buildEditor() {
    editor.replaceChildren();
    $$('#fanModes button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
    const dual = sample.fans?.length === 2;
    $('#linkFans').classList.toggle('hidden', !dual || mode === 'auto');
    $('#fanHint').textContent = mode === 'auto' ? (sample.plan ? '点「交还系统」可恢复自动。' : '') : mode === 'curve'
      ? '按 CPU、GPU、SoC 中的最高温度调节转速。高温时提高转速下限，热压力临界时交还系统。'
      : '百分比对应风扇的最低至最高转速。高温时提高转速下限，热压力临界时交还系统。';
    if (mode === 'auto') return;
    const count = dual && !link.checked ? 2 : 1;
    for (let i=0; i<count; i++) {
      const row = draft[mode][i], group = document.createElement('div');
      const title = count === 2 ? '风扇 '+(i+1) : dual ? '双风扇' : '风扇';
      if (mode === 'curve') {
        group.innerHTML = '<div>'+title+' · 转速曲线</div><svg class="fan-curve" aria-hidden="true" viewBox="0 0 300 100" preserveAspectRatio="none">' +
          '<path d="M0 25H300M0 50H300M0 75H300M0 100H300" stroke="var(--border)"/>' +
          '<polygon fill="currentColor" opacity=".10"/><polyline fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/></svg><div class="knots"></div>';
        paint(group,row);
      }
      row.forEach((value,j) => {
        const label = document.createElement('label');
        label.textContent = mode === 'curve' ? (45+15*j)+' °C' : title;
        const slider = document.createElement('input'), output = document.createElement('output');
        slider.type = 'range';
        slider.setAttribute('aria-label', title+' '+label.textContent+' 转速百分比');
        slider.value = value;
        output.value = value+'%';
        slider.oninput = () => {
          dirty = true;
          row[j] = slider.valueAsNumber;
          output.value = row[j]+'%';
          if (mode === 'curve') paint(group,row);
          actions();
        };
        label.append(slider,output);
        ($('.knots',group) || group).append(label);
      });
      editor.append(group);
    }
  }

  /** 取当前可见编辑项生成草稿，仅双风扇独立编辑时提交两组转速。 */
  function selectedPlan() {
    if (mode === 'auto') return null;
    const independent = sample.fans?.length === 2 && !link.checked;
    return {mode, rows:draft[mode].slice(0,independent ? 2 : 1)};
  }

  /** 根据已生效策略显示草稿操作，已接管时可直接交还系统。 */
  function actions() {
    const {service, fans, plan, error} = sample;
    const draftPlan = selectedPlan();
    const blocked = !plan && fans?.some(f => f.manual);
    const invalid = draftPlan?.rows
      .some(row => row.some((value,i) => i && value < row[i-1]));
    const supported = sample.cpu && fans?.length > 0 && fans.length <= 2 &&
      fans.every(f => [f.rpm,f.min,f.max].every(Number.isFinite) && typeof f.manual === 'boolean');
    const changed = draftPlan && (draftPlan.mode !== plan?.mode ||
      JSON.stringify(draftPlan.rows) !== JSON.stringify(plan?.rows));
    const installed = sample.installed || ['enabled','update','repair'].includes(service);
    const needsAuth = ['available','update','repair'].includes(service);
    let message = serviceHint[service] || '';
    if (blocked) message = '检测到已有手动控制，ClipNest 不会接管。' + message;
    if (!supported) message = '缺少必要的温度或风扇数据，无法安全调速。';
    if (invalid) message = '升温时转速不能降低，请调整曲线。';
    // 记住的设置会在重新授权/修复后自动应用；这里先说明，避免误以为设置丢了。
    if (needsAuth && sample.savedPlan && message) message += '上次记住的设置会在授权后自动恢复。';
    const preview = service !== 'enabled' || blocked || !supported;
    const kept = !plan && sample.savedPlan && JSON.stringify(draftPlan) === JSON.stringify(sample.savedPlan);
    if (!message && kept && service === 'enabled') message = '已记住上次的设置，点击应用即可重新接管。';
    $('#strategyLabel').textContent = preview ? '策略预览' : kept ? '已记住的设置' : changed ? '待应用策略' : '控制策略';
    $('#fanMessage').textContent = message;
    apply.textContent = busy ? '处理中…' : mode === 'manual' ? '应用手动' : '应用曲线';
    apply.classList.toggle('hidden', !changed || preview);
    apply.disabled = busy || Boolean(invalid) || Boolean(error);
    restore.classList.toggle('hidden', service !== 'enabled' || !(plan || error));
    restore.disabled = busy;
    $$('#fanModes button,#fanEditor input,#linkFans input').forEach(input => { input.disabled = busy; });
    $('#thermalServiceActions').classList.toggle('hidden', !service);
    $('#thermalServiceStatus').textContent = service === 'enabled' ? '温控助手已授权，按需运行' : serviceHint[service] || '暂时不可用';
    const authorize = $('#thermalAuthorize'), uninstall = $('#thermalUninstall');
    authorize.textContent = busy ? '处理中…' : service === 'available' ? '授权温控助手' : '重新授权';
    authorize.classList.toggle('hidden', !needsAuth);
    uninstall.classList.toggle('hidden', !installed);
    authorize.disabled = uninstall.disabled = busy;

  }

  /** 只在设备、生效策略或记住的设置改变时重建控件，定时读数不能覆盖正在拖动的滑块。 */
  function render(data, failure) {
    sample = data || {error:failure?.message || '读取失败'};
    for (const key of ['cpu','gpu','battery','soc']) {
      const node = $('#probe-'+key), value = sample[key], valid = Number.isFinite(value);
      node.textContent = valid ? value.toFixed(1)+'°C' : '不可用';
      node.classList.toggle('missing',!valid);
    }
    const {fans,plan,error,notice} = sample;
    const next = JSON.stringify([fans?.length,plan,sample.savedPlan]);
    if (signature !== next) {
      // 助手把策略交还系统（如临界热压力、停转）时，草稿已失效，即使改过滑块也必须复位；
      // 当前没有生效策略时显示上次记住的设置，应用或重新授权后由助手接管。
      if (!dirty || !draft || signature === '' || (hadPlan && !plan) || (plan && !hadPlan)) resetDraft(plan || sample.savedPlan);
      hadPlan = Boolean(plan);
      signature = next;
      buildEditor();
    }
    if (data?.restored) showToast('已恢复上次记住的风扇设置');
    $('#fanState').textContent = !fans ? '未读到风扇信息' : !fans.length ? '此机型没有内置风扇' :
      error ? '控制状态待确认' : plan ? labels[plan.mode]+' · 已启用' : fans.some(f=>f.manual) ? '外部手动控制' :
        fans.every(f=>f.manual === false) ? labels.auto : '控制状态未知';
    $('#thermalNotice').textContent = error || notice || (fans?.length > 2 ? '当前机型仅支持读取转速。' : '');
    $('.fan-controls').classList.toggle('hidden',!(fans?.length && fans.length <= 2 || sample.service === 'enabled' && (plan || error)));
    const meters = $('#fanMeters');
    if (meters.children.length !== (fans?.length || 0)) {
      meters.replaceChildren();
      fans?.forEach((fan,i) => {
        const meter = document.createElement('div');
        meter.innerHTML = '<div class="monitor-head"><span>风扇 '+(i+1)+'</span><span><b></b><small>RPM</small></span></div>' +
          '<div class="monitor-track"><i></i></div><div class="monitor-head limits"><span></span><span></span></div>';
        meters.append(meter);
      });
    }
    fans?.forEach((fan,i) => {
      const meter = meters.children[i];
      $('b',meter).textContent = fan.rpm ?? '—';
      $('i',meter).style.width = (fan.max && fan.rpm ? Math.min(100,100*fan.rpm/fan.max) : 0)+'%';
      $('.limits span',meter).textContent = '最低 '+(fan.min ?? '—');
      $('.limits span:last-child',meter).textContent = '最高 '+(fan.max ?? '—');
    });
    actions();
  }

  /** 暂停读数轮询，防止旧快照覆盖提交结果。注册成功后仍需另行点击应用。 */
  async function submit(request) {
    if (!active() || busy) return;
    sampler.stop();
    busy = true;
    actions();
    try {
      const result = await send(request);
      if (!active()) return;
      if (!result.error && (request.action !== 'register' || result.plan)) {
        resetDraft(result.plan);
        signature = '';
      }
      render(result);
      if (result.error) showToast(result.error);
      else if (request.action === 'apply') showToast('已应用并记住这次设置');
      else if (request.action === 'auto') showToast('已交还系统并清除记住的设置');
    } catch (error) { showToast(error.message); }
    finally {
      busy = false;
      actions();
      if (active()) sampler.start();
    }
  }

  $('#fanModes').onclick = event => {
    if (!event.target.dataset.mode || busy) return;
    mode = event.target.dataset.mode;
    dirty = true;
    buildEditor();
    actions();
  };
  link.onchange = () => { dirty = true; buildEditor(); actions(); };
  apply.onclick = () => {
    if (busy || apply.disabled || apply.classList.contains('hidden')) return;
    submit({action:'apply', plan:selectedPlan()});
  };
  restore.onclick = () => {
    if (!restore.disabled && !restore.classList.contains('hidden')) submit({action:'auto'});
  };

  $('#thermalAuthorize').onclick = () => {
    if (busy) return;
    openConfirm({title:'授权温控助手？',
      message:'macOS 将请求管理员验证，安装本机专用温控助手。首次授权后需另行应用风扇策略；若已记住设置，授权后会自动恢复。更新应用后助手源码变化时需要再次授权。',
      confirmText:'继续', onConfirm:()=>submit({action:'register'})});
  };
  $('#thermalUninstall').onclick = () => {
    if (busy) return;
    openConfirm({title:'移除温控助手？',
      message:'先恢复系统自动控制，再请求管理员验证并移除助手。之后仍可查看硬件温度和转速。',
      confirmText:'移除', onConfirm:()=>submit({action:'uninstall'})});
  };

  /** 离开页面立即停采。已启用的调速策略由助手独立维护。 */
  function sync() {
    if (active() && !busy) sampler.start();
    else sampler.stop();
  }
  window.addEventListener('toolbox-change',sync);
  sync();
})();
