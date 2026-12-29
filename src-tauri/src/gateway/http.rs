// 本机回环 HTTP/1.1 服务：仅监听 127.0.0.1，自行解析请求行、头部与 chunked 请求体，
// 支持 Keep-Alive、SSE 分块响应与客户端断开检测；协议层与业务处理分层，便于单测。
use crate::gateway::failover::error_payload;
use crate::gateway::processor::{self, GatewayContext};
use std::{
    collections::HashMap,
    io::{ErrorKind, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex, RwLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub const MAX_HEADER_BYTES: usize = 32 * 1024;
pub const MAX_HEADER_COUNT: usize = 100;
pub const MAX_BODY_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_CONNECTIONS: usize = 64;
pub const MAX_REQUESTS_PER_CONNECTION: usize = 1000;
const HEADER_TIMEOUT: Duration = Duration::from_secs(15);
const BODY_TIMEOUT: Duration = Duration::from_secs(60);
const KEEP_ALIVE_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const WRITE_TIMEOUT: Duration = Duration::from_secs(60);

// ---------- 请求 / 响应模型 ----------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub query: String,
    pub version: String,
    /// 头部名统一小写；重复头部以 ", " 合并
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
    pub keep_alive: bool,
}

impl HttpRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
}

pub fn status_text(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        402 => "Payment Required",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Entity",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        451 => "Unavailable For Legal Reasons",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Unknown",
    }
}

// ---------- 请求解析（纯函数，便于单测） ----------

#[derive(Debug, PartialEq, Eq)]
pub enum ParseOutcome {
    /// 请求完整
    Request(HttpRequest, usize),
    /// 数据不足，需要继续读取
    NeedMore,
    /// 协议错误：状态码与提示（连接随即关闭）
    Error { status: u16, message: String },
}

#[derive(Debug, PartialEq, Eq)]
enum ChunkedOutcome {
    Incomplete,
    TooLarge,
    Invalid,
    Complete { body: Vec<u8>, consumed: usize },
}

