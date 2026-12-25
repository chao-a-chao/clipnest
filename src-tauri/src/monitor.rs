// 面板按需读取快照；常驻端在后台持续记录 CPU 趋势，面板隐藏或退出期间也不中断。
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    sync::Mutex,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use sysinfo::{CpuRefreshKind, DiskRefreshKind, Disks, Networks, System};

/// 常驻端趋势采样间隔与保留窗口：每 2 秒一点，覆盖近 5 分钟（面板趋势图取最近 60 秒）。
pub const TREND_INTERVAL: Duration = Duration::from_secs(2);
const TREND_WINDOW_MS: u64 = 5 * 60 * 1000;
const TREND_CAPACITY: usize = 150;

/// 一次有效 CPU 采样。时间使用 Unix 毫秒，面板重启后仍能按真实时间跨度绘制。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct CpuSample {
    pub time: u64,
    pub value: f32,
}

/// 面板进程内的监控状态：快照按需采样，趋势历史由常驻端推送并缓存。
#[derive(Default)]
pub struct Monitor {
    sampler: Mutex<Option<Sampler>>,
    trend: Mutex<Vec<CpuSample>>,
}

impl Monitor {
    /// 保存常驻端推送的趋势历史，首次快照即可带出面板启动前记录的数据。
    pub fn set_trend(&self, samples: Vec<CpuSample>) {
        if let Ok(mut slot) = self.trend.lock() {
            *slot = samples;
        }
    }
}
struct Sampler {
    system: System,
    disks: Disks,
    networks: Option<Networks>,
    last: Option<Instant>,
    device: Device,
}

/// 只在首次采样时读取的静态设备信息，用于悬浮窗展示本机型号与系统。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    host_name: Option<String>,
    os_name: Option<String>,
    cpu_brand: Option<String>,
    cpu_cores: Option<usize>,
    cpu_threads: Option<usize>,
    cpu_arch: Option<String>,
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
    /// 系统已运行秒数，由系统接口在每次采样时计算，不缓存开机时间。
    uptime_seconds: u64,
    device: Device,
    /// 常驻端记录的趋势样本，面板首次打开即可绘制完整曲线。
    cpu_trend: Vec<CpuSample>,
}

