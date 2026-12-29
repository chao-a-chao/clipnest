// AI 网关：兼容 OpenAI Chat Completions / Responses 的本机回环接口。
// 配置与密钥保存在应用数据目录；HTTP 服务随常驻进程运行，面板通过命令读写配置与查询统计。
pub mod config;
pub mod db;
pub mod failover;
pub mod host;
pub mod http;
pub mod processor;
pub mod router;
pub mod sse;
pub mod tester;
pub mod upstream;

#[cfg(test)]
mod tests;

pub use host::GatewayStatus;

use config::{
    key_hint, validate, Channel, ChannelSecretView, ConfigIssue, GatewayConfig, Secrets,
};
use processor::now_ms;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::Write,
};

/// 返回给设置页的视图：包含配置、校验问题、密钥提示（绝不回传密钥本身）与运行状态。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayView {
    #[serde(flatten)]
    pub config: GatewayConfig,
    pub issues: Vec<ConfigIssue>,
    pub has_server_key: bool,
    pub server_key_hint: String,
    pub channel_secrets: HashMap<String, ChannelSecretView>,
    pub status: GatewayStatus,
    pub endpoint: String,
    /// 最近一次保存是否成功；校验未通过时配置不会写入磁盘
    pub saved: bool,
}

fn view_from(config: GatewayConfig, secrets: &Secrets, saved: bool) -> GatewayView {
    let issues = validate(&config, &secrets.server_key);
    let mut channel_secrets = HashMap::new();
    for channel in &config.channels {
        let api_key = secrets
            .api_keys
            .get(&channel.id)
            .map(String::as_str)
            .filter(|value| !value.trim().is_empty());
        let proxy_password = secrets
            .proxy_passwords
            .get(&channel.id)
            .map(String::as_str)
            .filter(|value| !value.trim().is_empty());
        channel_secrets.insert(
            channel.id.clone(),
            ChannelSecretView {
                has_key: api_key.is_some(),
                key_hint: key_hint(api_key),
                has_proxy_password: proxy_password.is_some(),
            },
        );
    }
    let server_key = secrets
        .server_key
        .trim()
        .to_string();
    GatewayView {
        endpoint: format!("http://127.0.0.1:{}/v1", config.port),
        config,
        issues,
        has_server_key: !server_key.is_empty(),
        server_key_hint: key_hint(Some(&server_key)),
        channel_secrets,
        status: host::read_status(),
        saved,
    }
}

/// 通知常驻端重新读取配置（面板与常驻端之间已有的标准输出状态管道）。
fn notify_resident() {
    let mut stdout = std::io::stdout();
    let _ = writeln!(stdout, "gateway-reload");
    let _ = stdout.flush();
}

// ---------- 配置与密钥命令 ----------

#[tauri::command]
pub fn gateway_config_get() -> GatewayView {
    let config = config::load_config();
    let secrets = config::load_secrets();
    view_from(config, &secrets, true)
}

/// 保存配置：结构校验未通过时不写盘，返回 saved=false 与逐项问题供页面内联提示。
#[tauri::command]
pub fn gateway_config_set(config: GatewayConfig) -> Result<GatewayView, String> {
    let clean = config::sanitize_config(config);
    let secrets = config::load_secrets();
    let issues = validate(&clean, &secrets.server_key);
    if !issues.is_empty() {
        return Ok(view_from(clean, &secrets, false));
    }
    let path = config::config_path()?;
    let saved = config::save_config_to(&path, &clean)?;
    notify_resident();
    Ok(view_from(saved, &secrets, true))
}

/// 总开关：只切换启用偏好并通知常驻端；配置不完整时由常驻端把状态标为启动失败并说明原因。
#[tauri::command]
pub fn gateway_enabled_set(enabled: bool) -> Result<GatewayView, String> {
    let mut config = config::load_config();
    config.enabled = enabled;
    let path = config::config_path()?;
    let saved = config::save_config_to(&path, &config)?;
    notify_resident();
    let secrets = config::load_secrets();
    Ok(view_from(saved, &secrets, true))
}

/// 保存密钥：kind = server（网关访问密钥）/ apiKey（渠道上游 Key）/ proxyPassword（渠道代理密码）。
#[tauri::command]
pub fn gateway_secret_set(
    kind: String,
    channel_id: Option<String>,
    secret: String,
) -> Result<GatewayView, String> {
    let value = secret.trim();
    if value.is_empty() {
        return Err("请填写密钥".into());
    }
    let mut secrets = config::load_secrets();
    match kind.as_str() {
        "server" => {
            if value.chars().count() > 128 {
                return Err("网关访问密钥最多 128 个字符".into());
            }
            if !value.chars().all(|c| c.is_ascii_graphic()) {
                return Err("网关访问密钥只能包含可见 ASCII 字符".into());
            }
            secrets.server_key = value.to_string();
        }
        "apiKey" | "proxyPassword" => {
            let channel_id = channel_id
                .filter(|id| !id.trim().is_empty())
                .ok_or("缺少渠道编号")?;
            if value.len() > 4096 {
                return Err("密钥过长".into());
            }
            let map = if kind == "apiKey" {
                &mut secrets.api_keys
            } else {
                &mut secrets.proxy_passwords
            };
            map.insert(channel_id, value.to_string());
        }
        _ => return Err("不支持的密钥类型".into()),
    }
    config::save_secrets_to(&config::secrets_path()?, &secrets)?;
    notify_resident();
    Ok(view_from(config::load_config(), &secrets, true))
}

