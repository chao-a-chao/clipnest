// 截图与剪贴板图片翻译：图片和 OCR 始终在本机处理，只把识别出的文字发送到翻译服务。
// 默认使用免密钥公共通道（Google，失败时自动改用 MyMemory），也可在设置中配置自己的
// OpenAI 兼容接口、DeepL 或百度翻译密钥。配置与密钥分开保存，密钥文件仅当前用户可读。
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MAX_SEGMENTS: usize = 80;
const MAX_TOTAL_CHARS: usize = 8000;
const MAX_RESPONSE_BYTES: u64 = 2 * 1024 * 1024;
const GOOGLE_BATCH_CHARS: usize = 1500;
const MYMEMORY_CHUNK_BYTES: usize = 450;
const BAIDU_BATCH_BYTES: usize = 4500;

/// 保存的翻译配置。缺省使用免密钥通道，不会因为旧配置缺少字段而读取失败。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TranslateConfig {
    pub version: u32,
    pub auto_translate: bool,
    pub provider: String,
    pub endpoint: String,
    pub model: String,
    pub app_id: String,
    pub source: String,
    pub target: String,
    pub timeout_sec: u64,
    pub default_mode: String,
}

impl Default for TranslateConfig {
    fn default() -> Self {
        Self {
            version: 1,
            auto_translate: false,
            provider: "free".into(),
            endpoint: String::new(),
            model: String::new(),
            app_id: String::new(),
            source: "auto".into(),
            target: "auto".into(),
            timeout_sec: 15,
            default_mode: "compare".into(),
        }
    }
}

/// 返回给设置页的配置视图：只告知是否已保存密钥和末四位提示，绝不回传密钥本身。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigView {
    #[serde(flatten)]
    pub config: TranslateConfig,
    pub has_key: bool,
    pub key_hint: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateOutput {
    pub segments: Vec<String>,
    pub detected_source: Option<String>,
    pub provider: String,
}

#[derive(Debug, Clone, PartialEq)]
enum TError {
    Config(String),
    Auth,
    RateLimited,
    Quota,
    Timeout,
    Network,
    BadResponse,
    TooLong(String),
    Unsupported,
    Server(u16),
}

impl TError {
    fn message(&self) -> String {
        match self {
            Self::Config(message) => message.clone(),
            Self::Auth => "翻译服务鉴权失败，请检查 API Key 是否正确".into(),
            Self::RateLimited => "翻译请求过于频繁，请稍后重试".into(),
            Self::Quota => "翻译服务额度不足，请检查账户余额或配额".into(),
            Self::Timeout => "翻译请求超时，请检查网络后重试".into(),
            Self::Network => "无法连接翻译服务，请检查网络后重试".into(),
            Self::BadResponse => "翻译服务返回了无法解析的结果，请稍后重试".into(),
            Self::TooLong(detail) => format!("待翻译文字过长：{detail}"),
            Self::Unsupported => "当前翻译服务不支持所选语言".into(),
            Self::Server(code) => format!("翻译服务暂时不可用（HTTP {code}），请稍后重试"),
        }
    }
}

struct HttpReply {
    status: u16,
    body: String,
}

fn data_path(name: &str) -> Result<PathBuf, String> {
    dirs::data_dir()
        .map(|dir| dir.join(env!("CLIPNEST_IDENTIFIER")).join(name))
        .ok_or_else(|| "无法定位设置目录".to_string())
}

fn config_path() -> Result<PathBuf, String> {
    data_path("translate.json")
}

/// 密钥与普通配置分开存放；macOS / Linux 写入 0600 权限的私有文件。
fn secrets_path() -> Result<PathBuf, String> {
    data_path("translate-secrets.json")
}

fn persist_atomic(file: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = file.parent().ok_or("设置目录无效")?;
    fs::create_dir_all(parent).map_err(|_| "无法创建设置目录")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|_| "无法写入设置文件")?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o600));
        tmp.write_all(bytes).map_err(|_| "无法写入设置文件")?;
    }
    #[cfg(not(unix))]
    {
        use std::io::Write;
        tmp.write_all(bytes).map_err(|_| "无法写入设置文件")?;
    }
    tmp.as_file().sync_all().ok();
    tmp.persist(file).map_err(|_| "无法保存设置文件")?;
    Ok(())
}

fn read_config() -> TranslateConfig {
    config_path()
        .ok()
        .and_then(|path| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<TranslateConfig>(&bytes).ok())
        .map(sanitize_config)
        .unwrap_or_default()
}

fn read_secrets() -> HashMap<String, String> {
    secrets_path()
        .ok()
        .and_then(|path| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<HashMap<String, String>>(&bytes).ok())
        .unwrap_or_default()
}

fn write_secrets(map: &HashMap<String, String>) -> Result<(), String> {
    let path = secrets_path()?;
    let bytes = serde_json::to_vec(map).map_err(|_| "无法保存密钥")?;
    persist_atomic(&path, &bytes)
}

