// 常驻端只保存采集状态和一条面板控制通道，不创建 WebView，不在管道里传输历史正文。
use crate::{
    history::{Content, History},
    monitor::CpuSample,
    platform, SystemClipboard,
};
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
};

pub const QUIT_ALL: i32 = 43;
#[cfg(windows)]
pub const UPDATE_HANDOFF: &str = "update-handoff";
#[cfg(windows)]
pub const UPDATE_HANDOFF_FAILED: &str = "update-handoff-failed";

/// 使用消息通知面板读取本机数据库。新增工具只传递状态，避免常驻端缓存界面或大文件。
#[derive(Debug, Serialize, Deserialize)]
pub enum Signal {
    Show,
    Toggle,
    Hide,
    Login,
    Launcher,
    QuickPaste(i64),
    /// 菜单栏图标点击：悬浮窗已显示时收起，否则在指针附近展开。
    Popup(i64),
    /// 全局快捷键或菜单栏触发的截图流程。
    Screenshot,
    /// 截图后自动识别并翻译选区文字。
    ScreenshotTranslate,
    /// 托盘菜单恢复所有固定窗口的鼠标操作（关闭鼠标穿透）。
    RestorePins,
    /// 托盘菜单关闭所有固定窗口，贴图穿透或无响应时兜底清理屏幕。
    ClosePins,
    Shortcut(crate::shortcut::Status),
    Changed(Option<String>),
    /// 常驻端持续采样的 CPU 趋势，面板只缓存最新一份用于绘图。
    Trend(Vec<CpuSample>),
}

#[derive(Default)]
struct State {
    panel: Option<mpsc::SyncSender<Signal>>,
    trend: Vec<CpuSample>,
    visible: bool,
    main_visible: bool,
    #[cfg(target_os = "macos")]
    reopen_pending: Option<Signal>,
    quitting: bool,
    shortcut: crate::shortcut::Status,
    notice: Option<String>,
}

impl State {
    /// 应用面板进程上报的状态行。悬浮窗显示只标记面板存活，不把主界面误标为可见。
    fn apply_status(&mut self, line: &str) -> bool {
        match line {
            "panel-visible" => {
                self.visible = true;
                #[cfg(target_os = "macos")]
                {
                    self.reopen_pending = None;
                }
            }
            "panel-hidden" => {
                self.visible = false;
                self.main_visible = false;
            }
            "main-visible" => self.main_visible = true,
            "main-hidden" => self.main_visible = false,
            _ => return false,
        }
        true
    }
}

#[derive(Default, Clone)]
pub struct Host(Arc<Mutex<State>>);

impl Host {
    /// 菜单退出时关闭唯一的控制发送端。没有面板可立即退出，否则由等待子进程的线程收尾。
    #[cfg(target_os = "macos")]
    pub fn begin_quit(&self) -> bool {
        let mut state = self.0.lock().unwrap();
        if state.quitting {
            return false;
        }
        state.quitting = true;
        state.reopen_pending = None;
        state.panel.take().is_none()
    }

    /// 面板进程是否仍存活。文件任务等待结束期间进程仍存在，但用户可以重新打开面板。
    #[cfg(test)]
    pub fn has_panel(&self) -> bool {
        self.0.lock().unwrap().visible
    }

    /// 主界面窗口是否正在显示。只打开悬浮窗时返回 false，供菜单区分打开或隐藏主界面。
    #[cfg(any(test, target_os = "macos"))]
    pub fn has_main(&self) -> bool {
        self.0.lock().unwrap().main_visible
    }

    /// 记录注册结果，面板重建时也能取回当前组合或上次失败原因。
    pub fn shortcut(&self, status: crate::shortcut::Status) {
        let mut state = self.0.lock().unwrap();
        state.shortcut = status.clone();
        if let Some(panel) = &state.panel {
            let _ = panel.try_send(Signal::Shortcut(status));
        }
    }

    /// 保存最新 CPU 趋势并推给当前面板；面板未打开时只保留，下次启动时随初始信号带出。
    pub fn trend(&self, samples: Vec<CpuSample>) {
        let mut state = self.0.lock().unwrap();
        if state.quitting {
            return;
        }
        // 先发给面板再保存，无面板时省去一次整段历史的克隆。
        if let Some(panel) = &state.panel {
            let _ = panel.try_send(Signal::Trend(samples.clone()));
        }
        state.trend = samples;
    }

