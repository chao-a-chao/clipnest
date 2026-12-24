// 脱敏诊断报告：只包含版本、平台、容量与资源占用汇总。
// 不包含剪贴板正文、密码本内容、文件名或完整本机路径，用户可安全地附在反馈中。
use crate::{
    clipboard::Clipboard,
    history::{HistoryStats, Limits},
    polling,
};
use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    generated_at: i64,
    app_version: &'static str,
    platform: Platform,
    /// 仅应用数据目录名（应用标识），不暴露用户名与完整路径。
    data_dir_name: &'static str,
    history: HistorySection,
    polling: PollingSection,
    system: SystemSection,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Platform {
    os: &'static str,
    arch: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HistorySection {
    count: i64,
    bytes: i64,
    pinned_count: i64,
    max_items: i64,
    max_item_bytes: i64,
    max_total_bytes: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PollingSection {
    /// macOS 为 adaptive-polling，Windows 为 event-driven。
    mode: &'static str,
    base_interval_ms: u64,
    max_interval_ms: u64,
    /// 常驻进程最近心跳；常驻未运行或心跳过期时为 null。
    resident: Option<polling::PollingState>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SystemSection {
    memory_used_bytes: u64,
    memory_total_bytes: u64,
    /// 两次采样差分得到的整机 CPU 占用百分比，采样失败时为 null。
    cpu_usage_percent: Option<f32>,
}

fn build_report(stats: HistoryStats, limits: Limits) -> Report {
    let (memory_used_bytes, memory_total_bytes, cpu_usage_percent) = match sysinfo::System::new() {
        Ok(mut system) => {
            system.refresh_memory();
            system.refresh_cpu_usage();
            std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
            system.refresh_cpu_usage();
            (
                system.used_memory(),
                system.total_memory(),
                Some(system.global_cpu_usage().clamp(0.0, 100.0)),
            )
        }
        Err(_) => (0, 0, None),
    };
    Report {
        generated_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64,
        app_version: env!("CARGO_PKG_VERSION"),
        platform: Platform {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
        },
        data_dir_name: env!("CLIPNEST_IDENTIFIER"),
        history: HistorySection {
            count: stats.count,
            bytes: stats.bytes,
            pinned_count: stats.pinned_count,
            max_items: limits.max_items,
            max_item_bytes: limits.max_item_bytes,
            max_total_bytes: limits.max_total_bytes,
        },
        polling: PollingSection {
            mode: if cfg!(target_os = "macos") {
                "adaptive-polling"
            } else {
                "event-driven"
            },
            base_interval_ms: polling::BASE_INTERVAL.as_millis() as u64,
            max_interval_ms: polling::MAX_INTERVAL.as_millis() as u64,
            resident: polling::read_state(),
        },
        system: SystemSection {
            memory_used_bytes,
            memory_total_bytes,
            cpu_usage_percent,
        },
    }
}

/// 由用户选择保存位置，导出脱敏诊断 JSON。取消选择时不写入任何文件。
#[tauri::command]
pub async fn export_diagnostics(
    app: tauri::AppHandle,
    state: State<'_, Clipboard>,
) -> Result<bool, String> {
    let _job = crate::panel::begin_job(app)?;
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_file_name("clipnest-diagnostics.json")
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let (stats, limits) = state.stats()?;
    let report = tauri::async_runtime::spawn_blocking(move || build_report(stats, limits))
        .await
        .map_err(|_| "无法生成诊断报告")?;
    let bytes = serde_json::to_vec_pretty(&report).map_err(|_| "无法生成诊断报告")?;
    file.write(&bytes).await.map_err(|_| "无法写入诊断报告")?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 报告只包含汇总字段，序列化结果不出现正文、密码或路径类键名。
    #[test]
    fn report_is_redacted() {
        let report = build_report(
            HistoryStats {
                count: 3,
                bytes: 1024,
                pinned_count: 1,
            },
            Limits::default(),
        );
        let text = serde_json::to_string(&report).unwrap();
        for forbidden in ["clipboardText", "password", "notes", "/Users/", "C:\\\\"] {
            assert!(!text.contains(forbidden), "报告不应包含 {forbidden}");
        }
        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["history"]["count"], 3);
        assert_eq!(value["history"]["maxItems"], crate::history::LIMIT);
        assert_eq!(value["polling"]["baseIntervalMs"], 180);
        assert_eq!(value["polling"]["maxIntervalMs"], 2000);
    }
}
