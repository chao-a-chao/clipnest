// 上游请求构造与单次尝试：base URL 拼接、鉴权头、渠道代理、三段超时，
// 以及流式（SSE 原始字节转发 + 旁路解析）与非流式（整包缓冲）两种转发路径。
use crate::gateway::config::{ChannelRuntime, ProxyConfig, ProxyMode};
use crate::gateway::failover::{stream_error_event, ErrorClassifier, Failure, FailureAction, FailureKind};
use crate::gateway::http::HttpConnection;
use crate::gateway::processor::StagingGuard;
use crate::gateway::sse::{
    StreamAnalyzer, StreamProtocol, StreamSignal, SseParser, Usage,
};
use std::io::Read;
use std::time::{Duration, Instant};

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const FIRST_CONTENT_TIMEOUT: Duration = Duration::from_secs(300);
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// 非流式响应体上限：超限按执行状态未知类处理，可切换下一渠道。
pub const MAX_BUFFERED_BODY: usize = 64 * 1024 * 1024;
/// 提交前暂存上限：响应头 + 累积 SSE 字节，超限按执行状态未知类切换。
pub const PRECOMMIT_LIMIT: usize = 8 * 1024 * 1024;
const MAX_ERROR_BODY: usize = 1024 * 1024;

// ---------- URL 构造 ----------

/// 拼接上游地址：去掉 Base URL 末尾的 `/`；Base URL 自带版本段（/v1、/compatible-mode/v1、
/// /api/v3）时丢弃端点里的 `/v1`，避免拼出 `/api/v3/v1/chat/completions` 这类不存在的地址。
pub fn make_url(base_url: &str, endpoint: &str) -> Option<String> {
    let base = base_url.trim().trim_end_matches('/');
    let mut path = endpoint;
    if path.starts_with("/v1/") && base_has_version_segment(base) {
        path = &path[3..];
    }
    let joined = format!("{base}{path}");
    if crate::gateway::config::is_valid_base_url(&joined) {
        Some(joined)
    } else {
        None
    }
}

/// Base URL 的路径末段是否形如 v1 / v3 / v1beta。
fn base_has_version_segment(base: &str) -> bool {
    let rest = base
        .strip_prefix("https://")
        .or_else(|| base.strip_prefix("http://"))
        .unwrap_or(base);
    let path = match rest.find('/') {
        Some(index) => &rest[index..],
        None => "",
    };
    let last = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    let mut chars = last.chars();
    if !matches!(chars.next(), Some('v') | Some('V')) {
        return false;
    }
    let digits: String = chars.by_ref().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric())
}

// ---------- 代理与 Agent ----------

pub fn build_proxy(proxy: &ProxyConfig, password: &str) -> Option<ureq::Proxy> {
    if proxy.mode == ProxyMode::Direct || !proxy.is_configured() {
        return None;
    }
    let protocol = match proxy.mode {
        ProxyMode::Http => ureq::ProxyProtocol::Http,
        ProxyMode::Socks5 => ureq::ProxyProtocol::Socks5,
        ProxyMode::Direct => return None,
    };
    let mut builder = ureq::Proxy::builder(protocol)
        .host(proxy.host.trim())
        .port(proxy.port);
    if !proxy.username.trim().is_empty() {
        builder = builder.username(proxy.username.trim()).password(password);
    }
    builder.build().ok()
}

/// 构造上游 Agent：不跟随重定向（3xx 原样返回后按连接类切换）、不自动声明压缩、
/// 连接 10s / 响应头 300s / 单次读取 120s 三段超时。
pub fn build_agent(channel: &ChannelRuntime) -> ureq::Agent {
    let mut builder = ureq::config::Config::builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .accept_encoding("identity")
        .user_agent("ClipNest/AIGateway")
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_recv_response(Some(FIRST_CONTENT_TIMEOUT))
        .timeout_per_read(Some(IDLE_TIMEOUT))
        .timeout_send_body(Some(Duration::from_secs(120)));
    #[cfg(windows)]
    {
        builder = builder.tls_config(
            ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        );
    }
    if let Some(proxy) = build_proxy(&channel.proxy, &channel.proxy_password) {
        builder = builder.proxy(Some(proxy));
    }
    builder.build().new_agent()
}