fn secret_for(provider: &str) -> Option<String> {
    read_secrets()
        .remove(provider)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn key_hint(secret: Option<&str>) -> String {
    match secret {
        Some(value) if !value.is_empty() => {
            let tail: String = value.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
            if value.chars().count() > 4 {
                format!("••••{tail}")
            } else {
                "••••".into()
            }
        }
        _ => String::new(),
    }
}

fn view(mut config: TranslateConfig) -> ConfigView {
    config = sanitize_config(config);
    let secret = secret_for(&config.provider);
    ConfigView {
        has_key: secret.is_some(),
        key_hint: key_hint(secret.as_deref()),
        config,
    }
}

fn sanitize_config(mut config: TranslateConfig) -> TranslateConfig {
    config.provider = config.provider.trim().to_lowercase();
    if !matches!(config.provider.as_str(), "free" | "openai" | "deepl" | "baidu") {
        config.provider = "free".into();
    }
    config.endpoint = config.endpoint.trim().to_string();
    config.model = config.model.trim().to_string();
    config.app_id = config.app_id.trim().to_string();
    config.source = normalize_lang(&config.source).unwrap_or_else(|| "auto".into());
    config.target = normalize_lang(&config.target).unwrap_or_else(|| "auto".into());
    config.timeout_sec = config.timeout_sec.clamp(5, 60);
    if config.default_mode != "translated" {
        config.default_mode = "compare".into();
    }
    config.version = 1;
    config
}

fn validate_config(config: &TranslateConfig) -> Result<(), String> {
    match config.provider.as_str() {
        "free" => Ok(()),
        "openai" => {
            if config.model.is_empty() {
                return Err("请填写模型名称（例如 deepseek-chat）".into());
            }
            if config.endpoint.is_empty() {
                return Err("请填写接口地址".into());
            }
            validate_endpoint(&config.endpoint)
        }
        "deepl" | "baidu" => {
            if !config.endpoint.is_empty() {
                validate_endpoint(&config.endpoint)?;
            }
            Ok(())
        }
        _ => Err("不支持的翻译服务".into()),
    }
}

/// 接口地址只接受 HTTPS，或本机地址（方便连接本机运行的兼容服务）。
fn validate_endpoint(endpoint: &str) -> Result<(), String> {
    let lower = endpoint.trim().to_ascii_lowercase();
    if lower.starts_with("https://") {
        return Ok(());
    }
    if lower.starts_with("http://") {
        let host = lower.trim_start_matches("http://").split(['/', ':']).next().unwrap_or("");
        if matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1") {
            return Ok(());
        }
    }
    Err("接口地址需以 https:// 开头（本机服务可用 http://localhost）".into())
}

// ---------- 语言识别与映射 ----------

fn normalize_lang(raw: &str) -> Option<String> {
    let value = raw.trim().to_ascii_lowercase().replace('_', "-");
    let lang = match value.as_str() {
        "" => return None,
        "auto" => "auto",
        "zh" | "zh-cn" | "zh-hans" | "zh-sg" | "cn" | "chs" => "zh-Hans",
        "zh-tw" | "zh-hant" | "zh-hk" | "cht" => "zh-Hant",
        "en" | "en-us" | "en-gb" => "en",
        "ja" | "jp" | "ja-jp" => "ja",
        "ko" | "kr" | "ko-kr" => "ko",
        "fr" | "fra" | "fr-fr" => "fr",
        "de" | "de-de" => "de",
        "es" | "spa" | "es-es" => "es",
        "ru" | "ru-ru" => "ru",
        _ => return None,
    };
    Some(lang.to_string())
}

/// 本地字符统计：不联网即可判断中英日韩俄，用于中英互译和 MyMemory 的源语言参数。
fn detect_lang(text: &str) -> &'static str {
    let (mut kana, mut hangul, mut han, mut cyrillic) = (0usize, 0usize, 0usize, 0usize);
    for ch in text.chars() {
        let code = ch as u32;
        if (0x3040..=0x30ff).contains(&code) {
            kana += 1;
        } else if (0xac00..=0xd7af).contains(&code) || (0x1100..=0x11ff).contains(&code) {
            hangul += 1;
        } else if (0x4e00..=0x9fff).contains(&code) || (0x3400..=0x4dbf).contains(&code) {
            han += 1;
        } else if (0x0400..=0x04ff).contains(&code) {
            cyrillic += 1;
        }
    }
    if kana > 0 {
        "ja"
    } else if hangul > 0 {
        "ko"
    } else if han > 0 {
        "zh-Hans"
    } else if cyrillic > 0 {
        "ru"
    } else {
        "en"
    }
}

/// 解析实际源语言和目标语言；target 为 auto 时按中英互译：中文译成英文，其他语言译成简体中文。
fn resolve_languages(text: &str, source: &str, target: &str) -> (String, String) {
    let resolved_source = match normalize_lang(source) {
        Some(lang) if lang != "auto" => lang,
        _ => detect_lang(text).to_string(),
    };
    let resolved_target = match normalize_lang(target) {
        Some(lang) if lang != "auto" => lang,
        _ => {
            if resolved_source.starts_with("zh") {
                "en".to_string()
            } else {
                "zh-Hans".to_string()
            }
        }
    };
    (resolved_source, resolved_target)
}

fn lang_name(lang: &str) -> &'static str {
    match lang {
        "zh-Hans" => "Simplified Chinese",
        "zh-Hant" => "Traditional Chinese",
        "en" => "English",
        "ja" => "Japanese",
        "ko" => "Korean",
        "fr" => "French",
        "de" => "German",
        "es" => "Spanish",
        "ru" => "Russian",
        _ => "the target language",
    }
}

