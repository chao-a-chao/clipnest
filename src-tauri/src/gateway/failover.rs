// 故障判定、切换决策与统一错误体：决定一次上游失败是切换下一渠道、原样透传还是中止。
use crate::gateway::sse::StreamProtocol;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureKind {
    ConnectFailed,
    FirstContentTimeout,
    IdleTimeout,
    UpstreamHttp,
    UpstreamJsonError,
    UpstreamRedirect,
    ResponseTooLarge,
    PrecommitBufferExceeded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureAction {
    /// 有剩余渠道时切换，否则向客户端透传最后一次错误
    NextChannel,
    /// 直接返回给客户端，不重试
    Relay,
}

#[derive(Clone, Debug)]
pub struct Failure {
    pub kind: FailureKind,
    pub action: FailureAction,
    pub http_status: Option<u16>,
    pub message: String,
    pub mark_quota_cooldown: bool,
    pub upstream_body: Option<Vec<u8>>,
}

impl Failure {
    pub fn new(kind: FailureKind, action: FailureAction, message: impl Into<String>) -> Self {
        Self {
            kind,
            action,
            http_status: None,
            message: message.into(),
            mark_quota_cooldown: false,
            upstream_body: None,
        }
    }

    pub fn with_status(mut self, status: u16) -> Self {
        self.http_status = Some(status);
        self
    }

    pub fn with_body(mut self, body: Vec<u8>) -> Self {
        self.upstream_body = Some(body);
        self
    }

    pub fn with_quota(mut self, quota: bool) -> Self {
        self.mark_quota_cooldown = quota;
        self
    }
}

const QUOTA_KEYWORDS: &[&str] = &[
    "quota",
    "insufficient_quota",
    "billing",
    "credit",
    "balance",
    "余额",
    "配额",
    "欠费",
    "exhausted",
    "exceeded your current quota",
];

pub fn contains_quota_keyword(lowercased: &str) -> bool {
    QUOTA_KEYWORDS
        .iter()
        .any(|keyword| lowercased.contains(keyword))
}

/// 判断错误体是否属于额度耗尽：同时看 JSON 结构化错误码与文本关键词。
pub fn is_quota_error(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body);
    if contains_quota_keyword(&text.to_lowercase()) {
        return true;
    }
    if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&text) {
        if let Some(error) = object.get("error").and_then(Value::as_object) {
            for key in ["code", "type"] {
                if let Some(value) = error.get(key).and_then(Value::as_str) {
                    if contains_quota_keyword(&value.to_lowercase()) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn snippet(body: &[u8], limit: usize) -> String {
    let text = String::from_utf8_lossy(body);
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > limit {
        let head: String = collapsed.chars().take(limit).collect();
        format!("{head}…")
    } else {
        collapsed
    }
}

pub struct ErrorClassifier;

impl ErrorClassifier {
    /// 按「HTTP 状态码 + 错误体结构化错误码」两级分类：
    /// - 连接类 / 408 / 429 / 5xx / 402 / 3xx / 403 配额类：切换下一渠道（配额类同时打冷却标记）
    /// - 400 / 401 / 403（非配额）/ 404 / 413 / 415 / 422 / 451：原样透传，不重试
    /// - 2xx 但响应体带 error 字段：视为上游业务错误并切换
    pub fn classify(status: u16, body: &[u8], upstream_url: Option<&str>) -> Failure {
        let text = String::from_utf8_lossy(body);
        let lower = text.to_lowercase();
        match status {
            200..=299 => {
                if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&text) {
                    if let Some(error) = object.get("error") {
                        let message = error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("上游返回错误响应")
                            .to_string();
                        return Failure::new(FailureKind::UpstreamJsonError, FailureAction::NextChannel, message)
                            .with_status(status)
                            .with_quota(is_quota_error(body))
                            .with_body(body.to_vec());
                    }
                }
                Failure::new(FailureKind::UpstreamHttp, FailureAction::Relay, "")
                    .with_status(status)
                    .with_body(body.to_vec())
            }
            300..=399 => Failure::new(
                FailureKind::UpstreamRedirect,
                FailureAction::NextChannel,
                format!("上游返回重定向（{status}）"),
            )
            .with_status(status)
            .with_body(body.to_vec()),
            402 => Failure::new(
                FailureKind::UpstreamHttp,
                FailureAction::NextChannel,
                "渠道配额耗尽（402）",
            )
            .with_status(status)
            .with_quota(true)
            .with_body(body.to_vec()),
            408 => Failure::new(
                FailureKind::UpstreamHttp,
                FailureAction::NextChannel,
                "上游请求超时（408）",
            )
            .with_status(status)
            .with_body(body.to_vec()),
            429 => {
                let quota = is_quota_error(body);
                Failure::new(
                    FailureKind::UpstreamHttp,
                    FailureAction::NextChannel,
                    if quota { "渠道配额耗尽（429）" } else { "上游限流（429）" },
                )
                .with_status(status)
                .with_quota(quota)
                .with_body(body.to_vec())
            }
            500..=599 => {
                let detail = snippet(body, 300);
                Failure::new(
                    FailureKind::UpstreamHttp,
                    FailureAction::NextChannel,
                    if detail.is_empty() {
                        format!("上游服务异常（{status}）")
                    } else {
                        format!("上游服务异常（{status}）：{detail}")
                    },
                )
                .with_status(status)
                .with_body(body.to_vec())
            }
            400 | 401 | 403 | 404 | 413 | 415 | 422 | 451 => {
                // 403 可能是余额/配额问题：命中配额特征时切换并冷却，其余（权限、Key 错误）直接透传
                if status == 403 && (is_quota_error(body) || lower.contains("quota")) {
                    return Failure::new(
                        FailureKind::UpstreamHttp,
                        FailureAction::NextChannel,
                        "渠道配额耗尽（403）",
                    )
                    .with_status(status)
                    .with_quota(true)
                    .with_body(body.to_vec());
                }
                let detail = snippet(body, 300);
                let mut message = if detail.is_empty() {
                    format!("上游拒绝请求（{status}）")
                } else {
                    format!("上游拒绝请求（{status}）：{detail}")
                };
                // 404 常见于 Base URL 填错，带上实际请求地址便于自查
                if let Some(url) = upstream_url {
                    message.push_str(&format!("（请求地址：{url}）"));
                }
                Failure::new(FailureKind::UpstreamHttp, FailureAction::Relay, message)
                    .with_status(status)
                    .with_body(body.to_vec())
            }
            _ => Failure::new(
                FailureKind::UpstreamHttp,
                FailureAction::Relay,
                format!("上游返回 {status}"),
            )
            .with_status(status)
            .with_body(body.to_vec()),
        }
    }

    /// 把 ureq 的传输错误映射为切换/透传决策。
    pub fn classify_transport(error: &ureq::Error, has_committed: bool) -> Failure {
        use ureq::Error;
        use ureq::Timeout;
        match error {
            Error::Timeout(timeout) => match timeout {
                Timeout::Connect | Timeout::Resolve => {
                    Failure::new(FailureKind::ConnectFailed, FailureAction::NextChannel, "连接上游超时")
                }
                Timeout::RecvResponse => Failure::new(
                    FailureKind::FirstContentTimeout,
                    FailureAction::NextChannel,
                    "首内容超时",
                ),
                Timeout::PerRead if has_committed => Failure::new(
                    FailureKind::IdleTimeout,
                    FailureAction::Relay,
                    "上游生成超时",
                ),
                Timeout::PerRead => Failure::new(
                    FailureKind::FirstContentTimeout,
                    FailureAction::NextChannel,
                    "首内容超时",
                ),
                _ if has_committed => Failure::new(
                    FailureKind::IdleTimeout,
                    FailureAction::Relay,
                    "上游生成超时",
                ),
                _ => Failure::new(FailureKind::ConnectFailed, FailureAction::NextChannel, "上游超时"),
            },
            Error::Io(io) => {
                if matches!(
                    io.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) {
                    return if has_committed {
                        Failure::new(FailureKind::IdleTimeout, FailureAction::Relay, "上游生成超时")
                    } else {
                        Failure::new(FailureKind::FirstContentTimeout, FailureAction::NextChannel, "首内容超时")
                    };
                }
                Failure::new(
                    FailureKind::ConnectFailed,
                    FailureAction::NextChannel,
                    format!("上游连接失败：{io}"),
                )
            }
            other => Failure::new(
                FailureKind::ConnectFailed,
                FailureAction::NextChannel,
                format!("上游连接失败：{other}"),
            ),
        }
    }

    pub fn timeout(kind: FailureKind, has_committed: bool) -> Failure {
        let message = match kind {
            FailureKind::FirstContentTimeout => "首内容超时",
            FailureKind::IdleTimeout => "上游生成超时",
            _ => "上游连接超时",
        };
        Failure::new(
            kind,
            if has_committed {
                FailureAction::Relay
            } else {
                FailureAction::NextChannel
            },
            message,
        )
    }
}

/// 统一错误体：与 OpenAI SDK 的错误解析格式兼容。
pub fn error_payload(code: &str, error_type: &str, message: &str) -> Vec<u8> {
    let value = json!({
        "error": {
            "message": message,
            "type": error_type,
            "code": code
        }
    });
    serde_json::to_vec(&value).unwrap_or_default()
}

/// 流式响应已提交后发生上游错误时写入的流内错误事件。
pub fn stream_error_event(protocol: StreamProtocol, code: &str, message: &str) -> Vec<u8> {
    let payload = serde_json::to_string(&json!({
        "error": {
            "message": message,
            "type": "upstream_error",
            "code": code
        }
    }))
    .unwrap_or_else(|_| "{\"error\":{\"message\":\"upstream error\"}}".into());
    match protocol {
        StreamProtocol::Chat => format!("data: {payload}\n\ndata: [DONE]\n\n").into_bytes(),
        StreamProtocol::Responses => format!("event: error\ndata: {payload}\n\n").into_bytes(),
    }
}

/// 毫秒计时辅助。
pub fn elapsed_ms(start: std::time::Instant, end: std::time::Instant) -> i64 {
    end.saturating_duration_since(start)
        .min(Duration::from_secs(24 * 60 * 60))
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_retryable_and_relay_status_codes() {
        // 5xx 切换
        let failure = ErrorClassifier::classify(500, b"internal boom", None);
        assert_eq!(failure.action, FailureAction::NextChannel);
        assert!(failure.message.contains("500"));
        // 429 瞬时限流：切换但不冷却
        let failure = ErrorClassifier::classify(429, br#"{"error":{"code":"rate_limit_exceeded","message":"too many requests"}}"#, None);
        assert_eq!(failure.action, FailureAction::NextChannel);
        assert!(!failure.mark_quota_cooldown);
        // 429 配额耗尽：切换并冷却
        let failure = ErrorClassifier::classify(429, br#"{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}"#, None);
        assert_eq!(failure.action, FailureAction::NextChannel);
        assert!(failure.mark_quota_cooldown);
        // 402 配额
        assert!(ErrorClassifier::classify(402, b"", None).mark_quota_cooldown);
        // 408 切换
        assert_eq!(ErrorClassifier::classify(408, b"", None).action, FailureAction::NextChannel);
        // 3xx 不跟随、按连接类切换
        let failure = ErrorClassifier::classify(302, b"", None);
        assert_eq!(failure.kind, FailureKind::UpstreamRedirect);
        assert_eq!(failure.action, FailureAction::NextChannel);
        // 401 / 400 / 404 透传不切换
        for status in [400, 401, 404, 413, 415, 422, 451] {
            let failure = ErrorClassifier::classify(status, br#"{"error":{"message":"bad"}}"#, Some("https://x/v1/chat/completions"));
            assert_eq!(failure.action, FailureAction::Relay, "status {status}");
            assert!(failure.message.contains("请求地址"));
        }
    }

    #[test]
    fn classifies_403_by_error_body_and_2xx_error_json() {
        let quota = ErrorClassifier::classify(403, br#"{"error":{"message":"account quota exhausted"}}"#, None);
        assert_eq!(quota.action, FailureAction::NextChannel);
        assert!(quota.mark_quota_cooldown);
        let denied = ErrorClassifier::classify(403, br#"{"error":{"message":"permission denied"}}"#, None);
        assert_eq!(denied.action, FailureAction::Relay);
        assert!(!denied.mark_quota_cooldown);
        // 2xx 但 body 是 error JSON
        let failure = ErrorClassifier::classify(200, br#"{"error":{"message":"model not found"}}"#, None);
        assert_eq!(failure.kind, FailureKind::UpstreamJsonError);
        assert_eq!(failure.action, FailureAction::NextChannel);
        // 正常 2xx：可透传
        let ok = ErrorClassifier::classify(200, br#"{"id":"x"}"#, None);
        assert_eq!(ok.action, FailureAction::Relay);
        assert_eq!(ok.kind, FailureKind::UpstreamHttp);
    }

    #[test]
    fn payloads_are_openai_compatible() {
        let body = error_payload("model_not_found", "gateway_error", "模型 x 不存在");
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["error"]["code"], "model_not_found");
        assert_eq!(value["error"]["type"], "gateway_error");
        let chat = String::from_utf8(stream_error_event(StreamProtocol::Chat, "upstream_error", "boom")).unwrap();
        assert!(chat.starts_with("data: {"));
        assert!(chat.ends_with("data: [DONE]\n\n"));
        let responses = String::from_utf8(stream_error_event(StreamProtocol::Responses, "upstream_timeout", "slow")).unwrap();
        assert!(responses.starts_with("event: error\ndata: "));
    }

    #[test]
    fn transport_errors_map_to_timeout_kinds() {
        let failure = ErrorClassifier::classify_transport(&ureq::Error::Timeout(ureq::Timeout::Connect), false);
        assert_eq!(failure.kind, FailureKind::ConnectFailed);
        assert_eq!(failure.action, FailureAction::NextChannel);
        let failure = ErrorClassifier::classify_transport(&ureq::Error::Timeout(ureq::Timeout::PerRead), true);
        assert_eq!(failure.kind, FailureKind::IdleTimeout);
        assert_eq!(failure.action, FailureAction::Relay);
        let failure = ErrorClassifier::classify_transport(&ureq::Error::Timeout(ureq::Timeout::PerRead), false);
        assert_eq!(failure.kind, FailureKind::FirstContentTimeout);
        assert_eq!(failure.action, FailureAction::NextChannel);
    }
}
