// 仅 macOS 使用的菜单栏外观、窗口位置和登录项接口。
use crate::{history::Content, pasteboard, SystemClipboard};
use objc2::rc::autoreleasepool;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSPasteboard, NSWindow, NSWorkspace};
use objc2_foundation::{ns_string, NSAppleEventManager};
use objc2_service_management::{SMAppService, SMAppServiceStatus};
use serde::Serialize;
use std::{
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Serialize)]
pub struct LoginStatus {
    pub enabled: bool,
    status: &'static str,
}

/// 读取当前应用的登录注册状态，保留设置页区分等待系统审批的能力。
#[tauri::command]
pub fn get_login_item() -> LoginStatus {
    // 最低系统版本为 macOS 13，主应用服务由系统提供，无需自行写登录配置。
    let status = unsafe { SMAppService::mainAppService().status() };
    LoginStatus {
        enabled: status == SMAppServiceStatus::Enabled,
        status: match status {
            SMAppServiceStatus::Enabled => "enabled",
            SMAppServiceStatus::NotRegistered => "notRegistered",
            SMAppServiceStatus::RequiresApproval => "requiresApproval",
            SMAppServiceStatus::NotFound => "notFound",
            _ => "unknown",
        },
    }
}

/// 仅在用户操作登录开关时注册或取消主应用，返回系统确认的状态。
pub fn change_login_item(enabled: bool) -> Result<LoginStatus, String> {
    // 调用 macOS 13 起提供的同一个主应用服务，已达目标状态时不重复操作。
    unsafe {
        let service = SMAppService::mainAppService();
        let status = service.status();
        let result = if enabled && status != SMAppServiceStatus::Enabled {
            service.registerAndReturnError()
        } else if !enabled && status != SMAppServiceStatus::NotRegistered {
            service.unregisterAndReturnError()
        } else {
            Ok(())
        };
        result.map_err(|e|format!("无法设置登录时自动启动：{}。请确认 ClipNest 已拖入「应用程序」文件夹，并从那里打开后再试。", e.localizedDescription()))?;
    }
    Ok(get_login_item())
}

/// 判断本次是否由登录项拉起，兼容已有命令行参数和缺少系统事件标记的登录场景。
pub fn background_launch() -> bool {
    if std::env::args().any(|a| a == "--autostart" || a == "--background") {
        return true;
    }
    let login = u32::from_be_bytes(*b"lgit");
    if let Some(event) = NSAppleEventManager::sharedAppleEventManager().currentAppleEvent() {
        if event.eventID() == u32::from_be_bytes(*b"oapp")
            && (event.paramDescriptorForKeyword(login).is_some()
                || event
                    .paramDescriptorForKeyword(u32::from_be_bytes(*b"prdt"))
                    .is_some_and(|p| p.enumCodeValue() == login))
        {
            return true;
        }
    }
    get_login_item().enabled && recent_login()
}

/// 沿用旧版的 120 秒登录窗口。只在启动时扫描当前用户的图形登录会话。
fn recent_login() -> bool {
    let Ok(user) = std::env::var("USER") else {
        return false;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    // utmpx 的字符数组可能没有结尾零，按数组边界读取，且在下一次调用前消费当前记录。
    let field = |bytes: &[libc::c_char]| {
        bytes
            .iter()
            .take_while(|b| **b != 0)
            .map(|b| *b as u8)
            .collect::<Vec<_>>()
    };
    let mut recent = false;
    unsafe {
        libc::setutxent();
        while let Some(record) = libc::getutxent().as_ref() {
            if record.ut_type == libc::USER_PROCESS
                && field(&record.ut_line) == b"console"
                && field(&record.ut_user) == user.as_bytes()
                && (0..120).contains(&(now - record.ut_tv.tv_sec))
            {
                recent = true;
                break;
            }
        }
        libc::endutxent();
    }
    recent
}

/// 在主线程对 Tauri 管理的原生窗口复用原先的尺寸和位置存档。
pub fn restore_frame(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let raw = window.ns_window()?;
    // 在 setup 中同步使用窗口对象，生命周期由 Tauri 管理，不持有原始指针。
    let window = unsafe { &*raw.cast::<NSWindow>() };
    window.setFrameAutosaveName(ns_string!("ClipNestMainWindow"));
    Ok(())
}

/// 子进程从应用菜单要求完整退出时，切到 AppKit 主线程退出常驻应用。
pub fn quit() {
    dispatch2::DispatchQueue::main().exec_async(|| {
        if let Some(mtm) = MainThreadMarker::new() {
            NSApplication::sharedApplication(mtm).terminate(None);
        }
    });
}

pub struct Clipboard;

impl SystemClipboard for Clipboard {
    /// 仅在计数变化或授权状态变化时上报。每个周期释放系统返回的临时对象。
    fn observe(mut publish: impl FnMut(Result<Option<(String, Content)>, String>) -> bool) {
        let board = autoreleasepool(|_| NSPasteboard::generalPasteboard());
        // 只记录进程启动之后的复制，重启和清空后均不重新导入剪贴板中残留的内容。
        let mut last = board.changeCount();
        let mut denied = false;
        loop {
            let event = autoreleasepool(|_| {
                let blocked = pasteboard::denied(&board);
                let changed = blocked != denied;
                denied = blocked;
                if blocked {
                    last = board.changeCount();
                    return changed.then(|| Err("请在系统设置中允许读取剪贴板".into()));
                }
                match pasteboard::poll(&board, &mut last) {
                    Ok(Some(content)) => {
                        let source = NSWorkspace::sharedWorkspace()
                            .frontmostApplication()
                            .and_then(|app| app.localizedName())
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| "macOS".into());
                        Some(Ok(Some((source, content))))
                    }
                    Ok(None) => changed.then_some(Ok(None)),
                    Err(err) => Some(Err(err)),
                }
            });
            if let Some(event) = event {
                if !publish(event) {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(180));
        }
    }

    /// 给系统通用剪贴板回写完整内容，在独立释放池内管理 AppKit 对象。
    fn write(content: Content, private: bool) -> Result<(), String> {
        autoreleasepool(|_| pasteboard::write(&NSPasteboard::generalPasteboard(), content, private))
    }
}

/// 切回 AppKit 主队列注册或替换全局快捷键。
pub fn on_main(work: impl FnOnce() + Send + 'static) {
    dispatch2::DispatchQueue::main().exec_async(work);
}
