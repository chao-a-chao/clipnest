(() => {
  const metrics = [['cpu','CPU','blue'],['memory','内存','green'],['disk','系统磁盘','orange']];
  const series = new Map();
  for (const [key,title,color] of metrics) {
    series.set(key,[]);
    $('#metrics').insertAdjacentHTML('beforeend',`<article class="metric ${color}" id="metric-${key}">
      <div><h2>${title}</h2><strong>—</strong><small>正在采样…</small></div>
      <svg viewBox="0 0 300 100" preserveAspectRatio="none" aria-hidden="true"><polyline fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>
    </article>`);
  }

  /** 换算字节容量，在内存和磁盘上统一使用二进制单位。 */
  function size(bytes) { return (bytes / 2**30).toFixed(1) + ' GiB'; }

  /** 保留最近三十个有效样本，复用图形节点，暂停时不填充虚构数值。 */
  function render(data, error) {
    $('#monitorStatus').textContent = error?.message || '每 2 秒更新 · 曲线显示最近 1 分钟';
    for (const [key] of metrics) {
      const used = data?.[key+'Used'], total = data?.[key+'Total'];
      const value = key === 'cpu' ? data?.cpu : total ? 100 * used / total : null;
      const row = $('#metric-' + key), values = series.get(key);
      $('strong',row).textContent = value == null ? '—' : value.toFixed(1)+'%';
      $('small',row).textContent = error ? '暂时不可用' : key === 'cpu' ? (value == null ? '等待下一次采样…' : '处理器使用率') :
        total ? '已用 ' + size(used) + ' / ' + size(total) : '无法读取容量';
      if (value == null) values.length = 0;
      else values.push(value);
      if (values.length > 30) values.shift();
      $('polyline',row).setAttribute('points',values.map((v,i)=>[(30-values.length+i)*300/29,100-v].join(',')).join(' '));
    }
  }
  const monitor = window.toolbox.createSampler(() => ClipNestNative.call('systemSnapshot'),render);
  /** 只在监控页可见时启动，在后台直接停止定时器并丢弃旧曲线。 */
  function sync() {
    if (window.toolbox.active('monitor')) monitor.start();
    else {
      monitor.stop();
      for (const values of series.values()) values.length = 0;
      $$('#metrics polyline').forEach(line=>line.removeAttribute('points'));
    }
  }
  window.addEventListener('toolbox-change', sync);
  sync();
})();
