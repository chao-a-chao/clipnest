// SSE 增量解析与旁路流分析：只观察事件内容做首内容判定、Token 估算与 usage 捕获，
// 不修改、不重组转发给客户端的原始字节。
use serde_json::Value;

const MAX_EVENT_BYTES: usize = 1_048_576;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
}

impl SseEvent {
    pub fn is_done(&self) -> bool {
        self.data.trim() == "[DONE]"
    }
}

/// 增量 SSE 解析器：支持跨 chunk 拆分、CRLF/CR/LF 三种换行、注释与多行 data。
pub struct SseParser {
    buffer: Vec<u8>,
    pending_cr: bool,
    last_event_id: Option<String>,
    max_event_bytes: usize,
    pub overflowed: bool,
}

impl Default for SseParser {
    fn default() -> Self {
        Self::new(MAX_EVENT_BYTES)
    }
}

impl SseParser {
    pub fn new(max_event_bytes: usize) -> Self {
        Self {
            buffer: Vec::new(),
            pending_cr: false,
            last_event_id: None,
            max_event_bytes,
            overflowed: false,
        }
    }

    pub fn feed(&mut self, data: &[u8]) -> Vec<SseEvent> {
        if self.overflowed {
            return Vec::new();
        }
        let mut normalized = Vec::with_capacity(data.len() + 1);
        for &byte in data {
            if self.pending_cr {
                self.pending_cr = false;
                normalized.push(b'\n');
                if byte == b'\n' {
                    continue;
                }
            }
            if byte == b'\r' {
                self.pending_cr = true;
                continue;
            }
            normalized.push(byte);
        }
        self.buffer.extend_from_slice(&normalized);

        let mut events = Vec::new();
        while let Some(pos) = find_subslice(&self.buffer, b"\n\n") {
            let block: Vec<u8> = self.buffer.drain(..pos + 2).take(pos).collect();
            if let Some(event) = self.parse_block(&block) {
                events.push(event);
            }
        }
        if self.buffer.len() > self.max_event_bytes {
            self.overflowed = true;
            self.buffer.clear();
            events.clear();
        }
        events
    }

    /// 流结束时冲刷最后一个未以空行结尾的事件。
    pub fn finish(&mut self) -> Vec<SseEvent> {
        if self.overflowed || self.buffer.is_empty() {
            return Vec::new();
        }
        let block = std::mem::take(&mut self.buffer);
        self.parse_block(&block).into_iter().collect()
    }