fn google_lang(lang: &str) -> &'static str {
    match lang {
        "zh-Hans" => "zh-CN",
        "zh-Hant" => "zh-TW",
        "en" => "en",
        "ja" => "ja",
        "ko" => "ko",
        "fr" => "fr",
        "de" => "de",
        "es" => "es",
        "ru" => "ru",
        _ => "auto",
    }
}

fn mymemory_lang(lang: &str) -> &'static str {
    match lang {
        "zh-Hans" => "zh-CN",
        "zh-Hant" => "zh-TW",
        "en" => "en",
        "ja" => "ja",
        "ko" => "ko",
        "fr" => "fr",
        "de" => "de",
        "es" => "es",
        "ru" => "ru",
        _ => "en",
    }
}

fn deepl_lang(lang: &str) -> Option<&'static str> {
    Some(match lang {
        "zh-Hans" => "ZH-HANS",
        "zh-Hant" => "ZH-HANT",
        "en" => "EN",
        "ja" => "JA",
        "ko" => "KO",
        "fr" => "FR",
        "de" => "DE",
        "es" => "ES",
        "ru" => "RU",
        _ => return None,
    })
}

fn baidu_lang(lang: &str) -> Option<&'static str> {
    Some(match lang {
        "zh-Hans" => "zh",
        "zh-Hant" => "cht",
        "en" => "en",
        "ja" => "jp",
        "ko" => "kor",
        "fr" => "fra",
        "de" => "de",
        "es" => "spa",
        "ru" => "ru",
        _ => return None,
    })
}

// ---------- HTTP ----------

fn build_agent() -> ureq::Agent {
    #[cfg(windows)]
    {
        ureq::Agent::config_builder()
            .tls_config(
                ureq::tls::TlsConfig::builder()
                    .provider(ureq::tls::TlsProvider::NativeTls)
                    .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                    .build(),
            )
            .build()
            .new_agent()
    }
    #[cfg(not(windows))]
    {
        ureq::Agent::new_with_defaults()
    }
}

fn http_request(
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
    timeout: Duration,
) -> Result<HttpReply, TError> {
    let agent = build_agent();
    let result = if method == "POST" {
        let mut request = agent.post(url);
        for (key, value) in headers {
            request = request.header(*key, *value);
        }
        let prepared = request.config().timeout_global(Some(timeout)).build();
        prepared.send(body.unwrap_or(""))
    } else {
        let mut request = agent.get(url);
        for (key, value) in headers {
            request = request.header(*key, *value);
        }
        let prepared = request.config().timeout_global(Some(timeout)).build();
        prepared.call()
    };
    match result {
        Ok(mut response) => {
            let status = response.status().as_u16();
            let body = response
                .body_mut()
                .with_config()
                .limit(MAX_RESPONSE_BYTES)
                .read_to_string()
                .map_err(|_| TError::BadResponse)?;
            Ok(HttpReply { status, body })
        }
        // ureq 3 将非 2xx 作为错误返回；这里统一还原为状态码，由各通道细分为鉴权/限流/额度错误。
        Err(ureq::Error::StatusCode(code)) => Ok(HttpReply {
            status: code,
            body: String::new(),
        }),
        Err(ureq::Error::Timeout(_)) => Err(TError::Timeout),
        Err(_) => Err(TError::Network),
    }
}

fn status_error(status: u16) -> TError {
    match status {
        401 | 403 => TError::Auth,
        429 => TError::RateLimited,
        456 => TError::Quota,
        500..=599 => TError::Server(status),
        _ => TError::BadResponse,
    }
}

fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len() * 2);
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

// ---------- 免密钥公共通道 ----------

fn google_translate(
    text: &str,
    source: &str,
    target: &str,
    timeout: Duration,
) -> Result<(String, Option<String>), TError> {
    let url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl={}&tl={}&dt=t&q={}",
        encode_component(google_lang(source)),
        encode_component(google_lang(target)),
        encode_component(text)
    );
    let reply = http_request("GET", &url, &[], None, timeout)?;
    if !(200..300).contains(&reply.status) {
        return Err(status_error(reply.status));
    }
    let value: Value = serde_json::from_str(&reply.body).map_err(|_| TError::BadResponse)?;
    let chunks = value
        .get(0)
        .and_then(Value::as_array)
        .ok_or(TError::BadResponse)?;
    let mut translated = String::new();
    for chunk in chunks {
        if let Some(part) = chunk.get(0).and_then(Value::as_str) {
            translated.push_str(part);
        }
    }
    if translated.trim().is_empty() {
        return Err(TError::BadResponse);
    }
    let detected = value
        .get(2)
        .and_then(Value::as_str)
        .and_then(normalize_lang);
    Ok((translated, detected))
}

