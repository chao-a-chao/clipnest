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
    if std::env::args().any(|a| a == "--updated") {
        return false;
    }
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

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

/// 截图选区需要盖住菜单栏与 Dock，层级高于系统右键菜单（NSPopUpMenuWindowLevel = 101）。
const OVERLAY_LEVEL: isize = 1000;
/// 贴图窗口保持「始终置顶」，但必须低于系统右键菜单，否则原生菜单会被贴图遮住。
const PIN_LEVEL: isize = 25;

fn set_window_level(window: &tauri::WebviewWindow, level: isize) -> tauri::Result<()> {
    use objc2::msg_send;
    let raw = window.ns_window()?;
    unsafe {
        let panel = &*raw.cast::<NSWindow>();
        let _: () = msg_send![panel, setLevel: level];
        let _: () = msg_send![panel, setHidesOnDeactivate: false];
    }
    Ok(())
}

/// 抬高选区窗口层级，使其覆盖菜单栏与 Dock；关闭失焦隐藏以免切换应用时消失。
pub fn elevate_overlay(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    set_window_level(window, OVERLAY_LEVEL)
}

/// 贴图窗口置顶但不遮挡系统菜单（右键菜单层级为 101，高于此层级）。
pub fn elevate_pin(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    set_window_level(window, PIN_LEVEL)
}

/// 让面板进程成为前台应用：菜单栏应用从后台弹出选区或贴图时，必须显式激活才能立即接收 Esc 与鼠标事件。
pub fn activate_app() {
    if let Some(mtm) = MainThreadMarker::new() {
        let app = NSApplication::sharedApplication(mtm);
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
    }
}

/// 查询或请求录屏权限；未授权时由系统弹窗把 ClipNest 加入授权列表。
pub fn screen_permission(request: bool) -> bool {
    if unsafe { CGPreflightScreenCaptureAccess() } {
        return true;
    }
    if request {
        unsafe { CGRequestScreenCaptureAccess() };
        let _ = open::that_detached(
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        );
    }
    false
}

