// AI 网关配置模型：渠道、模型别名、出站代理、校验与运行时快照。
// 配置（gateway.json）与密钥（gateway-secrets.json，0600）分开保存，密钥绝不回传页面。
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

pub const DEFAULT_PORT: u16 = 8317;
const MAX_SERVER_KEY_CHARS: usize = 128;

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

fn new_id(prefix: &str) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{millis:x}-{seq:x}")
}

// ---------- 枚举 ----------

/// 上游鉴权头类型：多数 OpenAI 兼容服务用 Bearer，少数用 api-key / x-api-key。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum AuthHeaderStyle {
    #[default]
    #[serde(rename = "bearer")]
    Bearer,
    #[serde(rename = "api-key")]
    ApiKey,
    #[serde(rename = "x-api-key")]
    XApiKey,
}

/// 渠道锁定的上游协议；自动模式按客户端入口透传。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProtocolMode {
    #[default]
    Auto,
    Chat,
    Responses,
}

impl ProtocolMode {
    /// 锁定协议对应的上游路径；自动模式没有固定路径。
    pub fn locked_endpoint(self) -> Option<&'static str> {
        match self {
            Self::Auto => None,
            Self::Chat => Some("/v1/chat/completions"),
            Self::Responses => Some("/v1/responses"),
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Auto => "自动（按客户端入口）",
            Self::Chat => "仅 Chat Completions",
            Self::Responses => "仅 Responses",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyMode {
    #[default]
    Direct,
    Http,
    Socks5,
}

/// 渠道级出站代理：只影响该渠道的上游请求与连接测试，不影响本地监听。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProxyConfig {
    pub mode: ProxyMode,
    pub host: String,
    pub port: u16,
    pub username: String,
}

impl ProxyConfig {
    pub fn is_configured(&self) -> bool {
        self.mode != ProxyMode::Direct && !self.host.trim().is_empty() && self.port > 0
    }
}

// ---------- 渠道与模型别名 ----------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Channel {
    pub id: String,
    pub name: String,
    /// 上游根地址，例如 https://api.deepseek.com/v1
    pub base_url: String,
    /// 该渠道支持的上游模型；首项为主模型
    pub models: Vec<String>,
    pub auth_header: AuthHeaderStyle,
    pub enabled: bool,
    pub protocol_mode: ProtocolMode,
    pub proxy: ProxyConfig,
}

impl Default for Channel {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            base_url: String::new(),
            models: Vec::new(),
            auth_header: AuthHeaderStyle::Bearer,
            enabled: true,
            protocol_mode: ProtocolMode::Auto,
            proxy: ProxyConfig::default(),
        }
    }
}

/// 模型别名在某个渠道下使用的上游模型绑定；upstream_model 为空表示自动。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelBinding {
    pub channel_id: String,
    pub upstream_model: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelRoute {
    /// 客户端请求使用的模型别名
    pub alias: String,
    /// 按顺序尝试的渠道绑定
    pub bindings: Vec<ModelBinding>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GatewayConfig {
    pub version: u32,
    pub enabled: bool,
    pub port: u16,
    pub channels: Vec<Channel>,
    pub models: Vec<ModelRoute>,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            version: 1,
            enabled: false,
            port: DEFAULT_PORT,
            channels: Vec::new(),
            models: Vec::new(),
        }
    }
}

// ---------- 密钥（单独文件） ----------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Secrets {
    pub server_key: String,
    /// 渠道 ID -> 上游 API Key
    pub api_keys: HashMap<String, String>,
    /// 渠道 ID -> 代理密码
    pub proxy_passwords: HashMap<String, String>,
}

// ---------- 运行时快照 ----------

/// 返回给页面的渠道密钥状态：只告知是否已保存与末四位提示，绝不回传密钥本身。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSecretView {
    pub has_key: bool,
    pub key_hint: String,
    pub has_proxy_password: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChannelRuntime {
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// 支持的上游模型；首项为主模型
    pub models: Vec<String>,
    pub auth_header: AuthHeaderStyle,
    pub api_key: String,
    pub proxy: ProxyConfig,
    pub proxy_password: String,
    pub protocol_mode: ProtocolMode,
}

impl ChannelRuntime {
    pub fn primary_model(&self) -> &str {
        self.models.first().map(String::as_str).unwrap_or("")
    }
}

