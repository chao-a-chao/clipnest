// 常驻端只保存采集状态和一条面板控制通道，不创建 WebView，不在管道里传输历史正文。
use crate::{
    history::{Content, History},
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
    Shortcut(crate::shortcut::Status),
    Changed(Option<String>),
}

#[derive(Default)]
struct State {
    panel: Option<mpsc::SyncSender<Signal>>,
    visible: bool,
    #[cfg(target_os = "macos")]
    reopen_pending: Option<Signal>,
    quitting: bool,
    shortcut: crate::shortcut::Status,
    notice: Option<String>,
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

    /// 向菜单返回窗口实际状态。文件任务等待结束期间面板进程仍存在，但用户可以重新打开面板。
    #[cfg(any(test, target_os = "macos"))]
    pub fn has_panel(&self) -> bool {
        self.0.lock().unwrap().visible
    }

    /// 记录注册结果，面板重建时也能取回当前组合或上次失败原因。
    pub fn shortcut(&self, status: crate::shortcut::Status) {
        let mut state = self.0.lock().unwrap();
        state.shortcut = status.clone();
        if let Some(panel) = &state.panel {
            let _ = panel.try_send(Signal::Shortcut(status));
        }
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
                    // 收起过程可能恰好遇到下一次快捷键，重建时仍须打开浮窗并保留目标。
                    Signal::QuickPaste(id) => state.reopen_pending = Some(Signal::QuickPaste(id)),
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
            Signal::Show | Signal::Toggle | Signal::Launcher | Signal::QuickPaste(_)
        ) {
            return Ok(());
        }
        // 冷启动时页面尚未订阅事件，随子进程传递唤起前的目标，避免误记面板自身。
        let mut command = Command::new(std::env::current_exe()?);
        if let Signal::QuickPaste(target) = signal {
            command.env("CLIPNEST_PASTE_TARGET", target.to_string());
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
                let visible = match line.as_str() {
                    #[cfg(windows)]
                    UPDATE_HANDOFF | UPDATE_HANDOFF_FAILED => {
                        update_handoff = line == UPDATE_HANDOFF;
                        continue;
                    }
                    #[cfg(windows)]
                    "login-changed" => {
                        crate::tray::sync_login();
                        continue;
                    }
                    "panel-visible" => true,
                    "panel-hidden" => false,
                    _ => continue,
                };
                let mut state = host.0.lock().unwrap();
                state.visible = visible;
                #[cfg(target_os = "macos")]
                if visible {
                    state.reopen_pending = None;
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