/// 用系统截图命令捕获主显示器，输出 PNG 字节；未授权时明确提示而不返回空白桌面。
pub fn capture_screen() -> Result<Vec<u8>, String> {
    if !unsafe { CGPreflightScreenCaptureAccess() } {
        unsafe { CGRequestScreenCaptureAccess() };
        return Err(
            "需要「录屏与系统录音」权限：请在系统设置 → 隐私与安全性 → 录屏与系统录音中允许 ClipNest，然后重新截图".into(),
        );
    }
    let path = std::env::temp_dir().join(format!("clipnest-screen-{}.png", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let status = std::process::Command::new("/usr/sbin/screencapture")
        .args(["-x", "-t", "png"])
        .arg(&path)
        .status()
        .map_err(|_| "无法启动系统截图".to_string())?;
    let bytes = std::fs::read(&path).unwrap_or_default();
    let _ = std::fs::remove_file(&path);
    if !status.success() || bytes.is_empty() {
        return Err("系统截图失败，请检查录屏权限后重试".into());
    }
    Ok(bytes)
}

/// 子进程从应用菜单要求完整退出时，切到 AppKit 主线程退出常驻应用。
pub fn quit() {
    dispatch2::DispatchQueue::main().exec_async(|| {
        if let Some(mtm) = MainThreadMarker::new() {
            NSApplication::sharedApplication(mtm).terminate(None);
        }
    });
}

/// 锁屏时前台应用是登录窗口。仅在长时间空闲后调用，用于把轮询降到最大间隔。
fn screen_locked() -> bool {
    autoreleasepool(|_| {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .and_then(|app| app.bundleIdentifier().map(|name| name.to_string()))
            .is_some_and(|bundle| bundle == "com.apple.loginwindow")
    })
}

pub struct Clipboard;

impl SystemClipboard for Clipboard {
    /// 仅在计数变化或授权状态变化时上报。每个周期释放系统返回的临时对象。
    fn observe(mut publish: impl FnMut(Result<Option<(String, Content)>, String>) -> bool) {
        let board = autoreleasepool(|_| NSPasteboard::generalPasteboard());
        // 只记录进程启动之后的复制，重启和清空后均不重新导入剪贴板中残留的内容。
        let mut last = board.changeCount();
        let mut denied = false;
        // 自适应轮询：活跃期 180ms，长时间无变化/锁屏时逐步降到 2 秒，变化时立即恢复。
        let mut backoff = crate::polling::PollBackoff::new();
        let mut last_heartbeat = std::time::Instant::now() - Duration::from_secs(61);
        let mut heartbeat_interval = Duration::ZERO;
        crate::polling::record_state(&backoff);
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
            let had_content = matches!(event, Some(Ok(Some(_))));
            if let Some(event) = event {
                if !publish(event) {
                    break;
                }
            }
            if had_content {
                backoff.on_change();
            } else if denied {
                backoff.set_locked(true);
            } else if backoff.idle() >= Duration::from_secs(30) {
                // 空闲超过 30 秒后才检查锁屏（前台为登录窗口），避免活跃期额外系统调用。
                // 状态没变时不调用 set_locked，避免把锁屏误判为解锁而重置空闲计时。
                let locked = screen_locked();
                if locked != backoff.locked() {
                    backoff.set_locked(locked);
                }
            } else if backoff.locked() {
                // 读取权限刚恢复（此前因 denied 降频），回到快速轮询。
                backoff.set_locked(false);
            }
            let interval = backoff.interval();
            // 间隔档位变化或每分钟写一次心跳，供面板生成脱敏诊断报告。
            if interval != heartbeat_interval || last_heartbeat.elapsed() >= Duration::from_secs(60)
            {
                crate::polling::record_state(&backoff);
                heartbeat_interval = interval;
                last_heartbeat = std::time::Instant::now();
            }
            thread::sleep(interval);
            if !had_content && !denied {
                backoff.advance(interval);
            }
        }
    }

    /// 给系统通用剪贴板回写完整内容，在独立释放池内管理 AppKit 对象。
    fn write(content: Content, mode: crate::WriteMode) -> Result<(), String> {
        autoreleasepool(|_| pasteboard::write(&NSPasteboard::generalPasteboard(), content, mode))
    }
}

/// 切回 AppKit 主队列注册或替换全局快捷键。
pub fn on_main(work: impl FnOnce() + Send + 'static) {
    dispatch2::DispatchQueue::main().exec_async(work);
}

/// 返回当前前台应用的进程号，无法识别时返回零。
pub fn paste_target() -> i64 {
    autoreleasepool(|_| {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .map_or(0, |app| i64::from(app.processIdentifier()))
    })
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn CGEventCreateKeyboardEvent(
        source: *const std::ffi::c_void,
        key: u16,
        down: bool,
    ) -> *mut std::ffi::c_void;
    fn CGEventSetFlags(event: *mut std::ffi::c_void, flags: u64);
    fn CGEventPostToPid(pid: i32, event: *mut std::ffi::c_void);
    fn CFRelease(object: *const std::ffi::c_void);
}

/// 判断目标进程是否属于 ClipNest 自身（常驻端或面板），不能作为自动粘贴目标。
fn is_own_app(id: i64) -> bool {
    objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(id as i32)
        .and_then(|app| app.bundleIdentifier().map(|name| name.to_string()))
        .is_some_and(|bundle| bundle == env!("CLIPNEST_IDENTIFIER"))
}

/// 检查辅助功能权限并请求激活原应用，失败时提示用户使用已复制的内容。
pub fn prepare_paste(id: i64) -> Result<(), String> {
    if !unsafe { AXIsProcessTrusted() } {
        return Err(
            "已复制。请在「系统设置 → 隐私与安全性 → 辅助功能」中允许 ClipNest 自动粘贴".into(),
        );
    }
    if id != i64::from(std::process::id())
        && !is_own_app(id)
        && objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(id as i32)
            .is_some_and(|app| {
                app.activateWithOptions(objc2_app_kit::NSApplicationActivationOptions::empty())
            })
    {
        Ok(())
    } else {
        Err("已复制，无法返回原应用，请按 ⌘V 粘贴".into())
    }
}

/// 向原进程定向发送带 Command 标志的 V 键，避免焦点切换时发往其他应用。
pub fn send_paste(id: i64) {
    unsafe {
        for down in [true, false] {
            let event = CGEventCreateKeyboardEvent(std::ptr::null(), 9, down);
            if !event.is_null() {
                CGEventSetFlags(event, 1 << 20);
                CGEventPostToPid(id as i32, event);
                CFRelease(event);
            }
        }
    }
}

/// 向原进程定向发送一次按键，`flags` 为 0 或 Command 等修饰键位。
fn send_key(id: i64, keycode: u16, flags: u64) {
    unsafe {
        for down in [true, false] {
            let event = CGEventCreateKeyboardEvent(std::ptr::null(), keycode, down);
            if !event.is_null() {
                CGEventSetFlags(event, flags);
                CGEventPostToPid(id as i32, event);
                CFRelease(event);
            }
        }
    }
}

/// 发送 Tab（键码 48），用于从账号框切到密码框。
pub fn send_tab(id: i64) {
    send_key(id, 48, 0);
}

/// 发送回车（键码 36），用于回填后的可选提交。
pub fn send_return(id: i64) {
    send_key(id, 36, 0);
}

/// 发送 ⌘A（键码 0），粘贴前全选原内容，避免新值被追加到旧内容后面。
pub fn send_select_all(id: i64) {
    send_key(id, 0, 1 << 20);
}

/// 仅在剪贴板仍是刚写入的密码时清空，避免误删用户后来复制的内容。
pub fn clear_clipboard_if(text: &str) {
    autoreleasepool(|_| {
        let board = NSPasteboard::generalPasteboard();
        if board
            .stringForType(ns_string!("public.utf8-plain-text"))
            .is_some_and(|value| value.to_string() == text)
        {
            board.clearContents();
        }
    });
}

/// 查询当前签名的辅助功能权限。仅用户点击设置按钮时才打开系统授权页。
#[tauri::command]
pub fn paste_permission(request: bool) -> Result<bool, String> {
    let trusted = unsafe { AXIsProcessTrusted() };
    if request && !trusted {
        unsafe {
            let key = &*kAXTrustedCheckOptionPrompt;
            let options = objc2_foundation::NSDictionary::from_slices(
                &[key],
                &[&*objc2_foundation::NSNumber::new_bool(true)],
            );
            AXIsProcessTrustedWithOptions(objc2::rc::Retained::as_ptr(&options).cast());
        }
        open::that_detached(
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        )
        .map_err(|_| "请在系统设置 → 隐私与安全性 → 辅助功能中允许 ClipNest")?;
    }
    Ok(trusted)
}

type AxRef = *const std::ffi::c_void;
extern "C" {
    static kAXTrustedCheckOptionPrompt: *const objc2_foundation::NSString;
    fn AXIsProcessTrustedWithOptions(options: AxRef) -> bool;
    fn AXUIElementCreateApplication(pid: i32) -> AxRef;
    fn AXUIElementSetMessagingTimeout(element: AxRef, seconds: f32) -> i32;
    fn AXUIElementCopyAttributeValue(element: AxRef, name: AxRef, value: *mut AxRef) -> i32;
    fn AXUIElementCopyParameterizedAttributeValue(
        element: AxRef,
        name: AxRef,
        parameter: AxRef,
        value: *mut AxRef,
    ) -> i32;
    fn AXValueGetValue(value: AxRef, kind: u32, output: *mut std::ffi::c_void) -> bool;
}

/// 只持有 AX 创建或复制的引用，确保不支持某个属性而提前返回时也能释放。
struct Ax(AxRef);
impl Drop for Ax {
    /// 归还创建或复制得到的非空引用。
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}
impl Ax {
    /// 读取指定辅助功能属性，缺失时返回空，避免读取输入框正文。
    fn attribute(&self, key: &objc2_foundation::NSString) -> Option<Self> {
        let mut result = std::ptr::null();
        let status = unsafe {
            AXUIElementCopyAttributeValue(self.0, std::ptr::from_ref(key).cast(), &mut result)
        };
        (status == 0 && !result.is_null()).then(|| Self(result))
    }

    /// 读取字符串属性（AXRole、AXSubrole 等），CFString 与 NSString 免费桥接。
    fn string(&self, key: &objc2_foundation::NSString) -> Option<String> {
        let value = self.attribute(key)?;
        Some(unsafe { &*value.0.cast::<objc2_foundation::NSString>() }.to_string())
    }

    /// 读取 AXChildren 并逐个 retain，父数组释放后子节点仍然有效。
    fn children(&self) -> Option<Vec<Self>> {
        let list = self.attribute(ns_string!("AXChildren"))?;
        let count = unsafe { CFArrayGetCount(list.0) }.clamp(0, 2000);
        Some(
            (0..count)
                .filter_map(|index| unsafe {
                    let child = CFArrayGetValueAtIndex(list.0, index);
                    (!child.is_null()).then(|| Self(CFRetain(child)))
                })
                .collect(),
        )
    }
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRetain(object: AxRef) -> AxRef;
    fn CFArrayGetCount(array: AxRef) -> isize;
    fn CFArrayGetValueAtIndex(array: AxRef, index: isize) -> AxRef;
    fn AXUIElementSetAttributeValue(element: AxRef, name: AxRef, value: AxRef) -> i32;
    static kCFBooleanTrue: AxRef;
}

/// 判断节点是否为密码输入框；原生与 Chromium 页面可能通过 role 或 subrole 暴露。
fn is_secure_field(node: &Ax) -> bool {
    node.string(ns_string!("AXRole"))
        .is_some_and(|role| role == "AXSecureTextField")
        || node
            .string(ns_string!("AXSubrole"))
            .is_some_and(|role| role == "AXSecureTextField")
}

/// 读取目标进程当前焦点控件的类型，用于决定回填账号还是密码。
pub fn focused_field(pid: i64) -> crate::notes::FieldKind {
    use crate::notes::FieldKind;
    if pid <= 0 || !unsafe { AXIsProcessTrusted() } {
        return FieldKind::Unknown;
    }
    unsafe {
        let raw = AXUIElementCreateApplication(pid as i32);
        if raw.is_null() {
            return FieldKind::Unknown;
        }
        let app = Ax(raw);
        AXUIElementSetMessagingTimeout(app.0, 0.08);
        let Some(field) = app.attribute(ns_string!("AXFocusedUIElement")) else {
            return FieldKind::Unknown;
        };
        AXUIElementSetMessagingTimeout(field.0, 0.08);
        let role = field.string(ns_string!("AXRole")).unwrap_or_default();
        let subrole = field.string(ns_string!("AXSubrole")).unwrap_or_default();
        if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
            return FieldKind::Secure;
        }
        match role.as_str() {
            "AXTextField" | "AXTextArea" | "AXComboBox" => FieldKind::Text,
            _ => FieldKind::Unknown,
        }
    }
}

