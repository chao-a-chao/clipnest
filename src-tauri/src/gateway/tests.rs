// 网关端到端测试：使用本地假上游验证流式透传、故障切换、冷却、粘性路由、鉴权与历史落库。
use super::*;
use crate::gateway::config::{
    build_snapshot, AuthHeaderStyle, Channel, GatewayConfig, ModelBinding, ModelRoute, ProtocolMode,
    ProxyConfig, Secrets,
};
use crate::gateway::http::ServerHandle;
use crate::gateway::processor::GatewayContext;
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

struct FakeResponse {
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
    /// true 时按 chunked 逐块写出（模拟 SSE 流）
    chunked: bool,
}

impl FakeResponse {
    fn json(status: u16, body: &str) -> Self {
        Self {
            status,
            content_type: "application/json",
            body: body.as_bytes().to_vec(),
            chunked: false,
        }
    }

    fn sse(status: u16, chunks: &[&str]) -> Self {
        Self {
            status,
            content_type: "text/event-stream",
            body: chunks.join("").into_bytes(),
            chunked: true,
        }
    }
}

struct FakeUpstream {
    port: u16,
    hits: Arc<AtomicUsize>,
    last_body: Arc<std::sync::Mutex<Vec<u8>>>,
    last_auth: Arc<std::sync::Mutex<String>>,
    stop: Arc<AtomicBool>,
}

impl Drop for FakeUpstream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }
}

fn spawn_upstream<F>(handler: F) -> FakeUpstream
where
    F: Fn(usize, &[u8]) -> FakeResponse + Send + Sync + 'static,
{
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let last_body = Arc::new(std::sync::Mutex::new(Vec::new()));
    let last_auth = Arc::new(std::sync::Mutex::new(String::new()));
    let stop = Arc::new(AtomicBool::new(false));
    let handler = Arc::new(handler);
    let thread_hits = hits.clone();
    let thread_body = last_body.clone();
    let thread_auth = last_auth.clone();
    let thread_stop = stop.clone();
    thread::spawn(move || loop {
        if thread_stop.load(Ordering::SeqCst) {
            break;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let handler = handler.clone();
                let hits = thread_hits.clone();
                let last_body = thread_body.clone();
                let last_auth = thread_auth.clone();
                thread::spawn(move || {
                    let mut stream = stream;
                    // 监听套接字是非阻塞的，macOS 上 accept 出的套接字可能继承该标记，这里显式恢复阻塞模式
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_nodelay(true);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut raw = Vec::new();
                    let mut buffer = [0u8; 8192];
                    let header_end = loop {
                        match stream.read(&mut buffer) {
                            Ok(0) => return,
                            Ok(n) => {
                                raw.extend_from_slice(&buffer[..n]);
                                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                    break pos + 4;
                                }
                            }
                            Err(_) => return,
                        }
                    };
                    let head = String::from_utf8_lossy(&raw[..header_end]).to_lowercase();
                    let auth = head
                        .lines()
                        .find_map(|line| line.strip_prefix("authorization:"))
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let length: usize = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .and_then(|value| value.trim().parse().ok())
                        .unwrap_or(0);
                    let mut body = raw[header_end..].to_vec();
                    while body.len() < length {
                        match stream.read(&mut buffer) {
                            Ok(0) => break,
                            Ok(n) => body.extend_from_slice(&buffer[..n]),
                            Err(_) => break,
                        }
                    }
                    let index = hits.fetch_add(1, Ordering::SeqCst);
                    *last_body.lock().unwrap() = body.clone();
                    *last_auth.lock().unwrap() = auth;
                    let response = handler(index, &body);
                    let head = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nConnection: close\r\n",
                        response.status,
                        http::status_text(response.status),
                        response.content_type
                    );
                    if response.chunked {
                        let _ = stream.write_all(head.as_bytes());
                        let _ = stream.write_all(b"Transfer-Encoding: chunked\r\n\r\n");
                        // 将 SSE 事件按双换行切成多块，模拟真实上游分片
                        let text = String::from_utf8_lossy(&response.body).to_string();
                        for piece in text.split_inclusive("\n\n") {
                            if piece.is_empty() {
                                continue;
                            }
                            let _ = stream.write_all(format!("{:x}\r\n{}\r\n", piece.len(), piece).as_bytes());
                            let _ = stream.flush();
                            thread::sleep(Duration::from_millis(5));
                        }
                        let _ = stream.write_all(b"0\r\n\r\n");
                    } else {
                        let _ = stream.write_all(format!("{head}Content-Length: {}\r\n\r\n", response.body.len()).as_bytes());
                        let _ = stream.write_all(&response.body);
                    }
                    let _ = stream.flush();
                });
            }
            Err(_) => thread::sleep(Duration::from_millis(10)),
        }
    });
    FakeUpstream {
        port,
        hits,
        last_body,
        last_auth,
        stop,
    }
}

