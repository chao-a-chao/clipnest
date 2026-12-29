// 请求历史与统计的 SQLite 存储：WAL 模式，写入与面板查询分用连接，按 created_at 倒序游标分页。
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::path::Path;

pub const RANGE_HOUR: &str = "hour";
pub const RANGE_TODAY: &str = "today";
pub const RANGE_MONTH: &str = "month";
pub const RANGE_ALL: &str = "all";

const MAX_DAY_BUCKETS: usize = 90;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RequestRecord {
    pub id: i64,
    /// Unix 毫秒
    pub created_at: i64,
    pub request_id: String,
    pub endpoint: String,
    pub protocol: String,
    pub is_stream: bool,
    pub requested_model: String,
    pub upstream_model: Option<String>,
    pub channel_id: Option<String>,
    pub channel_name: Option<String>,
    pub status: String,
    pub error_message: Option<String>,
    pub http_status: Option<u16>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub total_tokens: Option<i64>,
    pub token_source: Option<String>,
    pub ttft_ms: Option<i64>,
    pub generation_ms: Option<i64>,
    pub duration_ms: i64,
    pub output_tps: Option<f64>,
    pub speed_source: Option<String>,
    pub retry_reason: Option<String>,
    pub client_cancelled: bool,
}

impl Default for RequestRecord {
    fn default() -> Self {
        Self {
            id: 0,
            created_at: 0,
            request_id: String::new(),
            endpoint: String::new(),
            protocol: String::new(),
            is_stream: false,
            requested_model: String::new(),
            upstream_model: None,
            channel_id: None,
            channel_name: None,
            status: "failed".into(),
            error_message: None,
            http_status: None,
            input_tokens: None,
            output_tokens: None,
            total_tokens: None,
            token_source: None,
            ttft_ms: None,
            generation_ms: None,
            duration_ms: 0,
            output_tps: None,
            speed_source: None,
            retry_reason: None,
            client_cancelled: false,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct HistoryFilter {
    pub model: Option<String>,
    pub channel: Option<String>,
    pub status: Option<String>,
    pub since: Option<i64>,
    pub until: Option<i64>,
}

/// 历史分页游标：按 (created_at, id) 倒序翻页，避免 offset 随新记录写入而漂移。
#[derive(Clone, Copy, Debug)]
pub struct HistoryCursor {
    pub created_at: i64,
    pub id: i64,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowSummary {
    pub request_count: i64,
    pub success_count: i64,
    pub failure_count: i64,
    pub total_tokens: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub average_tps: Option<f64>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SeriesDescriptor {
    pub key: String,
    pub channel_name: String,
    pub model: String,
    pub request_count: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SeriesPoint {
    pub bucket_start: i64,
    pub series_key: String,
    pub value: f64,
    pub request_count: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SeriesResult {
    pub buckets: Vec<i64>,
    pub series: Vec<SeriesDescriptor>,
    pub points: Vec<SeriesPoint>,
    pub metric: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSummary {
    pub key: String,
    pub channel_name: String,
    pub model: String,
    pub request_count: i64,
    pub success_count: i64,
    pub total_tokens: i64,
    pub average_tps: Option<f64>,
    pub average_ttft: Option<f64>,
}

const PRAGMAS: &str = "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    protocol TEXT NOT NULL,
    stream INTEGER NOT NULL,
    requested_model TEXT NOT NULL,
    upstream_model TEXT,
    channel_id TEXT,
    channel_name TEXT,
    status TEXT NOT NULL,
    error_message TEXT,
    http_status INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    total_tokens INTEGER,
    token_source TEXT,
    ttft_ms INTEGER,
    generation_ms INTEGER,
    duration_ms INTEGER NOT NULL,
    output_tps REAL,
    speed_source TEXT,
    retry_reason TEXT,
    client_cancelled INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_requests_created_at ON requests(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requests_model ON requests(requested_model, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requests_channel ON requests(channel_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status, created_at DESC);
";

pub fn open(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法创建网关数据目录".to_string())?;
    }
    let conn = Connection::open(path).map_err(|error| format!("网关数据库打开失败：{error}"))?;
    conn.busy_timeout(std::time::Duration::from_millis(5000)).ok();
    // 并发打开时切换 WAL 可能短暂拿不到排他锁：失败不致命，已处于 WAL 时无需再次切换。
    let mode: String = conn
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap_or_default();
    if !mode.eq_ignore_ascii_case("wal") {
        let _ = conn.execute_batch(PRAGMAS);
    }
    conn.execute_batch(SCHEMA)
        .map_err(|error| format!("网关数据库初始化失败：{error}"))?;
    Ok(conn)
}

pub fn insert(path: &Path, record: &RequestRecord) -> Result<i64, String> {
    let conn = open(path)?;
    conn.execute(
        "INSERT INTO requests (
            created_at, request_id, endpoint, protocol, stream, requested_model, upstream_model,
            channel_id, channel_name, status, error_message, http_status,
            input_tokens, output_tokens, total_tokens, token_source,
            ttft_ms, generation_ms, duration_ms, output_tps, speed_source,
            retry_reason, client_cancelled
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23)",
        params![
            record.created_at,
            record.request_id,
            record.endpoint,
            record.protocol,
            record.is_stream as i64,
            record.requested_model,
            record.upstream_model,
            record.channel_id,
            record.channel_name,
            record.status,
            record.error_message,
            record.http_status.map(i64::from),
            record.input_tokens,
            record.output_tokens,
            record.total_tokens,
            record.token_source,
            record.ttft_ms,
            record.generation_ms,
            record.duration_ms,
            record.output_tps,
            record.speed_source,
            record.retry_reason,
            record.client_cancelled as i64,
        ],
    )
    .map_err(|error| format!("网关数据库写入失败：{error}"))?;
    Ok(conn.last_insert_rowid())
}

const SELECT_COLUMNS: &str = "id, created_at, request_id, endpoint, protocol, stream, requested_model, upstream_model,
    channel_id, channel_name, status, error_message, http_status,
    input_tokens, output_tokens, total_tokens, token_source,
    ttft_ms, generation_ms, duration_ms, output_tps, speed_source,
    retry_reason, client_cancelled";

fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RequestRecord> {
    Ok(RequestRecord {
        id: row.get(0)?,
        created_at: row.get(1)?,
        request_id: row.get(2)?,
        endpoint: row.get(3)?,
        protocol: row.get(4)?,
        is_stream: row.get::<_, i64>(5)? != 0,
        requested_model: row.get(6)?,
        upstream_model: row.get(7)?,
        channel_id: row.get(8)?,
        channel_name: row.get(9)?,
        status: row.get(10)?,
        error_message: row.get(11)?,
        http_status: row.get::<_, Option<i64>>(12)?.map(|v| v as u16),
        input_tokens: row.get(13)?,
        output_tokens: row.get(14)?,
        total_tokens: row.get(15)?,
        token_source: row.get(16)?,
        ttft_ms: row.get(17)?,
        generation_ms: row.get(18)?,
        duration_ms: row.get(19)?,
        output_tps: row.get(20)?,
        speed_source: row.get(21)?,
        retry_reason: row.get(22)?,
        client_cancelled: row.get::<_, i64>(23)? != 0,
    })
}

pub fn recent(
    path: &Path,
    filter: &HistoryFilter,
    before: Option<HistoryCursor>,
    limit: i64,
    offset: i64,
) -> Result<Vec<RequestRecord>, String> {
    let conn = open(path)?;
    let mut clauses: Vec<String> = Vec::new();
    let mut bindings: Vec<rusqlite::types::Value> = Vec::new();
    use rusqlite::types::Value as SqlValue;
    if let Some(model) = filter.model.as_deref().filter(|value| !value.is_empty()) {
        clauses.push("requested_model = ?".into());
        bindings.push(SqlValue::Text(model.to_string()));
    }
    if let Some(channel) = filter.channel.as_deref().filter(|value| !value.is_empty()) {
        clauses.push("channel_name = ?".into());
        bindings.push(SqlValue::Text(channel.to_string()));
    }
    if let Some(status) = filter.status.as_deref().filter(|value| !value.is_empty()) {
        clauses.push("status = ?".into());
        bindings.push(SqlValue::Text(status.to_string()));
    }
    if let Some(since) = filter.since {
        clauses.push("created_at >= ?".into());
        bindings.push(SqlValue::Integer(since));
    }
    if let Some(until) = filter.until {
        clauses.push("created_at <= ?".into());
        bindings.push(SqlValue::Integer(until));
    }
    if let Some(cursor) = before {
        clauses.push("(created_at < ? OR (created_at = ? AND id < ?))".into());
        bindings.push(SqlValue::Integer(cursor.created_at));
        bindings.push(SqlValue::Integer(cursor.created_at));
        bindings.push(SqlValue::Integer(cursor.id));
    }
    let where_clause = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let sql = format!(
        "SELECT {SELECT_COLUMNS} FROM requests {where_clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|error| format!("网关数据库查询失败：{error}"))?;
    let mut values = bindings;
    values.push(SqlValue::Integer(limit.max(0)));
    values.push(SqlValue::Integer(offset.max(0)));
    let rows = stmt
        .query_map(rusqlite::params_from_iter(values.iter()), map_row)
        .map_err(|error| format!("网关数据库查询失败：{error}"))?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|error| format!("网关数据库读取失败：{error}"))?);
    }
    Ok(result)
}

pub fn count(path: &Path) -> Result<i64, String> {
    let conn = open(path)?;
    conn.query_row("SELECT COUNT(*) FROM requests", [], |row| row.get(0))
        .map_err(|error| format!("网关数据库查询失败：{error}"))
}

pub fn delete(path: &Path, id: i64) -> Result<(), String> {
    let conn = open(path)?;
    conn.execute("DELETE FROM requests WHERE id = ?1", params![id])
        .map_err(|error| format!("网关数据库删除失败：{error}"))?;
    Ok(())
}

pub fn delete_all(path: &Path) -> Result<(), String> {
    let conn = open(path)?;
    conn.execute_batch("DELETE FROM requests; VACUUM;")
        .map_err(|error| format!("网关数据库清理失败：{error}"))
}

fn distinct_values(path: &Path, column: &str) -> Result<Vec<String>, String> {
    let conn = open(path)?;
    let sql = format!(
        "SELECT DISTINCT {column} FROM requests WHERE {column} IS NOT NULL AND {column} != '' ORDER BY {column} ASC"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|error| format!("网关数据库查询失败：{error}"))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| format!("网关数据库查询失败：{error}"))?;
    let mut values = Vec::new();
    for row in rows {
        values.push(row.map_err(|error| format!("网关数据库读取失败：{error}"))?);
    }
    Ok(values)
}

pub fn distinct_models(path: &Path) -> Result<Vec<String>, String> {
    distinct_values(path, "requested_model")
}

pub fn distinct_channels(path: &Path) -> Result<Vec<String>, String> {
    distinct_values(path, "channel_name")
}

/// 当前本地时区相对 UTC 的偏移秒数（由 SQLite localtime 计算，跨平台一致）。
pub fn local_offset_seconds(conn: &Connection) -> i64 {
    conn.query_row(
        "SELECT CAST(strftime('%s','now','localtime') AS INTEGER) - CAST(strftime('%s','now') AS INTEGER)",
        [],
        |row| row.get(0),
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or(0)
}

// ---------- 时间窗口与分桶 ----------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Window {
    pub buckets: Vec<i64>,
    pub bucket_ms: i64,
}

impl Window {
    pub fn start(&self) -> Option<i64> {
        self.buckets.first().copied()
    }

    pub fn end(&self) -> Option<i64> {
        self.buckets.last().map(|last| last + self.bucket_ms)
    }

    /// 把时间点落到所属桶的起点；早于窗口起点返回 None。
    pub fn bucket(&self, timestamp: i64) -> Option<i64> {
        let first = *self.buckets.first()?;
        if timestamp < first {
            return None;
        }
        let mut low = 0usize;
        let mut high = self.buckets.len() - 1;
        while low < high {
            let mid = (low + high + 1) / 2;
            if self.buckets[mid] <= timestamp {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        Some(self.buckets[low])
    }
}

/// 计算窗口内的桶起点（Unix 毫秒，升序）；`offset_secs` 为本地时区偏移。
pub fn window_buckets(range: &str, now_ms: i64, offset_secs: i64, earliest_ms: Option<i64>) -> Vec<i64> {
    let offset_ms = offset_secs * 1000;
    let local_now = now_ms + offset_ms;
    match range {
        RANGE_HOUR => {
            let current_minute = now_ms - now_ms.rem_euclid(60_000);
            (0..60)
                .rev()
                .map(|index| current_minute - index * 60_000)
                .collect()
        }
        RANGE_TODAY => {
            let day_start_local = local_now - local_now.rem_euclid(86_400_000);
            let hour_start_local = local_now - local_now.rem_euclid(3_600_000);
            let mut buckets = Vec::new();
            let mut cursor = day_start_local;
            while cursor <= hour_start_local {
                buckets.push(cursor - offset_ms);
                cursor += 3_600_000;
            }
            buckets
        }
        RANGE_MONTH => {
            let today_local = local_now - local_now.rem_euclid(86_400_000);
            let start = today_local - 29 * 86_400_000;
            (0..30).map(|index| start + index * 86_400_000 - offset_ms).collect()
        }
        _ => {
            let Some(earliest) = earliest_ms else {
                return Vec::new();
            };
            let earliest_local = earliest + offset_ms;
            let first_day = earliest_local - earliest_local.rem_euclid(86_400_000);
            let today_local = local_now - local_now.rem_euclid(86_400_000);
            let mut buckets = Vec::new();
            let mut cursor = first_day;
            while cursor <= today_local {
                buckets.push(cursor - offset_ms);
                cursor += 86_400_000;
            }
            if buckets.len() > MAX_DAY_BUCKETS {
                buckets = buckets.split_off(buckets.len() - MAX_DAY_BUCKETS);
            }
            buckets
        }
    }
}

pub fn bucket_ms(range: &str) -> i64 {
    match range {
        RANGE_HOUR => 60_000,
        RANGE_TODAY => 3_600_000,
        _ => 86_400_000,
    }
}

pub fn resolve_window(conn: &Connection, range: &str, now_ms: i64, offset_secs: i64) -> Window {
    let earliest = if range == RANGE_ALL {
        conn.query_row("SELECT MIN(created_at) FROM requests", [], |row| row.get::<_, Option<i64>>(0))
            .optional()
            .ok()
            .flatten()
            .flatten()
    } else {
        None
    };
    Window {
        buckets: window_buckets(range, now_ms, offset_secs, earliest),
        bucket_ms: bucket_ms(range),
    }
}

// ---------- 聚合查询 ----------

pub fn summary_between(path: &Path, since_ms: i64, until_ms: Option<i64>) -> Result<WindowSummary, String> {
    let conn = open(path)?;
    conn.query_row(
        "SELECT COUNT(*),
                SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END),
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END),
                SUM(COALESCE(total_tokens, COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0))),
                SUM(COALESCE(input_tokens, 0)),
                SUM(COALESCE(output_tokens, 0)),
                AVG(CASE WHEN status = 'success' AND output_tps IS NOT NULL THEN output_tps END)
         FROM requests
         WHERE created_at >= ?1 AND (?2 IS NULL OR created_at < ?2) AND status != 'rejected'",
        params![since_ms, until_ms],
        |row| {
            Ok(WindowSummary {
                request_count: row.get::<_, Option<i64>>(0)?.unwrap_or(0),
                success_count: row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                failure_count: row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                total_tokens: row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                input_tokens: row.get::<_, Option<i64>>(4)?.unwrap_or(0),
                output_tokens: row.get::<_, Option<i64>>(5)?.unwrap_or(0),
                average_tps: row.get::<_, Option<f64>>(6)?,
            })
        },
    )
    .map_err(|error| format!("网关统计查询失败：{error}"))
}

pub fn summary(path: &Path, range: &str, now_ms: i64, offset_secs: i64) -> Result<WindowSummary, String> {
    let conn = open(path)?;
    let window = resolve_window(&conn, range, now_ms, offset_secs);
    let (Some(start), Some(end)) = (window.start(), window.end()) else {
        return Ok(WindowSummary::default());
    };
    summary_between(path, start, Some(end))
}

/// 按窗口与口径聚合指标值，只保留请求量最高的若干系列：
/// - speed：仅统计成功请求的平均 Output TPS（空桶不画点）
/// - tokens：统计成功与失败请求的 Token 总量（本地拒绝不计入）
/// - requests：统计请求次数（本地拒绝不计入）
pub fn series(
    path: &Path,
    range: &str,
    metric: &str,
    now_ms: i64,
    offset_secs: i64,
    series_limit: usize,
) -> Result<SeriesResult, String> {
    let conn = open(path)?;
    let window = resolve_window(&conn, range, now_ms, offset_secs);
    let (Some(window_start), Some(window_end)) = (window.start(), window.end()) else {
        return Ok(SeriesResult {
            buckets: Vec::new(),
            series: Vec::new(),
            points: Vec::new(),
            metric: metric.to_string(),
        });
    };
    let mut stmt = conn
        .prepare(
            "SELECT created_at, channel_name, requested_model, status, output_tps,
                    COALESCE(total_tokens, COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0))
             FROM requests
             WHERE created_at >= ?1 AND created_at < ?2 AND status != 'rejected'",
        )
        .map_err(|error| format!("网关统计查询失败：{error}"))?;
    let rows = stmt
        .query_map(params![window_start, window_end], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<f64>>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })
        .map_err(|error| format!("网关统计查询失败：{error}"))?;

    struct Sample {
        bucket: i64,
        key: String,
        value: f64,
    }
    let mut samples: Vec<Sample> = Vec::new();
    let mut counts: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    let mut names: std::collections::HashMap<String, (String, String)> = std::collections::HashMap::new();
    for row in rows {
        let (created_at, channel, model, status, output_tps, tokens) =
            row.map_err(|error| format!("网关统计读取失败：{error}"))?;
        let (Some(channel), Some(model)) = (channel.filter(|v| !v.is_empty()), model.filter(|v| !v.is_empty())) else {
            continue;
        };
        let contribution = match metric {
            "speed" => {
                if status != "success" {
                    continue;
                }
                match output_tps {
                    Some(tps) if tps.is_finite() && tps > 0.0 => tps,
                    _ => continue,
                }
            }
            "tokens" => tokens as f64,
            _ => 1.0,
        };
        let Some(bucket) = window.bucket(created_at) else {
            continue;
        };
        let key = format!("{channel}|{model}");
        *counts.entry(key.clone()).or_insert(0) += 1;
        names.entry(key.clone()).or_insert((channel, model));
        samples.push(Sample { bucket, key, value: contribution });
    }

    let mut top_keys: Vec<String> = counts.keys().cloned().collect();
    top_keys.sort_by(|a, b| counts[b].cmp(&counts[a]).then_with(|| a.cmp(b)));
    top_keys.truncate(series_limit);

    let mut sums: std::collections::HashMap<(String, i64), (f64, i64)> = std::collections::HashMap::new();
    for sample in samples.iter().filter(|sample| top_keys.contains(&sample.key)) {
        let entry = sums.entry((sample.key.clone(), sample.bucket)).or_insert((0.0, 0));
        entry.0 += sample.value;
        entry.1 += 1;
    }
    let mut points = Vec::new();
    for key in &top_keys {
        for bucket in &window.buckets {
            if let Some((sum, count)) = sums.get(&(key.clone(), *bucket)) {
                if *count > 0 {
                    points.push(SeriesPoint {
                        bucket_start: *bucket,
                        series_key: key.clone(),
                        value: if metric == "speed" { sum / *count as f64 } else { *sum },
                        request_count: *count,
                    });
                }
            }
        }
    }
    let series = top_keys
        .iter()
        .filter_map(|key| {
            let (channel, model) = names.get(key)?;
            Some(SeriesDescriptor {
                key: key.clone(),
                channel_name: channel.clone(),
                model: model.clone(),
                request_count: counts[key],
            })
        })
        .collect();
    Ok(SeriesResult {
        buckets: window.buckets,
        series,
        points,
        metric: metric.to_string(),
    })
}

pub fn channel_summaries(
    path: &Path,
    range: &str,
    now_ms: i64,
    offset_secs: i64,
    limit: i64,
    metric: &str,
) -> Result<Vec<ChannelSummary>, String> {
    let conn = open(path)?;
    let window = resolve_window(&conn, range, now_ms, offset_secs);
    let (Some(window_start), Some(window_end)) = (window.start(), window.end()) else {
        return Ok(Vec::new());
    };
    let order = match metric {
        "tokens" => "tokens DESC",
        "speed" => "tps IS NULL, tps DESC",
        _ => "total DESC",
    };
    let sql = format!(
        "SELECT channel_name,
                requested_model,
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
                SUM(COALESCE(total_tokens, COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0))) AS tokens,
                AVG(CASE WHEN status = 'success' AND output_tps IS NOT NULL THEN output_tps END) AS tps,
                AVG(CASE WHEN status = 'success' AND ttft_ms IS NOT NULL THEN ttft_ms END) AS ttft
         FROM requests
         WHERE created_at >= ?1 AND created_at < ?2
           AND status != 'rejected'
           AND channel_name IS NOT NULL AND channel_name != ''
         GROUP BY channel_name, requested_model
         ORDER BY {order}, total DESC, channel_name ASC, requested_model ASC
         LIMIT ?3"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|error| format!("网关统计查询失败：{error}"))?;
    let rows = stmt
        .query_map(params![window_start, window_end, limit], |row| {
            Ok(ChannelSummary {
                key: String::new(),
                channel_name: row.get(0)?,
                model: row.get(1)?,
                request_count: row.get(2)?,
                success_count: row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                total_tokens: row.get::<_, Option<i64>>(4)?.unwrap_or(0),
                average_tps: row.get(5)?,
                average_ttft: row.get(6)?,
            })
        })
        .map_err(|error| format!("网关统计查询失败：{error}"))?;
    let mut result = Vec::new();
    for row in rows {
        let mut summary = row.map_err(|error| format!("网关统计读取失败：{error}"))?;
        summary.key = format!("{}|{}", summary.channel_name, summary.model);
        result.push(summary);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(created_at: i64, model: &str, channel: &str, status: &str, output_tps: Option<f64>, tokens: i64) -> RequestRecord {
        RequestRecord {
            created_at,
            request_id: format!("req-{created_at}"),
            endpoint: "/v1/chat/completions".into(),
            protocol: "chat".into(),
            is_stream: true,
            requested_model: model.into(),
            upstream_model: Some(model.into()),
            channel_id: Some(format!("id-{channel}")),
            channel_name: Some(channel.into()),
            status: status.into(),
            output_tps,
            speed_source: output_tps.map(|_| "usage".into()),
            input_tokens: Some(tokens / 2),
            output_tokens: Some(tokens - tokens / 2),
            total_tokens: Some(tokens),
            token_source: Some("usage".into()),
            ttft_ms: Some(100),
            generation_ms: Some(500),
            duration_ms: 600,
            ..RequestRecord::default()
        }
    }

    #[test]
    fn inserts_lists_filters_and_paginates_by_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("aigateway.db");
        for (index, (model, channel, status)) in [
            ("m1", "A", "success"),
            ("m1", "B", "success"),
            ("m2", "A", "failed"),
            ("m1", "A", "rejected"),
        ]
        .iter()
        .enumerate()
        {
            let mut item = record(1_700_000_000_000 + index as i64 * 1000, model, channel, status, None, 10);
            item.id = 0;
            insert(&path, &item).unwrap();
        }
        assert_eq!(count(&path).unwrap(), 4);
        let all = recent(&path, &HistoryFilter::default(), None, 50, 0).unwrap();
        assert_eq!(all.len(), 4);
        // 倒序：最新在前
        assert_eq!(all[0].created_at, 1_700_000_003_000);
        assert_eq!(all[0].status, "rejected");
        // 游标翻页：取前两条之后继续
        let first_page = recent(&path, &HistoryFilter::default(), None, 2, 0).unwrap();
        assert_eq!(first_page.len(), 2);
        let cursor = HistoryCursor { created_at: first_page[1].created_at, id: first_page[1].id };
        let second_page = recent(&path, &HistoryFilter::default(), Some(cursor), 2, 0).unwrap();
        assert_eq!(second_page.len(), 2);
        assert!(second_page.iter().all(|item| item.created_at < first_page[1].created_at));
        // 筛选
        let filter = HistoryFilter { model: Some("m1".into()), channel: Some("A".into()), status: Some("success".into()), ..HistoryFilter::default() };
        let filtered = recent(&path, &filter, None, 50, 0).unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].requested_model, "m1");
        assert_eq!(distinct_models(&path).unwrap(), vec!["m1".to_string(), "m2".to_string()]);
        assert_eq!(distinct_channels(&path).unwrap(), vec!["A".to_string(), "B".to_string()]);
        // 删除单条与清空
        let id = filtered[0].id;
        delete(&path, id).unwrap();
        assert_eq!(count(&path).unwrap(), 3);
        delete_all(&path).unwrap();
        assert_eq!(count(&path).unwrap(), 0);
    }