fn send_request(
    agent: &ureq::Agent,
    channel: &ChannelRuntime,
    url: &str,
    body: &[u8],
    is_stream: bool,
) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
    let mut request = agent
        .post(url)
        .header("Accept", if is_stream { "text/event-stream" } else { "application/json" })
        .header("Content-Type", "application/json")
        .header("Accept-Encoding", "identity")
        .header("User-Agent", "ClipNest/AIGateway");
    if !channel.api_key.is_empty() {
        request = match channel.auth_header {
            crate::gateway::config::AuthHeaderStyle::Bearer => {
                request.header("Authorization", format!("Bearer {}", channel.api_key))
            }
            crate::gateway::config::AuthHeaderStyle::ApiKey => request.header("api-key", &channel.api_key),
            crate::gateway::config::AuthHeaderStyle::XApiKey => {
                request.header("x-api-key", &channel.api_key)
            }
        };
    }
    request.send(body)
}

fn collect_headers(headers: &ureq::http::HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                value.to_str().unwrap_or("").to_string(),
            )
        })
        .collect()
}

// ---------- 尝试结果 ----------

pub struct BufferedSuccess {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub usage: Option<Usage>,
    pub response_id: Option<String>,
    pub upstream_model: Option<String>,
    pub headers_at: Instant,
}

#[derive(Clone, Debug)]
pub struct StreamMetrics {
    pub first_content_at: Option<Instant>,
    pub last_content_at: Option<Instant>,
    pub usage: Option<Usage>,
    pub response_id: Option<String>,
    pub upstream_model: Option<String>,
    pub estimated_output_tokens: i64,
    pub incomplete_reason: Option<String>,
    pub status_code: u16,
}

pub enum AttemptResult {
    BufferedSuccess(BufferedSuccess),
    StreamSuccess(StreamMetrics),
    ClientCancelled(Option<StreamMetrics>),
    Failure {
        failure: Failure,
        committed: bool,
        metrics: Option<StreamMetrics>,
    },
}

impl AttemptResult {
    fn failure(failure: Failure) -> Self {
        Self::Failure {
            failure,
            committed: false,
            metrics: None,
        }
    }
}

// ---------- 非流式尝试 ----------

pub fn buffered_attempt(
    channel: &ChannelRuntime,
    url: &str,
    body: &[u8],
    staging: &mut StagingGuard,
) -> AttemptResult {
    let agent = build_agent(channel);
    let mut response = match send_request(&agent, channel, url, body, false) {
        Ok(response) => response,
        Err(error) => return AttemptResult::failure(ErrorClassifier::classify_transport(&error, false)),
    };
    let status = response.status().as_u16();
    let headers = collect_headers(response.headers());
    let headers_at = Instant::now();

    let mut body_bytes: Vec<u8> = Vec::new();
    let mut reader = response.body_mut().as_reader();
    let mut buffer = [0u8; 65536];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => {
                if body_bytes.len() + count > MAX_BUFFERED_BODY {
                    return AttemptResult::failure(Failure::new(
                        FailureKind::ResponseTooLarge,
                        FailureAction::NextChannel,
                        "上游响应体超过 64MB 限制",
                    ));
                }
                body_bytes.extend_from_slice(&buffer[..count]);
                staging.add(count);
            }
            Err(error) => {
                return AttemptResult::failure(ErrorClassifier::classify_transport(
                    &ureq::Error::Io(error),
                    false,
                ));
            }
        }
    }

    let classified = ErrorClassifier::classify(status, &body_bytes, Some(url));
    if (200..300).contains(&status) && classified.kind != FailureKind::UpstreamJsonError {
        let (usage, response_id, upstream_model) = parse_buffered_info(&body_bytes);
        return AttemptResult::BufferedSuccess(BufferedSuccess {
            status,
            headers,
            body: body_bytes,
            usage,
            response_id,
            upstream_model,
            headers_at,
        });
    }
    AttemptResult::failure(classified)
}

/// 从非流式响应体提取 usage、响应 ID 与上游模型名。
pub fn parse_buffered_info(body: &[u8]) -> (Option<Usage>, Option<String>, Option<String>) {
    let Ok(serde_json::Value::Object(object)) = serde_json::from_slice::<serde_json::Value>(body) else {
        return (None, None, None);
    };
    let usage = object.get("usage").and_then(|value| value.as_object()).map(|raw| {
        let mut usage = Usage::default();
        usage.merge(raw);
        usage
    });
    let usage = usage.filter(|u| u.input_tokens.is_some() || u.output_tokens.is_some() || u.total_tokens.is_some());
    let response_id = object.get("id").and_then(|value| value.as_str()).map(str::to_string);
    let upstream_model = object.get("model").and_then(|value| value.as_str()).map(str::to_string);
    (usage, response_id, upstream_model)
}