/// 在当前聚焦窗口的无障碍树中查找密码框并直接聚焦，找不到时返回 false 由调用方退回 Tab。
pub fn focus_secure_field(pid: i64) -> bool {
    if pid <= 0 || !unsafe { AXIsProcessTrusted() } {
        return false;
    }
    unsafe {
        let raw = AXUIElementCreateApplication(pid as i32);
        if raw.is_null() {
            return false;
        }
        let app = Ax(raw);
        AXUIElementSetMessagingTimeout(app.0, 0.08);
        let Some(window) = app.attribute(ns_string!("AXFocusedWindow")) else {
            return false;
        };
        AXUIElementSetMessagingTimeout(window.0, 0.08);
        let mut queue = std::collections::VecDeque::from([window]);
        let mut visited = 0;
        while let Some(node) = queue.pop_front() {
            visited += 1;
            if visited > 800 {
                break;
            }
            if is_secure_field(&node) {
                return AXUIElementSetAttributeValue(
                    node.0,
                    std::ptr::from_ref(ns_string!("AXFocusedAttribute")).cast(),
                    kCFBooleanTrue,
                ) == 0;
            }
            if let Some(children) = node.children() {
                for child in children.into_iter().take(120) {
                    AXUIElementSetMessagingTimeout(child.0, 0.05);
                    queue.push_back(child);
                }
            }
        }
        false
    }
}

