/* AI 网关：把本机回环端口变成 OpenAI 兼容接口，管理渠道、模型别名、访问密钥、请求统计与历史。
 * 配置与密钥由原生层保存（密钥只回传末四位提示），监听服务随常驻端运行；本页只负责展示与编辑。 */
(() => {
  const page = $('#view-gateway');
  if (!page) return;
  const call = (action, params) => window.ClipNestNative.call(action, params);
  const active = () => window.toolbox.active('gateway');

  const STATUS_TEXT = { stopped: '未启用', starting: '正在启动', running: '运行中', failed: '启动失败' };
  const STATUS_TAG = { stopped: '已停用', starting: '正在启动', running: '运行中', failed: '启动失败' };
  const REQUEST_STATUS = { success: '成功', failed: '失败', cancelled: '已取消', rejected: '已拒绝' };
  const AUTH_LABEL = { bearer: 'Bearer 鉴权', 'api-key': 'api-key 头', 'x-api-key': 'x-api-key 头' };
  const PROTOCOL_LABEL = { auto: '自动透传', chat: '仅 Chat', responses: '仅 Responses' };
  const PROXY_LABEL = { direct: '直连', http: 'HTTP 代理', socks5: 'SOCKS5' };
  const RANGE_LABEL = { hour: '近 1 小时', today: '今天', month: '近 30 天', all: '全部时间' };
  const CHART_COLORS = ['var(--gw-c1)', 'var(--gw-c2)', 'var(--gw-c3)', 'var(--gw-c4)'];
  const timeFormat = new Intl.DateTimeFormat('sv-SE', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

  let view = null;
  let stats = null;
  let facets = { models: [], channels: [] };
  let statsRange = 'hour';
  let statsMetric = 'speed';
  let history = { items: [], hasMore: false, total: 0, filter: { model: '', channel: '', status: '' }, loading: false };
  let modal = null;
  let loaded = false;
  let loading = false;
  let wasActive = false;
  const testResults = new Map();
  let statusRefresh = 0;

  // ---------- 格式化 ----------

  const pad = (value) => String(value).padStart(2, '0');
  const fmtInt = (value) => Number(value || 0).toLocaleString('zh-CN');
  const fmtMs = (ms) => (ms == null ? '—' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`);
  const fmtTps = (value) => (value == null || !Number.isFinite(value) ? '—' : `${value.toFixed(1)} tok/s`);
  const fmtTime = (ms) => timeFormat.format(new Date(ms)).replace('T', ' ');
  const fmtAxisTime = (ms, range) => {
    const d = new Date(ms);
    return range === 'hour' || range === 'today' ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const compactNumber = (value) => {
    if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
    if (value >= 1e4) return `${(value / 1e3).toFixed(1)}k`;
    if (value >= 100) return String(Math.round(value));
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  };
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const currentConfig = (patch = {}) => ({
    version: 1,
    enabled: Boolean(view && view.enabled),
    port: view ? view.port : 8317,
    channels: view ? clone(view.channels) : [],
    models: view ? clone(view.models) : [],
    ...patch
  });

  // ---------- 状态与保存 ----------

  function renderStatus() {
    if (!view) return;
    const status = view.status || { state: 'stopped', port: view.port, error: null };
    const state = ['stopped', 'starting', 'running', 'failed'].includes(status.state) ? status.state : 'stopped';
    const pill = $('#gwStatusPill');
    pill.textContent = state === 'running' ? `运行中 · ${status.port || view.port}` : STATUS_TEXT[state];
    pill.dataset.state = state;
    const tag = $('#gwStateTag');
    tag.textContent = STATUS_TAG[state];
    tag.dataset.state = state;
    const desc = $('#gwStateDesc');
    if (state === 'running') desc.textContent = `运行中 · 正在监听 127.0.0.1:${status.port || view.port}，客户端把 Base URL 指向下方本地端点即可`;
    else if (state === 'starting') desc.textContent = `正在启动监听 127.0.0.1:${status.port || view.port}…`;
    else if (state === 'failed') desc.textContent = `启动失败：${status.error || (view.issues[0] && view.issues[0].message) || '配置不完整，请检查渠道与模型别名'}`;
    else desc.textContent = '已停用 · 不监听端口，配置与历史记录保留';
    desc.classList.toggle('error', state === 'failed');
    const toggle = $('#gwEnabled');
    toggle.setAttribute('aria-checked', String(Boolean(view.enabled)));
    toggle.classList.toggle('on', Boolean(view.enabled));
    $('#gwEndpoint').textContent = view.endpoint || `http://127.0.0.1:${view.port}/v1`;
  }

  function renderService() {
    if (!view) return;
    const port = $('#gwPort');
    if (document.activeElement !== port) port.value = view.port;
    $('#gwKeyStatus').textContent = view.hasServerKey
      ? `已保存访问密钥 ${view.serverKeyHint}（存于仅当前用户可读的本机文件）`
      : '留空表示不校验客户端凭据（仅本机回环可访问）';
    $('#gwKeyStatus').classList.toggle('ok', Boolean(view.hasServerKey));
    $('#gwKeyClear').disabled = !view.hasServerKey;
  }

  /** 保存配置：校验未通过时后端不写盘并返回逐项问题，返回 {saved, view}。 */
  async function saveConfig(config) {
    const result = await call('gatewayConfigSet', { config });
    if (result.saved) {
      view = result;
      render();
      scheduleStatusRefresh();
    }
    return result;
  }

  /** 保存失败时把后端返回的问题合并成一句可读提示。 */
  const issueText = (result) => (result.issues || []).map((issue) => issue.message).join('；') || '配置校验未通过';

  function scheduleStatusRefresh() {
    [250, 700, 1400].forEach((delay) => {
      const token = ++statusRefresh;
      setTimeout(async () => {
        if (token !== statusRefresh || !view) return;
        try {
          const status = await call('gatewayStatus');
          if (!view) return;
          if (JSON.stringify(status) !== JSON.stringify(view.status)) {
            view.status = status;
            renderStatus();
          }
        } catch { /* 状态轮询失败不打断编辑 */ }
      }, delay);
    });
  }

  // ---------- 模型别名与渠道列表 ----------

  function channelName(id) {
    const channel = view && view.channels.find((item) => item.id === id);
    return channel ? channel.name || '未命名渠道' : '已删除渠道';
  }

  function renderModels() {
    const host = $('#gwModels');
    const models = view.models || [];
    if (!models.length) {
      host.innerHTML = '<div class="gw-empty">尚未配置模型别名。至少添加一个渠道与一个模型别名后才能启用网关。</div>';
      return;
    }
    host.innerHTML = models.map((model, index) => {
      const bindings = (model.bindings || []).map((binding) => {
        const upstream = binding.upstreamModel ? `<span class="gw-mono">${esc(binding.upstreamModel)}</span>` : '<span class="gw-auto">自动</span>';
        return `<span class="gw-binding">${esc(channelName(binding.channelId))} → ${upstream}</span>`;
      }).join('<span class="gw-arrow">›</span>') || '<span class="gw-muted">未绑定渠道</span>';
      return `<div class="gw-item">
        <div class="gw-item-main">
          <div class="gw-item-title"><span class="gw-mono gw-alias">${esc(model.alias || '（空别名）')}</span></div>
          <div class="gw-item-sub gw-bindings">${bindings}</div>
        </div>
        <div class="gw-item-actions">
          <button class="btn secondary small" type="button" data-gw-edit-model="${index}">编辑</button>
          <button class="icon-button" type="button" data-gw-delete-model="${index}" aria-label="删除模型别名 ${esc(model.alias)}">${icon('trash', 'icon-14')}</button>
        </div>
      </div>`;
    }).join('');
  }

  function renderChannels() {
    const host = $('#gwChannels');
    const channels = view.channels || [];
    if (!channels.length) {
      host.innerHTML = '<div class="gw-empty">尚未配置渠道。添加上游端点（如 DeepSeek、通义千问或本机 Ollama）并填写模型后即可路由。</div>';
      return;
    }
    host.innerHTML = channels.map((channel, index) => {
      const secret = (view.channelSecrets || {})[channel.id] || { hasKey: false, keyHint: '', hasProxyPassword: false };
      const models = (channel.models || []).map((model) => `<span class="gw-chip">${esc(model)}</span>`).join('') || '<span class="gw-muted">未配置模型</span>';
      const proxy = channel.proxy && channel.proxy.mode !== 'direct'
        ? `${PROXY_LABEL[channel.proxy.mode] || channel.proxy.mode} ${esc(channel.proxy.host || '')}:${channel.proxy.port || ''}`
        : '直连';
      const keyText = secret.hasKey ? `已保存密钥 ${esc(secret.keyHint)}` : '未设置密钥';
      const test = testResults.get(channel.id);
      const testLine = test ? `<div class="gw-item-sub gw-test ${test.ok ? 'ok' : 'error'}" data-gw-test-result="${index}" role="status">${esc(test.text)}</div>` : `<div class="gw-item-sub gw-test" data-gw-test-result="${index}" role="status"></div>`;
      return `<div class="gw-item ${channel.enabled ? '' : 'disabled'}">
        <div class="gw-item-main">
          <div class="gw-item-title">
            <strong>${esc(channel.name || '未命名渠道')}</strong>
            <span class="gw-tag small">${esc(PROTOCOL_LABEL[channel.protocolMode] || channel.protocolMode)}</span>
            <span class="gw-tag small">${esc(AUTH_LABEL[channel.authHeader] || channel.authHeader)}</span>
            <span class="gw-tag small">${proxy}</span>
            ${channel.enabled ? '' : '<span class="gw-tag small muted">已禁用</span>'}
          </div>
          <div class="gw-item-sub gw-mono">${esc(channel.baseUrl || '（未填写 Base URL）')}</div>
          <div class="gw-item-sub gw-channel-models">${models}<span class="gw-sep">·</span><span class="${secret.hasKey ? 'gw-ok' : 'gw-muted'}">${keyText}</span></div>
          ${testLine}
        </div>
        <div class="gw-item-actions">
          <button class="switch${channel.enabled ? ' on' : ''}" type="button" role="switch" aria-checked="${channel.enabled ? 'true' : 'false'}" data-gw-toggle-channel="${index}" aria-label="${channel.enabled ? '停用' : '启用'}渠道 ${esc(channel.name)}"><span></span></button>
          <button class="btn secondary small" type="button" data-gw-test-channel="${index}">测试连接</button>
          <button class="btn secondary small" type="button" data-gw-edit-channel="${index}">编辑</button>
          <button class="icon-button" type="button" data-gw-delete-channel="${index}" aria-label="删除渠道 ${esc(channel.name)}">${icon('trash', 'icon-14')}</button>
        </div>
      </div>`;
    }).join('');
  }

  // ---------- 统计 ----------

  function niceCeil(value) {
    if (!(value > 0)) return 1;
    const exponent = Math.floor(Math.log10(value));
    const base = Math.pow(10, exponent);
    const normalized = value / base;
    const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
    return step * base;
  }

  function renderStats() {
    const summary = (stats && stats.summary) || {};
    const total = summary.requestCount || 0;
    const success = summary.successCount || 0;
    const failed = summary.failureCount || 0;
    const rate = total ? Math.round((success / total) * 100) : null;
    const cards = [
      { label: '请求数', value: fmtInt(total), sub: `${fmtInt(success)} 成功 · ${fmtInt(failed)} 失败` },
      { label: '成功率', value: rate == null ? '—' : `${rate}%`, sub: '本地拒绝不计入' },
      { label: 'Token 总量', value: fmtInt(summary.totalTokens), sub: `输入 ${fmtInt(summary.inputTokens)} · 输出 ${fmtInt(summary.outputTokens)}` },
      { label: '平均输出速度', value: fmtTps(summary.averageTps), sub: '仅统计成功流式请求' }
    ];
    $('#gwSummary').innerHTML = cards.map((card) => `<div class="gw-summary-card"><span>${card.label}</span><strong>${esc(card.value)}</strong><small>${esc(card.sub)}</small></div>`).join('');

    const data = stats && stats.series;
    const series = (data && data.series) || [];
    const points = (data && data.points) || [];
    const buckets = (data && data.buckets) || [];
    const svg = $('#gwChart');
    const empty = $('#gwChartEmpty');
    if (!series.length || !points.length || !buckets.length) {
      svg.innerHTML = '';
      empty.classList.remove('hidden');
      empty.textContent = statsMetric === 'speed' ? '当前窗口内还没有带速度统计的成功流式请求' : '当前窗口内还没有请求记录';
    } else {
      empty.classList.add('hidden');
      const W = 600, H = 180, L = 46, R = 12, T = 12, B = 24;
      const maxValue = Math.max(...points.map((point) => point.value), 0) || 1;
      const niceMax = niceCeil(maxValue);
      const x = (index) => (buckets.length > 1 ? L + (index * (W - L - R)) / (buckets.length - 1) : (L + W - R) / 2);
      const y = (value) => T + (H - T - B) * (1 - value / niceMax);
      let out = '';
      for (let g = 0; g <= 2; g += 1) {
        const value = (niceMax * g) / 2;
        const gy = y(value).toFixed(1);
        out += `<line x1="${L}" y1="${gy}" x2="${W - R}" y2="${gy}" class="gw-grid"/>`;
        out += `<text x="${L - 6}" y="${Number(gy) + 3}" text-anchor="end" class="gw-axis">${esc(compactNumber(value))}</text>`;
      }
      const labelIndexes = [...new Set([0, Math.floor((buckets.length - 1) / 2), buckets.length - 1])];
      labelIndexes.forEach((index, order) => {
        const anchor = order === 0 ? 'start' : order === labelIndexes.length - 1 ? 'end' : 'middle';
        out += `<text x="${x(index).toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" class="gw-axis">${esc(fmtAxisTime(buckets[index], statsRange))}</text>`;
      });
      series.forEach((item, index) => {
        const color = CHART_COLORS[index % CHART_COLORS.length];
        const values = new Map(points.filter((point) => point.seriesKey === item.key).map((point) => [point.bucketStart, point.value]));
        let path = '';
        let open = false;
        buckets.forEach((bucket, bucketIndex) => {
          const value = values.get(bucket);
          if (value == null) { open = false; return; }
          path += `${open ? 'L' : 'M'}${x(bucketIndex).toFixed(1)} ${y(value).toFixed(1)} `;
          open = true;
        });
        if (path) out += `<path d="${path.trim()}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
      });
      svg.innerHTML = out;
    }
    $('#gwLegend').innerHTML = series.map((item, index) => `<span class="gw-legend-item"><i style="background:${CHART_COLORS[index % CHART_COLORS.length]}"></i>${esc(item.channelName)} · <span class="gw-mono">${esc(item.model)}</span><em>${fmtInt(item.requestCount)} 次</em></span>`).join('');

    const channels = (stats && stats.channels) || [];
    $('#gwRank').innerHTML = channels.length
      ? `<div class="gw-rank-title">渠道排行（${esc(RANGE_LABEL[stats.range] || '')}）</div>` + channels.map((item, index) => {
        const itemRate = item.requestCount ? Math.round((item.successCount / item.requestCount) * 100) : 0;
        return `<div class="gw-rank-row"><span class="gw-rank-no">${index + 1}</span><span class="gw-rank-name">${esc(item.channelName)} · <span class="gw-mono">${esc(item.model)}</span></span><span class="gw-rank-stats">${fmtInt(item.requestCount)} 次 · 成功率 ${itemRate}% · ${fmtInt(item.totalTokens)} token · ${fmtTps(item.averageTps)}</span></div>`;
      }).join('')
      : '';
  }

  async function loadStats() {
    stats = await call('gatewayStats', { range: statsRange, metric: statsMetric });
    renderStats();
  }

  // ---------- 历史 ----------

  function renderFacets() {
    const fill = (select, values, allLabel) => {
      const current = select.value;
      select.innerHTML = `<option value="">${allLabel}</option>` + values.map((value) => `<option value="${esc(value)}">${esc(value)}</option>`).join('');
      select.value = values.includes(current) ? current : '';
    };
    fill($('#gwFilterModel'), facets.models || [], '全部模型');
    fill($('#gwFilterChannel'), facets.channels || [], '全部渠道');
    $('#gwFilterStatus').value = history.filter.status;
  }

  function detailRow(label, value) {
    return `<div class="gw-detail-row"><span>${esc(label)}</span><b>${value}</b></div>`;
  }

  function renderHistory() {
    const host = $('#gwHistoryList');
    if (!history.items.length) {
      host.innerHTML = '<div class="gw-empty">暂无请求记录。启用网关并通过本地端点发起请求后，这里会显示耗时、Token 用量与重试原因。</div>';
    } else {
      host.innerHTML = history.items.map((item) => {
        const status = REQUEST_STATUS[item.status] ? item.status : 'failed';
        const model = item.upstreamModel && item.upstreamModel !== item.requestedModel
          ? `${esc(item.requestedModel)} <span class="gw-arrow">→</span> <span class="gw-mono">${esc(item.upstreamModel)}</span>`
          : `<span class="gw-mono">${esc(item.requestedModel)}</span>`;
        const tokens = item.totalTokens != null ? `${fmtInt(item.totalTokens)} tok` : '—';
        const tps = item.outputTps != null ? fmtTps(item.outputTps) : '—';
        const tokenSource = item.tokenSource === 'usage' ? '上游 usage' : item.tokenSource === 'estimated' ? '估算' : '—';
        const speedSource = item.speedSource === 'usage' ? '上游 usage' : item.speedSource === 'estimated' ? '估算' : '—';
        const details = [
          detailRow('状态码', item.httpStatus != null ? String(item.httpStatus) : '—'),
          detailRow('总耗时', fmtMs(item.durationMs)),
          detailRow('首字 TTFT', fmtMs(item.ttftMs)),
          detailRow('生成耗时', fmtMs(item.generationMs)),
          detailRow('Token', `输入 ${item.inputTokens != null ? fmtInt(item.inputTokens) : '—'} · 输出 ${item.outputTokens != null ? fmtInt(item.outputTokens) : '—'} · 共 ${item.totalTokens != null ? fmtInt(item.totalTokens) : '—'}（${tokenSource}）`),
          detailRow('速度口径', `${tps}（${speedSource}）`),
          detailRow('端点', `<span class="gw-mono">${esc(item.endpoint)}</span> · ${item.isStream ? '流式' : '非流式'} · ${esc(item.protocol)}`),
          detailRow('请求 ID', `<span class="gw-mono">${esc(item.requestId)}</span>`)
        ];
        if (item.retryReason) details.push(detailRow('重试原因', esc(item.retryReason)));
        if (item.errorMessage) details.push(detailRow('错误信息', esc(item.errorMessage)));
        if (item.channelId) details.push(detailRow('渠道 ID', `<span class="gw-mono">${esc(item.channelId)}</span>`));
        return `<details class="gw-record gw-record-${status}">
          <summary>
            <span class="gw-badge gw-badge-${status}">${REQUEST_STATUS[status]}</span>
            <span class="gw-record-model">${model}</span>
            <span class="gw-record-channel">${esc(item.channelName || '—')}</span>
            <span class="gw-record-tag">${item.isStream ? '流式' : '非流式'}</span>
            <span class="gw-record-num">${tokens}</span>
            <span class="gw-record-num">${tps}</span>
            <span class="gw-record-time">${esc(fmtTime(item.createdAt))}</span>
          </summary>
          <div class="gw-record-detail">
            <div class="gw-detail-grid">${details.join('')}</div>
            <div class="gw-record-actions"><button class="btn danger small" type="button" data-gw-delete-record="${item.id}">删除这条记录</button></div>
          </div>
        </details>`;
      }).join('');
    }
    $('#gwHistoryCount').textContent = `共 ${fmtInt(history.total)} 条记录 · 当前显示 ${fmtInt(history.items.length)} 条`;
    $('#gwHistoryMore').classList.toggle('hidden', !history.hasMore);
  }

  function historyQuery(append) {
    const query = { limit: 50 };
    if (history.filter.model) query.model = history.filter.model;
    if (history.filter.channel) query.channel = history.filter.channel;
    if (history.filter.status) query.status = history.filter.status;
    if (append && history.items.length) {
      const last = history.items[history.items.length - 1];
      query.beforeCreatedAt = last.createdAt;
      query.beforeId = last.id;
    }
    return query;
  }

  async function loadHistory(append = false) {
    if (history.loading) return;
    history.loading = true;
    try {
      const [result, facetResult] = await Promise.all([
        call('gatewayHistoryList', { query: historyQuery(append) }),
        append ? Promise.resolve(null) : call('gatewayHistoryFacets')
      ]);
      history.items = append ? history.items.concat(result.items) : result.items;
      history.hasMore = Boolean(result.hasMore);
      history.total = result.total || 0;
      if (facetResult) facets = facetResult;
      renderFacets();
      renderHistory();
    } catch (error) {
      showToast(error.message);
    } finally {
      history.loading = false;
    }
  }

  // ---------- 总渲染 ----------

  function render() {
    if (!view) return;
    renderStatus();
    renderService();
    renderModels();
    renderChannels();
    renderStats();
    renderHistory();
  }

  async function loadAll() {
    if (loading) return;
    loading = true;
    try {
      const [configView, statsView, facetView, historyPage] = await Promise.all([
        call('gatewayConfigGet'),
        call('gatewayStats', { range: statsRange, metric: statsMetric }),
        call('gatewayHistoryFacets').catch(() => ({ models: [], channels: [] })),
        call('gatewayHistoryList', { query: historyQuery(false) })
      ]);
      view = configView;
      stats = statsView;
      facets = facetView;
      history.items = historyPage.items;
      history.hasMore = Boolean(historyPage.hasMore);
      history.total = historyPage.total || 0;
      loaded = true;
      render();
    } catch (error) {
      showToast(error.message);
    } finally {
      loading = false;
    }
  }

  // ---------- 渠道编辑弹窗 ----------

  const newChannelId = () => `ch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const parseModels = (text) => [...new Set(String(text || '').split(/[\n,，、]+/).map((item) => item.trim()).filter(Boolean))];

  function channelSecret(channelId) {
    return (view && view.channelSecrets && view.channelSecrets[channelId]) || { hasKey: false, keyHint: '', hasProxyPassword: false };
  }

  function openChannelModal(index) {
    const existing = index == null ? null : view.channels[index];
    const draft = existing ? clone(existing) : { id: newChannelId(), name: '', baseUrl: '', models: [], authHeader: 'bearer', enabled: true, protocolMode: 'auto', proxy: { mode: 'direct', host: '', port: 0, username: '' } };
    modal = { kind: 'channel', index, draft, apiKey: '', proxyPassword: '', keyCleared: false };
    renderModal();
    showModal();
  }

  function channelModalHtml() {
    const draft = modal.draft;
    const secret = channelSecret(draft.id);
    const hasKey = secret.hasKey && !modal.keyCleared;
    const keyHint = hasKey ? `（已保存 ${esc(secret.keyHint)}，留空保持不变）` : '';
    const hasProxyPass = secret.hasProxyPassword;
    const proxyMode = draft.proxy && draft.proxy.mode ? draft.proxy.mode : 'direct';
    return `
      <label class="gw-field"><span>渠道名称</span><input class="gw-modal-input" id="gwChName" maxlength="60" spellcheck="false" autocomplete="off" placeholder="例如 DeepSeek" value="${esc(draft.name || '')}"></label>
      <label class="gw-field"><span>Base URL</span><input class="gw-modal-input gw-mono" id="gwChBaseUrl" spellcheck="false" autocomplete="off" placeholder="https://api.deepseek.com/v1" value="${esc(draft.baseUrl || '')}"></label>
      <label class="gw-field"><span>上游模型（逗号或换行分隔，首项为主模型）</span><textarea class="gw-modal-input gw-mono" id="gwChModels" rows="2" spellcheck="false" placeholder="deepseek-chat, deepseek-reasoner">${esc((draft.models || []).join(', '))}</textarea></label>
      <div class="gw-field-row">
        <label class="gw-field"><span>鉴权方式</span><select class="gw-modal-input" id="gwChAuth">
          ${['bearer', 'api-key', 'x-api-key'].map((value) => `<option value="${value}" ${draft.authHeader === value ? 'selected' : ''}>${AUTH_LABEL[value]}</option>`).join('')}
        </select></label>
        <label class="gw-field"><span>上游协议</span><select class="gw-modal-input" id="gwChProtocol">
          ${['auto', 'chat', 'responses'].map((value) => `<option value="${value}" ${draft.protocolMode === value ? 'selected' : ''}>${PROTOCOL_LABEL[value]}</option>`).join('')}
        </select></label>
      </div>
      <label class="gw-field"><span>API Key ${keyHint}</span>
        <div class="gw-modal-inline">
          <input class="gw-modal-input" type="password" id="gwChKey" spellcheck="false" autocomplete="new-password" placeholder="${hasKey ? '留空保持不变，填写则覆盖' : '粘贴上游 API Key（本地无鉴权服务可留空）'}">
          <button class="btn secondary small" type="button" id="gwChKeyClear" ${hasKey ? '' : 'disabled'}>清除已保存密钥</button>
        </div>
      </label>
      <div class="gw-field-row">
        <label class="gw-field"><span>出站代理</span><select class="gw-modal-input" id="gwChProxyMode">
          ${['direct', 'http', 'socks5'].map((value) => `<option value="${value}" ${proxyMode === value ? 'selected' : ''}>${PROXY_LABEL[value]}</option>`).join('')}
        </select></label>
        <label class="gw-field" data-gw-proxy><span>代理主机</span><input class="gw-modal-input" id="gwChProxyHost" spellcheck="false" autocomplete="off" placeholder="127.0.0.1" value="${esc((draft.proxy && draft.proxy.host) || '')}"></label>
        <label class="gw-field gw-field-narrow" data-gw-proxy><span>端口</span><input class="gw-modal-input" type="number" id="gwChProxyPort" min="1" max="65535" placeholder="7890" value="${draft.proxy && draft.proxy.port ? draft.proxy.port : ''}"></label>
      </div>
      <div class="gw-field-row" data-gw-proxy>
        <label class="gw-field"><span>代理用户名（可选）</span><input class="gw-modal-input" id="gwChProxyUser" spellcheck="false" autocomplete="off" value="${esc((draft.proxy && draft.proxy.username) || '')}"></label>
        <label class="gw-field"><span>代理密码 ${hasProxyPass ? '（已保存，留空保持不变）' : '（可选）'}</span><input class="gw-modal-input" type="password" id="gwChProxyPass" spellcheck="false" autocomplete="new-password" placeholder="${hasProxyPass ? '留空保持不变' : '未设置'}"></label>
      </div>
      <label class="gw-check"><input type="checkbox" id="gwChEnabled" ${draft.enabled ? 'checked' : ''}> 启用该渠道（禁用后不参与路由与故障切换）</label>
      <div class="gw-modal-test"><button class="btn secondary small" type="button" id="gwChTest">测试连接</button><span class="gw-muted">通过 GET &lt;Base URL&gt;/models 检查端点可达与延迟，不计入统计</span></div>`;
  }

  function bindChannelModal() {
    const syncProxy = () => {
      const mode = $('#gwChProxyMode').value;
      $$('[data-gw-proxy]', $('#gwModalBody')).forEach((row) => row.classList.toggle('hidden', mode === 'direct'));
    };
    $('#gwChProxyMode').onchange = syncProxy;
    syncProxy();
    $('#gwChTest').onclick = testChannelModal;
    $('#gwChKeyClear').onclick = async () => {
      if (!modal || modal.kind !== 'channel') return;
      try {
        view = await call('gatewaySecretClear', { kind: 'apiKey', channelId: modal.draft.id });
        modal.keyCleared = true;
        $('#gwChKeyClear').disabled = true;
        setModalStatus('已清除已保存的 API Key，保存渠道后生效', 'ok');
        render();
      } catch (error) { setModalStatus(error.message, 'error'); }
    };
  }

  function readChannelDraft() {
    const draft = modal.draft;
    draft.name = $('#gwChName').value.trim();
    draft.baseUrl = $('#gwChBaseUrl').value.trim();
    draft.models = parseModels($('#gwChModels').value);
    draft.authHeader = $('#gwChAuth').value;
    draft.protocolMode = $('#gwChProtocol').value;
    draft.enabled = $('#gwChEnabled').checked;
    draft.proxy = {
      mode: $('#gwChProxyMode').value,
      host: $('#gwChProxyHost').value.trim(),
      port: Number($('#gwChProxyPort').value) || 0,
      username: $('#gwChProxyUser').value.trim()
    };
    modal.apiKey = $('#gwChKey').value.trim();
    modal.proxyPassword = $('#gwChProxyPass').value.trim();
    return draft;
  }

  function validateChannelDraft(draft) {
    if (!draft.name) return '请填写渠道名称';
    if (!/^https?:\/\/[^\s/?#]+/i.test(draft.baseUrl) || /[?#\s]/.test(draft.baseUrl)) return 'Base URL 必须是 http/https 地址，且不能包含查询参数或片段';
    if (!draft.models.length) return '至少填写一个上游模型';
    if (draft.proxy.mode !== 'direct' && (!draft.proxy.host || !(draft.proxy.port >= 1 && draft.proxy.port <= 65535))) return '请填写有效的代理主机与端口（1–65535）';
    return '';
  }

  async function testChannelModal() {
    if (!modal || modal.kind !== 'channel') return;
    const draft = readChannelDraft();
    const problem = validateChannelDraft(draft);
    if (problem) return setModalStatus(problem, 'error');
    const button = $('#gwChTest');
    button.disabled = true;
    setModalStatus('正在测试连接…', 'busy');
    try {
      const result = await call('gatewayChannelTest', { channel: draft, apiKey: modal.apiKey || '' });
      const names = (result.models || []).slice(0, 8).join(', ');
      const more = (result.models || []).length > 8 ? ` 等共 ${result.models.length} 个模型` : '';
      setModalStatus(`连接成功 · ${result.latencyMs} ms${names ? ` · 模型：${names}${more}` : ' · 未返回模型列表'}`, 'ok');
    } catch (error) {
      setModalStatus(`连接失败：${error.message}`, 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function saveChannelModal() {
    if (!modal || modal.kind !== 'channel') return;
    const draft = readChannelDraft();
    const problem = validateChannelDraft(draft);
    if (problem) return setModalStatus(problem, 'error');
    const config = currentConfig();
    const channels = config.channels.slice();
    if (modal.index == null) channels.push(draft);
    else channels[modal.index] = draft;
    try {
      const result = await saveConfig({ ...config, channels });
      if (!result.saved) return setModalStatus(issueText(result), 'error');
      if (modal.apiKey) view = await call('gatewaySecretSet', { kind: 'apiKey', channelId: draft.id, secret: modal.apiKey });
      if (modal.proxyPassword) view = await call('gatewaySecretSet', { kind: 'proxyPassword', channelId: draft.id, secret: modal.proxyPassword });
      closeModal();
      render();
      scheduleStatusRefresh();
      showToast('已保存渠道');
    } catch (error) {
      setModalStatus(error.message, 'error');
    }
  }

  // ---------- 模型别名编辑弹窗 ----------

  function openModelModal(index) {
    const existing = index == null ? null : view.models[index];
    const draft = existing ? clone(existing) : { alias: '', bindings: [] };
    if (!draft.bindings) draft.bindings = [];
    modal = { kind: 'model', index, draft };
    renderModal();
    showModal();
  }

  function modelModalHtml() {
    return `
      <label class="gw-field"><span>模型别名（客户端请求里的 model 字段）</span><input class="gw-modal-input gw-mono" id="gwMdAlias" maxlength="120" spellcheck="false" autocomplete="off" placeholder="例如 gpt-4o-mini、deepseek-chat" value="${esc(modal.draft.alias || '')}"></label>
      <div class="gw-field"><span>渠道绑定（按顺序尝试，失败时自动切换到下一个）</span>
        <div id="gwMdBindings" class="gw-bindings-editor"></div>
        <button class="btn secondary small" type="button" id="gwMdAddBinding">＋ 添加渠道绑定</button>
      </div>`;
  }

  function renderBindingRows() {
    const host = $('#gwMdBindings');
    if (!host || !modal || modal.kind !== 'model') return;
    const channels = view.channels || [];
    if (!modal.draft.bindings.length) {
      host.innerHTML = '<div class="gw-empty small">还没有绑定渠道，请先在上方列表中添加渠道。</div>';
      return;
    }
    host.innerHTML = modal.draft.bindings.map((binding, index) => {
      const options = ['<option value="">选择渠道…</option>'].concat(channels.map((channel) => {
        const selected = binding.channelId === channel.id ? 'selected' : '';
        const label = `${channel.name || '未命名渠道'}${channel.enabled ? '' : '（已禁用）'}`;
        return `<option value="${esc(channel.id)}" ${selected}>${esc(label)}</option>`;
      })).join('');
      const missing = binding.channelId && !channels.some((channel) => channel.id === binding.channelId) ? '<option value="" selected>渠道已删除</option>' : '';
      return `<div class="gw-binding-row" data-binding-row="${index}">
        <span class="gw-binding-order">${index + 1}</span>
        <select class="gw-modal-input" data-gw-binding-channel="${index}" aria-label="绑定渠道 ${index + 1}">${options}${missing}</select>
        <input class="gw-modal-input gw-mono" data-gw-binding-model="${index}" spellcheck="false" autocomplete="off" placeholder="自动：同名模型或渠道主模型" value="${esc(binding.upstreamModel || '')}" aria-label="上游模型 ${index + 1}">
        <button class="icon-button" type="button" data-gw-binding-up="${index}" aria-label="上移" ${index === 0 ? 'disabled' : ''}>↑</button>
        <button class="icon-button" type="button" data-gw-binding-down="${index}" aria-label="下移" ${index === modal.draft.bindings.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="icon-button" type="button" data-gw-binding-remove="${index}" aria-label="移除绑定">${icon('x', 'icon-14')}</button>
      </div>`;
    }).join('');
  }

  function bindModelModal() {
    renderBindingRows();
    const host = $('#gwMdBindings');
    host.addEventListener('input', (event) => {
      const modelInput = event.target.closest('[data-gw-binding-model]');
      if (modelInput) modal.draft.bindings[Number(modelInput.dataset.gwBindingModel)].upstreamModel = modelInput.value.trim();
    });
    host.addEventListener('change', (event) => {
      const select = event.target.closest('[data-gw-binding-channel]');
      if (select) modal.draft.bindings[Number(select.dataset.gwBindingChannel)].channelId = select.value;
    });
    host.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      const bindings = modal.draft.bindings;
      if (button.dataset.gwBindingRemove != null) {
        bindings.splice(Number(button.dataset.gwBindingRemove), 1);
      } else if (button.dataset.gwBindingUp != null) {
        const index = Number(button.dataset.gwBindingUp);
        if (index > 0) [bindings[index - 1], bindings[index]] = [bindings[index], bindings[index - 1]];
      } else if (button.dataset.gwBindingDown != null) {
        const index = Number(button.dataset.gwBindingDown);
        if (index < bindings.length - 1) [bindings[index + 1], bindings[index]] = [bindings[index], bindings[index + 1]];
      } else return;
      renderBindingRows();
    });
    $('#gwMdAddBinding').onclick = () => {
      const used = new Set(modal.draft.bindings.map((binding) => binding.channelId));
      const next = (view.channels || []).find((channel) => !used.has(channel.id));
      modal.draft.bindings.push({ channelId: next ? next.id : '', upstreamModel: null });
      renderBindingRows();
    };
  }

  function readModelDraft() {
    modal.draft.alias = $('#gwMdAlias').value.trim();
    modal.draft.bindings = modal.draft.bindings.map((binding) => ({
      channelId: binding.channelId || '',
      upstreamModel: binding.upstreamModel && binding.upstreamModel.trim() ? binding.upstreamModel.trim() : null
    }));
    return modal.draft;
  }

  async function saveModelModal() {
    if (!modal || modal.kind !== 'model') return;
    const draft = readModelDraft();
    if (!draft.alias) return setModalStatus('请填写模型别名', 'error');
    if (!draft.bindings.some((binding) => binding.channelId)) return setModalStatus('请至少绑定一个渠道', 'error');
    const config = currentConfig();
    const models = config.models.slice();
    if (modal.index == null) models.push(draft);
    else models[modal.index] = draft;
    try {
      const result = await saveConfig({ ...config, models });
      if (!result.saved) return setModalStatus(issueText(result), 'error');
      closeModal();
      render();
      scheduleStatusRefresh();
      showToast('已保存模型别名');
    } catch (error) {
      setModalStatus(error.message, 'error');
    }
  }

  // ---------- 弹窗通用 ----------

  function renderModal() {
    if (!modal) return;
    $('#gwModalTitle').textContent = modal.kind === 'channel' ? (modal.index == null ? '新增渠道' : '编辑渠道') : (modal.index == null ? '新增模型别名' : '编辑模型别名');
    $('#gwModalBody').innerHTML = modal.kind === 'channel' ? channelModalHtml() : modelModalHtml();
    setModalStatus('', '');
    if (modal.kind === 'channel') bindChannelModal();
    else bindModelModal();
  }

  function showModal() {
    const layer = $('#gwModal');
    layer.classList.remove('hidden');
    layer.setAttribute('aria-hidden', 'false');
    setTimeout(() => { const first = $('#gwModalBody input, #gwModalBody select, #gwModalBody textarea'); if (first) first.focus(); }, 30);
  }

  function closeModal() {
    const layer = $('#gwModal');
    layer.classList.add('hidden');
    layer.setAttribute('aria-hidden', 'true');
    modal = null;
  }

  function setModalStatus(text, state) {
    const node = $('#gwModalStatus');
    node.textContent = text || '';
    node.dataset.state = state || '';
    node.classList.toggle('error', state === 'error');
    node.classList.toggle('ok', state === 'ok');
  }

  // ---------- 事件绑定 ----------

  function bindEvents() {
    $('#gwEnabled').onclick = async () => {
      const next = !(view && view.enabled);
      try {
        view = await call('gatewayEnabledSet', { enabled: next });
        render();
        scheduleStatusRefresh();
        showToast(next ? '已启用 AI 网关' : '已停用 AI 网关');
      } catch (error) { showToast(error.message); }
    };

    $('#gwPortApply').onclick = async () => {
      const port = Number($('#gwPort').value);
      $('#gwPortError').textContent = '';
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        $('#gwPortError').textContent = '端口需在 1–65535 之间';
        return;
      }
      try {
        const result = await saveConfig(currentConfig({ port }));
        if (!result.saved) { $('#gwPortError').textContent = issueText(result); return; }
        showToast(`已应用端口 ${port}`);
      } catch (error) { $('#gwPortError').textContent = error.message; }
    };
    $('#gwPort').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); $('#gwPortApply').click(); } });

    $('#gwKeySave').onclick = async () => {
      const input = $('#gwServerKey');
      const secret = input.value.trim();
      if (!secret) { $('#gwKeyStatus').textContent = '请先填写访问密钥'; $('#gwKeyStatus').classList.add('error'); input.focus(); return; }
      try {
        view = await call('gatewaySecretSet', { kind: 'server', secret });
        input.value = '';
        render();
        scheduleStatusRefresh();
        showToast('已保存访问密钥');
      } catch (error) { $('#gwKeyStatus').textContent = error.message; $('#gwKeyStatus').classList.add('error'); }
    };
    $('#gwServerKey').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); $('#gwKeySave').click(); } });
    $('#gwKeyRandom').onclick = () => {
      const bytes = new Uint8Array(24);
      (window.crypto || window.msCrypto).getRandomValues(bytes);
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
      const secret = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
      const input = $('#gwServerKey');
      input.value = secret;
      input.focus();
      $('#gwKeyStatus').textContent = '已生成随机密钥，点击「保存密钥」后生效';
      $('#gwKeyStatus').classList.remove('error', 'ok');
    };
    $('#gwKeyClear').onclick = async () => {
      try {
        view = await call('gatewaySecretClear', { kind: 'server' });
        render();
        scheduleStatusRefresh();
        showToast('已清除访问密钥');
      } catch (error) { showToast(error.message); }
    };
    $('#gwCopyEndpoint').onclick = async () => {
      const text = (view && view.endpoint) || $('#gwEndpoint').textContent;
      try {
        await navigator.clipboard.writeText(text);
        showToast('已复制本地端点');
      } catch { showToast('复制失败，请手动选中复制'); }
    };
    $('#gwViewHistory').onclick = () => {
      $('#gwHistory').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    $('#gwAddChannel').onclick = () => openChannelModal(null);
    $('#gwAddModel').onclick = () => openModelModal(null);

    // 列表与历史使用事件委托，重新渲染后无需重复绑定
    page.addEventListener('click', (event) => {
      const target = event.target.closest('[data-gw-edit-channel],[data-gw-delete-channel],[data-gw-toggle-channel],[data-gw-test-channel],[data-gw-edit-model],[data-gw-delete-model],[data-gw-delete-record]');
      if (!target) return;
      const data = target.dataset;
      if (data.gwEditChannel != null) return openChannelModal(Number(data.gwEditChannel));
      if (data.gwEditModel != null) return openModelModal(Number(data.gwEditModel));
      if (data.gwToggleChannel != null) return toggleChannel(Number(data.gwToggleChannel));
      if (data.gwTestChannel != null) return testChannel(Number(data.gwTestChannel));
      if (data.gwDeleteChannel != null) return deleteChannel(Number(data.gwDeleteChannel));
      if (data.gwDeleteModel != null) return deleteModel(Number(data.gwDeleteModel));
      if (data.gwDeleteRecord != null) return deleteRecord(Number(data.gwDeleteRecord));
    });

    $('#gwRangeTabs').addEventListener('click', async (event) => {
      const button = event.target.closest('[data-range]');
      if (!button || button.dataset.range === statsRange) return;
      statsRange = button.dataset.range;
      $$('#gwRangeTabs [data-range]').forEach((item) => {
        const on = item === button;
        item.classList.toggle('active', on);
        item.setAttribute('aria-selected', String(on));
      });
      try { await loadStats(); } catch (error) { showToast(error.message); }
    });
    $('#gwMetric').onchange = async (event) => {
      statsMetric = event.target.value;
      try { await loadStats(); } catch (error) { showToast(error.message); }
    };

    const reloadHistory = async () => {
      history.items = [];
      history.filter = { model: $('#gwFilterModel').value, channel: $('#gwFilterChannel').value, status: $('#gwFilterStatus').value };
      await loadHistory(false);
      try { await loadStats(); } catch { /* 统计刷新失败不打断历史筛选 */ }
    };
    $('#gwFilterModel').onchange = reloadHistory;
    $('#gwFilterChannel').onchange = reloadHistory;
    $('#gwFilterStatus').onchange = reloadHistory;
    $('#gwHistoryRefresh').onclick = () => loadHistory(false);
    $('#gwHistoryMore').onclick = () => loadHistory(true);
    $('#gwHistoryClear').onclick = () => {
      if (!history.total) return showToast('请求历史已经是空的');
      openConfirm({
        title: '清空全部网关请求历史？',
        message: `将删除 ${fmtInt(history.total)} 条请求记录与统计数据，操作不可撤销；渠道与模型配置不受影响。`,
        confirmText: '清空历史',
        onConfirm: async () => {
          try {
            await call('gatewayHistoryClear');
            history.items = [];
            history.hasMore = false;
            history.total = 0;
            await loadHistory(false);
            await loadStats();
            showToast('已清空请求历史');
          } catch (error) { showToast(error.message); }
        }
      });
    };

    $('#gwModalCancel').onclick = closeModal;
    $('#gwModalBackdrop').onclick = closeModal;
    $('#gwModalSave').onclick = () => {
      if (!modal) return;
      if (modal.kind === 'channel') saveChannelModal();
      else saveModelModal();
    };
  }

  async function toggleChannel(index) {
    const config = currentConfig();
    const channel = config.channels[index];
    if (!channel) return;
    channel.enabled = !channel.enabled;
    try {
      const result = await saveConfig(config);
      if (!result.saved) return showToast(issueText(result));
      showToast(channel.enabled ? `已启用渠道 ${channel.name}` : `已停用渠道 ${channel.name}`);
    } catch (error) { showToast(error.message); }
  }

  async function testChannel(index) {
    const channel = view.channels[index];
    if (!channel) return;
    const node = $(`[data-gw-test-result="${index}"]`);
    if (node) { node.textContent = '正在测试连接…'; node.className = 'gw-item-sub gw-test'; }
    try {
      const result = await call('gatewayChannelTest', { channel, apiKey: '' });
      const names = (result.models || []).slice(0, 4).join(', ');
      const more = (result.models || []).length > 4 ? ` 等 ${result.models.length} 个模型` : '';
      const text = `连接成功 · ${result.latencyMs} ms${names ? ` · 模型：${names}${more}` : ' · 未返回模型列表'}`;
      testResults.set(channel.id, { ok: true, text });
      showToast(`渠道 ${channel.name} 连接成功（${result.latencyMs} ms）`);
    } catch (error) {
      testResults.set(channel.id, { ok: false, text: `连接失败：${error.message}` });
    }
    renderChannels();
  }

  function deleteChannel(index) {
    const channel = view.channels[index];
    if (!channel) return;
    const bound = (view.models || []).filter((model) => (model.bindings || []).some((binding) => binding.channelId === channel.id)).map((model) => model.alias);
    const extra = bound.length ? `模型别名 ${bound.join('、')} 中对它的绑定也会一并移除。` : '';
    openConfirm({
      title: `删除渠道「${channel.name || '未命名渠道'}」？`,
      message: `${extra}已保存的渠道密钥会被清除，操作不可撤销。`,
      confirmText: '删除渠道',
      onConfirm: async () => {
        const config = currentConfig();
        config.channels = config.channels.filter((item) => item.id !== channel.id);
        config.models = config.models.map((model) => ({ ...model, bindings: (model.bindings || []).filter((binding) => binding.channelId !== channel.id) }));
        try {
          const result = await saveConfig(config);
          if (!result.saved) return showToast(issueText(result));
          if (channelSecret(channel.id).hasKey) view = await call('gatewaySecretClear', { kind: 'apiKey', channelId: channel.id });
          if (channelSecret(channel.id).hasProxyPassword) view = await call('gatewaySecretClear', { kind: 'proxyPassword', channelId: channel.id });
          testResults.delete(channel.id);
          render();
          scheduleStatusRefresh();
          showToast('已删除渠道');
        } catch (error) { showToast(error.message); }
      }
    });
  }

  function deleteModel(index) {
    const model = view.models[index];
    if (!model) return;
    openConfirm({
      title: `删除模型别名「${model.alias}」？`,
      message: '删除后客户端再请求该别名会返回 404；已产生的请求历史保留。',
      confirmText: '删除别名',
      onConfirm: async () => {
        const config = currentConfig();
        config.models = config.models.filter((_, i) => i !== index);
        try {
          const result = await saveConfig(config);
          if (!result.saved) return showToast(issueText(result));
          scheduleStatusRefresh();
          showToast('已删除模型别名');
        } catch (error) { showToast(error.message); }
      }
    });
  }

  async function deleteRecord(id) {
    try {
      await call('gatewayHistoryDelete', { id });
      history.items = history.items.filter((item) => item.id !== id);
      history.total = Math.max(0, history.total - 1);
      renderHistory();
      await loadStats();
    } catch (error) { showToast(error.message); }
  }

  // ---------- 生命周期 ----------

  // 每 2 秒读取一次运行状态（读取本机状态文件），只在变化时刷新界面
  const statusSampler = window.toolbox.createSampler(() => call('gatewayStatus'), (status) => {
    if (!view || !status) return;
    if (JSON.stringify(status) !== JSON.stringify(view.status)) {
      view.status = status;
      renderStatus();
    }
  });

  function sync() {
    const on = active();
    if (on && !wasActive) {
      statusSampler.start();
      loadAll();
    } else if (!on && wasActive) {
      statusSampler.stop();
    }
    wasActive = on;
  }

  bindEvents();
  window.addEventListener('toolbox-change', sync);
  window.Gateway = {
    /** 弹窗打开时优先消费 Esc，避免直接返回工具箱。 */
    handleKey(event) {
      if (modal && event.code === 'Escape') {
        event.preventDefault();
        closeModal();
        return true;
      }
      return false;
    }
  };
  sync();
})();