#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub enabled: bool,
    pub port: u16,
    pub server_key: String,
    /// 渠道 ID -> 运行时配置（仅启用渠道）
    pub channels: HashMap<String, ChannelRuntime>,
    /// 模型别名 -> 渠道 ID 顺序
    pub model_routes: HashMap<String, Vec<String>>,
    /// 模型别名 -> 渠道 ID -> 显式指定的上游模型
    pub model_bindings: HashMap<String, HashMap<String, String>>,
    /// 配置中声明且至少存在一个启用渠道的模型别名（保持配置顺序）
    pub available_models: Vec<String>,
}

impl Snapshot {
    pub fn has_usable_route(&self) -> bool {
        !self.available_models.is_empty()
    }

    /// 解析某别名在某渠道下实际使用的上游模型：
    /// 显式绑定优先 → 渠道存在同名模型则用同名 → 否则用渠道主模型。
    pub fn upstream_model(&self, alias: &str, channel_id: &str) -> Option<String> {
        let channel = self.channels.get(channel_id)?;
        if let Some(explicit) = self
            .model_bindings
            .get(alias)
            .and_then(|map| map.get(channel_id))
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
        {
            return Some(explicit.to_string());
        }
        if channel.models.iter().any(|model| model == alias) {
            return Some(alias.to_string());
        }
        channel.models.first().cloned()
    }
}

/// 清洗配置：补齐 ID、去空白、去重模型，保证保存后的配置稳定可读。
pub fn sanitize_config(mut config: GatewayConfig) -> GatewayConfig {
    config.version = 1;
    if config.port == 0 {
        config.port = DEFAULT_PORT;
    }
    let mut used_ids: HashSet<String> = HashSet::new();
    for channel in &mut config.channels {
        channel.name = channel.name.trim().to_string();
        channel.base_url = channel.base_url.trim().to_string();
        channel.models = normalized_models(&channel.models, "");
        channel.proxy.host = channel.proxy.host.trim().to_string();
        channel.proxy.username = channel.proxy.username.trim().to_string();
        if channel.proxy.mode == ProxyMode::Direct {
            channel.proxy.host.clear();
            channel.proxy.port = 0;
            channel.proxy.username.clear();
        }
        if channel.id.trim().is_empty() || used_ids.contains(&channel.id) {
            channel.id = new_id("ch");
        }
        used_ids.insert(channel.id.clone());
    }
    for model in &mut config.models {
        model.alias = model.alias.trim().to_string();
        for binding in &mut model.bindings {
            binding.channel_id = binding.channel_id.trim().to_string();
            binding.upstream_model = binding
                .upstream_model
                .as_ref()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
        }
    }
    config
}

/// 模型名去空白、去空项、保序去重。
pub fn normalized_models(models: &[String], fallback: &str) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    for value in models
        .iter()
        .map(String::as_str)
        .chain(std::iter::once(fallback))
    {
        let trimmed = value.trim();
        if trimmed.is_empty() || result.iter().any(|item| item == trimmed) {
            continue;
        }
        result.push(trimmed.to_string());
    }
    result
}

// ---------- 校验 ----------

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigIssue {
    pub field: String,
    pub channel_id: Option<String>,
    pub model_alias: Option<String>,
    pub message: String,
}

impl ConfigIssue {
    fn new(field: &str, message: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            channel_id: None,
            model_alias: None,
            message: message.into(),
        }
    }

    fn channel(field: &str, channel_id: &str, message: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            channel_id: Some(channel_id.to_string()),
            model_alias: None,
            message: message.into(),
        }
    }

    fn model(field: &str, alias: &str, message: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            channel_id: None,
            model_alias: Some(alias.to_string()),
            message: message.into(),
        }
    }
}

/// Base URL 校验：只接受 http/https，不能带查询参数或片段，必须有主机名。
pub fn is_valid_base_url(value: &str) -> bool {
    if value.is_empty()
        || value.contains('?')
        || value.contains('#')
        || value.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return false;
    }
    let rest = match value
        .strip_prefix("https://")
        .or_else(|| value.strip_prefix("http://"))
    {
        Some(rest) => rest,
        None => return false,
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.starts_with(':') {
        return false;
    }
    if let Some(port) = authority.rsplit_once(':').map(|(_, port)| port) {
        // 主机名可以带端口，端口必须是 1–65535；IPv6 字面量 [::1] 不在此列。
        if !authority.starts_with('[') && !port.is_empty() && port.parse::<u16>().is_err() {
            return false;
        }
    }
    true
}