    #[test]
    fn summary_and_series_exclude_rejected_and_bucket_by_window() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("aigateway.db");
        // now 对齐到整分钟，offset = 0
        let now = 1_700_000_040_000i64; // 分钟边界
        let minute = 60_000i64;
        insert(&path, &record(now - 2 * minute + 1000, "m1", "A", "success", Some(20.0), 100)).unwrap();
        insert(&path, &record(now - 2 * minute + 2000, "m1", "A", "success", Some(40.0), 200)).unwrap();
        insert(&path, &record(now - minute + 1000, "m1", "B", "failed", None, 30)).unwrap();
        insert(&path, &record(now - 1000, "m2", "A", "rejected", None, 0)).unwrap();

        let summary = summary(&path, RANGE_HOUR, now, 0).unwrap();
        assert_eq!(summary.request_count, 3); // rejected 不计入
        assert_eq!(summary.success_count, 2);
        assert_eq!(summary.failure_count, 1);
        assert_eq!(summary.total_tokens, 330);
        assert!((summary.average_tps.unwrap() - 30.0).abs() < 1e-9);

        // speed：仅成功请求，桶内取平均
        let speed = series(&path, RANGE_HOUR, "speed", now, 0, 4).unwrap();
        assert_eq!(speed.buckets.len(), 60);
        assert_eq!(speed.series.len(), 1);
        assert_eq!(speed.series[0].key, "A|m1");
        let bucket = now - 2 * minute;
        let point = speed.points.iter().find(|p| p.bucket_start == bucket).unwrap();
        assert!((point.value - 30.0).abs() < 1e-9);
        assert_eq!(point.request_count, 2);
        // 空桶不画点
        assert!(speed.points.iter().all(|p| p.bucket_start != now - 10 * minute));