/// 读取原应用的插入点矩形。不支持选区定位时只取当前文本控件的边界。
fn input_bounds(pid: i64) -> Option<objc2_foundation::NSRect> {
    use objc2_foundation::NSRect;
    if pid <= 0 || !unsafe { AXIsProcessTrusted() } {
        return None;
    }
    unsafe {
        let raw = AXUIElementCreateApplication(pid as i32);
        if raw.is_null() {
            return None;
        }
        let app = Ax(raw);
        AXUIElementSetMessagingTimeout(app.0, 0.08);
        let field = app.attribute(ns_string!("AXFocusedUIElement"))?;
        AXUIElementSetMessagingTimeout(field.0, 0.08);
        let mut rect = NSRect::default();
        if let Some(range) = field.attribute(ns_string!("AXSelectedTextRange")) {
            let mut value = std::ptr::null();
            if AXUIElementCopyParameterizedAttributeValue(
                field.0,
                std::ptr::from_ref(ns_string!("AXBoundsForRange")).cast(),
                range.0,
                &mut value,
            ) == 0
                && !value.is_null()
            {
                let bounds = Ax(value);
                // AXValueType 的 3、1、2 分别对应矩形、位置和尺寸。
                if AXValueGetValue(bounds.0, 3, std::ptr::from_mut(&mut rect).cast())
                    && rect.size.height > 0.
                    && rect.size.height < 120.
                {
                    return Some(rect);
                }
            }
        }
        let pos = field.attribute(ns_string!("AXPosition"))?;
        let size = field.attribute(ns_string!("AXSize"))?;
        (AXValueGetValue(pos.0, 1, std::ptr::from_mut(&mut rect.origin).cast())
            && AXValueGetValue(size.0, 2, std::ptr::from_mut(&mut rect.size).cast())
            && rect.size.height > 0.
            && rect.size.height < 240.)
            .then_some(rect)
    }
}