#[tauri::command]
pub fn gateway_secret_clear(kind: String, channel_id: Option<String>) -> Result<GatewayView, String> {
    let mut secrets = config::load_secrets();
    match kind.as_str() {
        "server" => secrets.server_key.clear(),
        "apiKey" | "proxyPassword" => {
            let channel_id = channel_id
                .filter(|id| !id.trim().is_empty())
                .ok_or("缺少渠道编号")?;
            let map = if kind == "apiKey" {
                &mut secrets.api_keys
            } else {
                &mut secrets.proxy_passwords
            };
            map.remove(&channel_id);
        }
        _ => return Err("不支持的密钥类型".into()),
    }
    config::save_secrets_to(&config::secrets_path()?, &secrets)?;
    notify_resident();
    Ok(view_from(config::load_config(), &secrets, true))
}

// ---------- 运行状态与连接测试 ----------

#[tauri::command]
pub fn gateway_status() -> GatewayStatus {
    host::read_status()
}

/// 渠道连接测试：GET <base_url>/models，展示接口延迟 RTT 与模型列表，不计入请求统计。
/// api_key 留空时使用已保存的渠道密钥（新增渠道尚未保存时可直接测试草稿中的密钥）。
#[tauri::command]
pub async fn gateway_channel_test(
    channel: Channel,
    api_key: Option<String>,
) -> Result<tester::TestOutcome, String> {
    let secrets = config::load_secrets();
    let key = api_key
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| secrets.api_keys.get(&channel.id).cloned())
        .unwrap_or_default();
    let proxy_password = secrets
        .proxy_passwords
        .get(&channel.id)
        .cloned()
        .unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || tester::fetch_models(&channel, &key, &proxy_password))
        .await
        .map_err(|_| "连接测试任务异常中止".to_string())?
}

// ---------- 历史与统计 ----------

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryQuery {
    pub model: Option<String>,
    pub channel: Option<String>,
    pub status: Option<String>,
    pub before_created_at: Option<i64>,
    pub before_id: Option<i64>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub items: Vec<db::RequestRecord>,
    pub has_more: bool,
    pub total: i64,
}

#[tauri::command]
pub fn gateway_history_list(query: HistoryQuery) -> Result<HistoryPage, String> {
    let path = config::db_path()?;
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let offset = query.offset.unwrap_or(0).max(0);
    let filter = db::HistoryFilter {
        model: query.model.filter(|value| !value.is_empty()),
        channel: query.channel.filter(|value| !value.is_empty()),
        status: query.status.filter(|value| !value.is_empty()),
        since: None,
        until: None,
    };
    let cursor = match (query.before_created_at, query.before_id) {
        (Some(created_at), Some(id)) => Some(db::HistoryCursor { created_at, id }),
        _ => None,
    };
    let mut items = db::recent(&path, &filter, cursor, limit + 1, offset)?;
    let has_more = items.len() as i64 > limit;
    if has_more {
        items.truncate(limit as usize);
    }
    let total = db::count(&path)?;
    Ok(HistoryPage {
        items,
        has_more,
        total,
    })
}

#[tauri::command]
pub fn gateway_history_delete(id: i64) -> Result<(), String> {
    db::delete(&config::db_path()?, id)
}

#[tauri::command]
pub fn gateway_history_clear() -> Result<(), String> {
    db::delete_all(&config::db_path()?)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFacets {
    pub models: Vec<String>,
    pub channels: Vec<String>,
}

/// 历史筛选下拉项：只返回历史中出现过的模型别名与渠道名。
#[tauri::command]
pub fn gateway_history_facets() -> Result<HistoryFacets, String> {
    let path = config::db_path()?;
    Ok(HistoryFacets {
        models: db::distinct_models(&path).unwrap_or_default(),
        channels: db::distinct_channels(&path).unwrap_or_default(),
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsView {
    pub range: String,
    pub metric: String,
    pub summary: db::WindowSummary,
    pub series: db::SeriesResult,
    pub channels: Vec<db::ChannelSummary>,
}

/// 统计窗口与口径聚合：range = hour | today | month | all；metric = speed | tokens | requests。
#[tauri::command]
pub fn gateway_stats(range: String, metric: String) -> Result<StatsView, String> {
    let range = match range.as_str() {
        db::RANGE_HOUR | db::RANGE_TODAY | db::RANGE_MONTH | db::RANGE_ALL => range,
        _ => db::RANGE_HOUR.to_string(),
    };
    let metric = match metric.as_str() {
        "speed" | "tokens" | "requests" => metric,
        _ => "speed".to_string(),
    };
    let path = config::db_path()?;
    let conn = db::open(&path)?;
    let offset = db::local_offset_seconds(&conn);
    drop(conn);
    let now = now_ms();
    let summary = db::summary(&path, &range, now, offset)?;
    let series = db::series(&path, &range, &metric, now, offset, 4)?;
    let channels = db::channel_summaries(&path, &range, now, offset, 3, &metric)?;
    Ok(StatsView {
        range,
        metric,
        summary,
        series,
        channels,
    })
}
