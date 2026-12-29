// 单次请求处理：鉴权与跨源防护 → 路由 → 上游透传 → 故障切换 → 指标与请求记录。
use crate::gateway::config::{ChannelRuntime, ProtocolMode, Snapshot};
use crate::gateway::db::{self, RequestRecord};
use crate::gateway::failover::{
    elapsed_ms, error_payload, Failure, FailureAction, FailureKind,
};
use crate::gateway::http::{HttpConnection, HttpRequest};
use crate::gateway::router::{
    self, CooldownStore, ResponseChannelMap, RouteOutcome, Statefulness,
};
use crate::gateway::sse::{estimate_input_tokens, StreamProtocol, Usage};
use crate::gateway::upstream::{self, AttemptResult, StreamMetrics};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

/// 并发代理请求上限：超出直接返回 503，不排队。
pub const MAX_ACTIVE_REQUESTS: usize = 64;
/// 全局暂存内存预算：提交前暂存 + 非流式暂存合计，超预算时新请求返回 503。
pub const MAX_STAGED_BYTES: usize = 256 * 1024 * 1024;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn new_request_id() -> String {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("gw-{:x}-{:x}", now_ms(), seq)
}

/// 每个请求开始时读取一份运行时上下文；配置热更新时替换快照，进行中的请求继续使用旧快照。
pub struct GatewayContext {
    pub snapshot: Snapshot,
    pub cooldown: Arc<CooldownStore>,
    pub response_map: Arc<ResponseChannelMap>,
    pub db_path: PathBuf,
    pub active_requests: Arc<AtomicUsize>,
    pub staged_bytes: Arc<AtomicUsize>,
}