fn find_header_end(buffer: &[u8]) -> Option<(usize, usize)> {
    let crlf = buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|pos| (pos, pos + 4));
    let lf = buffer
        .windows(2)
        .position(|window| window == b"\n\n")
        .map(|pos| (pos, pos + 2));
    match (crlf, lf) {
        (Some(a), Some(b)) => Some(if a.0 <= b.0 { a } else { b }),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn decode_chunked(data: &[u8], max_body: usize) -> ChunkedOutcome {
    let mut cursor = 0usize;
    let mut body = Vec::new();
    loop {
        let Some(line_end) = data[cursor..]
            .windows(2)
            .position(|window| window == b"\r\n")
            .map(|pos| cursor + pos)
        else {
            return ChunkedOutcome::Incomplete;
        };
        let size_line = String::from_utf8_lossy(&data[cursor..line_end]);
        let size_text = size_line.split(';').next().unwrap_or("").trim().to_string();
        let Ok(size) = usize::from_str_radix(&size_text, 16) else {
            return ChunkedOutcome::Invalid;
        };
        let after_line = line_end + 2;
        if size == 0 {
            // 0\r\n 之后是可选 trailer，以空行结束
            if data.len() >= after_line + 2 && &data[after_line..after_line + 2] == b"\r\n" {
                return ChunkedOutcome::Complete {
                    body,
                    consumed: after_line + 2,
                };
            }
            if let Some(end) = data[after_line..]
                .windows(4)
                .position(|window| window == b"\r\n\r\n")
                .map(|pos| after_line + pos + 4)
            {
                return ChunkedOutcome::Complete {
                    body,
                    consumed: end,
                };
            }
            return ChunkedOutcome::Incomplete;
        }
        if size > max_body || body.len() + size > max_body {
            return ChunkedOutcome::TooLarge;
        }
        if data.len() < after_line + size + 2 {
            return ChunkedOutcome::Incomplete;
        }
        body.extend_from_slice(&data[after_line..after_line + size]);
        let terminator = after_line + size;
        if &data[terminator..terminator + 2] != b"\r\n" {
            return ChunkedOutcome::Invalid;
        }
        cursor = terminator + 2;
    }
}

/// 尝试从缓冲区解析一个完整请求；返回消费的字节数由调用方从缓冲区移除。
pub fn parse_request(buffer: &[u8]) -> ParseOutcome {
    let Some((header_end, body_start)) = find_header_end(buffer) else {
        if buffer.len() > MAX_HEADER_BYTES {
            return ParseOutcome::Error {
                status: 431,
                message: "请求头超过 32KB 限制".into(),
            };
        }
        return ParseOutcome::NeedMore;
    };
    if header_end > MAX_HEADER_BYTES {
        return ParseOutcome::Error {
            status: 431,
            message: "请求头超过 32KB 限制".into(),
        };
    }
    let Ok(header_text) = std::str::from_utf8(&buffer[..header_end]) else {
        return ParseOutcome::Error {
            status: 400,
            message: "请求头不是合法 UTF-8".into(),
        };
    };
    let mut lines = header_text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line));
    let Some(request_line) = lines.next().filter(|line| !line.is_empty()) else {
        return ParseOutcome::Error {
            status: 400,
            message: "缺少请求行".into(),
        };
    };
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() != 3 {
        return ParseOutcome::Error {
            status: 400,
            message: "请求行格式错误".into(),
        };
    }
    let method = parts[0].to_ascii_uppercase();
    let target = parts[1];
    let version = parts[2];
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return ParseOutcome::Error {
            status: 400,
            message: "不支持的 HTTP 版本".into(),
        };
    }

    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some(colon) = line.find(':') else {
            return ParseOutcome::Error {
                status: 400,
                message: "请求头格式错误".into(),
            };
        };
        let name = line[..colon].trim().to_ascii_lowercase();
        if name.is_empty() {
            return ParseOutcome::Error {
                status: 400,
                message: "请求头名称为空".into(),
            };
        }
        let value = line[colon + 1..].trim().to_string();
        headers
            .entry(name)
            .and_modify(|existing| {
                existing.push_str(", ");
                existing.push_str(&value);
            })
            .or_insert(value);
    }
    if headers.len() > MAX_HEADER_COUNT {
        return ParseOutcome::Error {
            status: 431,
            message: "请求头数量过多".into(),
        };
    }

    let (path, query) = match target.split_once('?') {
        Some((path, query)) => (path.to_string(), query.to_string()),
        None => (target.to_string(), String::new()),
    };

    let content_length = match headers.get("content-length") {
        Some(value) => match value.trim().parse::<i64>() {
            Ok(number) if number >= 0 => Some(number as usize),
            _ => {
                return ParseOutcome::Error {
                    status: 400,
                    message: "Content-Length 非法".into(),
                }
            }
        },
        None => None,
    };
    let transfer_encoding = headers.get("transfer-encoding").map(|value| value.to_lowercase());
    if content_length.is_some() && transfer_encoding.is_some() {
        return ParseOutcome::Error {
            status: 400,
            message: "Content-Length 与 Transfer-Encoding 不能同时存在".into(),
        };
    }

    let body;
    let consumed;
    if let Some(encoding) = transfer_encoding.as_deref() {
        if encoding.contains("chunked") {
            match decode_chunked(&buffer[body_start..], MAX_BODY_BYTES) {
                ChunkedOutcome::Incomplete => {
                    if buffer.len() > MAX_BODY_BYTES + MAX_HEADER_BYTES {
                        return ParseOutcome::Error {
                            status: 413,
                            message: "请求体超过 20MB 限制".into(),
                        };
                    }
                    return ParseOutcome::NeedMore;
                }
                ChunkedOutcome::TooLarge => {
                    return ParseOutcome::Error {
                        status: 413,
                        message: "请求体超过 20MB 限制".into(),
                    }
                }
                ChunkedOutcome::Invalid => {
                    return ParseOutcome::Error {
                        status: 400,
                        message: "chunked 请求体格式错误".into(),
                    }
                }
                ChunkedOutcome::Complete { body: decoded, consumed: chunk_consumed } => {
                    body = decoded;
                    consumed = body_start + chunk_consumed;
                }
            }
        } else {
            return ParseOutcome::Error {
                status: 400,
                message: "不支持的 Transfer-Encoding".into(),
            };
        }
    } else if let Some(length) = content_length {
        if length > MAX_BODY_BYTES {
            return ParseOutcome::Error {
                status: 413,
                message: "请求体超过 20MB 限制".into(),
            };
        }
        if buffer.len() < body_start + length {
            return ParseOutcome::NeedMore;
        }
        body = buffer[body_start..body_start + length].to_vec();
        consumed = body_start + length;
    } else {
        body = Vec::new();
        consumed = body_start;
    }

    let keep_alive = match headers.get("connection").map(|value| value.to_lowercase()) {
        Some(connection) if connection.contains("close") => false,
        Some(connection) if connection.contains("keep-alive") => true,
        _ => version == "HTTP/1.1",
    };

    ParseOutcome::Request(
        HttpRequest {
            method,
            path,
            query,
            version: version.to_string(),
            headers,
            body,
            keep_alive,
        },
        consumed,
    )
}