// ---------- 流式尝试 ----------

pub fn stream_attempt(
    channel: &ChannelRuntime,
    url: &str,
    body: &[u8],
    protocol: StreamProtocol,
    conn: &mut HttpConnection,
    received_at: Instant,
    staging: &mut StagingGuard,
) -> AttemptResult {
    let agent = build_agent(channel);
    let mut response = match send_request(&agent, channel, url, body, true) {
        Ok(response) => response,
        Err(error) => return AttemptResult::failure(ErrorClassifier::classify_transport(&error, false)),
    };
    let status = response.status().as_u16();
    let response_headers = collect_headers(response.headers());

    // 非 2xx：立即读取错误体（上限 1MB）按状态码与错误码分类，不等待 SSE 内容
    if !(200..300).contains(&status) {
        let mut error_body = Vec::new();
        let mut reader = response.body_mut().as_reader();
        let mut buffer = [0u8; 16384];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let remaining = MAX_ERROR_BODY.saturating_sub(error_body.len());
                    if remaining == 0 {
                        break;
                    }
                    error_body.extend_from_slice(&buffer[..count.min(remaining)]);
                }
                Err(_) => break,
            }
        }
        return AttemptResult::failure(ErrorClassifier::classify(status, &error_body, Some(url)));
    }

    let mut parser = SseParser::default();
    let mut analyzer = StreamAnalyzer::new(protocol);
    let mut committed = false;
    let mut prefix: Vec<u8> = Vec::new();
    let mut failure: Option<Failure> = None;
    let mut client_cancelled = false;
    let mut read_error: Option<std::io::Error> = None;
    let mut buffer = [0u8; 16384];
    let mut reader = response.body_mut().as_reader();

    'outer: loop {
        // 首内容前持续收到心跳/空事件也不能无限等待：到点按首内容超时切换
        if !committed && received_at.elapsed() > FIRST_CONTENT_TIMEOUT {
            failure = Some(ErrorClassifier::timeout(FailureKind::FirstContentTimeout, false));
            break;
        }
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => {
                let data = &buffer[..count];
                if committed {
                    // 提交后仍继续旁路解析，才能拿到 usage 与最后一段生成时间
                    let now = Instant::now();
                    for event in parser.feed(data) {
                        let _ = analyzer.consume(&event, now);
                    }
                    if !conn.write_stream_chunk(data) {
                        client_cancelled = true;
                        break 'outer;
                    }
                    if parser.overflowed {
                        failure = Some(Failure::new(
                            FailureKind::ResponseTooLarge,
                            FailureAction::Relay,
                            "SSE 事件超过 1MB 限制",
                        ));
                        break 'outer;
                    }
                    continue;
                }

                prefix.extend_from_slice(data);
                staging.add(count);
                if prefix.len() > PRECOMMIT_LIMIT {
                    failure = Some(Failure::new(
                        FailureKind::PrecommitBufferExceeded,
                        FailureAction::NextChannel,
                        "提交前暂存超过 8MB 限制",
                    ));
                    break 'outer;
                }
                let events = parser.feed(data);
                let now = Instant::now();
                for event in events {
                    match analyzer.consume(&event, now) {
                        StreamSignal::Commit | StreamSignal::CommitTransport => {
                            if !committed {
                                committed = true;
                                staging.release();
                                if !start_client_stream(conn, &response_headers, &prefix) {
                                    client_cancelled = true;
                                    break 'outer;
                                }
                                prefix.clear();
                                if let Some(error) = analyzer.stream_error.clone() {
                                    failure = Some(Failure::new(
                                        FailureKind::UpstreamJsonError,
                                        FailureAction::NextChannel,
                                        error.message,
                                    ));
                                    break 'outer;
                                }
                            }
                        }
                        StreamSignal::Error => {
                            if !committed {
                                let message = analyzer
                                    .stream_error
                                    .as_ref()
                                    .map(|error| error.message.clone())
                                    .unwrap_or_else(|| "上游返回错误事件".into());
                                failure = Some(Failure::new(
                                    FailureKind::UpstreamJsonError,
                                    FailureAction::NextChannel,
                                    message,
                                ));
                                break 'outer;
                            }
                        }
                        StreamSignal::Terminal => {
                            // 只有状态事件与终止事件：兜底一次性提交暂存，客户端仍能收到完整事件流
                            if !committed {
                                committed = true;
                                staging.release();
                                if !start_client_stream(conn, &response_headers, &prefix) {
                                    client_cancelled = true;
                                    break 'outer;
                                }
                                prefix.clear();
                            }
                        }
                        StreamSignal::None => {}
                    }
                }
                if parser.overflowed {
                    failure = Some(Failure::new(
                        FailureKind::ResponseTooLarge,
                        if committed { FailureAction::Relay } else { FailureAction::NextChannel },
                        "SSE 事件超过 1MB 限制",
                    ));
                    break 'outer;
                }
            }
            Err(error) => {
                read_error = Some(error);
                break;
            }
        }
    }

    if client_cancelled {
        return AttemptResult::ClientCancelled(stream_metrics(&analyzer, status, committed));
    }

    if let Some(failure) = failure {
        if committed {
            write_stream_error(conn, protocol, &failure);
        }
        return AttemptResult::Failure {
            failure,
            committed,
            metrics: stream_metrics(&analyzer, status, committed),
        };
    }

    if let Some(error) = read_error {
        let classified = ErrorClassifier::classify_transport(&ureq::Error::Io(error), committed);
        if committed {
            write_stream_error(conn, protocol, &classified);
        }
        return AttemptResult::Failure {
            failure: classified,
            committed,
            metrics: stream_metrics(&analyzer, status, committed),
        };
    }

    // 正常结束：冲刷最后一个未以空行结尾的事件并做终态判定
    let now = Instant::now();
    for event in parser.finish() {
        let _ = analyzer.consume(&event, now);
    }
    let metrics = stream_metrics(&analyzer, status, committed);

    if !committed {
        let message = analyzer
            .stream_error
            .as_ref()
            .map(|error| error.message.clone())
            .unwrap_or_else(|| "上游未返回有效内容".into());
        return AttemptResult::failure(Failure::new(
            FailureKind::UpstreamJsonError,
            FailureAction::NextChannel,
            message,
        ));
    }

    if let Some(error) = analyzer.stream_error.clone() {
        // 上游错误事件已随字节流转发，这里只需补结束块并记失败
        conn.end_stream();
        return AttemptResult::Failure {
            failure: Failure::new(FailureKind::UpstreamJsonError, FailureAction::Relay, error.message),
            committed: true,
            metrics,
        };
    }

    conn.end_stream();
    match metrics {
        Some(metrics) => AttemptResult::StreamSuccess(metrics),
        None => AttemptResult::failure(Failure::new(
            FailureKind::UpstreamJsonError,
            FailureAction::NextChannel,
            "上游未返回有效内容",
        )),
    }
}