fn channel(id: &str, name: &str, port: u16, models: &[&str]) -> Channel {
    Channel {
        id: id.into(),
        name: name.into(),
        base_url: format!("http://127.0.0.1:{port}/v1"),
        models: models.iter().map(|m| m.to_string()).collect(),
        auth_header: AuthHeaderStyle::Bearer,
        enabled: true,
        protocol_mode: ProtocolMode::Auto,
        proxy: ProxyConfig::default(),
    }
}

fn route(alias: &str, bindings: &[(&str, Option<&str>)]) -> ModelRoute {
    ModelRoute {
        alias: alias.into(),
        bindings: bindings
            .iter()
            .map(|(id, model)| ModelBinding {
                channel_id: id.to_string(),
                upstream_model: model.map(str::to_string),
            })
            .collect(),
    }
}

struct GatewayHarness {
    /// 持有监听器句柄，测试结束随结构体释放自动停止服务
    _handle: ServerHandle,
    port: u16,
    db_path: std::path::PathBuf,
    _dir: tempfile::TempDir,
}

fn start_gateway(config: &GatewayConfig, secrets: &Secrets) -> GatewayHarness {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("aigateway.db");
    let snapshot = build_snapshot(config, secrets);
    let context = GatewayContext::new(snapshot, db_path.clone());
    let handle = ServerHandle::start(0, context).unwrap();
    let port = handle.port();
    GatewayHarness {
        _handle: handle,
        port,
        db_path,
        _dir: dir,
    }
}

impl GatewayHarness {
    fn request(&self, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, String, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut raw = format!("{method} {path} HTTP/1.1\r\n");
        if !headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("host")) {
            raw.push_str(&format!("Host: 127.0.0.1:{}\r\n", self.port));
        }
        raw.push_str("Connection: close\r\n");
        for (name, value) in headers {
            raw.push_str(&format!("{name}: {value}\r\n"));
        }
        if !body.is_empty() {
            if !headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("content-type")) {
                raw.push_str("Content-Type: application/json\r\n");
            }
            raw.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        raw.push_str("\r\n");
        raw.push_str(body);
        stream.write_all(raw.as_bytes()).unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).unwrap();
        parse_response(&response)
    }

    fn post_json(&self, path: &str, body: &str) -> (u16, String, String) {
        self.request("POST", path, &[], body)
    }

    /// 请求响应先于记录落库返回，测试轮询等待记录写入完成。
    fn records(&self) -> Vec<db::RequestRecord> {
        for _ in 0..200 {
            let rows = db::recent(&self.db_path, &db::HistoryFilter::default(), None, 100, 0).unwrap();
            if !rows.is_empty() {
                return rows;
            }
            thread::sleep(Duration::from_millis(5));
        }
        Vec::new()
    }

    /// 等待至少 count 条记录落库（用于连续请求后断言最新记录）。
    fn records_at_least(&self, count: usize) -> Vec<db::RequestRecord> {
        for _ in 0..400 {
            let rows = db::recent(&self.db_path, &db::HistoryFilter::default(), None, 100, 0).unwrap();
            if rows.len() >= count {
                return rows;
            }
            thread::sleep(Duration::from_millis(5));
        }
        db::recent(&self.db_path, &db::HistoryFilter::default(), None, 100, 0).unwrap()
    }
}

