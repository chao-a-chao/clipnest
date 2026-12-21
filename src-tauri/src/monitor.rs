// 监控对象延迟到第一次打开时创建，只处理单次请求，没有后台采样线程。
use serde::Serialize;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use sysinfo::{DiskRefreshKind, Disks, System};

#[derive(Default)]
pub struct Monitor(Mutex<Option<Sampler>>);
struct Sampler {
    system: System,
    disks: Disks,
    last: Option<Instant>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    cpu: Option<f32>,
    memory_used: u64,
    memory_total: u64,
    disk_used: Option<u64>,
    disk_total: Option<u64>,
}

impl Sampler {
    /// 只初始化总量统计，不枚举进程、文件或网络连接。
    fn new() -> Result<Self, String> {
        Ok(Self {
            system: System::new().map_err(|_| "无法读取系统信息")?,
            disks: Disks::new_with_refreshed_list_specifics(
                DiskRefreshKind::nothing().with_storage(),
            )
            .map_err(|_| "无法读取磁盘信息")?,
            last: None,
        })
    }

    /// 返回 CPU 区间用量、内存和启动卷容量。首次或暂停后等待第二个样本，避免显示虚假零值。
    fn read(&mut self) -> Snapshot {
        let now = Instant::now();
        let elapsed = self.last.replace(now).map(|last| now.duration_since(last));
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        let cpu = elapsed
            .filter(|d| *d >= sysinfo::MINIMUM_CPU_UPDATE_INTERVAL && *d < Duration::from_secs(6))
            .map(|_| self.system.global_cpu_usage().clamp(0., 100.));
        #[cfg(windows)]
        let root = format!(
            "{}\\",
            std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into())
        );
        #[cfg(target_os = "macos")]
        let root = String::from("/");
        let disk = self
            .disks
            .iter_mut()
            .find(|d| {
                d.mount_point()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&root)
            })
            .and_then(|d| {
                if !d.refresh_specifics(DiskRefreshKind::nothing().with_storage())
                    || d.total_space() == 0
                {
                    return None;
                }
                Some((
                    d.total_space().saturating_sub(d.available_space()),
                    d.total_space(),
                ))
            });
        Snapshot {
            cpu,
            memory_used: self.system.used_memory(),
            memory_total: self.system.total_memory(),
            disk_used: disk.map(|v| v.0),
            disk_total: disk.map(|v| v.1),
        }
    }
}

/// 在工作线程读取一个快照，锁保护 CPU 差分基线，避免磁盘查询阻塞 UI。
#[tauri::command]
pub async fn system_snapshot(app: tauri::AppHandle) -> Result<Snapshot, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Monitor>();
        let mut slot = state.0.lock().map_err(|_| "无法获取监控状态")?;
        if slot.is_none() {
            *slot = Some(Sampler::new()?);
        }
        Ok(slot.as_mut().unwrap().read())
    })
    .await
    .map_err(|_| "读取系统信息失败")?
}

#[cfg(test)]
mod tests {
    use super::*;
    /// 校验系统总量和差分范围，空闲不采样，恢复后重新预热。
    #[test]
    fn samples_only_on_demand() {
        let mut sampler = Sampler::new().unwrap();
        let first = sampler.read();
        assert!(first.cpu.is_none());
        assert!(first.memory_total >= first.memory_used && first.memory_used > 0);
        assert!(first
            .disk_total
            .is_some_and(|n| n > 0 && n >= first.disk_used.unwrap()));
        std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL + Duration::from_millis(100));
        assert!((0.0..=100.).contains(&sampler.read().cpu.unwrap()));
        sampler.last = Some(Instant::now() - Duration::from_secs(10));
        assert!(sampler.read().cpu.is_none());
    }
}