    /// 更新最后一次监听状态，面板未打开时只保留错误提示，不累积任何变更消息。
    fn changed(&self, notice: Option<String>) {
        let mut state = self.0.lock().unwrap();
        state.notice.clone_from(&notice);
        if let Some(panel) = &state.panel {
            let _ = panel.try_send(Signal::Changed(notice));
        }
    }

    /// 转发托盘动作。只有明确打开或切换时才启动一个面板，关闭、剪贴板通知和登录设置均不唤醒页面。
    pub fn control(&self, signal: Signal) -> std::io::Result<()> {
        let mut state = self.0.lock().unwrap();
        if state.quitting {
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        {
            // 旧面板可能已进入退出流程，也可能还在写文件。先尝试原地恢复，未收到可见回执才重建。
            if state.panel.is_some() && !state.visible {
                match signal {
                    // 收起过程可能恰好遇到下一次快捷键或菜单栏点击，重建时仍须打开悬浮窗并保留目标。
                    Signal::QuickPaste(id) => state.reopen_pending = Some(Signal::QuickPaste(id)),
                    Signal::Popup(id) => state.reopen_pending = Some(Signal::Popup(id)),
                    Signal::Screenshot => state.reopen_pending = Some(Signal::Screenshot),
                    Signal::ScreenshotTranslate => {
                        state.reopen_pending = Some(Signal::ScreenshotTranslate)
                    }
                    Signal::RestorePins => state.reopen_pending = Some(Signal::RestorePins),
                    Signal::ClosePins => state.reopen_pending = None,
                    Signal::Show | Signal::Toggle | Signal::Launcher => {
                        state.reopen_pending = Some(Signal::Show)
                    }
                    Signal::Hide => state.reopen_pending = None,
                    _ => {}
                }
            }
        }
        if let Some(panel) = &state.panel {
            let _ = panel.try_send(signal);
            return Ok(());
        }
        if !matches!(
            signal,
            Signal::Show
                | Signal::Toggle
                | Signal::Launcher
                | Signal::QuickPaste(_)
                | Signal::Popup(_)
                | Signal::Screenshot
                | Signal::ScreenshotTranslate
        ) {
            return Ok(());
        }
        // 冷启动时页面尚未订阅事件，随子进程传递唤起前的目标，避免误记面板自身。
        let mut command = Command::new(std::env::current_exe()?);
        if matches!(signal, Signal::Screenshot) {
            command.env("CLIPNEST_SCREENSHOT", "1");
        }
        if matches!(signal, Signal::ScreenshotTranslate) {
            command.env("CLIPNEST_SCREENSHOT_TRANSLATE", "1");
        }
        // 快捷键定位到输入框附近；菜单栏点击定位到指针（状态栏图标）附近。
        let target = match &signal {
            Signal::QuickPaste(target) => Some((*target, false)),
            Signal::Popup(target) => Some((*target, true)),
            _ => None,
        };
        if let Some((target, at_mouse)) = target {
            command.env("CLIPNEST_PASTE_TARGET", target.to_string());
            if at_mouse {
                command.env("CLIPNEST_POPUP_MOUSE", "1");
            }
        }
        let mut child = command
            .arg("--panel")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut input = child.stdin.take().expect("缺少面板管道");
        let output = child.stdout.take().expect("缺少面板状态管道");
        let (sender, receiver) = mpsc::sync_channel(8);
        let _ = sender.try_send(Signal::Changed(state.notice.clone()));
        let _ = sender.try_send(Signal::Shortcut(state.shortcut.clone()));
        // 面板启动前常驻端已记录的趋势随初始信号送达，首次快照即可绘制曲线。
        let _ = sender.try_send(Signal::Trend(state.trend.clone()));
        state.panel = Some(sender);
        state.visible = true;
        // 面板或系统对话框短时无响应时，管道写入绝不能堵塞菜单事件或剪贴板采集。
        thread::spawn(move || {
            for message in receiver {
                if serde_json::to_writer(&mut input, &message).is_err()
                    || input.write_all(b"\n").is_err()
                {
                    break;
                }
            }
        });
        let host = self.clone();
        thread::spawn(move || {
            #[cfg(windows)]
            let mut update_handoff = false;
            // 只接收面板生命周期、快捷键和升级交接的固定消息，同步常驻端状态。
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if let Some(json) = line.strip_prefix("shortcut:") {
                    if let Ok(binding) = serde_json::from_str::<String>(json) {
                        let host = host.clone();
                        platform::on_main(move || crate::shortcut::change(&host, binding, true));
                    }
                    continue;
                }
                if let Some(json) = line.strip_prefix("shot-shortcut:") {
                    if let Ok(binding) = serde_json::from_str::<String>(json) {
                        let host = host.clone();
                        platform::on_main(move || crate::shortcut::change_shot(&host, binding, true));
                    }
                    continue;
                }
                if let Some(json) = line.strip_prefix("translate-shortcut:") {
                    if let Ok(binding) = serde_json::from_str::<String>(json) {
                        let host = host.clone();
                        platform::on_main(move || {
                            crate::shortcut::change_translate(&host, binding, true)
                        });
                    }
                    continue;
                }
                // 面板保存网关配置或密钥后通知常驻端重新应用（启停监听或热更新请求快照）
                if line == "gateway-reload" {
                    crate::gateway::host::reload();
                    continue;
                }
                if host.0.lock().unwrap().apply_status(&line) {
                    continue;
                }
                #[cfg(windows)]
                if line == UPDATE_HANDOFF || line == UPDATE_HANDOFF_FAILED {
                    update_handoff = line == UPDATE_HANDOFF;
                } else if line == "login-changed" {
                    crate::tray::sync_login();
                }
            }
            let exit = child.wait().ok().and_then(|status| status.code());
            let quit = exit == Some(QUIT_ALL);
            // Windows 更新器仅在安装程序成功启动后以 0 退出，常驻端随后正常释放托盘。
            #[cfg(windows)]
            let quit = quit || (update_handoff && exit == Some(0));
            let mut state = host.0.lock().unwrap();
            state.panel = None;
            state.visible = false;
            state.main_visible = false;
            state.quitting |= quit;
            let quit = state.quitting;
            #[cfg(target_os = "macos")]
            let reopen = std::mem::take(&mut state.reopen_pending);
            drop(state);
            if quit {
                platform::quit();
                return;
            }
            #[cfg(target_os = "macos")]
            if let Some(signal) = reopen {
                let _ = host.control(signal);
            }
        });
        Ok(())
    }