/// 解析响应：返回状态码、头部文本（小写）与已解码的响应体文本。
fn parse_response(raw: &[u8]) -> (u16, String, String) {
    let pos = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap_or(raw.len());
    let head = String::from_utf8_lossy(&raw[..pos]).to_string();
    let status: u16 = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let body_raw = &raw[(pos + 4).min(raw.len())..];
    let body = if head.to_lowercase().contains("transfer-encoding: chunked") {
        let mut decoded = Vec::new();
        let mut cursor = 0usize;
        while cursor < body_raw.len() {
            let Some(line_end) = body_raw[cursor..].windows(2).position(|w| w == b"\r\n").map(|p| cursor + p) else {
                break;
            };
            let size = usize::from_str_radix(String::from_utf8_lossy(&body_raw[cursor..line_end]).trim(), 16).unwrap_or(0);
            if size == 0 {
                break;
            }
            let start = line_end + 2;
            if start + size > body_raw.len() {
                break;
            }
            decoded.extend_from_slice(&body_raw[start..start + size]);
            cursor = start + size + 2;
        }
        decoded
    } else {
        body_raw.to_vec()
    };
    (status, head.to_lowercase(), String::from_utf8_lossy(&body).to_string())
}

const CHAT_SSE: &[&str] = &[
    "data: {\"id\":\"chatcmpl-1\",\"model\":\"up-main\",\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n",
    "data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n",
    "data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"delta\":{\"content\":\" world\"}}]}\n\n",
    "data: {\"id\":\"chatcmpl-1\",\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":6,\"total_tokens\":17}}\n\n",
    "data: [DONE]\n\n",
];

#[test]
fn streaming_chat_rewrites_model_passes_through_and_records_metrics() {
    let upstream = spawn_upstream(|_, _| FakeResponse::sse(200, CHAT_SSE));
    let config = GatewayConfig {
        enabled: true,
        channels: vec![channel("c1", "A", upstream.port, &["up-main"])],
        models: vec![route("alias-chat", &[("c1", None)])],
        ..GatewayConfig::default()
    };
    let mut secrets = Secrets::default();
    secrets.api_keys.insert("c1".into(), "sk-upstream".into());
    let gateway = start_gateway(&config, &secrets);

    let (status, head, body) = gateway.post_json(
        "/v1/chat/completions",
        r#"{"model":"alias-chat","stream":true,"messages":[{"role":"user","content":"hi"}],"temperature":0.2}"#,
    );
    assert_eq!(status, 200, "{head} {body}");
    assert!(head.contains("text/event-stream"));
    // SSE 事件逐事件透传，内容与上游一致
    let expected: String = CHAT_SSE.join("");
    assert_eq!(body, expected);
    // 上游收到的是改写后的模型名，且保留其余字段语义
    let upstream_body: serde_json::Value = serde_json::from_slice(&upstream.last_body.lock().unwrap()).unwrap();
    assert_eq!(upstream_body["model"], "up-main");
    assert_eq!(upstream_body["temperature"], 0.2);
    assert_eq!(upstream_body["messages"][0]["content"], "hi");
    // 上游鉴权头（假上游把请求头转成小写保存）
    assert_eq!(upstream.last_auth.lock().unwrap().as_str(), "bearer sk-upstream");

    let records = gateway.records();
    assert_eq!(records.len(), 1);
    let record = &records[0];
    assert_eq!(record.status, "success");
    assert_eq!(record.endpoint, "/v1/chat/completions");
    assert_eq!(record.protocol, "chat");
    assert!(record.is_stream);
    assert_eq!(record.requested_model, "alias-chat");
    assert_eq!(record.upstream_model.as_deref(), Some("up-main"));
    assert_eq!(record.channel_name.as_deref(), Some("A"));
    assert_eq!(record.input_tokens, Some(11));
    assert_eq!(record.output_tokens, Some(6));
    assert_eq!(record.total_tokens, Some(17));
    assert_eq!(record.token_source.as_deref(), Some("usage"));
    assert_eq!(record.speed_source.as_deref(), Some("usage"));
    assert!(record.ttft_ms.unwrap() >= 0);
    assert!(record.generation_ms.unwrap() >= 0);
    assert!(record.output_tps.unwrap() > 0.0);
    assert!(record.retry_reason.is_none());
}

