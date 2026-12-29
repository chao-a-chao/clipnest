// 渠道连接测试：GET <base_url>/models，验证端点可达与接口延迟 RTT；
// 独立超时（连接 10s / 响应 15s / 响应体 1MB），不计入请求统计与速率图。
use crate::gateway::config::{AuthHeaderStyle, Channel};
use crate::gateway::upstream::{build_proxy, make_url, CONNECT_TIMEOUT};
use serde_json::Value;
use std::io::Read;
use std::time::{Duration, Instant};

const MAX_TEST_BODY: usize = 1_048_576;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(15);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TestOutcome {
    pub latency_ms: i64,
    pub models: Vec<String>,
}

/// 只验证 /models 端点可达与延迟，不代表 Chat / Responses 端点可用或模型兼容。
pub fn fetch_models(
    channel: &Channel,
    api_key: &str,
    proxy_password: &str,
) -> Result<TestOutcome, String> {
    let url = make_url(&channel.base_url, "/models").ok_or("Base URL 无效，无法拼接 /models")?;
    let started = Instant::now();
    let mut builder = ureq::config::Config::builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .accept_encoding("identity")
        .user_agent("ClipNest/AIGateway")
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_recv_response(Some(RESPONSE_TIMEOUT))
        .timeout_per_read(Some(RESPONSE_TIMEOUT))
        .timeout_global(Some(TOTAL_TIMEOUT));
    #[cfg(windows)]
    {
        builder = builder.tls_config(
            ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        );
    }
    if let Some(proxy) = build_proxy(&channel.proxy, proxy_password) {
        builder = builder.proxy(Some(proxy));
    }
    let agent = builder.build().new_agent();
    let mut request = agent
        .get(&url)
        .header("Accept", "application/json")
        .header("Accept-Encoding", "identity")
        .header("User-Agent", "ClipNest/AIGateway");
    if !api_key.trim().is_empty() {
        request = match channel.auth_header {
            AuthHeaderStyle::Bearer => request.header("Authorization", format!("Bearer {}", api_key.trim())),
            AuthHeaderStyle::ApiKey => request.header("api-key", api_key.trim()),
            AuthHeaderStyle::XApiKey => request.header("x-api-key", api_key.trim()),
        };
    }
    let mut response = request.call().map_err(map_test_error)?;
    let status = response.status().as_u16();
    let latency_ms = started.elapsed().as_millis() as i64;
    let body = response
        .body_mut()
        .with_config()
        .limit((MAX_TEST_BODY + 1) as u64)
        .read_to_vec()
        .map_err(|_| "读取 /models 响应失败".to_string())?;
    if body.len() > MAX_TEST_BODY {
        return Err("响应体超过 1 MB，已中止测试".into());
    }
    if !(200..300).contains(&status) {
        let detail = body_snippet(&body);
        return Err(if detail.is_empty() {
            format!("上游返回 HTTP {status}")
        } else {
            format!("上游返回 HTTP {status}：{detail}")
        });
    }
    Ok(TestOutcome {
        latency_ms,
        models: parse_models(&body),
    })
}

fn map_test_error(error: ureq::Error) -> String {
    match error {
        ureq::Error::Timeout(_) => "连接测试超时（连接 10 秒 / 响应 15 秒）".into(),
        other => format!("无法连接上游：{other}"),
    }
}

/// 兼容 OpenAI `{data:[{id}]}`、`{models:[{id}]}` 以及纯字符串数组三种返回格式。
pub fn parse_models(body: &[u8]) -> Vec<String> {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = Vec::new();
    match &value {
        Value::Array(items) => {
            for item in items {
                if let Some(text) = item.as_str() {
                    ids.push(text.to_string());
                } else if let Some(text) = item.get("id").and_then(Value::as_str) {
                    ids.push(text.to_string());
                }
            }
        }
        Value::Object(object) => {
            let list = object
                .get("data")
                .and_then(Value::as_array)
                .or_else(|| object.get("models").and_then(Value::as_array));
            if let Some(list) = list {
                for item in list {
                    if let Some(text) = item
                        .get("id")
                        .and_then(Value::as_str)
                        .or_else(|| item.get("name").and_then(Value::as_str))
                    {
                        ids.push(text.to_string());
                    }
                }
            }
        }
        _ => {}
    }
    let mut seen = std::collections::HashSet::new();
    let mut models: Vec<String> = ids
        .into_iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty() && seen.insert(id.clone()))
        .collect();
    models.sort();
    models
}

fn body_snippet(body: &[u8]) -> String {
    if body.is_empty() {
        return String::new();
    }
    let head = &body[..body.len().min(4096)];
    let text = String::from_utf8_lossy(head);
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > 300 {
        let prefix: String = collapsed.chars().take(300).collect();
        format!("{prefix}…")
    } else {
        collapsed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::config::{ProtocolMode, ProxyConfig};
    use std::{
        io::Write,
        net::TcpListener,
        thread,
    };

    #[test]
    fn parses_all_three_models_payload_shapes() {
        assert_eq!(
            parse_models(br#"{"object":"list","data":[{"id":"gpt-4o"},{"id":"deepseek-chat"},{"id":"gpt-4o"},{"id":"  "}]}"#),
            vec!["deepseek-chat".to_string(), "gpt-4o".to_string()]
        );
        assert_eq!(
            parse_models(br#"{"models":[{"name":"qwen-plus"},{"id":"qwen-max"}]}"#),
            vec!["qwen-max".to_string(), "qwen-plus".to_string()]
        );
        assert_eq!(parse_models(br#"["b","a"]"#), vec!["a".to_string(), "b".to_string()]);
        assert!(parse_models(b"not json").is_empty());
        assert!(parse_models(br#"{"data":[]}"#).is_empty());
    }

    #[test]
    fn connection_test_reports_latency_models_and_http_errors() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            for (status, reason) in [(200u16, "200 OK"), (401u16, "401 Unauthorized")] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buffer = [0u8; 4096];
                let _ = stream.read(&mut buffer);
                let body = if status == 200 {
                    r#"{"data":[{"id":"m2"},{"id":"m1"}]}"#
                } else {
                    r#"{"error":{"message":"invalid api key"}}"#
                };
                let response = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        let channel = Channel {
            id: "c1".into(),
            name: "Local".into(),
            base_url: format!("http://127.0.0.1:{port}/v1"),
            models: vec!["m".into()],
            auth_header: AuthHeaderStyle::Bearer,
            enabled: true,
            protocol_mode: ProtocolMode::Auto,
            proxy: ProxyConfig::default(),
        };
        let outcome = fetch_models(&channel, "sk-test", "").unwrap();
        assert_eq!(outcome.models, vec!["m1".to_string(), "m2".to_string()]);
        assert!(outcome.latency_ms >= 0);
        let error = fetch_models(&channel, "sk-bad", "").unwrap_err();
        assert!(error.contains("401"));
        assert!(error.contains("invalid api key"));
        server.join().unwrap();
    }

    #[test]
    fn invalid_base_url_fails_fast() {
        let channel = Channel {
            base_url: "ftp://bad".into(),
            ..Channel::default()
        };
        assert!(fetch_models(&channel, "", "").unwrap_err().contains("Base URL 无效"));
    }
}