/// 配置校验：端口、访问密钥、渠道与模型别名的结构性问题（阻止保存）。
/// 「至少一个渠道 / 模型别名 / 可用绑定」属于运行期可用性，由快照判定并显示为网关状态，
/// 不阻止保存——否则首次配置时既无法先加渠道，也无法先加别名。
pub fn validate(config: &GatewayConfig, server_key: &str) -> Vec<ConfigIssue> {
    let mut issues = Vec::new();
    if !(1..=65535).contains(&config.port) {
        issues.push(ConfigIssue::new("port", "端口需在 1–65535 之间"));
    }
    let key = server_key.trim();
    if !key.is_empty() {
        if key.chars().count() > MAX_SERVER_KEY_CHARS {
            issues.push(ConfigIssue::new("serverKey", "网关访问密钥最多 128 个字符"));
        } else if !key
            .chars()
            .all(|c| c.is_ascii_graphic())
        {
            issues.push(ConfigIssue::new(
                "serverKey",
                "网关访问密钥只能包含可见 ASCII 字符",
            ));
        }
    }
    let mut names: HashSet<String> = HashSet::new();
    for channel in &config.channels {
        if channel.name.trim().is_empty() {
            issues.push(ConfigIssue::channel(
                "channelName",
                &channel.id,
                "渠道名称不能为空",
            ));
        } else if !names.insert(channel.name.trim().to_string()) {
            issues.push(ConfigIssue::new("channelName", "渠道名称不能重复"));
        }
        if !is_valid_base_url(&channel.base_url) {
            issues.push(ConfigIssue::channel(
                "channelBaseUrl",
                &channel.id,
                "渠道 Base URL 必须是 http/https 地址，且不能包含查询参数或片段",
            ));
        }
        if channel.models.is_empty() {
            issues.push(ConfigIssue::channel(
                "channelModel",
                &channel.id,
                "至少配置一个上游模型",
            ));
        }
        if channel.proxy.mode != ProxyMode::Direct && !channel.proxy.is_configured() {
            issues.push(ConfigIssue::channel(
                "channelProxy",
                &channel.id,
                "代理地址或端口无效",
            ));
        }
    }
    let channel_ids: HashSet<&str> = config.channels.iter().map(|c| c.id.as_str()).collect();
    let mut aliases: HashSet<String> = HashSet::new();
    for model in &config.models {
        let alias = model.alias.trim();
        if alias.is_empty() {
            issues.push(ConfigIssue::model("modelAlias", alias, "模型别名不能为空"));
        } else if !aliases.insert(alias.to_string()) {
            issues.push(ConfigIssue::new("modelAlias", "模型别名不能重复"));
        }
        let valid_mapping: Vec<&str> = model
            .bindings
            .iter()
            .map(|binding| binding.channel_id.trim())
            .filter(|id| !id.is_empty() && channel_ids.contains(id))
            .collect();
        if valid_mapping.is_empty() {
            issues.push(ConfigIssue::model(
                "modelChannel",
                alias,
                "模型别名需至少绑定一个渠道",
            ));
        }
    }
    issues
}

// ---------- 快照构建 ----------