#[test]
fn non_stream_failover_switches_on_5xx_and_keeps_retry_reason() {
    let failing = spawn_upstream(|_, _| FakeResponse::json(503, r#"{"error":{"message":"upstream overloaded"}}"#));
    let healthy = spawn_upstream(|_, _| {
        FakeResponse::json(
            200,
            r#"{"id":"chatcmpl-2","model":"b-model","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}"#,
        )
    });
    let config = GatewayConfig {
        enabled: true,
        channels: vec![
            channel("a", "A", failing.port, &["a-model"]),
            channel("b", "B", healthy.port, &["b-model"]),
        ],
        models: vec![route("m", &[("a", Some("a-model")), ("b", Some("b-model"))])],
        ..GatewayConfig::default()
    };
    let gateway = start_gateway(&config, &Secrets::default());
    let (status, _, body) = gateway.post_json("/v1/chat/completions", r#"{"model":"m","messages":[]}"#);
    assert_eq!(status, 200, "{body}");
    assert!(body.contains("chatcmpl-2"));
    assert_eq!(failing.hits.load(Ordering::SeqCst), 1);
    assert_eq!(healthy.hits.load(Ordering::SeqCst), 1);
    let records = gateway.records();
    assert_eq!(records.len(), 1);
    let record = &records[0];
    assert_eq!(record.status, "success");
    assert_eq!(record.channel_name.as_deref(), Some("B"));
    assert_eq!(record.upstream_model.as_deref(), Some("b-model"));
    assert!(!record.is_stream);
    // 非流式：TTFT 为响应头参考值，Generation 与 TPS 不落库
    assert!(record.ttft_ms.is_some());
    assert!(record.generation_ms.is_none());
    assert!(record.output_tps.is_none());
    assert!(record.speed_source.is_none());
    assert_eq!(record.input_tokens, Some(5));
    assert_eq!(record.output_tokens, Some(2));
    assert_eq!(record.token_source.as_deref(), Some("usage"));
    let retry = record.retry_reason.clone().unwrap();
    assert!(retry.contains("A:") && retry.contains("503"), "{retry}");
}

#[test]
fn quota_429_marks_cooldown_and_later_requests_skip_exhausted_channel() {
    let exhausted = spawn_upstream(|_, _| {
        FakeResponse::json(429, r#"{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}"#)
    });
    let healthy = spawn_upstream(|_, _| {
        FakeResponse::json(200, r#"{"id":"x","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}"#)
    });
    let config = GatewayConfig {
        enabled: true,
        channels: vec![
            channel("a", "A", exhausted.port, &["a-model"]),
            channel("b", "B", healthy.port, &["b-model"]),
        ],
        models: vec![route("m", &[("a", None), ("b", None)])],
        ..GatewayConfig::default()
    };
    let gateway = start_gateway(&config, &Secrets::default());
    for round in 0..2 {
        let (status, _, body) = gateway.post_json("/v1/chat/completions", r#"{"model":"m"}"#);
        assert_eq!(status, 200, "round {round}: {body}");
    }
    // 第一次命中 A 的配额错误后冷却，第二次直接走 B
    assert_eq!(exhausted.hits.load(Ordering::SeqCst), 1);
    assert_eq!(healthy.hits.load(Ordering::SeqCst), 2);
}

#[test]
fn relay_errors_are_not_retried_and_protocol_lock_reports_mismatch() {
    let unauthorized = spawn_upstream(|_, _| FakeResponse::json(401, r#"{"error":{"message":"bad key"}}"#));
    let second = spawn_upstream(|_, _| FakeResponse::json(200, r#"{"id":"x"}"#));
    let config = GatewayConfig {
        enabled: true,
        channels: vec![
            channel("a", "A", unauthorized.port, &["a-model"]),
            channel("b", "B", second.port, &["b-model"]),
        ],
        models: vec![route("m", &[("a", None), ("b", None)])],
        ..GatewayConfig::default()
    };
    let gateway = start_gateway(&config, &Secrets::default());
    let (status, head, body) = gateway.post_json("/v1/chat/completions", r#"{"model":"m"}"#);
    assert_eq!(status, 401, "head={head} body={body} records={:?}", gateway.records_at_least(1));
    assert!(body.contains("bad key"));
    assert_eq!(second.hits.load(Ordering::SeqCst), 0);
    let record = &gateway.records_at_least(1)[0];
    assert_eq!(record.status, "failed");
    assert_eq!(record.http_status, Some(401));
    assert_eq!(record.channel_name.as_deref(), Some("A"));

    // 协议锁定：渠道仅支持 Responses，用 Chat 入口调用时明确提示
    let locked = spawn_upstream(|_, _| FakeResponse::sse(200, CHAT_SSE));
    let mut locked_channel = channel("r", "R", locked.port, &["r-model"]);
    locked_channel.protocol_mode = ProtocolMode::Responses;
    let config = GatewayConfig {
        enabled: true,
        channels: vec![locked_channel],
        models: vec![route("m", &[("r", None)])],
        ..GatewayConfig::default()
    };
    let gateway = start_gateway(&config, &Secrets::default());
    let (status, _, body) = gateway.post_json("/v1/chat/completions", r#"{"model":"m","stream":true}"#);
    assert_eq!(status, 400);
    assert!(body.contains("protocol_mismatch"));
    assert_eq!(locked.hits.load(Ordering::SeqCst), 0);
    assert_eq!(gateway.records_at_least(1)[0].status, "rejected");
}

#[test]
fn responses_streaming_uses_sticky_channel_and_rejects_stateful_failover() {
    let failing_first = spawn_upstream(|_, _| FakeResponse::json(500, "first down"));
    let responses_upstream = spawn_upstream(|index, body| {
        let text = String::from_utf8_lossy(body).to_string();
        if index >= 2 && text.contains("previous_response_id") {
            return FakeResponse::json(500, r#"{"error":{"message":"state lost"}}"#);
        }
        FakeResponse::sse(
            200,
            &[
                "event: response.created\ndata: {\"response\":{\"id\":\"resp_1\",\"model\":\"resp-model\",\"status\":\"in_progress\"}}\n\n",
                "event: response.output_text.delta\ndata: {\"item_id\":\"item_1\",\"delta\":\"hello\"}\n\n",
                "event: response.completed\ndata: {\"response\":{\"id\":\"resp_1\",\"model\":\"resp-model\",\"status\":\"completed\",\"usage\":{\"input_tokens\":4,\"output_tokens\":2,\"total_tokens\":6}}}\n\n",
            ],
        )
    });
    let config = GatewayConfig {
        enabled: true,
        channels: vec![
            channel("a", "A", failing_first.port, &["a-model"]),
            channel("b", "B", responses_upstream.port, &["resp-model"]),
        ],
        models: vec![route("resp-alias", &[("a", None), ("b", None)])],
        ..GatewayConfig::default()
    };
    let gateway = start_gateway(&config, &Secrets::default());
    let body = r#"{"model":"resp-alias","stream":true,"input":"hi"}"#;
    let (status, _, response) = gateway.post_json("/v1/responses", body);
    assert_eq!(status, 200, "{response}");
    assert!(response.contains("response.output_text.delta"));
    assert!(response.contains("response.completed"));
    // 首次：A 失败后切到 B，并记录 resp_1 → B
    assert_eq!(failing_first.hits.load(Ordering::SeqCst), 1);
    assert_eq!(responses_upstream.hits.load(Ordering::SeqCst), 1);
    let first = &gateway.records_at_least(1)[0];
    assert_eq!(first.status, "success");
    assert_eq!(first.channel_name.as_deref(), Some("B"));
    assert_eq!(first.protocol, "responses");
    assert_eq!(first.input_tokens, Some(4));
    assert_eq!(first.output_tokens, Some(2));

    // 第二次带 previous_response_id：粘性直达 B（A 不再被调用）
    let follow_up = r#"{"model":"resp-alias","stream":true,"input":"more","previous_response_id":"resp_1"}"#;
    let (status, _, response) = gateway.post_json("/v1/responses", follow_up);
    assert_eq!(status, 200, "{response}");
    assert_eq!(failing_first.hits.load(Ordering::SeqCst), 1);
    assert_eq!(responses_upstream.hits.load(Ordering::SeqCst), 2);

    // 第三次：映射渠道失败，有状态请求不跨渠道切换 → 502
    let (status, _, response) = gateway.post_json("/v1/responses", follow_up);
    assert_eq!(status, 502);
    assert!(response.contains("stateful_channel_unavailable"), "{response}");
    assert_eq!(failing_first.hits.load(Ordering::SeqCst), 1);
    assert_eq!(responses_upstream.hits.load(Ordering::SeqCst), 3);
    let latest = &gateway.records_at_least(3)[0];
    assert_eq!(latest.status, "failed");
    assert!(latest.error_message.clone().unwrap().contains("不跨渠道切换"));
}

#[test]
fn responses_incomplete_is_recorded_as_success_with_reason() {
    let upstream = spawn_upstream(|_, _| {
        FakeResponse::sse(
            200,
            &[
                "event: response.output_text.delta\ndata: {\"item_id\":\"item_1\",\"delta\":\"partial\"}\n\n",
                "event: response.incomplete\ndata: {\"response\":{\"id\":\"resp_2\",\"status\":\"incomplete\",\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"usage\":{\"input_tokens\":3,\"output_tokens\":1,\"total_tokens\":4}}}\n\n",
            ],
        )
    });
    let config = GatewayConfig {
        enabled: true,
        channels: vec![channel("a", "A", upstream.port, &["m"])],
        models: vec![route("m", &[("a", None)])],
        ..GatewayConfig::default()
    };
    let gateway = start_gateway(&config, &Secrets::default());
    let (status, _, response) = gateway.post_json("/v1/responses", r#"{"model":"m","stream":true,"input":"hi"}"#);
    assert_eq!(status, 200, "{response}");
    assert!(response.contains("response.incomplete"));
    let record = &gateway.records_at_least(1)[0];
    assert_eq!(record.status, "success");
    assert_eq!(record.error_message.as_deref(), Some("incomplete: max_output_tokens"));
    assert_eq!(record.output_tokens, Some(1));
}

#[test]
fn security_auth_models_and_health_behave_like_calmbar() {
    let upstream = spawn_upstream(|_, _| FakeResponse::json(200, r#"{"id":"x"}"#));
    let config = GatewayConfig {
        enabled: true,
        channels: vec![channel("a", "A", upstream.port, &["a-model"])],
        models: vec![
            route("alias-one", &[("a", None)]),
            route("alias-two", &[("a", None)]),
        ],
        ..GatewayConfig::default()
    };
    let mut secrets = Secrets::default();
    secrets.server_key = "local-secret".into();
    let gateway = start_gateway(&config, &secrets);

    // /health 不需要鉴权
    let (status, _, body) = gateway.request("GET", "/health", &[], "");
    assert_eq!(status, 200);
    assert!(body.contains("\"status\":\"ok\"") && body.contains("\"models\":2"));

    // 未带密钥 → 401，并落库为 rejected
    let (status, _, body) = gateway.request("GET", "/v1/models", &[], "");
    assert_eq!(status, 401);
    assert!(body.contains("invalid_api_key"));
    // 错误密钥 → 401
    let (status, _, _) = gateway.request("GET", "/v1/models", &[("Authorization", "Bearer wrong")], "");
    assert_eq!(status, 401);
    // 正确密钥 → 200，模型列表为别名
    let (status, _, body) = gateway.request("GET", "/v1/models", &[("Authorization", "Bearer local-secret")], "");
    assert_eq!(status, 200);
    assert!(body.contains("\"id\":\"alias-one\"") && body.contains("\"id\":\"alias-two\""));
    assert!(body.contains("\"owned_by\":\"clipnest\""));
    // 省略 /v1 前缀的 /models 也能访问
    let (status, _, _) = gateway.request("GET", "/models", &[("Authorization", "Bearer local-secret")], "");
    assert_eq!(status, 200);

    // 浏览器跨源防护
    let (status, _, _) = gateway.request("GET", "/v1/models", &[("Authorization", "Bearer local-secret"), ("Origin", "https://evil.example")], "");
    assert_eq!(status, 403);
    let (status, _, _) = gateway.request("GET", "/v1/models", &[("Authorization", "Bearer local-secret"), ("Sec-Fetch-Site", "cross-site")], "");
    assert_eq!(status, 403);
    let (status, _, _) = gateway.request("GET", "/v1/models", &[("Authorization", "Bearer local-secret"), ("Host", "evil.example")], "");
    assert_eq!(status, 403);
    // OPTIONS 不提供预检
    let (status, _, _) = gateway.request("OPTIONS", "/v1/chat/completions", &[("Authorization", "Bearer local-secret")], "");
    assert_eq!(status, 405);
    // Content-Type 非 JSON → 415
    let (status, _, _) = gateway.request(
        "POST",
        "/v1/chat/completions",
        &[("Authorization", "Bearer local-secret"), ("Content-Type", "text/plain")],
        r#"{"model":"alias-one"}"#,
    );
    assert_eq!(status, 415);
    // 未知模型 → 404，并提示可用模型
    let (status, _, body) = gateway.post_json_auth("/v1/chat/completions", r#"{"model":"missing"}"#, "local-secret");
    assert_eq!(status, 404);
    assert!(body.contains("model_not_found") && body.contains("alias-one"));
    // 未知路径 → 404
    let (status, _, _) = gateway.request("GET", "/v1/unknown", &[("Authorization", "Bearer local-secret")], "");
    assert_eq!(status, 404);
    // 401 记录为 rejected，不计入统计
    let rejected = gateway.records_at_least(4).iter().filter(|record| record.status == "rejected").count();
    assert!(rejected >= 3);
    assert_eq!(upstream.hits.load(Ordering::SeqCst), 0);
}

impl GatewayHarness {
    fn post_json_auth(&self, path: &str, body: &str, key: &str) -> (u16, String, String) {
        let auth = format!("Bearer {key}");
        self.request("POST", path, &[("Authorization", auth.as_str())], body)
    }
}

#[test]
fn keep_alive_serves_multiple_requests_on_one_connection() {
    let upstream = spawn_upstream(|_, _| {
        FakeResponse::json(200, r#"{"id":"x","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}"#)
    });
    let config = GatewayConfig {
        enabled: true,
        channels: vec![channel("a", "A", upstream.port, &["m"])],
        models: vec![route("m", &[("a", None)])],
        ..GatewayConfig::default()
    };
    let gateway = start_gateway(&config, &Secrets::default());
    let mut stream = TcpStream::connect(("127.0.0.1", gateway.port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let body = r#"{"model":"m"}"#;
    let first = format!(
        "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(first.as_bytes()).unwrap();
    // 读取第一个响应（按 Content-Length）
    let mut buffer = Vec::new();
    let mut temp = [0u8; 1024];
    let header_end = loop {
        let n = stream.read(&mut temp).unwrap();
        buffer.extend_from_slice(&temp[..n]);
        if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&buffer[..header_end]).to_lowercase();
    assert!(head.contains("connection: keep-alive"), "{head}");
    let length: usize = head
        .lines()
        .find_map(|line| line.strip_prefix("content-length:"))
        .and_then(|value| value.trim().parse().ok())
        .unwrap();
    while buffer.len() < header_end + length {
        let n = stream.read(&mut temp).unwrap();
        buffer.extend_from_slice(&temp[..n]);
    }
    assert_eq!(parse_response(&buffer).0, 200);
    // 同一连接继续发第二个请求
    let second = "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    stream.write_all(second.as_bytes()).unwrap();
    let mut rest = Vec::new();
    stream.read_to_end(&mut rest).unwrap();
    let (status, _, body) = parse_response(&rest);
    assert_eq!(status, 200);
    assert!(body.contains("\"status\":\"ok\""));
}

#[test]
fn config_view_never_leaks_secrets() {
    let mut config = GatewayConfig {
        enabled: true,
        channels: vec![channel("c1", "A", 8317, &["m"])],
        models: vec![route("alias", &[("c1", None)])],
        ..GatewayConfig::default()
    };
    config.port = 8317;
    let mut secrets = Secrets::default();
    secrets.server_key = "server-secret-9876".into();
    secrets.api_keys.insert("c1".into(), "sk-channel-secret-abcd".into());
    let view = view_from(config, &secrets, true);
    let json = serde_json::to_string(&view).unwrap();
    assert!(json.contains("\"hasServerKey\":true"));
    assert!(json.contains("••••9876"));
    assert!(json.contains("••••abcd"));
    assert!(!json.contains("server-secret"));
    assert!(!json.contains("sk-channel-secret"));
    assert!(json.contains("\"endpoint\":\"http://127.0.0.1:8317/v1\""));
    assert!(view.issues.is_empty());
}

#[test]
fn active_guard_rejects_requests_over_limit() {
    let counter = Arc::new(AtomicUsize::new(0));
    let mut guards = Vec::new();
    for _ in 0..processor::MAX_ACTIVE_REQUESTS {
        guards.push(processor::ActiveGuard::acquire(counter.clone()).unwrap());
    }
    assert!(processor::ActiveGuard::acquire(counter.clone()).is_none());
    guards.pop();
    assert!(processor::ActiveGuard::acquire(counter.clone()).is_some());
}

#[test]
fn staging_guard_tracks_and_releases_bytes() {
    let counter = Arc::new(AtomicUsize::new(0));
    {
        let mut guard = processor::StagingGuard::new(counter.clone());
        guard.add(100);
        assert_eq!(counter.load(Ordering::SeqCst), 100);
        guard.release();
        assert_eq!(counter.load(Ordering::SeqCst), 0);
        guard.add(50);
    }
    assert_eq!(counter.load(Ordering::SeqCst), 0);
    let _ = Instant::now();
}