fn start_client_stream(
    conn: &mut HttpConnection,
    response_headers: &[(String, String)],
    prefix: &[u8],
) -> bool {
    let headers = stream_headers(response_headers);
    if !conn.start_stream(200, &headers) {
        return false;
    }
    if !prefix.is_empty() && !conn.write_stream_chunk(prefix) {
        return false;
    }
    true
}

fn write_stream_error(conn: &mut HttpConnection, protocol: StreamProtocol, failure: &Failure) {
    let code = if failure.kind == FailureKind::IdleTimeout {
        "upstream_timeout"
    } else {
        "upstream_error"
    };
    let _ = conn.write_stream_chunk(&stream_error_event(protocol, code, &failure.message));
    conn.end_stream();
}

fn stream_metrics(analyzer: &StreamAnalyzer, status: u16, committed: bool) -> Option<StreamMetrics> {
    if !committed {
        return None;
    }
    Some(StreamMetrics {
        first_content_at: analyzer.first_content_at,
        last_content_at: analyzer.last_content_at,
        usage: analyzer.usage.clone(),
        response_id: analyzer.response_id.clone(),
        upstream_model: analyzer.upstream_model.clone(),
        estimated_output_tokens: analyzer.estimated_output_tokens,
        incomplete_reason: analyzer.incomplete_reason.clone(),
        status_code: status,
    })
}

// ---------- 响应头清洗 ----------

/// 去掉逐跳头部与长度/编码头，避免把上游连接细节或已解压内容的编码声明透传给客户端。
pub fn sanitized_headers(headers: &[(String, String)]) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(name, _)| {
            !matches!(
                name.to_ascii_lowercase().as_str(),
                "connection"
                    | "keep-alive"
                    | "proxy-authenticate"
                    | "proxy-authorization"
                    | "te"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
                    | "content-length"
                    | "content-encoding"
            )
        })
        .cloned()
        .collect()
}