pub fn build_snapshot(config: &GatewayConfig, secrets: &Secrets) -> Snapshot {
    let mut channels: HashMap<String, ChannelRuntime> = HashMap::new();
    for channel in config.channels.iter().filter(|channel| channel.enabled) {
        let id = channel.id.clone();
        channels.insert(
            id.clone(),
            ChannelRuntime {
                api_key: secrets.api_keys.get(&id).cloned().unwrap_or_default(),
                proxy_password: secrets
                    .proxy_passwords
                    .get(&id)
                    .cloned()
                    .unwrap_or_default(),
                id,
                name: channel.name.clone(),
                base_url: channel.base_url.clone(),
                models: channel.models.clone(),
                auth_header: channel.auth_header,
                proxy: channel.proxy.clone(),
                protocol_mode: channel.protocol_mode,
            },
        );
    }

    let mut routes: HashMap<String, Vec<String>> = HashMap::new();
    let mut bindings: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut available: Vec<String> = Vec::new();
    for model in &config.models {
        let alias = model.alias.trim();
        if alias.is_empty() {
            continue;
        }
        let mut usable: Vec<String> = Vec::new();
        let mut explicit: HashMap<String, String> = HashMap::new();
        for binding in &model.bindings {
            let id = binding.channel_id.trim();
            if !channels.contains_key(id) || usable.iter().any(|item| item == id) {
                continue;
            }
            usable.push(id.to_string());
            if let Some(upstream) = binding.upstream_model.as_deref().map(str::trim) {
                if !upstream.is_empty() {
                    explicit.insert(id.to_string(), upstream.to_string());
                }
            }
        }
        routes.insert(alias.to_string(), usable.clone());
        if !explicit.is_empty() {
            bindings.insert(alias.to_string(), explicit);
        }
        if !usable.is_empty() && !available.iter().any(|item| item == alias) {
            available.push(alias.to_string());
        }
    }

    Snapshot {
        enabled: config.enabled,
        port: config.port,
        server_key: secrets.server_key.trim().to_string(),
        channels,
        model_routes: routes,
        model_bindings: bindings,
        available_models: available,
    }
}

// ---------- 路径与持久化 ----------

pub fn data_dir() -> Result<PathBuf, String> {
    dirs::data_dir()
        .map(|dir| dir.join(env!("CLIPNEST_IDENTIFIER")))
        .ok_or_else(|| "无法定位应用数据目录".to_string())
}

pub fn config_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("gateway.json"))
}

pub fn secrets_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("gateway-secrets.json"))
}

pub fn status_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("gateway-status.json"))
}

pub fn db_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("aigateway.db"))
}

/// 原子写入：同目录临时文件 + fsync + rename；密钥文件权限 0600。
pub fn persist_atomic(file: &Path, bytes: &[u8], private: bool) -> Result<(), String> {
    let parent = file.parent().ok_or("设置目录无效")?;
    fs::create_dir_all(parent).map_err(|_| "无法创建网关设置目录")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|_| "无法写入网关设置文件")?;
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o600));
    }
    {
        use std::io::Write;
        tmp.write_all(bytes).map_err(|_| "无法写入网关设置文件")?;
    }
    tmp.as_file().sync_all().ok();
    tmp.persist(file).map_err(|_| "无法保存网关设置文件")?;
    Ok(())
}

pub fn load_config_from(path: &Path) -> GatewayConfig {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<GatewayConfig>(&bytes).ok())
        .map(sanitize_config)
        .unwrap_or_default()
}

pub fn save_config_to(path: &Path, config: &GatewayConfig) -> Result<GatewayConfig, String> {
    let config = sanitize_config(config.clone());
    let bytes = serde_json::to_vec_pretty(&config).map_err(|_| "无法序列化网关配置")?;
    persist_atomic(path, &bytes, false)?;
    Ok(config)
}

pub fn load_secrets_from(path: &Path) -> Secrets {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Secrets>(&bytes).ok())
        .map(|mut secrets| {
            secrets.server_key = secrets.server_key.trim().to_string();
            secrets
        })
        .unwrap_or_default()
}

pub fn save_secrets_to(path: &Path, secrets: &Secrets) -> Result<(), String> {
    let bytes = serde_json::to_vec(secrets).map_err(|_| "无法保存网关密钥")?;
    persist_atomic(path, &bytes, true)
}

pub fn load_config() -> GatewayConfig {
    config_path()
        .map(|path| load_config_from(&path))
        .unwrap_or_default()
}

pub fn load_secrets() -> Secrets {
    secrets_path()
        .map(|path| load_secrets_from(&path))
        .unwrap_or_default()
}