        // tokens：成功与失败都计入
        let tokens = series(&path, RANGE_HOUR, "tokens", now, 0, 4).unwrap();
        let a_total: f64 = tokens.points.iter().filter(|p| p.series_key == "A|m1").map(|p| p.value).sum();
        let b_total: f64 = tokens.points.iter().filter(|p| p.series_key == "B|m1").map(|p| p.value).sum();
        assert!((a_total - 300.0).abs() < 1e-9);
        assert!((b_total - 30.0).abs() < 1e-9);

        // requests：按请求次数排序，最多 4 条
        let requests = series(&path, RANGE_HOUR, "requests", now, 0, 1).unwrap();
        assert_eq!(requests.series.len(), 1);
        assert_eq!(requests.series[0].key, "A|m1");
        assert_eq!(requests.series[0].request_count, 2);

        // 渠道排行
        let channels = channel_summaries(&path, RANGE_HOUR, now, 0, 3, "requests").unwrap();
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0].channel_name, "A");
        assert_eq!(channels[0].request_count, 2);
        assert_eq!(channels[0].success_count, 2);
        assert!((channels[0].average_tps.unwrap() - 30.0).abs() < 1e-9);
        assert!((channels[0].average_ttft.unwrap() - 100.0).abs() < 1e-9);
    }

    #[test]
    fn buckets_respect_range_and_local_offset() {
        // 2026-12-29 00:30:00 UTC，offset = +8h → 本地 08:30
        let now = 1_798_504_200_000i64;
        let offset = 8 * 3600;
        let hour = window_buckets(RANGE_HOUR, now, offset, None);
        assert_eq!(hour.len(), 60);
        assert_eq!(hour[59], now - now.rem_euclid(60_000));
        let today = window_buckets(RANGE_TODAY, now, offset, None);
        assert_eq!(today.len(), 9); // 本地 00:00 到 08:00 共 9 个小时桶
        assert_eq!(today[0], now + offset * 1000 - (now + offset * 1000).rem_euclid(86_400_000) - offset * 1000);
        let month = window_buckets(RANGE_MONTH, now, offset, None);
        assert_eq!(month.len(), 30);
        assert_eq!(month[29], today[0]);
        // all：按最早记录到今天的自然日，最多 90 个桶
        let earliest = now - 200 * 86_400_000;
        let all = window_buckets(RANGE_ALL, now, offset, Some(earliest));
        assert_eq!(all.len(), MAX_DAY_BUCKETS);
        assert_eq!(all[all.len() - 1], today[0]);
        assert!(window_buckets(RANGE_ALL, now, offset, None).is_empty());
        // bucket(containing) 二分查找
        let window = Window { buckets: vec![1000, 2000, 3000], bucket_ms: 1000 };
        assert_eq!(window.bucket(500), None);
        assert_eq!(window.bucket(1000), Some(1000));
        assert_eq!(window.bucket(2500), Some(2000));
        assert_eq!(window.bucket(3999), Some(3000));
        assert_eq!(window.end(), Some(4000));
    }
}
