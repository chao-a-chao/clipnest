(() => {
  const cpu = $('#metric-cpu'), network = $('#metric-network');
  const status = $('#monitorStatus'), line = $('#cpuTrendLine'), area = $('#cpuTrendArea');
  const point = $('#cpuTrendPoint'), stats = $('#cpuTrendStats'), start = $('#cpuTrendStart');
  const cpuHistory = [], downloads = [];
  const minute = 60_000;
  const bars = new Map();
  for (const card of [cpu, network]) {
    const graph = $('.monitor-bars', card);
    for (let i = 0; i < 30; i++) graph.append(document.createElement('i'));
    bars.set(card, Array.from(graph.children));
  }

  /** 仅在文本改变时写入，避免每两秒重复播报相同的采样状态。 */
  function text(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  /** 主数值和单位分别排版；有效的零值与暂无样本分开显示。 */
  function reading(card, value, unit) {
    text($('strong span', card), value ?? '—');
    text($('strong em', card), value == null ? '' : unit);
  }

  /** 最多一位小数，整数不留尾零。 */
  function decimal(value) { return String(Number(value.toFixed(1))); }

  /** 根据每秒字节数选用十进制速率单位，返回数值文本及单位。 */
  function rate(bytes) {
    const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    let index = 0;
    while (bytes >= 1000 && index < units.length - 1) { bytes /= 1000; index++; }
    return [decimal(bytes), units[index]];
  }

  /** 计算当前时间窗内有效样本的均值与峰值，空窗口不冒充零负载。 */
  function summary(samples) {
    if (!samples.length) return '';
    const values = samples.map(sample => sample.value);
    const average = values.reduce((sum, value) => sum + value, 0) / values.length;
    return '平均 ' + decimal(average) + '%  ·  峰值 ' + decimal(Math.max(...values)) + '%';
  }

  /** 同时限制样本的实际年龄和数量，系统休眠或采样失败后不连线跨过空缺。 */
  function record(history, value, now, minutes) {
    if (!Number.isFinite(value)) { history.length = 0; return; }
    history.push({time: now, value});
    while (history.length > minutes * 30 || now - history[0].time > minutes * minute) history.shift();
  }

  /** 小柱图只复用固定节点。CPU 以 100% 为上限，下载以最近一分钟峰值为上限。 */
  function drawBars(card, samples, limit) {
    const columns = bars.get(card);
    const offset = columns.length - samples.length;
    columns.forEach((column, index) => {
      const sample = samples[index - offset];
      column.style.height = sample?.value > 0 ? Math.max(2, 100 * sample.value / limit) + '%' : '0';
    });
  }

  /** 横轴只铺开已有的真实时间范围，未满五分钟时不补历史。纵轴固定为 0 至 100%。 */
  function drawTrend() {
    const length = cpuHistory.length;
    const last = cpuHistory[length - 1];
    text(stats, summary(cpuHistory));
    point.hidden = !last;
    if (last) point.style.top = (100 - last.value) + '%';
    if (length < 2) {
      line.removeAttribute('points');
      area.removeAttribute('points');
      text(start, last ? '正在记录趋势…' : '等待 CPU 采样…');
      return;
    }
    const first = cpuHistory[0].time, span = last.time - first;
    const seconds = Math.round(span / 1000);
    text(start, seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒前' : seconds + ' 秒前');
    const points = cpuHistory.map(({time, value}) =>
      (900 * (time - first) / Math.max(span, 1)).toFixed(1) + ',' + (100 - value).toFixed(2)
    ).join(' ');
    line.setAttribute('points', points);
    area.setAttribute('points', '0,100 ' + points + ' 900,100');
  }

  /** 用同一组字节数计算用量和进度，内存显示已用量，磁盘显示剩余空间。 */
  function capacity(key, data, pending) {
    const card = $('#metric-' + key);
    const used = data?.[key + 'Used'], total = data?.[key + 'Total'];
    const valid = Number.isFinite(total) && total > 0 && Number.isFinite(used) && used >= 0 && used <= total;
    const percent = valid ? used / total * 100 : 0;
    reading(card, valid ? decimal(percent) : null, '%');
    $('.monitor-track i', card).style.width = percent + '%';
    text($('h2 span', card), valid ? '共 ' + decimal(total / 2**30) + ' GiB' : '');
    const memory = key === 'memory';
    const bytes = memory ? used : total - used;
    text($('small', card), valid ? (memory ? '已用 ' : '可用 ') + decimal(bytes / 2**30) + ' GiB' : pending);
  }

  /** 渲染单个原生快照。网络不可用时保留其余卡片，首轮差分等待基线。 */
  function render(data, error) {
    // 与常驻端样本使用同一时间基准（Unix 毫秒），面板重开后历史仍按真实时间跨度绘制。
    const now = Date.now();
    const message = error ? error.message || String(error) : data ? '每 2 秒更新' : '正在采样…';
    text(status, message);
    status.classList.toggle('failed', Boolean(error));
    const pending = error ? '暂时不可用' : '正在采样…';
    capacity('memory', data, data ? '无法读取内存容量' : pending);
    capacity('disk', data, data ? '无法读取磁盘容量' : pending);

    const usage = data?.cpu;
    const trend = Array.isArray(data?.cpuTrend)
      ? data.cpuTrend.filter(sample => Number.isFinite(sample?.time) && Number.isFinite(sample?.value)) : [];
    // 常驻端历史覆盖页面关闭期间；缺失时退回本页采样，非有限值清空有限历史。
    if (trend.length) {
      cpuHistory.length = 0;
      for (const sample of trend) cpuHistory.push({time: sample.time, value: sample.value});
    } else {
      record(cpuHistory, usage, now, 5);
    }
    const recent = cpuHistory.slice(-30).filter(sample => now - sample.time <= minute);
    const current = Number.isFinite(usage) ? usage : recent.at(-1)?.value;
    reading(cpu, recent.length && Number.isFinite(current) ? decimal(current) : null, '%');
    text($('small', cpu), summary(recent) || pending);
    drawBars(cpu, recent, 100);
    drawTrend();

    const down = data?.network?.downloadBytesPerSecond, up = data?.network?.uploadBytesPerSecond;
    record(downloads, down, now, 1);
    reading(network, ...(downloads.length ? rate(down) : [null, '']));
    text($('small', network), Number.isFinite(up) ? '上传 ' + rate(up).join(' ') :
      Number.isFinite(usage) ? '暂无网络数据' : pending);
    drawBars(network, downloads, Math.max(1, ...downloads.map(sample => sample.value)));
  }

  const monitor = window.toolbox.createSampler(() => ClipNestNative.call('systemSnapshot'), render);
  /** 离开监控页停止定时器，清空有限历史及界面，重开不显示上一次的数值。 */
  function sync() {
    if (window.toolbox.active('monitor')) monitor.start();
    else {
      monitor.stop();
      render(null);
    }
  }
  window.addEventListener('toolbox-change', sync);
  sync();
})();