/// 密钥提示只暴露末四位，避免密钥进入页面或日志。
pub fn key_hint(secret: Option<&str>) -> String {
    match secret.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            let count = value.chars().count();
            let tail: String = value.chars().skip(count.saturating_sub(4)).collect();
            if count > 4 {
                format!("••••{tail}")
            } else {
                "••••".into()
            }
        }
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn channel(id: &str, name: &str, base: &str, models: &[&str]) -> Channel {
        Channel {
            id: id.into(),
            name: name.into(),
            base_url: base.into(),
            models: models.iter().map(|m| m.to_string()).collect(),
            ..Channel::default()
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

    #[test]
    fn validates_port_key_and_channel_fields() {
        let config = GatewayConfig {
            port: 0,
            channels: vec![channel("c1", "", "ftp://x", &[])],
            models: vec![ModelRoute::default()],
            ..GatewayConfig::default()
        };
        let issues = validate(&config, &"k".repeat(129));
        let fields: Vec<&str> = issues.iter().map(|i| i.field.as_str()).collect();
        assert!(fields.contains(&"port"));
        assert!(fields.contains(&"serverKey"));
        assert!(fields.contains(&"channelName"));
        assert!(fields.contains(&"channelBaseUrl"));
        assert!(fields.contains(&"channelModel"));
        assert!(fields.contains(&"modelAlias"));
        assert!(fields.contains(&"modelChannel"));
        // 空密钥合法：留空表示不校验客户端凭据
        assert!(validate(&GatewayConfig::default(), "").iter().all(|i| i.field != "serverKey"));
        // 含空格或非 ASCII 的密钥非法
        assert!(validate(&GatewayConfig::default(), "bad key").iter().any(|i| i.field == "serverKey"));
    }

    #[test]
    fn rejects_duplicate_names_and_aliases() {
        let config = GatewayConfig {
            channels: vec![
                channel("c1", "A", "https://a.example/v1", &["m"]),
                channel("c2", "A", "https://b.example/v1", &["m"]),
            ],
            models: vec![route("x", &[("c1", None)]), route("x", &[("c2", None)])],
            ..GatewayConfig::default()
        };
        let issues = validate(&config, "");
        assert_eq!(issues.iter().filter(|i| i.message == "渠道名称不能重复").count(), 1);
        assert_eq!(issues.iter().filter(|i| i.message == "模型别名不能重复").count(), 1);
        // 绑定不存在的渠道
        let config = GatewayConfig {
            channels: vec![channel("c1", "A", "https://a.example/v1", &["m"])],
            models: vec![route("x", &[("ghost", None)])],
            ..GatewayConfig::default()
        };
        assert!(validate(&config, "").iter().any(|i| i.field == "modelChannel"));
    }

    #[test]
    fn base_url_and_joining_follow_calmbar_rules() {
        assert!(is_valid_base_url("http://127.0.0.1:11434/v1"));
        assert!(is_valid_base_url("https://dashscope.aliyuncs.com/compatible-mode/v1"));
        assert!(!is_valid_base_url("https://a.example/v1?x=1"));
        assert!(!is_valid_base_url("https://a.example/v1#frag"));
        assert!(!is_valid_base_url("https://"));
        assert!(!is_valid_base_url("ftp://a.example"));
        assert!(!is_valid_base_url("https://a.example/v1 "));

        // Base 自带版本段时不再重复拼 /v1
        assert_eq!(
            super::super::upstream::make_url("https://api.example.com/v1/", "/v1/chat/completions").as_deref(),
            Some("https://api.example.com/v1/chat/completions")
        );
        assert_eq!(
            super::super::upstream::make_url("https://dashscope.aliyuncs.com/compatible-mode/v1", "/v1/responses").as_deref(),
            Some("https://dashscope.aliyuncs.com/compatible-mode/v1/responses")
        );
        assert_eq!(
            super::super::upstream::make_url("https://ark.example.com/api/v3", "/v1/chat/completions").as_deref(),
            Some("https://ark.example.com/api/v3/chat/completions")
        );
        // 没有版本段时保留 /v1
        assert_eq!(
            super::super::upstream::make_url("https://api.example.com", "/v1/chat/completions").as_deref(),
            Some("https://api.example.com/v1/chat/completions")
        );
        assert_eq!(
            super::super::upstream::make_url("https://api.example.com/proxy", "/v1/models").as_deref(),
            Some("https://api.example.com/proxy/v1/models")
        );
        assert_eq!(super::super::upstream::make_url("not a url", "/v1/models"), None);
    }

    #[test]
    fn snapshot_only_keeps_enabled_channels_and_resolves_upstream_model() {
        let mut disabled = channel("c2", "B", "https://b.example/v1", &["b-main"]);
        disabled.enabled = false;
        let config = GatewayConfig {
            channels: vec![
                channel("c1", "A", "https://a.example/v1", &["a-main", "shared"]),
                disabled,
            ],
            models: vec![
                route("gpt", &[("c1", None), ("c2", None)]),
                route("shared", &[("c1", Some("a-main"))]),
                route("only-disabled", &[("c2", None)]),
                route("empty", &[]),
            ],
            ..GatewayConfig::default()
        };
        let mut secrets = Secrets::default();
        secrets.api_keys.insert("c1".into(), "sk-1".into());
        let snapshot = build_snapshot(&config, &secrets);
        assert!(snapshot.channels.contains_key("c1"));
        assert!(!snapshot.channels.contains_key("c2"));
        assert_eq!(snapshot.model_routes["gpt"], vec!["c1".to_string()]);
        assert_eq!(snapshot.available_models, vec!["gpt".to_string(), "shared".to_string()]);
        // 显式绑定优先
        assert_eq!(snapshot.upstream_model("shared", "c1").as_deref(), Some("a-main"));
        // 渠道没有同名模型时回退主模型
        assert_eq!(snapshot.upstream_model("gpt", "c1").as_deref(), Some("a-main"));
        // 渠道存在同名模型时使用同名模型
        let config2 = GatewayConfig {
            channels: vec![channel("c1", "A", "https://a.example/v1", &["a-main", "shared"])],
            models: vec![route("shared", &[("c1", None)]), route("a-main", &[("c1", None)])],
            ..GatewayConfig::default()
        };
        let snap2 = build_snapshot(&config2, &Secrets::default());
        assert_eq!(snap2.upstream_model("shared", "c1").as_deref(), Some("shared"));
        assert_eq!(snap2.upstream_model("a-main", "c1").as_deref(), Some("a-main"));
        assert_eq!(snap2.upstream_model("missing", "c1").as_deref(), Some("a-main"));
    }

    #[test]
    fn sanitize_fills_ids_dedupes_models_and_trims() {
        let config = GatewayConfig {
            port: 0,
            channels: vec![Channel {
                id: " ".into(),
                name: "  DeepSeek ".into(),
                base_url: " https://api.deepseek.com/v1 ".into(),
                models: vec![" deepseek-chat ".into(), "".into(), "deepseek-chat".into()],
                proxy: ProxyConfig {
                    mode: ProxyMode::Direct,
                    host: " leftover ".into(),
                    port: 8080,
                    username: "u".into(),
                },
                ..Channel::default()
            }],
            models: vec![ModelRoute {
                alias: " gpt ".into(),
                bindings: vec![ModelBinding {
                    channel_id: " c1 ".into(),
                    upstream_model: Some("  ".into()),
                }],
            }],
            ..GatewayConfig::default()
        };
        let clean = sanitize_config(config);
        assert_eq!(clean.port, DEFAULT_PORT);
        assert!(clean.channels[0].id.starts_with("ch-"));
        assert_eq!(clean.channels[0].name, "DeepSeek");
        assert_eq!(clean.channels[0].base_url, "https://api.deepseek.com/v1");
        assert_eq!(clean.channels[0].models, vec!["deepseek-chat".to_string()]);
        assert!(clean.channels[0].proxy.host.is_empty());
        assert_eq!(clean.channels[0].proxy.port, 0);
        assert_eq!(clean.models[0].alias, "gpt");
        assert_eq!(clean.models[0].bindings[0].channel_id, "c1");
        assert_eq!(clean.models[0].bindings[0].upstream_model, None);
    }

    #[test]
    fn secrets_roundtrip_and_hint() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("gateway-secrets.json");
        let mut secrets = Secrets::default();
        secrets.server_key = " local-key ".into();
        secrets.api_keys.insert("c1".into(), "sk-1234567890abcd".into());
        save_secrets_to(&path, &secrets).unwrap();
        let loaded = load_secrets_from(&path);
        assert_eq!(loaded.server_key, "local-key");
        assert_eq!(loaded.api_keys["c1"], "sk-1234567890abcd");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert_eq!(key_hint(Some("sk-1234567890abcd")), "••••abcd");
        assert_eq!(key_hint(Some("abc")), "••••");
        assert_eq!(key_hint(Some("   ")), "");
        assert_eq!(key_hint(None), "");
    }
}