// ---------- 连接 ----------

pub enum ReadOutcome {
    Request(HttpRequest),
    Eof,
    Error { status: u16, message: String },
}

enum ReadFail {
    Timeout,
    Io,
}

pub struct HttpConnection {
    stream: TcpStream,
    buffer: Vec<u8>,
    closed: bool,
    keep_alive: bool,
    first_request: bool,
}

impl HttpConnection {
    pub fn new(stream: TcpStream) -> Self {
        let _ = stream.set_nodelay(true);
        let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
        Self {
            stream,
            buffer: Vec::new(),
            closed: false,
            keep_alive: false,
            first_request: true,
        }
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn close(&mut self) {
        if !self.closed {
            self.closed = true;
            let _ = self.stream.shutdown(std::net::Shutdown::Both);
        }
    }

    fn read_more(&mut self, deadline: Instant) -> Result<usize, ReadFail> {
        let now = Instant::now();
        if now >= deadline {
            return Err(ReadFail::Timeout);
        }
        let remaining = (deadline - now).min(Duration::from_millis(500)).max(Duration::from_millis(1));
        let _ = self.stream.set_read_timeout(Some(remaining));
        let mut temp = [0u8; 8192];
        match self.stream.read(&mut temp) {
            Ok(0) => Ok(0),
            Ok(count) => {
                self.buffer.extend_from_slice(&temp[..count]);
                Ok(count)
            }
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) =>
            {
                Err(ReadFail::Timeout)
            }
            Err(_) => Err(ReadFail::Io),
        }
    }

    /// 读取一个完整请求。Keep-Alive 复用连接：首字节前等待 60s，开始收头后按 15s 慢速攻击超时。
    pub fn read_request(&mut self) -> ReadOutcome {
        let mut header_deadline: Option<Instant> = None;
        let wait_deadline = Instant::now()
            + if self.first_request {
                HEADER_TIMEOUT
            } else {
                KEEP_ALIVE_IDLE_TIMEOUT
            };
        loop {
            match parse_request(&self.buffer) {
                ParseOutcome::Request(request, consumed) => {
                    self.buffer.drain(..consumed);
                    self.first_request = false;
                    return ReadOutcome::Request(request);
                }
                ParseOutcome::Error { status, message } => {
                    return ReadOutcome::Error { status, message };
                }
                ParseOutcome::NeedMore => {
                    let headers_complete = find_header_end(&self.buffer).is_some();
                    if !headers_complete && self.buffer.len() > MAX_HEADER_BYTES {
                        return ReadOutcome::Error {
                            status: 431,
                            message: "请求头超过 32KB 限制".into(),
                        };
                    }
                    if self.buffer.is_empty() {
                        // 尚无任何字节：等待首字节，使用 Keep-Alive 空闲超时
                        match self.read_more(wait_deadline) {
                            Ok(0) => return ReadOutcome::Eof,
                            Ok(_) => {
                                header_deadline = Some(Instant::now() + HEADER_TIMEOUT);
                            }
                            Err(_) => return ReadOutcome::Eof,
                        }
                    } else {
                        let deadline = header_deadline
                            .unwrap_or_else(|| Instant::now() + if headers_complete { BODY_TIMEOUT } else { HEADER_TIMEOUT });
                        match self.read_more(deadline) {
                            Ok(0) => {
                                return ReadOutcome::Error {
                                    status: 400,
                                    message: "请求未完成连接已关闭".into(),
                                }
                            }
                            Ok(_) => {
                                // 已收齐头部后改用请求体超时（60s），否则保持头部 15s 超时
                                header_deadline = Some(
                                    Instant::now()
                                        + if headers_complete { BODY_TIMEOUT } else { HEADER_TIMEOUT },
                                );
                            }
                            Err(ReadFail::Timeout) => {
                                return ReadOutcome::Error {
                                    status: 408,
                                    message: if headers_complete {
                                        "请求体接收超时".into()
                                    } else {
                                        "请求头接收超时".into()
                                    },
                                };
                            }
                            Err(ReadFail::Io) => return ReadOutcome::Eof,
                        }
                    }
                }
            }
        }
    }