    fn parse_block(&mut self, block: &[u8]) -> Option<SseEvent> {
        if block.is_empty() {
            return None;
        }
        let text = std::str::from_utf8(block).ok()?;
        let mut event_name: Option<String> = None;
        let mut data_lines: Vec<&str> = Vec::new();
        let mut event_id: Option<String> = None;
        for line in text.split('\n') {
            if line.is_empty() || line.starts_with(':') {
                continue;
            }
            let (field, value) = match line.find(':') {
                Some(colon) => {
                    let value = &line[colon + 1..];
                    (&line[..colon], value.strip_prefix(' ').unwrap_or(value))
                }
                None => (line, ""),
            };
            match field {
                "event" => event_name = Some(value.to_string()),
                "data" => data_lines.push(value),
                "id" => {
                    event_id = Some(value.to_string());
                    self.last_event_id = Some(value.to_string());
                }
                _ => {}
            }
        }
        if data_lines.is_empty() && event_name.is_none() {
            return None;
        }
        Some(SseEvent {
            event: event_name,
            data: data_lines.join("\n"),
            id: event_id.or_else(|| self.last_event_id.clone()),
        })
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

// ---------- Token 估算 ----------

/// 轻量估算：CJK 按字计，拉丁按 4 字符 1 token，向上取整；已知对代码/JSON 偏差较大，属兜底口径。
pub fn estimate_tokens(text: &str) -> i64 {
    if text.is_empty() {
        return 0;
    }
    let mut cjk: i64 = 0;
    let mut other: i64 = 0;
    for scalar in text.chars() {
        if scalar as u32 >= 0x2E80 {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    cjk + (other + 3) / 4
}

pub fn estimate_input_tokens(body: &[u8]) -> i64 {
    match serde_json::from_slice::<Value>(body) {
        Ok(value) => estimate_tokens(&serde_json::to_string(&value).unwrap_or_default()),
        Err(_) => estimate_tokens(&String::from_utf8_lossy(body)),
    }
}

// ---------- 协议与用量 ----------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamProtocol {
    Chat,
    Responses,
}

impl StreamProtocol {
    pub fn from_endpoint(endpoint: &str) -> Option<Self> {
        match endpoint {
            "/v1/chat/completions" => Some(Self::Chat),
            "/v1/responses" => Some(Self::Responses),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Responses => "responses",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Usage {
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub total_tokens: Option<i64>,
}

impl Usage {
    pub fn merge(&mut self, payload: &serde_json::Map<String, Value>) {
        let input = valid_token(payload.get("input_tokens"))
            .or_else(|| valid_token(payload.get("prompt_tokens")));
        let output = valid_token(payload.get("output_tokens"))
            .or_else(|| valid_token(payload.get("completion_tokens")));
        let total = valid_token(payload.get("total_tokens"));
        if input.is_none() && output.is_none() && total.is_none() {
            return;
        }
        self.input_tokens = input.or(self.input_tokens);
        self.output_tokens = output.or(self.output_tokens);
        self.total_tokens = total.or(self.total_tokens);
    }
}

/// usage 字段只在合法（含 0）时采用；负数、非整数、超范围一律忽略并回退估算。
pub fn valid_token(value: Option<&Value>) -> Option<i64> {
    value
        .and_then(Value::as_i64)
        .filter(|number| (0..=1_000_000_000).contains(number))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamError {
    pub code: Option<String>,
    pub message: String,
}

impl StreamError {
    fn new(code: Option<String>, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamSignal {
    None,
    /// 首个有效输出：触发传输提交，同时开始统计打点。
    Commit,
    /// 仅触发传输提交（多模态等无法估算 Token 的增量事件），不触发统计打点。
    CommitTransport,
    /// 终止事件：没有有效输出时也需把暂存事件提交给客户端。
    Terminal,
    /// 上游错误事件。
    Error,
}

// ---------- 流内容分析 ----------

pub struct StreamAnalyzer {
    protocol: StreamProtocol,
    pub first_content_at: Option<std::time::Instant>,
    pub last_content_at: Option<std::time::Instant>,
    pub estimated_output_tokens: i64,
    pub usage: Option<Usage>,
    pub response_id: Option<String>,
    pub upstream_model: Option<String>,
    pub stream_error: Option<StreamError>,
    /// response.incomplete 的截断原因（如 max_output_tokens），落库到 error_message。
    pub incomplete_reason: Option<String>,
    pub is_terminal: bool,
    pub event_count: u64,
    /// 已通过 delta 累加过文本的 item，避免 output_item.done 重复计 token。
    delta_item_ids: std::collections::HashSet<String>,
}

impl StreamAnalyzer {
    pub fn new(protocol: StreamProtocol) -> Self {
        Self {
            protocol,
            first_content_at: None,
            last_content_at: None,
            estimated_output_tokens: 0,
            usage: None,
            response_id: None,
            upstream_model: None,
            stream_error: None,
            incomplete_reason: None,
            is_terminal: false,
            event_count: 0,
            delta_item_ids: std::collections::HashSet::new(),
        }
    }

    /// 已统计到首个有效输出（用于指标口径，不等同于传输提交）。
    pub fn has_stats_content(&self) -> bool {
        self.first_content_at.is_some()
    }

    pub fn consume(&mut self, event: &SseEvent, now: std::time::Instant) -> StreamSignal {
        self.event_count += 1;
        match self.protocol {
            StreamProtocol::Chat => self.consume_chat(event, now),
            StreamProtocol::Responses => self.consume_responses(event, now),
        }
    }

    fn consume_chat(&mut self, event: &SseEvent, now: std::time::Instant) -> StreamSignal {
        if event.is_done() {
            self.is_terminal = true;
            return StreamSignal::Terminal;
        }
        let Some(object) = json_object(&event.data) else {
            if self.first_content_at.is_some() {
                self.last_content_at = Some(now);
            }
            return StreamSignal::None;
        };
        self.capture_metadata(&object);

        if let Some(error) = object.get("error") {
            self.stream_error = Some(parse_error(error));
            self.is_terminal = true;
            return StreamSignal::Error;
        }
        if let Some(usage) = object.get("usage").and_then(Value::as_object) {
            self.merge_usage(usage);
        }

        let mut committed = false;
        let mut added_tokens: i64 = 0;
        if let Some(choices) = object.get("choices").and_then(Value::as_array) {
            for choice in choices {
                let Some(delta) = choice.get("delta").and_then(Value::as_object) else {
                    continue;
                };
                let mut pieces = String::new();
                for key in ["content", "reasoning_content", "reasoning"] {
                    if let Some(text) = delta.get(key).and_then(Value::as_str) {
                        pieces.push_str(text);
                    }
                }
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        if let Some(arguments) = call
                            .get("function")
                            .and_then(|function| function.get("arguments"))
                            .and_then(Value::as_str)
                        {
                            pieces.push_str(arguments);
                        }
                    }
                }
                if !pieces.is_empty() {
                    committed = true;
                    added_tokens += estimate_tokens(&pieces);
                }
            }
        }
        if committed {
            self.estimated_output_tokens += added_tokens;
            self.mark_content(now);
            return StreamSignal::Commit;
        }
        StreamSignal::None
    }

    fn consume_responses(&mut self, event: &SseEvent, now: std::time::Instant) -> StreamSignal {
        let name = event.event.as_deref().unwrap_or("");
        if name == "error" {
            let parsed = json_object(&event.data);
            self.stream_error = Some(
                parsed
                    .as_ref()
                    .map(|object| parse_error(object.get("error").unwrap_or(&Value::Null)))
                    .unwrap_or_else(|| StreamError::new(None, event.data.clone())),
            );
            self.is_terminal = true;
            return StreamSignal::Error;
        }
        let Some(object) = json_object(&event.data) else {
            return StreamSignal::None;
        };
        if let Some(response) = object.get("response").filter(|value| value.is_object()) {
            self.capture_metadata(response);
            if let Some(usage) = response.get("usage").and_then(Value::as_object) {
                self.merge_usage(usage);
            }
        }
        self.capture_metadata(&object);
        if let Some(usage) = object.get("usage").and_then(Value::as_object) {
            self.merge_usage(usage);
        }
        if let Some(error) = object.get("error") {
            if name != "response.incomplete" {
                self.stream_error = Some(parse_error(error));
                self.is_terminal = true;
                return StreamSignal::Error;
            }
        }

        let mut committed = false;
        let mut transport_only = false;
        let mut added_tokens: i64 = 0;

        match name {
            "response.output_text.delta"
            | "response.refusal.delta"
            | "response.reasoning_text.delta"
            | "response.function_call_arguments.delta"
            | "response.reasoning_summary_text.delta" => {
                if let Some(delta) = object.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        committed = true;
                        added_tokens += estimate_tokens(delta);
                        if let Some(item_id) = object.get("item_id").and_then(Value::as_str) {
                            self.delta_item_ids.insert(item_id.to_string());
                        }
                    }
                }
            }
            "response.output_item.done" | "response.output_item.added" => {
                if let Some(item) = object.get("item").and_then(Value::as_object) {
                    let text = extract_item_text(item);
                    if !text.is_empty() {
                        committed = true;
                        let item_id = item.get("id").and_then(Value::as_str);
                        if item_id
                            .map(|id| !self.delta_item_ids.contains(id))
                            .unwrap_or(true)
                        {
                            added_tokens += estimate_tokens(&text);
                        }
                    }
                }
            }
            "response.completed" | "response.incomplete" => {
                if let Some(response) = object.get("response").and_then(Value::as_object) {
                    if let Some(output) = response.get("output").and_then(Value::as_array) {
                        let text: String = output
                            .iter()
                            .filter_map(Value::as_object)
                            .map(extract_item_text)
                            .collect();
                        if !text.is_empty() {
                            committed = true;
                            if self.first_content_at.is_none() || self.event_count <= 1 {
                                added_tokens += estimate_tokens(&text);
                            }
                        }
                    }
                    let status = response.get("status").and_then(Value::as_str);
                    if name == "response.incomplete" {
                        let reason = response
                            .get("incomplete_details")
                            .and_then(|details| details.get("reason"))
                            .and_then(Value::as_str)
                            .unwrap_or("unknown");
                        self.incomplete_reason = Some(format!("incomplete: {reason}"));
                    } else if status == Some("failed") {
                        self.stream_error = Some(StreamError::new(None, "上游生成失败"));
                    }
                }
                self.is_terminal = true;
            }
            "response.failed" => {
                self.stream_error = Some(StreamError::new(None, "上游生成失败"));
                self.is_terminal = true;
                return StreamSignal::Error;
            }
            other => {
                // 多模态（音频 / 图像等）增量事件：原样透传并触发传输提交，但不计入 Token 与速度。
                if other.ends_with(".delta") {
                    transport_only = true;
                }
            }
        }

        if committed {
            self.estimated_output_tokens += added_tokens;
            self.mark_content(now);
            return StreamSignal::Commit;
        }
        if transport_only {
            return StreamSignal::CommitTransport;
        }
        if self.is_terminal {
            return StreamSignal::Terminal;
        }
        StreamSignal::None
    }

    /// 只在 usage 含合法字段时写入，避免非法 usage 覆盖为「全空但存在」。
    fn merge_usage(&mut self, payload: &serde_json::Map<String, Value>) {
        let mut candidate = self.usage.clone().unwrap_or_default();
        candidate.merge(payload);
        if candidate.input_tokens.is_some()
            || candidate.output_tokens.is_some()
            || candidate.total_tokens.is_some()
        {
            self.usage = Some(candidate);
        }
    }

    fn mark_content(&mut self, now: std::time::Instant) {
        if self.first_content_at.is_none() {
            self.first_content_at = Some(now);
        }
        self.last_content_at = Some(now);
    }

    fn capture_metadata(&mut self, object: &Value) {
        if self.response_id.is_none() {
            if let Some(id) = object.get("id").and_then(Value::as_str) {
                self.response_id = Some(id.to_string());
            }
        }
        if self.upstream_model.is_none() {
            if let Some(model) = object.get("model").and_then(Value::as_str) {
                self.upstream_model = Some(model.to_string());
            }
        }
    }
}

fn parse_error(value: &Value) -> StreamError {
    if let Some(object) = value.as_object() {
        let message = object
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("上游返回错误");
        let code = object
            .get("code")
            .and_then(Value::as_str)
            .or_else(|| object.get("type").and_then(Value::as_str))
            .map(str::to_string);
        return StreamError::new(code, message);
    }
    if let Some(text) = value.as_str() {
        return StreamError::new(None, text);
    }
    StreamError::new(None, "上游返回错误")
}

fn extract_item_text(item: &serde_json::Map<String, Value>) -> String {
    let mut pieces = String::new();
    if let Some(content) = item.get("content").and_then(Value::as_array) {
        for part in content {
            for key in ["text", "refusal"] {
                if let Some(text) = part.get(key).and_then(Value::as_str) {
                    pieces.push_str(text);
                }
            }
        }
    }
    for key in ["text", "arguments"] {
        if let Some(text) = item.get(key).and_then(Value::as_str) {
            pieces.push_str(text);
        }
    }
    if let Some(summary) = item.get("summary").and_then(Value::as_array) {
        for part in summary {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                pieces.push_str(text);
            }
        }
    }
    pieces
}

fn json_object(text: &str) -> Option<Value> {
    serde_json::from_str::<Value>(text).ok().filter(Value::is_object)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn parser_handles_crlf_split_chunks_comments_and_multiline_data() {
        let mut parser = SseParser::default();
        let events = parser.feed(b": ping\r\n\r\ndata: {\"a\":");
        assert!(events.is_empty());
        let events = parser.feed(b"1}\r\n\r\nevent: x\ndata: line1\ndata: line2\n\n");
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data, "{\"a\":1}");
        assert_eq!(events[1].event.as_deref(), Some("x"));
        assert_eq!(events[1].data, "line1\nline2");
        // 跨读取边界的 CRLF：CR 落在前一块末尾
        let events = parser.feed(b"data: tail\r");
        assert!(events.is_empty());
        let events = parser.feed(b"\n\r\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "tail");
        // 没有结尾空行的事件由 finish 冲刷
        assert!(parser.feed(b"data: [DONE]").is_empty());
        let tail = parser.finish();
        assert_eq!(tail.len(), 1);
        assert!(tail[0].is_done());
    }

    #[test]
    fn parser_skips_invalid_utf8_and_reports_overflow() {
        let mut parser = SseParser::new(32);
        let events = parser.feed(&[0xff, 0xfe, b'\n', b'\n']);
        assert!(events.is_empty());
        assert!(!parser.overflowed);
        let mut parser = SseParser::new(16);
        parser.feed(b"data: 0123456789012345678901234567890");
        assert!(parser.overflowed);
        assert!(parser.feed(b"\n\n").is_empty());
    }

    #[test]
    fn token_estimator_matches_heuristic() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("hello"), 2); // ceil(5/4)
        assert_eq!(estimate_tokens("你好"), 2);
        assert_eq!(estimate_tokens("你好abcd"), 3); // 2 + ceil(4/4)
        assert_eq!(estimate_input_tokens(br#"{"model":"x","input":"hi"}"#), 7);
        assert!(estimate_input_tokens(r#"{"input":"你好"}"#.as_bytes()) >= 2);
    }

    #[test]
    fn chat_analyzer_commits_on_content_and_captures_usage() {
        let mut analyzer = StreamAnalyzer::new(StreamProtocol::Chat);
        let t0 = Instant::now();
        // role-only chunk 不提交
        let role = SseEvent { event: None, data: r#"{"id":"cmpl-1","model":"m1","choices":[{"delta":{"role":"assistant"}}]}"#.into(), id: None };
        assert_eq!(analyzer.consume(&role, t0), StreamSignal::None);
        assert!(!analyzer.has_stats_content());
        // 心跳注释由解析器丢弃；空事件不提交
        let empty = SseEvent { event: None, data: "{}".into(), id: None };
        assert_eq!(analyzer.consume(&empty, t0), StreamSignal::None);
        // 首段内容提交并打点
        let content = SseEvent { event: None, data: r#"{"choices":[{"delta":{"content":"你好"}}]}"#.into(), id: None };
        assert_eq!(analyzer.consume(&content, t0 + Duration::from_millis(120)), StreamSignal::Commit);
        assert_eq!(analyzer.first_content_at, Some(t0 + Duration::from_millis(120)));
        assert_eq!(analyzer.estimated_output_tokens, 2);
        assert_eq!(analyzer.response_id.as_deref(), Some("cmpl-1"));
        assert_eq!(analyzer.upstream_model.as_deref(), Some("m1"));
        // reasoning_content 与 tool_calls 参数计入输出估算
        let reasoning = SseEvent { event: None, data: r#"{"choices":[{"delta":{"reasoning_content":"ab","tool_calls":[{"function":{"arguments":"cd"}}]}}]}"#.into(), id: None };
        assert_eq!(analyzer.consume(&reasoning, t0 + Duration::from_millis(220)), StreamSignal::Commit);
        assert_eq!(analyzer.estimated_output_tokens, 3); // + ceil(4/4)
        // usage 帧与 [DONE]
        let usage = SseEvent { event: None, data: r#"{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":0,"total_tokens":10}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&usage, t0 + Duration::from_millis(230)), StreamSignal::None);
        let captured = analyzer.usage.clone().unwrap();
        assert_eq!(captured.input_tokens, Some(10));
        assert_eq!(captured.output_tokens, Some(0)); // 合法 0 保留
        let done = SseEvent { event: None, data: "[DONE]".into(), id: None };
        assert_eq!(analyzer.consume(&done, t0 + Duration::from_millis(240)), StreamSignal::Terminal);
    }

    #[test]
    fn chat_analyzer_reports_error_and_ignores_invalid_usage() {
        let mut analyzer = StreamAnalyzer::new(StreamProtocol::Chat);
        let t0 = Instant::now();
        let bad_usage = SseEvent { event: None, data: r#"{"choices":[{"delta":{"content":"x"}}],"usage":{"prompt_tokens":-1,"completion_tokens":2.5}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&bad_usage, t0), StreamSignal::Commit);
        assert!(analyzer.usage.is_none());
        let error = SseEvent { event: None, data: r#"{"error":{"message":"boom","code":"server_error"}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&error, t0), StreamSignal::Error);
        let captured = analyzer.stream_error.clone().unwrap();
        assert_eq!(captured.message, "boom");
        assert_eq!(captured.code.as_deref(), Some("server_error"));
        assert!(analyzer.is_terminal);
    }

    #[test]
    fn responses_analyzer_handles_deltas_terminal_and_incomplete() {
        let mut analyzer = StreamAnalyzer::new(StreamProtocol::Responses);
        let t0 = Instant::now();
        let created = SseEvent { event: Some("response.created".into()), data: r#"{"response":{"id":"resp_1","model":"gpt-x","status":"in_progress"}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&created, t0), StreamSignal::None);
        let added = SseEvent { event: Some("response.output_item.added".into()), data: r#"{"item":{"id":"item_1","type":"message","content":[]}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&added, t0), StreamSignal::None);
        let delta = SseEvent { event: Some("response.output_text.delta".into()), data: r#"{"item_id":"item_1","delta":"hello"}"#.into(), id: None };
        assert_eq!(analyzer.consume(&delta, t0 + Duration::from_millis(50)), StreamSignal::Commit);
        assert_eq!(analyzer.estimated_output_tokens, 2);
        // done 里的同一 item 不重复计 token
        let done = SseEvent { event: Some("response.output_item.done".into()), data: r#"{"item":{"id":"item_1","content":[{"type":"output_text","text":"hello"}]}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&done, t0 + Duration::from_millis(80)), StreamSignal::Commit);
        assert_eq!(analyzer.estimated_output_tokens, 2);
        let completed = SseEvent { event: Some("response.completed".into()), data: r#"{"response":{"id":"resp_1","model":"gpt-x","status":"completed","usage":{"input_tokens":7,"output_tokens":5,"total_tokens":12}}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&completed, t0 + Duration::from_millis(100)), StreamSignal::Terminal);
        let usage = analyzer.usage.clone().unwrap();
        assert_eq!(usage.input_tokens, Some(7));
        assert_eq!(usage.output_tokens, Some(5));
        assert_eq!(analyzer.response_id.as_deref(), Some("resp_1"));

        // incomplete：成功终止并记录截断原因
        let mut analyzer = StreamAnalyzer::new(StreamProtocol::Responses);
        let incomplete = SseEvent { event: Some("response.incomplete".into()), data: r#"{"response":{"id":"resp_2","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"content":[{"text":"partial"}]}]}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&incomplete, t0), StreamSignal::Commit);
        assert_eq!(analyzer.incomplete_reason.as_deref(), Some("incomplete: max_output_tokens"));
        assert!(analyzer.stream_error.is_none());

        // failed：终止并记录错误
        let mut analyzer = StreamAnalyzer::new(StreamProtocol::Responses);
        let failed = SseEvent { event: Some("response.failed".into()), data: r#"{"response":{"status":"failed"}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&failed, t0), StreamSignal::Error);
        assert!(analyzer.stream_error.is_some());
    }

    #[test]
    fn responses_multimodal_delta_commits_transport_without_stats() {
        let mut analyzer = StreamAnalyzer::new(StreamProtocol::Responses);
        let t0 = Instant::now();
        let audio = SseEvent { event: Some("response.audio.delta".into()), data: r#"{"delta":"AAAA"}"#.into(), id: None };
        assert_eq!(analyzer.consume(&audio, t0), StreamSignal::CommitTransport);
        assert!(!analyzer.has_stats_content());
        assert_eq!(analyzer.estimated_output_tokens, 0);
        // 只有状态事件与 completed 时返回 Terminal，由处理器兜底提交暂存事件
        let mut analyzer = StreamAnalyzer::new(StreamProtocol::Responses);
        let completed = SseEvent { event: Some("response.completed".into()), data: r#"{"response":{"id":"r","status":"completed","output":[]}}"#.into(), id: None };
        assert_eq!(analyzer.consume(&completed, t0), StreamSignal::Terminal);
        assert!(!analyzer.has_stats_content());
    }
}