fn split_utf8_chunks(text: &str, max_bytes: usize) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if !current.is_empty() && current.len() + ch.len_utf8() > max_bytes {
            chunks.push(std::mem::take(&mut current));
        }
        current.push(ch);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn mymemory_translate(
    text: &str,
    source: &str,
    target: &str,
    timeout: Duration,
) -> Result<String, TError> {
    let langpair = format!("{}|{}", mymemory_lang(source), mymemory_lang(target));
    let mut translated = String::new();
    for (index, chunk) in split_utf8_chunks(text, MYMEMORY_CHUNK_BYTES).into_iter().enumerate() {
        let url = format!(
            "https://api.mymemory.translated.net/get?q={}&langpair={}",
            encode_component(&chunk),
            encode_component(&langpair)
        );
        let reply = http_request("GET", &url, &[], None, timeout)?;
        if !(200..300).contains(&reply.status) {
            return Err(status_error(reply.status));
        }
        let value: Value = serde_json::from_str(&reply.body).map_err(|_| TError::BadResponse)?;
        let status = value
            .get("responseStatus")
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .unwrap_or(500);
        if status == 429 {
            return Err(TError::RateLimited);
        }
        if status != 200 {
            return Err(TError::BadResponse);
        }
        let part = value
            .get("responseData")
            .and_then(|data| data.get("translatedText"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(TError::BadResponse)?;
        if part.to_ascii_uppercase().contains("MYMEMORY WARNING") {
            return Err(TError::Quota);
        }
        if index > 0 && !target.starts_with("zh") && !matches!(target, "ja" | "ko") {
            translated.push(' ');
        }
        translated.push_str(part);
    }
    Ok(translated)
}

/// 按字符上限把待翻译片段分组，保留原始顺序，减少请求次数。
fn group_by_chars(items: &[String], max_chars: usize) -> Vec<Vec<usize>> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    let mut size = 0usize;
    for (index, item) in items.iter().enumerate() {
        let length = item.chars().count() + 1;
        if !current.is_empty() && size + length > max_chars {
            groups.push(std::mem::take(&mut current));
            size = 0;
        }
        current.push(index);
        size += length;
    }
    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

fn group_by_bytes(items: &[String], max_bytes: usize) -> Vec<Vec<usize>> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    let mut size = 0usize;
    for (index, item) in items.iter().enumerate() {
        let length = item.len() + 2;
        if !current.is_empty() && size + length > max_bytes {
            groups.push(std::mem::take(&mut current));
            size = 0;
        }
        current.push(index);
        size += length;
    }
    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

fn split_lines(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

fn translate_free(
    segments: &[String],
    source: &str,
    target: &str,
    timeout: Duration,
) -> Result<(Vec<String>, Option<String>), TError> {
    let mut output = vec![String::new(); segments.len()];
    let mut detected: Option<String> = None;
    let mut google_failed: Option<TError> = None;
    for group in group_by_chars(segments, GOOGLE_BATCH_CHARS) {
        let joined = group
            .iter()
            .map(|&index| segments[index].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        match google_translate(&joined, source, target, timeout) {
            Ok((text, lang)) => {
                if detected.is_none() {
                    detected = lang;
                }
                let lines = split_lines(&text);
                if group.len() == 1 {
                    output[group[0]] = text.trim().to_string();
                } else if lines.len() == group.len() {
                    for (index, line) in group.iter().zip(lines) {
                        output[*index] = line;
                    }
                } else {
                    // 译文行数与原文不一致时逐段重译，保证对照关系不错位。
                    for &index in &group {
                        match google_translate(&segments[index], source, target, timeout) {
                            Ok((single, _)) => output[index] = single.trim().to_string(),
                            Err(error) => {
                                google_failed = Some(error);
                                break;
                            }
                        }
                    }
                    if google_failed.is_some() {
                        break;
                    }
                }
            }
            Err(error) => {
                google_failed = Some(error);
                break;
            }
        }
    }
    if google_failed.is_none() {
        return Ok((output, detected));
    }

    // Google 不可用时改用 MyMemory（逐个片段请求，避免长文本被截断）。
    let sample = segments.join("\n");
    let (my_source, _) = resolve_languages(&sample, source, target);
    let mut fallback = vec![String::new(); segments.len()];
    let mut fallback_failed: Option<TError> = None;
    for (index, segment) in segments.iter().enumerate() {
        match mymemory_translate(segment, &my_source, target, timeout) {
            Ok(text) => fallback[index] = text,
            Err(error) => {
                fallback_failed = Some(error);
                break;
            }
        }
    }
    if fallback_failed.is_none() {
        return Ok((fallback, Some(my_source)));
    }
    let google_error = google_failed.unwrap_or(TError::Network);
    let fallback_error = fallback_failed.unwrap_or(TError::Network);
    if matches!(google_error, TError::RateLimited) || matches!(fallback_error, TError::RateLimited | TError::Quota) {
        return Err(TError::Config(
            "免费翻译通道请求过于频繁或额度已用完，请稍后再试，或在设置中配置自己的翻译密钥".into(),
        ));
    }
    if matches!(google_error, TError::Timeout) || matches!(fallback_error, TError::Timeout) {
        return Err(TError::Config(
            "免费翻译通道请求超时，请检查网络后重试，或在设置中配置自己的翻译密钥".into(),
        ));
    }
    Err(TError::Config(
        "无法连接免费翻译通道（Google / MyMemory），请检查网络，或在设置中配置自己的翻译密钥".into(),
    ))
}

// ---------- 自备密钥通道 ----------

fn strip_code_fence(content: &str) -> &str {
    let trimmed = content.trim();
    let without_open = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```JSON"))
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed)
        .trim_start();
    without_open
        .strip_suffix("```")
        .unwrap_or(without_open)
        .trim()
}

fn translate_openai(
    config: &TranslateConfig,
    key: &str,
    segments: &[String],
    source: &str,
    target: &str,
    timeout: Duration,
) -> Result<(Vec<String>, Option<String>), TError> {
    let url = format!(
        "{}/chat/completions",
        config.endpoint.trim_end_matches('/')
    );
    let source_text = if source == "auto" {
        "the detected source language".to_string()
    } else {
        lang_name(source).to_string()
    };
    let system = format!(
        "You are a professional translator. Translate each string in the user's JSON array from {source_text} to {}. Preserve meaning, tone, numbers, placeholders, URLs and code. Output ONLY a JSON array of translated strings with exactly the same length and order as the input, with no explanation or markdown fences.",
        lang_name(target)
    );
    let payload = json!({
        "model": config.model,
        "temperature": 0,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": serde_json::to_string(segments).unwrap_or_else(|_| "[]".into())}
        ]
    })
    .to_string();
    let auth = format!("Bearer {}", key.trim());
    let reply = http_request(
        "POST",
        &url,
        &[("Content-Type", "application/json"), ("Authorization", &auth)],
        Some(&payload),
        timeout,
    )?;
    if !(200..300).contains(&reply.status) {
        return Err(status_error(reply.status));
    }
    let value: Value = serde_json::from_str(&reply.body).map_err(|_| TError::BadResponse)?;
    // 部分兼容服务在 HTTP 200 中返回 error 对象。
    if let Some(error) = value.get("error") {
        let text = error.to_string().to_ascii_lowercase();
        if text.contains("quota") || text.contains("insufficient") || text.contains("balance") {
            return Err(TError::Quota);
        }
        if text.contains("rate") {
            return Err(TError::RateLimited);
        }
        if text.contains("auth") || text.contains("api key") || text.contains("unauthorized") {
            return Err(TError::Auth);
        }
        return Err(TError::BadResponse);
    }
    let content = value
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .ok_or(TError::BadResponse)?;
    let cleaned = strip_code_fence(content);
    let parsed: Option<Vec<String>> = serde_json::from_str(cleaned).ok().or_else(|| {
        let start = cleaned.find('[')?;
        let end = cleaned.rfind(']')?;
        if end > start {
            serde_json::from_str(&cleaned[start..=end]).ok()
        } else {
            None
        }
    });
    let list = match parsed {
        Some(list) if list.len() == segments.len() => list,
        _ if segments.len() == 1 => vec![cleaned.to_string()],
        Some(list) if list.len() > segments.len() => {
            // 极少数模型会多返回一条说明，保留前 N 条即可保持对照。
            list.into_iter().take(segments.len()).collect()
        }
        _ => return Err(TError::BadResponse),
    };
    Ok((list, None))
}

fn translate_deepl(
    config: &TranslateConfig,
    key: &str,
    segments: &[String],
    source: &str,
    target: &str,
    timeout: Duration,
) -> Result<(Vec<String>, Option<String>), TError> {
    let target_code = deepl_lang(target).ok_or(TError::Unsupported)?;
    let endpoint = if config.endpoint.is_empty() {
        if key.trim().ends_with(":fx") {
            "https://api-free.deepl.com/v2/translate"
        } else {
            "https://api.deepl.com/v2/translate"
        }
    } else {
        config.endpoint.as_str()
    };
    let mut payload = json!({ "text": segments, "target_lang": target_code });
    if source != "auto" {
        let source_code = deepl_lang(source).ok_or(TError::Unsupported)?;
        payload["source_lang"] = json!(source_code);
    }
    let auth = format!("DeepL-Auth-Key {}", key.trim());
    let reply = http_request(
        "POST",
        endpoint,
        &[("Content-Type", "application/json"), ("Authorization", &auth)],
        Some(&payload.to_string()),
        timeout,
    )?;
    if !(200..300).contains(&reply.status) {
        return Err(status_error(reply.status));
    }
    let value: Value = serde_json::from_str(&reply.body).map_err(|_| TError::BadResponse)?;
    let list: Vec<String> = value
        .get("translations")
        .and_then(Value::as_array)
        .ok_or(TError::BadResponse)?
        .iter()
        .filter_map(|item| item.get("text").and_then(Value::as_str).map(str::to_string))
        .collect();
    if list.len() != segments.len() {
        return Err(TError::BadResponse);
    }
    Ok((list, None))
}

static BAIDU_SALT: AtomicU64 = AtomicU64::new(1);

fn baidu_salt() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let seq = BAIDU_SALT.fetch_add(1, Ordering::Relaxed);
    format!("{millis}{seq}")
}

fn baidu_sign(app_id: &str, query: &str, salt: &str, key: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(format!("{app_id}{query}{salt}{key}").as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn baidu_error(code: &str) -> TError {
    match code {
        "52001" | "52002" => TError::Timeout,
        "52003" | "54001" | "54005" => TError::Auth,
        "54003" | "54004" => TError::RateLimited,
        "58001" | "58002" => TError::Unsupported,
        "54000" => TError::Config("百度翻译：待翻译文字过长，请缩小选区或分段翻译".into()),
        _ => TError::BadResponse,
    }
}

fn translate_baidu(
    config: &TranslateConfig,
    key: &str,
    segments: &[String],
    source: &str,
    target: &str,
    timeout: Duration,
) -> Result<(Vec<String>, Option<String>), TError> {
    let from = if source == "auto" {
        "auto".to_string()
    } else {
        baidu_lang(source).ok_or(TError::Unsupported)?.to_string()
    };
    let to = baidu_lang(target).ok_or(TError::Unsupported)?;
    let endpoint = if config.endpoint.is_empty() {
        "https://fanyi-api.baidu.com/api/trans/vip/translate"
    } else {
        config.endpoint.as_str()
    };
    let mut output = vec![String::new(); segments.len()];
    for group in group_by_bytes(segments, BAIDU_BATCH_BYTES) {
        let query = group
            .iter()
            .map(|&index| segments[index].as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        if query.len() > 5800 {
            return Err(TError::TooLong("单段文字超过百度翻译 6000 字节限制".into()));
        }
        let salt = baidu_salt();
        let sign = baidu_sign(&config.app_id, &query, &salt, key.trim());
        let body = format!(
            "q={}&from={}&to={}&appid={}&salt={}&sign={}",
            encode_component(&query),
            encode_component(&from),
            encode_component(to),
            encode_component(&config.app_id),
            encode_component(&salt),
            encode_component(&sign)
        );
        let reply = http_request(
            "POST",
            endpoint,
            &[("Content-Type", "application/x-www-form-urlencoded")],
            Some(&body),
            timeout,
        )?;
        if !(200..300).contains(&reply.status) {
            return Err(status_error(reply.status));
        }
        let value: Value = serde_json::from_str(&reply.body).map_err(|_| TError::BadResponse)?;
        if let Some(code) = value.get("error_code").and_then(Value::as_str) {
            if !code.is_empty() && code != "52000" {
                return Err(baidu_error(code));
            }
        }
        let dsts: Vec<String> = value
            .get("trans_result")
            .and_then(Value::as_array)
            .ok_or(TError::BadResponse)?
            .iter()
            .filter_map(|item| item.get("dst").and_then(Value::as_str).map(str::to_string))
            .collect();
        if group.len() == 1 {
            output[group[0]] = dsts.join("\n");
        } else if dsts.len() == group.len() {
            for (index, text) in group.iter().zip(dsts) {
                output[*index] = text;
            }
        } else {
            let joined = dsts.join("\n\n");
            let parts: Vec<&str> = joined.split("\n\n").collect();
            if parts.len() == group.len() {
                for (index, text) in group.iter().zip(parts) {
                    output[*index] = text.to_string();
                }
            } else {
                return Err(TError::BadResponse);
            }
        }
    }
    Ok((output, None))
}

fn translate_with_config(
    config: &TranslateConfig,
    key: Option<&str>,
    raw_segments: &[String],
    source_override: Option<&str>,
    target_override: Option<&str>,
) -> Result<TranslateOutput, TError> {
    validate_config(config).map_err(TError::Config)?;
    let provider = config.provider.as_str();
    let key = key.map(str::trim).filter(|value| !value.is_empty());
    if provider != "free" {
        if key.is_none() {
            return Err(TError::Config(
                "尚未配置翻译密钥，请在设置中填写，或改用免密钥通道".into(),
            ));
        }
        if provider == "baidu" && config.app_id.is_empty() {
            return Err(TError::Config("百度翻译需要填写 APP ID".into()));
        }
    }
    // 空片段直接返回空字符串，不占用请求额度，也保持与原文逐段对应。
    let mut result = vec![String::new(); raw_segments.len()];
    let active_indices: Vec<usize> = raw_segments
        .iter()
        .enumerate()
        .filter(|(_, text)| !text.trim().is_empty())
        .map(|(index, _)| index)
        .collect();
    if active_indices.is_empty() {
        return Ok(TranslateOutput {
            segments: result,
            detected_source: None,
            provider: config.provider.clone(),
        });
    }
    if active_indices.len() > MAX_SEGMENTS {
        return Err(TError::TooLong(format!(
            "一次最多翻译 {MAX_SEGMENTS} 段文字，请缩小选区"
        )));
    }
    let active: Vec<String> = active_indices
        .iter()
        .map(|&index| raw_segments[index].trim().to_string())
        .collect();
    let total_chars: usize = active.iter().map(|text| text.chars().count()).sum();
    if total_chars > MAX_TOTAL_CHARS {
        return Err(TError::TooLong(format!(
            "一次最多翻译约 {MAX_TOTAL_CHARS} 个字符，请缩小选区"
        )));
    }
    let joined = active.join("\n");
    let source_raw = source_override
        .and_then(normalize_lang)
        .unwrap_or_else(|| config.source.clone());
    let target_raw = target_override
        .and_then(normalize_lang)
        .unwrap_or_else(|| config.target.clone());
    let (resolved_source, resolved_target) = resolve_languages(&joined, &source_raw, &target_raw);
    // 配置里 source=auto 时自备密钥服务使用本地检测结果，免费通道交给 Google 自行识别。
    let effective_source = if source_raw == "auto" && provider == "free" {
        "auto".to_string()
    } else {
        resolved_source.clone()
    };
    let timeout = Duration::from_secs(config.timeout_sec);
    let (translated, detected) = match provider {
        "free" => {
            // 目标语言已确定；源语言 auto 时 Google 可自行检测，MyMemory 回退使用本地检测。
            translate_free(&active, "auto", &resolved_target, timeout)?
        }
        "openai" => translate_openai(
            config,
            key.unwrap_or_default(),
            &active,
            &effective_source,
            &resolved_target,
            timeout,
        )?,
        "deepl" => translate_deepl(
            config,
            key.unwrap_or_default(),
            &active,
            &effective_source,
            &resolved_target,
            timeout,
        )?,
        "baidu" => translate_baidu(
            config,
            key.unwrap_or_default(),
            &active,
            &effective_source,
            &resolved_target,
            timeout,
        )?,
        _ => return Err(TError::Config("不支持的翻译服务".into())),
    };
    if translated.len() != active.len() {
        return Err(TError::BadResponse);
    }
    for (slot, text) in active_indices.into_iter().zip(translated) {
        result[slot] = text;
    }
    Ok(TranslateOutput {
        segments: result,
        detected_source: detected.or(Some(resolved_source)),
        provider: config.provider.clone(),
    })
}

fn map_error(error: TError) -> String {
    error.message()
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub fn translate_config_get() -> ConfigView {
    view(read_config())
}

#[tauri::command]
pub fn translate_config_set(config: TranslateConfig) -> Result<ConfigView, String> {
    let config = sanitize_config(config);
    validate_config(&config)?;
    let path = config_path()?;
    let bytes = serde_json::to_vec_pretty(&config).map_err(|_| "无法保存翻译设置")?;
    persist_atomic(&path, &bytes)?;
    Ok(view(config))
}

#[tauri::command]
pub fn translate_secret_set(provider: String, secret: String) -> Result<ConfigView, String> {
    let provider = provider.trim().to_lowercase();
    if !matches!(provider.as_str(), "openai" | "deepl" | "baidu") {
        return Err("该翻译通道不需要密钥".into());
    }
    let secret = secret.trim();
    if secret.is_empty() {
        return Err("请填写 API Key".into());
    }
    if secret.len() > 4096 {
        return Err("API Key 过长".into());
    }
    let mut secrets = read_secrets();
    secrets.insert(provider, secret.to_string());
    write_secrets(&secrets)?;
    Ok(view(read_config()))
}

#[tauri::command]
pub fn translate_secret_clear(provider: String) -> Result<ConfigView, String> {
    let provider = provider.trim().to_lowercase();
    let mut secrets = read_secrets();
    secrets.remove(&provider);
    write_secrets(&secrets)?;
    Ok(view(read_config()))
}

#[tauri::command]
pub async fn translate_text(
    segments: Vec<String>,
    source: Option<String>,
    target: Option<String>,
) -> Result<TranslateOutput, String> {
    let config = read_config();
    let key = secret_for(&config.provider);
    tauri::async_runtime::spawn_blocking(move || {
        translate_with_config(
            &config,
            key.as_deref(),
            &segments,
            source.as_deref(),
            target.as_deref(),
        )
        .map_err(map_error)
    })
    .await
    .map_err(|_| "翻译任务异常中止".to_string())?
}

/// 设置页“测试翻译”使用已保存的配置与密钥翻译一句示例，验证通道是否可用。
#[tauri::command]
pub async fn translate_test() -> Result<TranslateOutput, String> {
    let config = read_config();
    let key = secret_for(&config.provider);
    tauri::async_runtime::spawn_blocking(move || {
        let target = if config.target == "auto" {
            "zh-Hans".to_string()
        } else {
            config.target.clone()
        };
        translate_with_config(
            &config,
            key.as_deref(),
            &["Hello, this is a ClipNest translation test.".to_string()],
            Some("en"),
            Some(&target),
        )
        .map_err(map_error)
    })
    .await
    .map_err(|_| "翻译任务异常中止".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(provider: &str) -> TranslateConfig {
        TranslateConfig {
            provider: provider.into(),
            ..Default::default()
        }
    }

    #[test]
    fn detects_languages_for_auto_direction() {
        assert_eq!(detect_lang("Hello world"), "en");
        assert_eq!(detect_lang("你好，世界"), "zh-Hans");
        assert_eq!(detect_lang("こんにちは世界"), "ja");
        assert_eq!(detect_lang("안녕하세요"), "ko");
        assert_eq!(detect_lang("Привет"), "ru");
        assert_eq!(
            resolve_languages("你好 world", "auto", "auto"),
            ("zh-Hans".into(), "en".into())
        );
        assert_eq!(
            resolve_languages("Hello", "auto", "auto"),
            ("en".into(), "zh-Hans".into())
        );
        assert_eq!(
            resolve_languages("Hello", "auto", "ja"),
            ("en".into(), "ja".into())
        );
        assert_eq!(
            resolve_languages("Bonjour", "auto", "auto"),
            ("en".into(), "zh-Hans".into())
        );
    }

    #[test]
    fn normalizes_language_aliases() {
        assert_eq!(normalize_lang("zh-CN").as_deref(), Some("zh-Hans"));
        assert_eq!(normalize_lang("zh_TW").as_deref(), Some("zh-Hant"));
        assert_eq!(normalize_lang("EN-us").as_deref(), Some("en"));
        assert_eq!(normalize_lang("jp").as_deref(), Some("ja"));
        assert_eq!(normalize_lang("unknown"), None);
    }

    #[test]
    fn default_config_is_free_and_valid() {
        let config = TranslateConfig::default();
        assert_eq!(config.provider, "free");
        assert_eq!(config.target, "auto");
        assert!(validate_config(&config).is_ok());
    }

    #[test]
    fn rejects_invalid_or_insecure_config() {
        let mut openai = cfg("openai");
        openai.endpoint = "https://api.deepseek.com/v1".into();
        openai.model = "deepseek-chat".into();
        assert!(validate_config(&openai).is_ok());
        openai.endpoint = "http://example.com/v1".into();
        assert!(validate_config(&openai).is_err());
        openai.endpoint = "http://localhost:11434/v1".into();
        assert!(validate_config(&openai).is_ok());
        openai.model.clear();
        assert!(validate_config(&openai).is_err());
    }

    #[test]
    fn sanitize_never_allows_unknown_provider() {
        let mut config = cfg("unknown");
        config.timeout_sec = 999;
        config.target = "klingon".into();
        let clean = sanitize_config(config);
        assert_eq!(clean.provider, "free");
        assert_eq!(clean.timeout_sec, 60);
        assert_eq!(clean.target, "auto");
    }

    #[test]
    fn key_hint_only_exposes_tail() {
        assert_eq!(key_hint(Some("sk-1234567890abcd")), "••••abcd");
        assert_eq!(key_hint(Some("abc")), "••••");
        assert_eq!(key_hint(None), "");
        let view = ConfigView {
            config: TranslateConfig::default(),
            has_key: true,
            key_hint: key_hint(Some("secret-9876")),
        };
        let json = serde_json::to_string(&view).unwrap();
        assert!(json.contains("\"hasKey\":true"));
        assert!(json.contains("••••9876"));
        assert!(!json.contains("secret-"));
    }

    #[test]
    fn baidu_sign_matches_known_formula() {
        // md5("2015063000000001" + "apple" + "1435660288" + "12345678")
        assert_eq!(
            baidu_sign("2015063000000001", "apple", "1435660288", "12345678"),
            "f89f9594663708c1605f3d736d01d2d4"
        );
    }

    #[test]
    fn chunking_preserves_order_and_limits() {
        let items: Vec<String> = vec!["aaaa".into(), "bbbb".into(), "cccc".into()];
        let groups = group_by_chars(&items, 10);
        assert_eq!(groups, vec![vec![0, 1], vec![2]]);
        let bytes = vec!["你".repeat(100), "好".repeat(100)];
        let groups = group_by_bytes(&bytes, 450);
        assert_eq!(groups, vec![vec![0], vec![1]]);
        let long = split_utf8_chunks(&"你".repeat(400), 450);
        assert!(long.iter().all(|chunk| chunk.len() <= 450));
        assert_eq!(long.concat(), "你".repeat(400));
    }

    #[test]
    fn empty_segments_are_kept_without_network() {
        let config = cfg("free");
        let result = translate_with_config(&config, None, &["".into(), "   ".into()], None, None).unwrap();
        assert_eq!(result.segments, vec!["".to_string(), "".to_string()]);
        assert_eq!(result.provider, "free");
    }

    #[test]
    fn limits_guard_against_huge_requests() {
        let config = cfg("free");
        let many = vec!["hello".to_string(); MAX_SEGMENTS + 1];
        assert!(matches!(
            translate_with_config(&config, None, &many, None, None),
            Err(TError::TooLong(_))
        ));
        let huge = vec!["你".repeat(5000), "好".repeat(5000)];
        assert!(matches!(
            translate_with_config(&config, None, &huge, None, None),
            Err(TError::TooLong(_))
        ));
    }

    #[test]
    fn keyed_providers_require_secret_and_app_id() {
        let mut openai = cfg("openai");
        openai.endpoint = "https://api.deepseek.com/v1".into();
        openai.model = "deepseek-chat".into();
        let error = translate_with_config(&openai, None, &["Hello".into()], None, None).unwrap_err();
        assert!(error.message().contains("密钥"));
        let baidu = cfg("baidu");
        let error = translate_with_config(&baidu, Some("key"), &["Hello".into()], None, None).unwrap_err();
        assert!(error.message().contains("APP ID"));
        assert!(baidu_lang("auto").is_none());
        assert!(deepl_lang("auto").is_none());
    }

    #[test]
    fn code_fence_is_stripped() {
        assert_eq!(strip_code_fence("```json\n[\"你好\"]\n```"), "[\"你好\"]");
        assert_eq!(strip_code_fence(" [\"ok\"] "), "[\"ok\"]");
    }

    /// 真实联网冒烟测试，默认不执行：`cargo test live_free_channel -- --ignored --nocapture`。
    #[test]
    #[ignore = "需要联网访问公共翻译通道"]
    fn live_free_channel_translates_both_directions() {
        let has_han = |text: &str| text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
        let config = cfg("free");
        let to_zh = translate_with_config(
            &config,
            None,
            &["Hello, world.".into(), "How are you today?".into()],
            None,
            Some("zh-Hans"),
        )
        .expect("免密钥通道英译中失败");
        assert_eq!(to_zh.segments.len(), 2);
        assert!(to_zh.segments.iter().all(|text| has_han(text)), "{:?}", to_zh.segments);
        assert_eq!(to_zh.provider, "free");
        let to_en = translate_with_config(&config, None, &["今天天气很好。".into()], None, Some("en"))
            .expect("免密钥通道中译英失败");
        assert!(to_en.segments[0].chars().any(|c| c.is_ascii_alphabetic()), "{:?}", to_en.segments);
        // 目标语言为 auto：中文译为英语，其他语言译为简体中文。
        let auto_zh = translate_with_config(&config, None, &["Good morning".into()], None, None)
            .expect("自动方向（译为中文）失败");
        assert!(has_han(&auto_zh.segments[0]), "{:?}", auto_zh.segments);
        let auto_en = translate_with_config(&config, None, &["早上好".into()], None, None)
            .expect("自动方向（译为英语）失败");
        assert!(auto_en.segments[0].chars().any(|c| c.is_ascii_alphabetic()), "{:?}", auto_en.segments);
    }
}