    /// 后台串行写库，队列仅容纳一条等待记录。即便面板退出，监听和淘汰仍连续运行。
    pub fn listen<C: SystemClipboard>(&self) -> std::io::Result<()> {
        // AI 网关随常驻端常驻：面板关闭后仍按已保存配置继续监听本机回环端口。
        crate::gateway::host::start();
        // CPU 趋势独立于面板进程持续采样，面板隐藏或退出期间仍保留最近 5 分钟。
        let trend_host = self.clone();
        crate::monitor::record_trend(move |samples| trend_host.trend(samples));
        let mut db = match History::local() {
            Ok(db) => db,
            Err(error) => {
                self.changed(Some(error));
                return Ok(());
            }
        };
        let host = self.clone();
        let (sender, receiver) = mpsc::sync_channel::<Result<Option<(String, Content)>, String>>(1);
        thread::Builder::new()
            .name("clipboard-store".into())
            .spawn(move || {
                for message in receiver {
                    let error = match message {
                        Ok(Some((source, content))) => db.insert(&source, content).err(),
                        other => other.err(),
                    };
                    host.changed(error);
                }
            })?;
        #[cfg(target_os = "macos")]
        let host = self.clone();
        thread::Builder::new()
            .name("clipboard-watch".into())
            .spawn(move || {
                C::observe(|event| {
                    #[cfg(target_os = "macos")]
                    if host.0.lock().unwrap().quitting {
                        return false;
                    }
                    sender.send(event).is_ok()
                });
            })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 验证快速重开时待处理信号仍指向快捷键唤起前的目标。
    #[cfg(target_os = "macos")]
    #[test]
    fn pending_popup_keeps_target() {
        let host = Host::default();
        let (sender, _receiver) = mpsc::sync_channel(1);
        host.0.lock().unwrap().panel = Some(sender);
        host.control(Signal::QuickPaste(42)).unwrap();
        assert!(matches!(
            host.0.lock().unwrap().reopen_pending,
            Some(Signal::QuickPaste(42))
        ));
    }

    /// 菜单栏点击在收起过程中同样保留为悬浮窗请求，目标窗口不会丢失。
    #[cfg(target_os = "macos")]
    #[test]
    fn pending_tray_popup_keeps_target() {
        let host = Host::default();
        let (sender, _receiver) = mpsc::sync_channel(1);
        host.0.lock().unwrap().panel = Some(sender);
        host.control(Signal::Popup(7)).unwrap();
        assert!(matches!(
            host.0.lock().unwrap().reopen_pending,
            Some(Signal::Popup(7))
        ));
    }

    /// 已隐藏面板的重开请求只保留一次，主动退出应断开管道并阻止后续快捷键重启面板。
    #[cfg(target_os = "macos")]
    #[test]
    fn quit_cancels_pending_reopen_and_closes_control_pipe() {
        let host = Host::default();
        let (sender, receiver) = mpsc::sync_channel(2);
        host.0.lock().unwrap().panel = Some(sender);
        host.control(Signal::Toggle).unwrap();
        host.control(Signal::Launcher).unwrap();
        assert!(host.0.lock().unwrap().reopen_pending.is_some());
        assert!(!host.begin_quit());
        assert!(!host.begin_quit());
        assert!(matches!(receiver.try_recv(), Ok(Signal::Toggle)));
        assert!(matches!(receiver.try_recv(), Ok(Signal::Launcher)));
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        ));
        host.control(Signal::Launcher).unwrap();
        let state = host.0.lock().unwrap();
        assert!(state.panel.is_none() && state.reopen_pending.is_none() && state.quitting);
    }

    /// 面板状态行分别更新面板存活与主界面可见性，悬浮窗显示不会误标主界面。
    #[cfg(target_os = "macos")]
    #[test]
    fn status_lines_track_main_window_separately() {
        let host = Host::default();
        let (sender, _receiver) = mpsc::sync_channel(1);
        host.0.lock().unwrap().panel = Some(sender);
        {
            let mut state = host.0.lock().unwrap();
            assert!(state.apply_status("panel-visible"));
            assert!(state.visible && !state.main_visible);
            assert!(state.apply_status("main-visible"));
            assert!(state.main_visible);
            assert!(state.apply_status("main-hidden"));
            assert!(state.visible && !state.main_visible);
            assert!(state.apply_status("panel-hidden"));
            assert!(!state.visible && !state.main_visible);
            assert!(!state.apply_status("unknown"));
        }
        host.control(Signal::Show).unwrap();
        assert!(host.0.lock().unwrap().reopen_pending.is_some());
        assert!(host.0.lock().unwrap().apply_status("panel-visible"));
        assert!(host.0.lock().unwrap().reopen_pending.is_none());
    }

    /// 面板已回收时退出无需等待，仍在后台的通知不能再次创建控制通道。
    #[cfg(target_os = "macos")]
    #[test]
    fn idle_quit_does_not_wait_for_a_panel() {
        let host = Host::default();
        assert!(host.begin_quit());
        host.changed(None);
        host.control(Signal::Show).unwrap();
        assert!(!host.has_panel());
    }

    /// 常驻端趋势在面板未打开时只保存最新一份，面板存在时立即转发。
    #[test]
    fn trend_is_cached_and_forwarded_to_panel() {
        let host = Host::default();
        let samples = vec![CpuSample {
            time: 1_700_000_000_000,
            value: 12.5,
        }];
        host.trend(samples.clone());
        assert_eq!(host.0.lock().unwrap().trend, samples);
        let (sender, receiver) = mpsc::sync_channel(2);
        host.0.lock().unwrap().panel = Some(sender);
        host.trend(samples.clone());
        assert!(matches!(
            receiver.try_recv().unwrap(),
            Signal::Trend(list) if list == samples
        ));
        assert_eq!(host.0.lock().unwrap().trend, samples);
    }

    /// 长时间空闲时无需启动面板或排队积压多次刷新，最终以最新监听状态为准。
    #[test]
    fn background_changes_do_not_spawn_panel() {
        let host = Host::default();
        for _ in 0..10_000 {
            host.changed(None);
        }
        host.control(Signal::Login).unwrap();
        host.control(Signal::Hide).unwrap();
        host.changed(Some("未授权".into()));
        assert!(!host.has_panel());
        assert_eq!(host.0.lock().unwrap().notice.as_deref(), Some("未授权"));
    }
}