impl GatewayContext {
    pub fn new(snapshot: Snapshot, db_path: PathBuf) -> Self {
        Self {
            snapshot,
            cooldown: Arc::new(CooldownStore::default()),
            response_map: Arc::new(ResponseChannelMap::default()),
            db_path,
            active_requests: Arc::new(AtomicUsize::new(0)),
            staged_bytes: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// 端口不变、配置变化时复用跨请求状态（冷却标记与 response_id 粘性映射）。
    pub fn derive(&self, snapshot: Snapshot) -> Self {
        Self {
            snapshot,
            cooldown: self.cooldown.clone(),
            response_map: self.response_map.clone(),
            db_path: self.db_path.clone(),
            active_requests: self.active_requests.clone(),
            staged_bytes: self.staged_bytes.clone(),
        }
    }

    pub fn disabled() -> Self {
        Self::new(Snapshot::default(), PathBuf::new())
    }
}

/// 并发请求计数守卫：离开作用域自动归还名额。
pub struct ActiveGuard {
    counter: Arc<AtomicUsize>,
}

impl ActiveGuard {
    pub fn acquire(counter: Arc<AtomicUsize>) -> Option<Self> {
        loop {
            let current = counter.load(Ordering::SeqCst);
            if current >= MAX_ACTIVE_REQUESTS {
                return None;
            }
            if counter
                .compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return Some(Self { counter });
            }
        }
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 暂存内存计量守卫：记录本请求占用的暂存字节，离开作用域自动归还。
pub struct StagingGuard {
    counter: Arc<AtomicUsize>,
    bytes: usize,
}

impl StagingGuard {
    pub fn new(counter: Arc<AtomicUsize>) -> Self {
        Self { counter, bytes: 0 }
    }

    pub fn add(&mut self, bytes: usize) {
        self.bytes += bytes;
        self.counter.fetch_add(bytes, Ordering::SeqCst);
    }

    pub fn release(&mut self) {
        if self.bytes > 0 {
            self.counter.fetch_sub(self.bytes, Ordering::SeqCst);
            self.bytes = 0;
        }
    }
}

impl Drop for StagingGuard {
    fn drop(&mut self) {
        self.release();
    }
}

// ---------- 入口 ----------

pub fn process(request: &HttpRequest, conn: &mut HttpConnection, ctx: &GatewayContext) {
    let received_at = Instant::now();
    let created_at = now_ms();
    let path = canonical_path(&request.path);

    if path == "/health" {
        handle_health(conn, &ctx.snapshot);
        return;
    }
    if !matches!(
        path.as_str(),
        "/v1/models" | "/v1/chat/completions" | "/v1/responses"
    ) {
        respond_error(conn, 404, "not_found", &format!("未知路径：{}", request.path));
        return;
    }
    if let Some((status, code, message)) = security_rejection(request) {
        respond_error(conn, status, code, message);
        return;
    }

    let Some(_active) = ActiveGuard::acquire(ctx.active_requests.clone()) else {
        respond_error(conn, 503, "server_busy", "并发请求超过 64，请稍后重试");
        return;
    };

    if !authorized(request, &ctx.snapshot.server_key) {
        respond_error(conn, 401, "invalid_api_key", "网关访问密钥无效");
        store(
            ctx,
            rejected_record(created_at, &path, "unknown", false, "-", "网关访问密钥无效", 401, received_at),
        );
        return;
    }
    if request.method == "OPTIONS" {
        respond_error(conn, 405, "method_not_allowed", "不支持 OPTIONS 预检请求");
        return;
    }
    if path == "/v1/models" {
        if request.method != "GET" {
            respond_error(conn, 405, "method_not_allowed", "仅支持 GET");
            return;
        }
        handle_models(conn, &ctx.snapshot);
        return;
    }
    if request.method != "POST" {
        respond_error(conn, 405, "method_not_allowed", "仅支持 POST");
        return;
    }
    let Some(protocol) = StreamProtocol::from_endpoint(&path) else {
        respond_error(conn, 404, "not_found", "未知路径");
        return;
    };
    if let Some(content_type) = request.header("content-type") {
        if !content_type.to_lowercase().contains("application/json") {
            respond_error(conn, 415, "unsupported_media_type", "Content-Type 必须为 application/json");
            return;
        }
    }
    if request.body.is_empty() {
        respond_error(conn, 400, "invalid_request_error", "请求体不能为空");
        return;
    }

    let parsed: Value = match serde_json::from_slice::<Value>(&request.body) {
        Ok(value) if value.is_object() => value,
        _ => {
            respond_error(conn, 400, "invalid_request_error", "请求体不是合法 JSON 对象");
            store(
                ctx,
                rejected_record(created_at, &path, protocol.as_str(), false, "-", "请求体不是合法 JSON 对象", 400, received_at),
            );
            return;
        }
    };
    let Some(requested_model) = parsed
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_string)
    else {
        respond_error(conn, 400, "invalid_request_error", "缺少 model 字段");
        store(
            ctx,
            rejected_record(created_at, &path, protocol.as_str(), false, "-", "缺少 model 字段", 400, received_at),
        );
        return;
    };
    let is_stream = parsed.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let previous_response_id = parsed
        .get("previous_response_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let store_flag = parsed.get("store").and_then(Value::as_bool);
    let estimated_input = estimate_input_tokens(&request.body);

    if ctx.staged_bytes.load(Ordering::SeqCst) > MAX_STAGED_BYTES {
        respond_error(conn, 503, "overloaded", "网关暂存内存超过上限，请稍后重试");
        store(
            ctx,
            RequestRecord {
                created_at,
                request_id: new_request_id(),
                endpoint: path,
                protocol: protocol.as_str().into(),
                is_stream,
                requested_model,
                status: "rejected".into(),
                error_message: Some("网关暂存内存超过上限".into()),
                http_status: Some(503),
                duration_ms: elapsed_ms(received_at, Instant::now()),
                ..RequestRecord::default()
            },
        );
        return;
    }

    let outcome = router::route(
        &requested_model,
        previous_response_id.as_deref(),
        &ctx.snapshot,
        &ctx.cooldown,
        &ctx.response_map,
        Instant::now(),
    );

    let record = match outcome {
        RouteOutcome::ModelNotFound { available } => {
            let hint = if available.is_empty() {
                "当前未配置任何可用模型".to_string()
            } else {
                format!("可用模型：{}", available.join(", "))
            };
            respond_error(
                conn,
                404,
                "model_not_found",
                &format!("模型 {requested_model} 不存在。{hint}"),
            );
            rejected_record(created_at, &path, protocol.as_str(), is_stream, &requested_model, "模型不存在", 404, received_at)
        }
        RouteOutcome::NoAvailableChannel { alias, reason } => {
            respond_error(
                conn,
                503,
                "no_available_channel",
                &format!("模型 {alias} 暂无可用渠道：{reason}"),
            );
            RequestRecord {
                created_at,
                request_id: new_request_id(),
                endpoint: path,
                protocol: protocol.as_str().into(),
                is_stream,
                requested_model,
                status: "failed".into(),
                error_message: Some(reason),
                http_status: Some(503),
                duration_ms: elapsed_ms(received_at, Instant::now()),
                ..RequestRecord::default()
            }
        }
        RouteOutcome::StatefulChannelUnavailable { response_id } => {
            let message = format!(
                "有状态请求（previous_response_id={response_id}）映射的渠道不可用，不跨渠道切换"
            );
            respond_error(conn, 502, "stateful_channel_unavailable", &message);
            RequestRecord {
                created_at,
                request_id: new_request_id(),
                endpoint: path,
                protocol: protocol.as_str().into(),
                is_stream,
                requested_model,
                status: "failed".into(),
                error_message: Some(message),
                http_status: Some(502),
                duration_ms: elapsed_ms(received_at, Instant::now()),
                ..RequestRecord::default()
            }
        }
        RouteOutcome::Routed {
            alias,
            channels,
            statefulness,
        } => execute(
            ExecuteInput {
                alias: &alias,
                channels: &channels,
                statefulness,
                protocol,
                endpoint: &path,
                parsed: &parsed,
                is_stream,
                store_flag,
                previous_response_id: previous_response_id.as_deref(),
                estimated_input,
                received_at,
                created_at,
            },
            conn,
            ctx,
        ),
    };
    store(ctx, record);
}

// ---------- 路径与协议 ----------

/// 允许客户端省略 `/v1` 前缀，例如直接请求 `http://127.0.0.1:8317/responses`。
pub fn canonical_path(path: &str) -> String {
    match path {
        "/chat/completions" | "/responses" | "/models" => format!("/v1{path}"),
        other => other.to_string(),
    }
}

/// 渠道锁定协议时校验客户端入口是否匹配；返回上游应使用的路径。
pub fn upstream_endpoint(client_path: &str, mode: ProtocolMode) -> Option<String> {
    match mode.locked_endpoint() {
        Some(locked) if locked != client_path => None,
        _ => Some(client_path.to_string()),
    }
}

// ---------- 执行与故障切换 ----------

struct ExecuteInput<'a> {
    alias: &'a str,
    channels: &'a [ChannelRuntime],
    statefulness: Statefulness,
    protocol: StreamProtocol,
    endpoint: &'a str,
    parsed: &'a Value,
    is_stream: bool,
    store_flag: Option<bool>,
    previous_response_id: Option<&'a str>,
    estimated_input: i64,
    received_at: Instant,
    created_at: i64,
}

struct RecordInput<'a> {
    alias: &'a str,
    endpoint: &'a str,
    protocol: StreamProtocol,
    is_stream: bool,
    channel: Option<&'a ChannelRuntime>,
    upstream_model: Option<String>,
    status: &'a str,
    error_message: Option<String>,
    http_status: Option<u16>,
    usage: Option<Usage>,
    estimated_input: i64,
    estimated_output: Option<i64>,
    ttft_ms: Option<i64>,
    generation_ms: Option<i64>,
    duration_ms: i64,
    output_tps: Option<f64>,
    speed_source: Option<&'a str>,
    retry_reasons: &'a [String],
    client_cancelled: bool,
    created_at: i64,
}

fn execute(input: ExecuteInput<'_>, conn: &mut HttpConnection, ctx: &GatewayContext) -> RequestRecord {
    let mut retry_reasons: Vec<String> = Vec::new();
    let mut last_failure: Option<Failure> = None;
    let mut attempted = 0usize;
    let mut locked_mismatch: Option<ProtocolMode> = None;
    let stateful = input.statefulness.is_stateful();
    // 有状态请求不跨渠道切换：只尝试首个候选渠道
    let candidates: &[ChannelRuntime] = if stateful {
        &input.channels[..input.channels.len().min(1)]
    } else {
        input.channels
    };

    for channel in candidates {
        let Some(endpoint) = upstream_endpoint(input.endpoint, channel.protocol_mode) else {
            locked_mismatch = Some(channel.protocol_mode);
            continue;
        };
        let upstream_model = ctx
            .snapshot
            .upstream_model(input.alias, &channel.id)
            .unwrap_or_else(|| channel.primary_model().to_string());

        // 除 model 改写外其余 JSON 字段语义不变
        let mut body_value = input.parsed.clone();
        if let Some(object) = body_value.as_object_mut() {
            object.insert("model".into(), Value::String(upstream_model.clone()));
        }
        let body = match serde_json::to_vec(&body_value) {
            Ok(body) => body,
            Err(_) => {
                last_failure = Some(Failure::new(
                    FailureKind::UpstreamJsonError,
                    FailureAction::NextChannel,
                    "无法序列化上游请求体",
                ));
                retry_reasons.push(format!("{}: 请求体序列化失败", channel.name));
                continue;
            }
        };
        let Some(url) = upstream::make_url(&channel.base_url, &endpoint) else {
            last_failure = Some(Failure::new(
                FailureKind::ConnectFailed,
                FailureAction::NextChannel,
                "渠道 Base URL 无效",
            ));
            retry_reasons.push(format!("{}: Base URL 无效", channel.name));
            continue;
        };

        attempted += 1;
        let mut staging = StagingGuard::new(ctx.staged_bytes.clone());
        let result = if input.is_stream {
            upstream::stream_attempt(
                channel,
                &url,
                &body,
                input.protocol,
                conn,
                input.received_at,
                &mut staging,
            )
        } else {
            upstream::buffered_attempt(channel, &url, &body, &mut staging)
        };
        drop(staging);

        match result {
            AttemptResult::BufferedSuccess(success) => {
                let clean = upstream::sanitized_headers(&success.headers);
                conn.respond(success.status, &clean, &success.body);
                record_response_mapping(
                    ctx,
                    input.protocol,
                    input.store_flag,
                    success.response_id.as_deref(),
                    &channel.id,
                );
                return build_record(RecordInput {
                    alias: input.alias,
                    endpoint: input.endpoint,
                    protocol: input.protocol,
                    is_stream: false,
                    channel: Some(channel),
                    upstream_model: success.upstream_model.or(Some(upstream_model)),
                    status: "success",
                    error_message: None,
                    http_status: Some(success.status),
                    usage: success.usage,
                    estimated_input: input.estimated_input,
                    estimated_output: None,
                    ttft_ms: Some(elapsed_ms(input.received_at, success.headers_at)),
                    generation_ms: None,
                    duration_ms: elapsed_ms(input.received_at, Instant::now()),
                    output_tps: None,
                    speed_source: None,
                    retry_reasons: &retry_reasons,
                    client_cancelled: false,
                    created_at: input.created_at,
                });
            }
            AttemptResult::StreamSuccess(metrics) => {
                record_response_mapping(
                    ctx,
                    input.protocol,
                    input.store_flag,
                    metrics.response_id.as_deref(),
                    &channel.id,
                );
                return stream_success_record(
                    &input,
                    channel,
                    upstream_model,
                    &metrics,
                    &retry_reasons,
                );
            }
            AttemptResult::ClientCancelled(metrics) => {
                let ttft = metrics
                    .as_ref()
                    .and_then(|m| m.first_content_at)
                    .map(|first| elapsed_ms(input.received_at, first));
                return build_record(RecordInput {
                    alias: input.alias,
                    endpoint: input.endpoint,
                    protocol: input.protocol,
                    is_stream: input.is_stream,
                    channel: Some(channel),
                    upstream_model: metrics
                        .as_ref()
                        .and_then(|m| m.upstream_model.clone())
                        .or(Some(upstream_model)),
                    status: "cancelled",
                    error_message: Some("客户端断开连接".into()),
                    http_status: metrics.as_ref().map(|m| m.status_code),
                    usage: metrics.as_ref().and_then(|m| m.usage.clone()),
                    estimated_input: input.estimated_input,
                    estimated_output: metrics.as_ref().map(|m| m.estimated_output_tokens),
                    ttft_ms: ttft,
                    generation_ms: None,
                    duration_ms: elapsed_ms(input.received_at, Instant::now()),
                    output_tps: None,
                    speed_source: None,
                    retry_reasons: &retry_reasons,
                    client_cancelled: true,
                    created_at: input.created_at,
                });
            }
            AttemptResult::Failure {
                failure,
                committed,
                metrics,
            } => {
                if failure.mark_quota_cooldown {
                    ctx.cooldown
                        .mark_quota_exhausted(&channel.id, &upstream_model, Instant::now());
                }
                if committed {
                    let ttft = metrics
                        .as_ref()
                        .and_then(|m| m.first_content_at)
                        .map(|first| elapsed_ms(input.received_at, first));
                    return build_record(RecordInput {
                        alias: input.alias,
                        endpoint: input.endpoint,
                        protocol: input.protocol,
                        is_stream: true,
                        channel: Some(channel),
                        upstream_model: metrics
                            .as_ref()
                            .and_then(|m| m.upstream_model.clone())
                            .or(Some(upstream_model)),
                        status: "failed",
                        error_message: Some(failure.message.clone()),
                        http_status: failure.http_status.or(metrics.as_ref().map(|m| m.status_code)),
                        usage: metrics.as_ref().and_then(|m| m.usage.clone()),
                        estimated_input: input.estimated_input,
                        estimated_output: metrics.as_ref().map(|m| m.estimated_output_tokens),
                        ttft_ms: ttft,
                        generation_ms: None,
                        duration_ms: elapsed_ms(input.received_at, Instant::now()),
                        output_tps: None,
                        speed_source: None,
                        retry_reasons: &retry_reasons,
                        client_cancelled: false,
                        created_at: input.created_at,
                    });
                }
                if failure.action == FailureAction::Relay {
                    relay(conn, &failure);
                    return build_record(RecordInput {
                        alias: input.alias,
                        endpoint: input.endpoint,
                        protocol: input.protocol,
                        is_stream: input.is_stream,
                        channel: Some(channel),
                        upstream_model: Some(upstream_model),
                        status: "failed",
                        error_message: Some(failure.message.clone()),
                        http_status: failure.http_status,
                        usage: None,
                        estimated_input: input.estimated_input,
                        estimated_output: None,
                        ttft_ms: None,
                        generation_ms: None,
                        duration_ms: elapsed_ms(input.received_at, Instant::now()),
                        output_tps: None,
                        speed_source: None,
                        retry_reasons: &retry_reasons,
                        client_cancelled: false,
                        created_at: input.created_at,
                    });
                }
                if stateful {
                    // 有状态请求（previous_response_id）不跨渠道切换：诚实返回 502
                    let previous = input.previous_response_id.unwrap_or("-");
                    let message = format!(
                        "有状态请求（previous_response_id={previous}）不跨渠道切换：{}",
                        failure.message
                    );
                    respond_error(conn, 502, "stateful_channel_unavailable", &message);
                    return build_record(RecordInput {
                        alias: input.alias,
                        endpoint: input.endpoint,
                        protocol: input.protocol,
                        is_stream: input.is_stream,
                        channel: Some(channel),
                        upstream_model: Some(upstream_model),
                        status: "failed",
                        error_message: Some(message),
                        http_status: Some(502),
                        usage: None,
                        estimated_input: input.estimated_input,
                        estimated_output: None,
                        ttft_ms: None,
                        generation_ms: None,
                        duration_ms: elapsed_ms(input.received_at, Instant::now()),
                        output_tps: None,
                        speed_source: None,
                        retry_reasons: &retry_reasons,
                        client_cancelled: false,
                        created_at: input.created_at,
                    });
                }
                last_failure = Some(failure.clone());
                retry_reasons.push(format!("{}: {}", channel.name, failure.message));
                continue;
            }
        }
    }

    // 所有候选渠道都因协议锁定被跳过：明确提示该用哪个入口
    if attempted == 0 && last_failure.is_none() {
        if let Some(mode) = locked_mismatch {
            let expected = mode.locked_endpoint().unwrap_or(input.endpoint);
            let message = format!(
                "该模型绑定的渠道仅支持 {}，请改用 {} 调用（当前为 {}）",
                mode.title(),
                expected,
                input.endpoint
            );
            respond_error(conn, 400, "protocol_mismatch", &message);
            return build_record(RecordInput {
                alias: input.alias,
                endpoint: input.endpoint,
                protocol: input.protocol,
                is_stream: input.is_stream,
                channel: None,
                upstream_model: None,
                status: "rejected",
                error_message: Some(message),
                http_status: Some(400),
                usage: None,
                estimated_input: input.estimated_input,
                estimated_output: None,
                ttft_ms: None,
                generation_ms: None,
                duration_ms: elapsed_ms(input.received_at, Instant::now()),
                output_tps: None,
                speed_source: None,
                retry_reasons: &[],
                client_cancelled: false,
                created_at: input.created_at,
            });
        }
    }

    // 所有候选渠道均失败：有上游错误体时原样透传最后一次，否则返回统一 502
    let failure = last_failure.unwrap_or_else(|| {
        Failure::new(FailureKind::ConnectFailed, FailureAction::NextChannel, "没有可用渠道")
    });
    if let (Some(status), Some(body)) = (failure.http_status, failure.upstream_body.as_ref()) {
        if (400..600).contains(&status) && !body.is_empty() {
            conn.respond(
                status,
                &[("Content-Type".into(), "application/json; charset=utf-8".into())],
                body,
            );
        } else {
            respond_final_failure(conn, &failure, &retry_reasons);
        }
    } else {
        respond_final_failure(conn, &failure, &retry_reasons);
    }
    build_record(RecordInput {
        alias: input.alias,
        endpoint: input.endpoint,
        protocol: input.protocol,
        is_stream: input.is_stream,
        channel: None,
        upstream_model: None,
        status: "failed",
        error_message: Some(failure.message.clone()),
        http_status: Some(failure.http_status.unwrap_or(502)),
        usage: None,
        estimated_input: input.estimated_input,
        estimated_output: None,
        ttft_ms: None,
        generation_ms: None,
        duration_ms: elapsed_ms(input.received_at, Instant::now()),
        output_tps: None,
        speed_source: None,
        retry_reasons: &retry_reasons,
        client_cancelled: false,
        created_at: input.created_at,
    })
}

fn respond_final_failure(conn: &mut HttpConnection, failure: &Failure, retry_reasons: &[String]) {
    let message = if retry_reasons.is_empty() {
        failure.message.clone()
    } else {
        retry_reasons.join(" → ")
    };
    respond_error(conn, 502, "upstream_error", &message);
}

fn stream_success_record(
    input: &ExecuteInput<'_>,
    channel: &ChannelRuntime,
    upstream_model: String,
    metrics: &StreamMetrics,
    retry_reasons: &[String],
) -> RequestRecord {
    let output_tokens = metrics
        .usage
        .as_ref()
        .and_then(|usage| usage.output_tokens)
        .or_else(|| (metrics.estimated_output_tokens > 0).then_some(metrics.estimated_output_tokens));
    let generation_ms = metrics
        .first_content_at
        .and_then(|first| metrics.last_content_at.map(|last| elapsed_ms(first, last)));
    let output_tps = match (output_tokens, generation_ms) {
        (Some(tokens), Some(generation)) if generation > 0 => {
            Some(tokens as f64 / (generation as f64 / 1000.0))
        }
        _ => None,
    };
    let ttft_ms = metrics
        .first_content_at
        .map(|first| elapsed_ms(input.received_at, first));
    let speed_source = output_tps.map(|_| {
        if metrics
            .usage
            .as_ref()
            .and_then(|usage| usage.output_tokens)
            .is_some()
        {
            "usage"
        } else {
            "estimated"
        }
    });
    build_record(RecordInput {
        alias: input.alias,
        endpoint: input.endpoint,
        protocol: input.protocol,
        is_stream: true,
        channel: Some(channel),
        upstream_model: metrics
            .upstream_model
            .clone()
            .or(Some(upstream_model)),
        status: "success",
        // response.incomplete：状态成功但保留截断原因，便于历史详情区分正常结束
        error_message: metrics.incomplete_reason.clone(),
        http_status: Some(metrics.status_code),
        usage: metrics.usage.clone(),
        estimated_input: input.estimated_input,
        estimated_output: Some(metrics.estimated_output_tokens),
        ttft_ms,
        generation_ms,
        duration_ms: elapsed_ms(input.received_at, Instant::now()),
        output_tps,
        speed_source,
        retry_reasons,
        client_cancelled: false,
        created_at: input.created_at,
    })
}

fn record_response_mapping(
    ctx: &GatewayContext,
    protocol: StreamProtocol,
    store_flag: Option<bool>,
    response_id: Option<&str>,
    channel_id: &str,
) {
    // Responses 请求 store=false 不记录粘性映射
    if protocol == StreamProtocol::Responses && store_flag == Some(false) {
        return;
    }
    if let Some(response_id) = response_id.filter(|id| !id.is_empty()) {
        ctx.response_map
            .record(response_id, channel_id, Instant::now());
    }
}

// ---------- 响应 ----------

fn handle_health(conn: &mut HttpConnection, snapshot: &Snapshot) {
    let body = serde_json::to_vec(&json!({
        "status": "ok",
        "enabled": snapshot.enabled,
        "models": snapshot.available_models.len()
    }))
    .unwrap_or_default();
    conn.respond(200, &[], &body);
}

fn handle_models(conn: &mut HttpConnection, snapshot: &Snapshot) {
    let data: Vec<Value> = snapshot
        .available_models
        .iter()
        .map(|alias| {
            json!({
                "id": alias,
                "object": "model",
                "created": 0,
                "owned_by": "clipnest"
            })
        })
        .collect();
    let body = serde_json::to_vec(&json!({ "object": "list", "data": data })).unwrap_or_default();
    conn.respond(200, &[], &body);
}

fn relay(conn: &mut HttpConnection, failure: &Failure) {
    if let (Some(status), Some(body)) = (failure.http_status, failure.upstream_body.as_ref()) {
        if !body.is_empty() {
            conn.respond(
                status,
                &[("Content-Type".into(), "application/json; charset=utf-8".into())],
                body,
            );
            return;
        }
    }
    let code = if failure.kind == FailureKind::UpstreamRedirect {
        "upstream_redirect"
    } else {
        "upstream_error"
    };
    respond_error(conn, failure.http_status.unwrap_or(502), code, &failure.message);
}

fn respond_error(conn: &mut HttpConnection, status: u16, code: &str, message: &str) {
    let body = error_payload(code, "gateway_error", message);
    conn.respond(status, &[], &body);
}

// ---------- 安全校验 ----------

/// 浏览器跨源防护：Host 必须是回环地址；拒绝 Sec-Fetch-Site 与 Origin 请求。
fn security_rejection(request: &HttpRequest) -> Option<(u16, &'static str, &'static str)> {
    if let Some(site) = request.header("sec-fetch-site") {
        if site.to_lowercase() != "none" {
            return Some((403, "forbidden", "拒绝浏览器发起的面板外请求"));
        }
    }
    if let Some(origin) = request.header("origin") {
        if !origin.is_empty() {
            return Some((403, "forbidden", "不允许带 Origin 的跨域请求"));
        }
    }
    if let Some(host) = request.header("host") {
        let host = host.to_lowercase();
        let hostname = if let Some(rest) = host.strip_prefix('[') {
            rest.split(']').next().unwrap_or("")
        } else {
            host.split(':').next().unwrap_or("")
        };
        if !matches!(hostname, "127.0.0.1" | "localhost" | "::1") {
            return Some((403, "forbidden", "仅允许本机回环地址访问"));
        }
    }
    None
}

/// 未设置访问密钥 = 不鉴权（仅本机回环可访问）；设置后校验 Bearer，恒定时间比较。
fn authorized(request: &HttpRequest, server_key: &str) -> bool {
    if server_key.is_empty() {
        return true;
    }
    let Some(header) = request.header("authorization") else {
        return false;
    };
    let Some(token) = header.strip_prefix("Bearer ") else {
        return false;
    };
    constant_time_equals(token.as_bytes(), server_key.as_bytes())
}

fn constant_time_equals(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0u8;
    for index in 0..left.len() {
        difference |= left[index] ^ right[index];
    }
    difference == 0
}

// ---------- 记录 ----------

fn rejected_record(
    created_at: i64,
    endpoint: &str,
    protocol: &str,
    is_stream: bool,
    requested_model: &str,
    error_message: &str,
    http_status: u16,
    received_at: Instant,
) -> RequestRecord {
    RequestRecord {
        created_at,
        request_id: new_request_id(),
        endpoint: endpoint.to_string(),
        protocol: protocol.to_string(),
        is_stream,
        requested_model: requested_model.to_string(),
        status: "rejected".into(),
        error_message: Some(error_message.to_string()),
        http_status: Some(http_status),
        duration_ms: elapsed_ms(received_at, Instant::now()),
        ..RequestRecord::default()
    }
}

#[allow(clippy::too_many_arguments)]
fn build_record(input: RecordInput<'_>) -> RequestRecord {
    let usage = input.usage.unwrap_or_default();
    let input_tokens = usage
        .input_tokens
        .or_else(|| (input.estimated_input > 0).then_some(input.estimated_input));
    let output_tokens = usage
        .output_tokens
        .or_else(|| input.estimated_output.filter(|value| *value > 0));
    let total_tokens = usage.total_tokens.or(match (input_tokens, output_tokens) {
        (Some(input), Some(output)) => Some(input + output),
        _ => None,
    });
    let token_source = if usage.input_tokens.is_some() || usage.output_tokens.is_some() {
        Some("usage".to_string())
    } else if input_tokens.is_some() || output_tokens.is_some() {
        Some("estimated".to_string())
    } else {
        None
    };
    let retry_reason = if input.retry_reasons.is_empty() {
        None
    } else {
        Some(input.retry_reasons.join(" → "))
    };
    RequestRecord {
        id: 0,
        created_at: input.created_at,
        request_id: new_request_id(),
        endpoint: input.endpoint.to_string(),
        protocol: input.protocol.as_str().to_string(),
        is_stream: input.is_stream,
        requested_model: input.alias.to_string(),
        upstream_model: input
            .upstream_model
            .or_else(|| input.channel.map(|channel| channel.primary_model().to_string())),
        channel_id: input.channel.map(|channel| channel.id.clone()),
        channel_name: input.channel.map(|channel| channel.name.clone()),
        status: input.status.to_string(),
        error_message: input.error_message,
        http_status: input.http_status,
        input_tokens,
        output_tokens,
        total_tokens,
        token_source,
        ttft_ms: input.ttft_ms,
        generation_ms: input.generation_ms,
        duration_ms: input.duration_ms,
        output_tps: input.output_tps,
        speed_source: input.speed_source.map(str::to_string),
        retry_reason,
        client_cancelled: input.client_cancelled,
    }
}

fn store(ctx: &GatewayContext, record: RequestRecord) {
    if ctx.db_path.as_os_str().is_empty() {
        return;
    }
    if let Err(error) = db::insert(&ctx.db_path, &record) {
        eprintln!("网关请求记录写入失败：{error}");
    }
}