    // ---------- 响应 ----------

    fn write_all(&mut self, data: &[u8]) -> bool {
        if self.closed {
            return false;
        }
        match self.stream.write_all(data) {
            Ok(()) => true,
            Err(_) => {
                self.close();
                false
            }
        }
    }

    /// 非流式响应：带 Content-Length；keep-alive 时保持连接，否则写完关闭。
    pub fn respond(&mut self, status: u16, headers: &[(String, String)], body: &[u8]) -> bool {
        let mut final_headers = filter_hop_by_hop(headers);
        if !final_headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("content-type"))
        {
            final_headers.push(("Content-Type".into(), "application/json; charset=utf-8".into()));
        }
        final_headers.push(("Content-Length".into(), body.len().to_string()));
        final_headers.push((
            "Connection".into(),
            if self.keep_alive { "keep-alive".into() } else { "close".into() },
        ));
        let head = build_head(status, &final_headers);
        let mut payload = head.into_bytes();
        payload.extend_from_slice(body);
        let ok = self.write_all(&payload);
        if !ok || !self.keep_alive {
            self.close();
            return false;
        }
        true
    }

    /// 流式响应头：Transfer-Encoding: chunked，响应结束即关闭连接。
    pub fn start_stream(&mut self, status: u16, headers: &[(String, String)]) -> bool {
        let mut final_headers = filter_hop_by_hop(headers);
        final_headers.push(("Transfer-Encoding".into(), "chunked".into()));
        final_headers.push(("Cache-Control".into(), "no-cache".into()));
        final_headers.push(("Connection".into(), "close".into()));
        self.keep_alive = false;
        let head = build_head(status, &final_headers);
        self.write_all(head.as_bytes())
    }

    pub fn write_stream_chunk(&mut self, data: &[u8]) -> bool {
        if data.is_empty() {
            return !self.closed;
        }
        let mut payload = format!("{:x}\r\n", data.len()).into_bytes();
        payload.extend_from_slice(data);
        payload.extend_from_slice(b"\r\n");
        self.write_all(&payload)
    }

    pub fn end_stream(&mut self) {
        let _ = self.write_all(b"0\r\n\r\n");
        self.close();
    }
}

fn filter_hop_by_hop(headers: &[(String, String)]) -> Vec<(String, String)> {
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
                    | "host"
            )
        })
        .cloned()
        .collect()
}

fn build_head(status: u16, headers: &[(String, String)]) -> String {
    let mut head = format!("HTTP/1.1 {status} {}\r\n", status_text(status));
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    head
}

// ---------- 监听器 ----------

pub struct ServerHandle {
    port: u16,
    stop: Arc<AtomicBool>,
    connections: Arc<Mutex<HashMap<u64, TcpStream>>>,
    context: Arc<RwLock<Arc<GatewayContext>>>,
    thread: Option<JoinHandle<()>>,
}

