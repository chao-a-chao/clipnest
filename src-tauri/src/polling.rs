// macOS 剪贴板轮询的自适应降频与常驻状态心跳。
// Windows 通过 WM_CLIPBOARDUPDATE 事件监听，不使用轮询；本模块的退避逻辑与平台无关，便于单测。
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// 活跃期轮询间隔：复制后最迟约 180ms 被采集，与历史版本行为一致。
pub const BASE_INTERVAL: Duration = Duration::from_millis(180);
/// 空闲/锁屏时允许的最大间隔。解锁后的第一次复制最迟约 2 秒被采集，随后立即恢复快速轮询。
pub const MAX_INTERVAL: Duration = Duration::from_millis(2000);

/// 根据距上次剪贴板变化的空闲时长决定轮询间隔。
/// 锁屏或系统拒绝读取时直接使用最大间隔；任意一次变化都会重置为空闲零点。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PollBackoff {
    idle: Duration,
    locked: bool,
}

impl PollBackoff {
    pub fn new() -> Self {
        Self::default()
    }

    /// 当前应使用的轮询间隔。
    pub fn interval(&self) -> Duration {
        if self.locked {
            return MAX_INTERVAL;
        }
        match self.idle.as_secs() {
            0..=29 => BASE_INTERVAL,
            30..=119 => Duration::from_millis(500),
            120..=299 => Duration::from_millis(1000),
            _ => MAX_INTERVAL,
        }
    }

    /// 记录一次没有变化的轮询，返回下一次应使用的间隔。
    pub fn advance(&mut self, elapsed: Duration) -> Duration {
        self.idle = self.idle.saturating_add(elapsed);
        self.interval()
    }

    /// 剪贴板发生变化或用户恢复活动：立即回到快速轮询。
    pub fn on_change(&mut self) {
        self.idle = Duration::ZERO;
        self.locked = false;
    }

    /// 锁屏/解锁或读取被系统拒绝/恢复时调用。解锁后从快速轮询重新开始计时。
    pub fn set_locked(&mut self, locked: bool) {
        if self.locked && !locked {
            self.idle = Duration::ZERO;
        }
        self.locked = locked;
    }

    pub fn idle(&self) -> Duration {
        self.idle
    }

    pub fn locked(&self) -> bool {
        self.locked
    }
}

/// 常驻进程写入的心跳状态，供面板进程生成脱敏诊断报告。
/// 只包含间隔、空闲时长与进程资源占用，不包含剪贴板内容、密码或文件路径。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollingState {
    pub interval_ms: u64,
    pub idle_secs: u64,
    pub locked: bool,
    pub updated_at: i64,
    /// 常驻进程峰值常驻内存（字节），平台不支持时为 null。
    pub resident_peak_rss_bytes: Option<u64>,
    /// 常驻进程累计 CPU 时间（秒，用户态+内核态），平台不支持时为 null。
    pub resident_cpu_secs: Option<f64>,
}

/// 心跳文件位置：应用数据目录下的 diagnostics/polling.json。
/// 诊断报告只展示目录名（应用标识），不展示完整路径。
pub fn state_path() -> Option<PathBuf> {
    dirs::data_dir().map(|dir| {
        dir.join(env!("CLIPNEST_IDENTIFIER"))
            .join("diagnostics")
            .join("polling.json")
    })
}

/// 常驻进程资源占用采样。macOS 用 getrusage 读取本进程峰值 RSS 与累计 CPU 时间。
#[cfg(target_os = "macos")]
fn resident_usage() -> (Option<u64>, Option<f64>) {
    // SAFETY: usage 为栈上零初始化结构体，getrusage 只写入该结构体。
    unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) != 0 {
            return (None, None);
        }
        // macOS 的 ru_maxrss 单位是字节（Linux 为 KiB，本函数仅在 macOS 编译）。
        let rss = u64::try_from(usage.ru_maxrss).ok().filter(|v| *v > 0);
        let cpu = usage.ru_utime.tv_sec as f64
            + usage.ru_utime.tv_usec as f64 / 1_000_000.0
            + usage.ru_stime.tv_sec as f64
            + usage.ru_stime.tv_usec as f64 / 1_000_000.0;
        (rss, Some(cpu))
    }
}

#[cfg(not(target_os = "macos"))]
fn resident_usage() -> (Option<u64>, Option<f64>) {
    (None, None)
}

/// 把当前轮询状态写入心跳文件。失败时静默忽略，心跳只是诊断辅助，不能影响监听。
pub fn record_state(backoff: &PollBackoff) {
    let Some(path) = state_path() else { return };
    let (rss, cpu) = resident_usage();
    let state = PollingState {
        interval_ms: backoff.interval().as_millis() as u64,
        idle_secs: backoff.idle().as_secs(),
        locked: backoff.locked(),
        updated_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64,
        resident_peak_rss_bytes: rss,
        resident_cpu_secs: cpu,
    };
    let Some(parent) = path.parent() else { return };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let Ok(text) = serde_json::to_string(&state) else {
        return;
    };
    // 先写临时文件再改名，面板读取时不会看到半截 JSON。
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// 读取最近的心跳状态。超过 5 分钟未更新视为常驻进程未运行，返回 None。
pub fn read_state() -> Option<PollingState> {
    let text = std::fs::read_to_string(state_path()?).ok()?;
    let state: PollingState = serde_json::from_str(&text).ok()?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    (now - state.updated_at <= 300).then_some(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 活跃期保持 180ms，空闲越久间隔越大，最终封顶 2 秒。
    #[test]
    fn backoff_tiers_by_idle_time() {
        let mut backoff = PollBackoff::new();
        assert_eq!(backoff.interval(), BASE_INTERVAL);
        assert_eq!(backoff.advance(Duration::from_secs(29)), BASE_INTERVAL);
        assert_eq!(
            backoff.advance(Duration::from_secs(1)),
            Duration::from_millis(500)
        );
        assert_eq!(
            backoff.advance(Duration::from_secs(90)),
            Duration::from_millis(1000)
        );
        assert_eq!(backoff.advance(Duration::from_secs(180)), MAX_INTERVAL);
        // 继续空闲也不会超过封顶。
        assert_eq!(backoff.advance(Duration::from_secs(3600)), MAX_INTERVAL);
    }

    /// 任意一次变化立即恢复快速轮询，空闲计时清零。
    #[test]
    fn change_resets_to_fast_polling() {
        let mut backoff = PollBackoff::new();
        backoff.advance(Duration::from_secs(600));
        assert_eq!(backoff.interval(), MAX_INTERVAL);
        backoff.on_change();
        assert_eq!(backoff.interval(), BASE_INTERVAL);
        assert_eq!(backoff.idle(), Duration::ZERO);
        assert!(!backoff.locked());
    }

    /// 锁屏直接降到最大间隔，解锁后恢复快速轮询并重新计时。
    #[test]
    fn locked_uses_max_interval_until_unlock() {
        let mut backoff = PollBackoff::new();
        backoff.set_locked(true);
        assert_eq!(backoff.interval(), MAX_INTERVAL);
        backoff.advance(Duration::from_secs(10));
        assert_eq!(backoff.interval(), MAX_INTERVAL);
        backoff.set_locked(false);
        assert_eq!(backoff.interval(), BASE_INTERVAL);
        assert_eq!(backoff.idle(), Duration::ZERO);
    }
}