/// 将 AX 的左上角坐标转为 AppKit 逻辑点，按当前屏幕可用区域避让菜单栏和 Dock。
/// `anchor_input` 为真时优先贴近原应用输入框，否则直接使用指针位置（菜单栏图标附近）。
/// 为无边框悬浮窗添加系统磨砂玻璃材质；圆角与页面外框一致，内容由透明网页覆盖。
pub fn apply_vibrancy(window: &tauri::WebviewWindow) {
    use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};
    if let Err(error) = apply_vibrancy(
        window,
        NSVisualEffectMaterial::Popover,
        Some(NSVisualEffectState::Active),
        Some(16.0),
    ) {
        eprintln!("无法启用磨砂玻璃：{error}");
    }
}

pub fn position_popup(
    window: &tauri::WebviewWindow,
    pid: i64,
    anchor_input: bool,
) -> tauri::Result<()> {
    use objc2::{class, msg_send, runtime::AnyObject};
    use objc2_foundation::{NSArray, NSPoint, NSRect};
    let raw = window.ns_window()?;
    unsafe {
        let panel = &*raw.cast::<NSWindow>();
        let screens: objc2::rc::Retained<NSArray<AnyObject>> = msg_send![class!(NSScreen), screens];
        if screens.count() == 0 {
            return Ok(());
        }
        let primary: NSRect = msg_send![&*screens.objectAtIndex(0), frame];
        let mouse: NSPoint = msg_send![class!(NSEvent), mouseLocation];
        let anchor = anchor_input
            .then(|| input_bounds(pid))
            .flatten()
            .map(|r| (r.origin.x, primary.size.height - r.origin.y, r.size.height));
        for (x, top, height) in anchor.into_iter().chain([(mouse.x, mouse.y, 0.)]) {
            for i in 0..screens.count() {
                let screen = screens.objectAtIndex(i);
                let frame: NSRect = msg_send![&*screen, frame];
                if !(x >= frame.origin.x
                    && x < frame.origin.x + frame.size.width
                    && top >= frame.origin.y
                    && top <= frame.origin.y + frame.size.height)
                {
                    continue;
                }
                let area: NSRect = msg_send![&*screen, visibleFrame];
                let size = panel.frame().size;
                let (left, bottom) = (area.origin.x + 6., area.origin.y + 6.);
                let right = area.origin.x + area.size.width - 6.;
                let upper = area.origin.y + area.size.height - 6.;
                let below = top - height - 8.;
                let y = if below - size.height >= bottom {
                    below
                } else {
                    top + size.height + 8.
                };
                panel.setFrameTopLeftPoint(NSPoint::new(
                    x.min(right - size.width).max(left),
                    y.min(upper).max(bottom + size.height),
                ));
                return Ok(());
            }
        }
    }
    Ok(())
}