impl Sampler {
    /// 只初始化总量统计，不枚举进程、文件或网络连接。
    fn new() -> Result<Self, String> {
        let mut system = System::new().map_err(|_| "无法读取系统信息")?;
        // 仅读取静态型号与核心数，不在此处采样占用率。
        system.refresh_cpu_list(CpuRefreshKind::nothing());
        let device = Device {
            host_name: System::host_name()
                .ok()
                .map(|name| name.trim_end_matches(".local").to_string())
                .filter(|name| !name.is_empty()),
            os_name: System::long_os_version().ok().filter(|name| !name.is_empty()),
            cpu_brand: system
                .cpus()
                .first()
                .map(|cpu| cpu.brand().trim().to_string())
                .filter(|brand| !brand.is_empty()),
            cpu_cores: System::physical_core_count().ok().filter(|count| *count > 0),
            cpu_threads: Some(system.cpus().len()).filter(|count| *count > 0),
            cpu_arch: Some(System::cpu_arch()).filter(|arch| !arch.is_empty()),
        };
        Ok(Self {
            system,
            disks: Disks::new_with_refreshed_list_specifics(
                DiskRefreshKind::nothing().with_storage(),
            )
            .map_err(|_| "无法读取磁盘信息")?,
            // 网卡不可用时，其余三项仍可独立展示。不向页面传递网卡标识或地址。
            networks: Networks::new().ok(),
            last: None,
            device,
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
            uptime_seconds: System::uptime().unwrap_or(0),
            device: self.device.clone(),
            cpu_trend: Vec::new(),
        }
    }
}

/// 在常驻端线程中持续采样 CPU，保留近 5 分钟样本并交给回调推送。
/// 首次刷新和长时间暂停后只建立差分基线；休眠恢复后清空旧样本，避免趋势跨过空缺。
pub fn record_trend(mut publish: impl FnMut(Vec<CpuSample>) + Send + 'static) {
    let _ = thread::Builder::new()
        .name("monitor-trend".into())
        .spawn(move || {
            let Ok(mut system) = System::new() else {
                return;
            };
            let mut last: Option<Instant> = None;
            let mut history: VecDeque<CpuSample> = VecDeque::new();
            loop {
                let now = Instant::now();
                let elapsed = last.replace(now).map(|last| now.duration_since(last));
                system.refresh_cpu_usage();
                let valid = elapsed.is_some_and(|d| {
                    d >= sysinfo::MINIMUM_CPU_UPDATE_INTERVAL && d < Duration::from_secs(6)
                });
                if valid {
                    let time = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    push_sample(
                        &mut history,
                        CpuSample {
                            time,
                            value: system.global_cpu_usage().clamp(0., 100.),
                        },
                    );
                    publish(history.iter().copied().collect());
                } else if elapsed.is_some_and(|d| d >= Duration::from_secs(6))
                    && !history.is_empty()
                {
                    history.clear();
                    publish(Vec::new());
                }
                thread::sleep(TREND_INTERVAL);
            }
        });
}

/// 追加样本并按真实时间窗与数量裁剪，只保留最近 5 分钟。
fn push_sample(history: &mut VecDeque<CpuSample>, sample: CpuSample) {
    history.push_back(sample);
    while history.len() > TREND_CAPACITY
        || history
            .front()
            .is_some_and(|first| sample.time.saturating_sub(first.time) > TREND_WINDOW_MS)
    {
        history.pop_front();
    }
}

/// 在工作线程读取一个快照，锁保护 CPU 差分基线，避免磁盘查询阻塞 UI。
#[tauri::command]
pub async fn system_snapshot(app: tauri::AppHandle) -> Result<Snapshot, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Monitor>();
        let mut snapshot = {
            let mut slot = state.sampler.lock().map_err(|_| "无法获取监控状态")?;
            if slot.is_none() {
                *slot = Some(Sampler::new()?);
            }
            slot.as_mut().unwrap().read()
        };
        snapshot.cpu_trend = state
            .trend
            .lock()
            .map(|samples| samples.clone())
            .unwrap_or_default();
        Ok(snapshot)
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
    /// 趋势缓冲只保留最近 5 分钟且不超过 150 个样本；时间跳跃后旧样本全部淘汰。
    #[test]
    fn trend_buffer_keeps_recent_window() {
        let mut history = VecDeque::new();
        for i in 0..200u64 {
            push_sample(
                &mut history,
                CpuSample {
                    time: i * 2000,
                    value: i as f32,
                },
            );
        }
        assert_eq!(history.len(), TREND_CAPACITY);
        let last = history.back().unwrap().time;
        assert!(last - history.front().unwrap().time <= TREND_WINDOW_MS);
        assert_eq!(last, 199 * 2000);
        push_sample(
            &mut history,
            CpuSample {
                time: last + 10 * 60 * 1000,
                value: 1.0,
            },
        );
        assert_eq!(history.len(), 1);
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
    /// 静态设备信息只读取一次，随每个快照返回且不包含任何进程或文件数据。
    #[test]
    fn snapshot_reports_static_device_info() {
        let mut sampler = Sampler::new().unwrap();
        let value = serde_json::to_value(sampler.read()).unwrap();
        let device = &value["device"];
        assert!(device.is_object());
        assert!(!device["cpuArch"].as_str().unwrap_or_default().is_empty());
        assert!(device.get("hostName").is_some() && device.get("osName").is_some());
        assert!(device["cpuThreads"].as_u64().is_some_and(|count| count > 0));
        assert!(value["uptimeSeconds"].as_u64().is_some_and(|seconds| seconds > 0));
    }
}