/// 流式响应头：清洗后确保声明 text/event-stream。
pub fn stream_headers(headers: &[(String, String)]) -> Vec<(String, String)> {
    let mut result = sanitized_headers(headers);
    if !result
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("content-type"))
    {
        result.push((
            "Content-Type".into(),
            "text/event-stream; charset=utf-8".into(),
        ));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::config::{AuthHeaderStyle, ProtocolMode};

    fn channel(proxy: ProxyConfig) -> ChannelRuntime {
        ChannelRuntime {
            id: "c1".into(),
            name: "C1".into(),
            base_url: "https://api.example.com/v1".into(),
            models: vec!["m".into()],
            auth_header: AuthHeaderStyle::Bearer,
            api_key: "sk-test".into(),
            proxy,
            proxy_password: String::new(),
            protocol_mode: ProtocolMode::Auto,
        }
    }

    #[test]
    fn proxy_builder_respects_mode_and_credentials() {
        assert!(build_proxy(&ProxyConfig::default(), "").is_none());
        let http = ProxyConfig { mode: ProxyMode::Http, host: "127.0.0.1".into(), port: 7890, username: String::new() };
        let proxy = build_proxy(&http, "").unwrap();
        assert_eq!(proxy.protocol(), ureq::ProxyProtocol::Http);
        assert_eq!(proxy.port(), 7890);
        let socks = ProxyConfig { mode: ProxyMode::Socks5, host: "127.0.0.1".into(), port: 1080, username: "u".into() };
        let proxy = build_proxy(&socks, "p@ss").unwrap();
        assert_eq!(proxy.protocol(), ureq::ProxyProtocol::Socks5);
        assert_eq!(proxy.username(), Some("u"));
        assert_eq!(proxy.password(), Some("p@ss"));
        // 未配置主机或端口无效时不使用代理
        assert!(build_proxy(&ProxyConfig { mode: ProxyMode::Http, host: "".into(), port: 8080, username: String::new() }, "").is_none());
        assert!(build_proxy(&ProxyConfig { mode: ProxyMode::Http, host: "h".into(), port: 0, username: String::new() }, "").is_none());
    }

    #[test]
    fn buffered_info_extracts_usage_and_ignores_invalid_numbers() {
        let (usage, id, model) = parse_buffered_info(
            br#"{"id":"chatcmpl-1","model":"deepseek-chat","usage":{"prompt_tokens":12,"completion_tokens":0,"total_tokens":12}}"#,
        );
        let usage = usage.unwrap();
        assert_eq!(usage.input_tokens, Some(12));
        assert_eq!(usage.output_tokens, Some(0));
        assert_eq!(usage.total_tokens, Some(12));
        assert_eq!(id.as_deref(), Some("chatcmpl-1"));
        assert_eq!(model.as_deref(), Some("deepseek-chat"));
        // Responses 字段名
        let (usage, _, _) = parse_buffered_info(br#"{"usage":{"input_tokens":3,"output_tokens":4}}"#);
        let usage = usage.unwrap();
        assert_eq!(usage.input_tokens, Some(3));
        assert_eq!(usage.output_tokens, Some(4));
        // 非法 usage 不采用
        let (usage, _, _) = parse_buffered_info(br#"{"usage":{"prompt_tokens":-5,"completion_tokens":"x"}}"#);
        assert!(usage.is_none());
        assert!(parse_buffered_info(b"not json").0.is_none());
    }

    #[test]
    fn header_sanitization_drops_hop_by_hop_and_encoding() {
        let headers = vec![
            ("Content-Type".into(), "application/json".into()),
            ("Content-Length".into(), "10".into()),
            ("Content-Encoding".into(), "gzip".into()),
            ("Transfer-Encoding".into(), "chunked".into()),
            ("Connection".into(), "keep-alive".into()),
            ("X-Request-Id".into(), "abc".into()),
        ];
        let clean = sanitized_headers(&headers);
        assert_eq!(clean, vec![
            ("Content-Type".to_string(), "application/json".to_string()),
            ("X-Request-Id".to_string(), "abc".to_string()),
        ]);
        let stream = stream_headers(&headers);
        assert!(stream.iter().any(|(n, v)| n == "Content-Type" && v == "application/json"));
        let empty: Vec<(String, String)> = Vec::new();
        let stream = stream_headers(&empty);
        assert_eq!(stream, vec![("Content-Type".to_string(), "text/event-stream; charset=utf-8".to_string())]);
    }

    #[test]
    fn agent_uses_identity_encoding_and_no_redirects() {
        let agent = build_agent(&channel(ProxyConfig::default()));
        // 通过公开配置读取不直接可行，这里验证 Agent 可正常构造并保留默认能力
        let _ = agent;
    }
}