impl ServerHandle {
    pub fn start(port: u16, context: GatewayContext) -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
            .map_err(|error| format!("监听 127.0.0.1:{port} 失败：{error}"))?;
        let port = listener
            .local_addr()
            .map(|address| address.port())
            .unwrap_or(port);
        listener
            .set_nonblocking(true)
            .map_err(|error| format!("无法配置监听：{error}"))?;
        let stop = Arc::new(AtomicBool::new(false));
        let connections: Arc<Mutex<HashMap<u64, TcpStream>>> = Arc::new(Mutex::new(HashMap::new()));
        let active_connections = Arc::new(AtomicUsize::new(0));
        let context = Arc::new(RwLock::new(Arc::new(context)));
        let next_id = Arc::new(AtomicU64::new(1));

        let accept_stop = stop.clone();
        let accept_connections = connections.clone();
        let accept_active = active_connections.clone();
        let accept_context = context.clone();
        let accept_next_id = next_id.clone();
        let thread = thread::Builder::new()
            .name("gateway-server".into())
            .spawn(move || loop {
                if accept_stop.load(Ordering::SeqCst) {
                    break;
                }
                match listener.accept() {
                    Ok((stream, _)) => {
                        if accept_active.load(Ordering::SeqCst) >= MAX_CONNECTIONS {
                            drop(stream);
                            continue;
                        }
                        accept_active.fetch_add(1, Ordering::SeqCst);
                        let id = accept_next_id.fetch_add(1, Ordering::SeqCst);
                        if let Ok(clone) = stream.try_clone() {
                            accept_connections.lock().unwrap().insert(id, clone);
                        }
                        let connections = accept_connections.clone();
                        let active = accept_active.clone();
                        let context = accept_context.clone();
                        let stop = accept_stop.clone();
                        let _ = thread::Builder::new()
                            .name("gateway-conn".into())
                            .spawn(move || {
                                serve_connection(stream, context, &stop);
                                connections.lock().unwrap().remove(&id);
                                active.fetch_sub(1, Ordering::SeqCst);
                            });
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(20));
                    }
                    Err(_) => thread::sleep(Duration::from_millis(20)),
                }
            })
            .map_err(|error| format!("无法启动网关线程：{error}"))?;

        Ok(Self {
            port,
            stop,
            connections,
            context,
            thread: Some(thread),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// 配置变更但端口不变：替换请求使用的快照，不打断进行中的请求。
    pub fn update_context(&self, context: GatewayContext) {
        if let Ok(mut guard) = self.context.write() {
            *guard = Arc::new(context);
        }
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let connections: Vec<TcpStream> = self
            .connections
            .lock()
            .map(|map| map.values().filter_map(|s| s.try_clone().ok()).collect())
            .unwrap_or_default();
        for stream in connections {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

}

impl Drop for ServerHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

fn serve_connection(
    stream: TcpStream,
    context: Arc<RwLock<Arc<GatewayContext>>>,
    stop: &Arc<AtomicBool>,
) {
    let mut connection = HttpConnection::new(stream);
    let mut request_count = 0usize;
    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        match connection.read_request() {
            ReadOutcome::Request(request) => {
                request_count += 1;
                if request_count > MAX_REQUESTS_PER_CONNECTION {
                    connection.keep_alive = false;
                }
                connection.keep_alive = request.keep_alive && request_count <= MAX_REQUESTS_PER_CONNECTION;
                let current = context
                    .read()
                    .map(|guard| guard.clone())
                    .unwrap_or_else(|_| Arc::new(GatewayContext::disabled()));
                processor::process(&request, &mut connection, &current);
                if connection.is_closed() {
                    break;
                }
            }
            ReadOutcome::Eof => break,
            ReadOutcome::Error { status, message } => {
                let body = error_payload("invalid_request", "invalid_request_error", &message);
                connection.keep_alive = false;
                connection.respond(status, &[], &body);
                break;
            }
        }
    }
    connection.close();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request_bytes(raw: &str) -> &[u8] {
        raw.as_bytes()
    }

    #[test]
    fn parses_basic_request_and_headers() {
        let raw = request_bytes("POST /v1/chat/completions?x=1 HTTP/1.1\r\nHost: 127.0.0.1:8317\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}");
        match parse_request(raw) {
            ParseOutcome::Request(request, consumed) => {
                assert_eq!(consumed, raw.len());
                assert_eq!(request.method, "POST");
                assert_eq!(request.path, "/v1/chat/completions");
                assert_eq!(request.query, "x=1");
                assert_eq!(request.headers["host"], "127.0.0.1:8317");
                assert_eq!(request.body, b"{}");
                assert!(request.keep_alive);
            }
            other => panic!("unexpected {other:?}"),
        }
        // 头部未收齐
        assert_eq!(parse_request(b"GET /health HTTP/1.1\r\nHost: x\r\n"), ParseOutcome::NeedMore);
    }

    #[test]
    fn rejects_oversized_headers_duplicate_length_and_too_many_fields() {
        let big = format!("GET / HTTP/1.1\r\nX: {}\r\n\r\n", "a".repeat(MAX_HEADER_BYTES + 10));
        assert!(matches!(parse_request(big.as_bytes()), ParseOutcome::Error { status: 431, .. }));
        let many: String = (0..120).map(|i| format!("X-{i}: v\r\n")).collect();
        let raw = format!("GET / HTTP/1.1\r\n{many}\r\n");
        assert!(matches!(parse_request(raw.as_bytes()), ParseOutcome::Error { status: 431, .. }));
        // Content-Length 与 Transfer-Encoding 并存：请求走私防护
        let raw = b"POST / HTTP/1.1\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n";
        assert!(matches!(parse_request(raw), ParseOutcome::Error { status: 400, .. }));
        // 超过 20MB
        let raw = format!("POST / HTTP/1.1\r\nContent-Length: {}\r\n\r\n", MAX_BODY_BYTES + 1);
        assert!(matches!(parse_request(raw.as_bytes()), ParseOutcome::Error { status: 413, .. }));
    }

    #[test]
    fn decodes_chunked_body_and_rejects_invalid_chunks() {
        let raw = b"POST /v1/responses HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        match parse_request(raw) {
            ParseOutcome::Request(request, consumed) => {
                assert_eq!(request.body, b"hello world");
                assert_eq!(consumed, raw.len());
            }
            other => panic!("unexpected {other:?}"),
        }
        // 分块未收齐
        let partial = b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel";
        assert_eq!(parse_request(partial), ParseOutcome::NeedMore);
        // 非法长度行
        let invalid = b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nhello\r\n0\r\n\r\n";
        assert!(matches!(parse_request(invalid), ParseOutcome::Error { status: 400, .. }));
        // 缺少终结 chunk
        let unterminated = b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n";
        assert_eq!(parse_request(unterminated), ParseOutcome::NeedMore);
        // 单 chunk 与累计都受限
        let huge = format!(
            "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
            MAX_BODY_BYTES + 1
        );
        assert!(matches!(parse_request(huge.as_bytes()), ParseOutcome::Error { status: 413, .. }));
    }

    #[test]
    fn keep_alive_rules_follow_http_version_and_connection_header() {
        let raw = b"GET /health HTTP/1.0\r\n\r\n";
        match parse_request(raw) {
            ParseOutcome::Request(request, _) => assert!(!request.keep_alive),
            other => panic!("unexpected {other:?}"),
        }
        let raw = b"GET /health HTTP/1.1\r\nConnection: close\r\n\r\n";
        match parse_request(raw) {
            ParseOutcome::Request(request, _) => assert!(!request.keep_alive),
            other => panic!("unexpected {other:?}"),
        }
        let raw = b"GET /health HTTP/1.0\r\nConnection: keep-alive\r\n\r\n";
        match parse_request(raw) {
            ParseOutcome::Request(request, _) => assert!(request.keep_alive),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn status_text_and_header_filtering() {
        assert_eq!(status_text(200), "OK");
        assert_eq!(status_text(431), "Request Header Fields Too Large");
        let headers = vec![
            ("Content-Type".to_string(), "text/event-stream".to_string()),
            ("Connection".to_string(), "close".to_string()),
            ("Content-Encoding".to_string(), "gzip".to_string()),
            ("X-Upstream".to_string(), "1".to_string()),
        ];
        let filtered = filter_hop_by_hop(&headers);
        assert_eq!(filtered.len(), 2);
        assert!(filtered.iter().any(|(name, _)| name == "X-Upstream"));
    }
}
