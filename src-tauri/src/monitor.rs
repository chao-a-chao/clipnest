// 监控对象延迟到第一次打开时创建，只处理单次请求，没有后台采样线程。
use serde::Serialize;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use sysinfo::{DiskRefreshKind, Disks, Networks, System};

#[derive(Default)]
pub struct Monitor(Mutex<Option<Sampler>>);
struct Sampler {
    system: System,
    disks: Disks,
    networks: Option<Networks>,
    last: Option<Instant>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NetworkRate {
    download_bytes_per_second: f64,
    upload_bytes_per_second: f64,
}

/// 将各网卡的区间增量换算为每秒字节数。采样间隔可能因系统调度延长，不能固定除以两秒。
fn network_rate(
    deltas: impl Iterator<Item = (u64, u64)>,
    elapsed: Duration,
) -> Option<NetworkRate> {
    let (down, up) =
        deltas.reduce(|(rx, tx), (a, b)| (rx.saturating_add(a), tx.saturating_add(b)))?;
    let seconds = elapsed.as_secs_f64();
    Some(NetworkRate {
        download_bytes_per_second: down as f64 / seconds,
        upload_bytes_per_second: up as f64 / seconds,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    cpu: Option<f32>,
    memory_used: u64,
    memory_total: u64,
    disk_used: Option<u64>,
    disk_total: Option<u64>,
    network: Option<NetworkRate>,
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
            // 网卡不可用时，其余三项仍可独立展示。不向页面传递网卡标识或地址。
            networks: Networks::new().ok(),
            last: None,
        })
    }

    /// 读取内存、启动卷、CPU 与网卡增量。首次和长时间暂停后只更新差分基线。
    fn read(&mut self) -> Snapshot {
        let now = Instant::now();
        let elapsed = self
            .last
            .replace(now)
            .map(|last| now.duration_since(last))
            .filter(|d| *d >= sysinfo::MINIMUM_CPU_UPDATE_INTERVAL && *d < Duration::from_secs(6));
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        let cpu = elapsed.map(|_| self.system.global_cpu_usage().clamp(0., 100.));
        let network = self.networks.as_mut().and_then(|interfaces| {
            // 删除已拔出的网卡。macOS 排除本机回环，Windows 的 sysinfo 已过滤软件回环。
            interfaces.refresh(true);
            let deltas = interfaces
                .iter()
                .filter(|(name, _)| *name != "lo0")
                .map(|(_, nic)| (nic.received(), nic.transmitted()));
            network_rate(deltas, elapsed?)
        });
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
            network,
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

    /// 用虚构的多网卡增量和非整数秒间隔验证汇总、收发方向与无网卡状态。
    #[test]
    fn network_rate_uses_actual_interval() {
        let interval = Duration::from_millis(2500);
        let rate = network_rate([(500, 125), (2000, 375)].into_iter(), interval).unwrap();
        assert_eq!(rate.download_bytes_per_second, 1000.);
        assert_eq!(rate.upload_bytes_per_second, 200.);
        assert!(network_rate(std::iter::empty(), interval).is_none());
        assert_eq!(
            serde_json::to_value(rate).unwrap()["downloadBytesPerSecond"],
            1000.
        );
    }
    /// 校验系统总量和差分范围，空闲不采样，恢复后重新预热。
    #[test]
    fn samples_only_on_demand() {
        let mut sampler = Sampler::new().unwrap();
        let first = sampler.read();
        assert!(first.cpu.is_none());
        assert!(first.network.is_none());
        assert!(first.memory_total >= first.memory_used && first.memory_used > 0);
        assert!(first
            .disk_total
            .is_some_and(|n| n > 0 && n >= first.disk_used.unwrap()));
        std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL + Duration::from_millis(100));
        assert!((0.0..=100.).contains(&sampler.read().cpu.unwrap()));
        sampler.last = Some(Instant::now() - Duration::from_secs(10));
        let resumed = sampler.read();
        assert!(resumed.cpu.is_none() && resumed.network.is_none());
    }
}
