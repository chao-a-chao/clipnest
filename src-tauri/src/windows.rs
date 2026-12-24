// Windows 桌面集成只使用当前用户的登录配置和剪贴板消息，不需要管理员权限。
use crate::{history::Content, SystemClipboard};
use clipboard_win::{self as win, formats, options::NoClear, raw};
use serde::Serialize;
use std::{io::Cursor, path::Path, sync::OnceLock};
use tauri::Manager;
use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId},
};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const NAME: &str = "ClipNest";
pub static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

#[derive(Clone, Serialize)]
pub struct LoginStatus {
    pub enabled: bool,
    status: &'static str,
}

/// 仅识别本程序可执行文件对应的登录命令。路径用引号包裹，避免路径含空格时被截断。
fn login_command() -> Result<String, String> {
    let path = std::env::current_exe().map_err(|_| "无法确定应用路径")?;
    Ok(format!(r#""{}" --autostart"#, path.display()))
}

/// 从当前用户的 Run 项读取登录状态，读取过程不创建或修改注册表。
#[tauri::command]
pub fn get_login_item() -> LoginStatus {
    let command: Option<String> = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(RUN)
        .and_then(|key| key.get_value(NAME))
        .ok();
    let enabled = command.is_some() && command == login_command().ok();
    LoginStatus {
        enabled,
        status: if enabled { "enabled" } else { "notRegistered" },
    }
}

/// 用户主动切换时只修改 ClipNest 自有的值，已禁用时不删除其他路径的注册信息。
pub fn change_login_item(enabled: bool) -> Result<LoginStatus, String> {
    if enabled != get_login_item().enabled {
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER)
            .create_subkey(RUN)
            .map_err(|_| "无法访问当前用户的登录项")?;
        if enabled {
            key.set_value(NAME, &login_command()?)
        } else {
            key.delete_value(NAME)
        }
        .map_err(|_| "无法更新登录时自动启动")?;
    }
    Ok(get_login_item())
}

/// 根据启动参数判断是否需要直接显示工具入口。
pub fn background_launch() -> bool {
    std::env::args().any(|s| matches!(s.as_str(), "--autostart" | "--background"))
}

/// Windows 不使用 macOS 的窗口存档，沿用面板创建时的居中和尺寸设置。
pub fn restore_frame(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}

/// Windows 无需额外抬高窗口层级，始终置顶已覆盖任务栏。
pub fn elevate_overlay(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}

/// Windows 贴图窗口沿用普通置顶层级，原生菜单不会被遮挡。
pub fn elevate_pin(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}

/// Windows 前台窗口由 Tauri 的 set_focus 负责激活，无需额外处理。
pub fn activate_app() {}

/// Windows 悬浮窗保持纯色背景，不使用 macOS 磨砂玻璃。
pub fn apply_vibrancy(_window: &tauri::WebviewWindow) {}

/// Windows 截图不需要单独授权。
pub fn screen_permission(_request: bool) -> bool {
    true
}

/// 用 GDI 捕获主显示器并编码为 PNG，不依赖额外截图程序。
pub fn capture_screen() -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT,
        DIB_RGB_COLORS, SRCCOPY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    unsafe {
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        if width <= 0 || height <= 0 {
            return Err("无法读取屏幕尺寸".into());
        }
        let screen = GetDC(std::ptr::null_mut());
        if screen.is_null() {
            return Err("无法访问屏幕内容".into());
        }
        let memory = CreateCompatibleDC(screen);
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        let previous = SelectObject(memory, bitmap);
        let copied = BitBlt(memory, 0, 0, width, height, screen, 0, 0, SRCCOPY | CAPTUREBLT);
        let mut pixels = vec![0u8; (width as usize) * (height as usize) * 4];
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        let lines = if copied != 0 {
            GetDIBits(
                memory,
                bitmap,
                0,
                height as u32,
                pixels.as_mut_ptr().cast(),
                &mut info,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };
        SelectObject(memory, previous);
        DeleteObject(bitmap);
        DeleteDC(memory);
        ReleaseDC(std::ptr::null_mut() as HWND, screen);
        if lines == 0 {
            return Err("屏幕捕获失败".into());
        }
        for pixel in pixels.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            pixel[3] = 255;
        }
        let image = image::RgbaImage::from_raw(width as u32, height as u32, pixels)
            .ok_or("截图数据无效")?;
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut png, image::ImageFormat::Png)
            .map_err(|_| "无法生成截图图片")?;
        Ok(png.into_inner())
    }
}

/// 由面板退出请求通知托盘关闭事件循环。
pub fn quit() {
    if let Some(app) = APP.get() {
        app.exit(0);
    }
}

/// 在拥有 Windows 消息循环的线程执行快捷键注册。
pub fn on_main(work: impl FnOnce() + Send + 'static) {
    if let Some(app) = APP.get() {
        let _ = app.run_on_main_thread(work);
    }
}

pub struct Clipboard;

/// 取前台进程文件名作为来源。仅读取进程映像路径，不采集窗口标题或其他内容。
fn source() -> String {
    let mut pid = 0;
    let mut buf = [0u16; 1024];
    let mut size = buf.len() as u32;
    // 句柄只有查询有限进程信息的权限。无论查询成败均关闭，不让句柄随复制次数增长。
    unsafe {
        GetWindowThreadProcessId(GetForegroundWindow(), &mut pid);
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if !handle.is_null() {
            let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
            CloseHandle(handle);
            if ok != 0 {
                return Path::new(&String::from_utf16_lossy(&buf[..size as usize]))
                    .file_stem()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
            }
        }
    }
    "Windows".into()
}

/// 取得系统注册的格式号，每个进程使用同一名称以便识别回写与隐私标记。
fn format_id(name: &str) -> Result<u32, String> {
    win::register_format(name)
        .map(|v| v.get())
        .ok_or_else(|| "无法注册剪贴板格式".into())
}

/// 持有系统剪贴板锁期间读取内容，先判断历史排除标记，再依次检查文件、图片和文字。
fn read() -> Result<Option<Content>, String> {
    for name in [
        "ExcludeClipboardContentFromMonitorProcessing",
        "app.clipnest.replay",
    ] {
        if win::is_format_avail(format_id(name)?) {
            return Ok(None);
        }
    }
    let allowed = format_id("CanIncludeInClipboardHistory")?;
    if win::is_format_avail(allowed) {
        let mut flag = [0; 4];
        if raw::get(allowed, &mut flag).ok() != Some(4) || u32::from_le_bytes(flag) == 0 {
            return Ok(None);
        }
    }
    let png = format_id("PNG")?;
    let result = if win::is_format_avail(formats::CF_HDROP) {
        win::get(formats::FileList).map(Content::Files)
    } else if win::is_format_avail(png) {
        win::get(formats::RawData(png)).map(Content::Image)
    } else if win::is_format_avail(formats::CF_BITMAP) {
        win::get(formats::Bitmap).map(Content::Image)
    } else if win::is_format_avail(formats::CF_UNICODETEXT) {
        win::get(formats::Unicode).map(Content::Text)
    } else {
        return Ok(None);
    };
    result.map(Some).map_err(|_| "无法读取剪贴板内容".into())
}

impl SystemClipboard for Clipboard {
    /// 通过消息窗口订阅 WM_CLIPBOARDUPDATE，等待通知期间不轮询、不读取原有内容。
    fn observe(mut publish: impl FnMut(Result<Option<(String, Content)>, String>) -> bool) {
        let Ok(mut watcher) = win::Monitor::new() else {
            publish(Err("Windows 剪贴板监听启动失败".into()));
            return;
        };
        let mut last = win::seq_num();
        loop {
            match watcher.recv() {
                Ok(true) => {}
                _ => {
                    publish(Err("Windows 剪贴板监听已停止".into()));
                    break;
                }
            }
            // 先取得剪贴板锁再读取序号，避免等锁期间的新内容被当成两次复制。
            let Ok(guard) = win::Clipboard::new_attempts(20) else {
                if !publish(Err("系统剪贴板忙，请重试".into())) {
                    break;
                }
                continue;
            };
            let current = win::seq_num();
            if current.is_some() && current == last {
                continue;
            }
            let entry = read();
            drop(guard);
            if entry.is_ok() {
                last = current;
            }
            if !publish(entry.map(|item| item.map(|v| (source(), v)))) {
                break;
            }
        }
    }

    /// 回写完整内容，先添加排除标记再写正文，确保敏感文本不进入系统的历史记录。
    fn write(content: Content, mode: crate::WriteMode) -> Result<(), String> {
        if let Content::Files(paths) = &content {
            if paths.iter().any(|v| !Path::new(v).exists()) {
                return Err("原文件已移动或删除，无法复制".into());
            }
        }
        let mut bmp = Cursor::new(Vec::new());
        if let Content::Image(bytes) = &content {
            image::load_from_memory(bytes)
                .map_err(|_| "无法读取图片")?
                .write_to(&mut bmp, image::ImageFormat::Bmp)
                .map_err(|_| "图片转换失败")?;
        }
        let marker = match mode {
            crate::WriteMode::Private => Some(format_id("ExcludeClipboardContentFromMonitorProcessing")?),
            crate::WriteMode::Replay => Some(format_id("app.clipnest.replay")?),
            crate::WriteMode::Record => None,
        };
        // EmptyClipboard 后需要真实的所有者窗口才能可靠写回，不能用空句柄打开。
        // 主界面未创建时（例如只打开了截图编辑窗口）退回到任一现有窗口。
        let owner = APP.get().and_then(|app| {
            app.get_webview_window("main")
                .or_else(|| app.get_webview_window("editor"))
                .or_else(|| app.webview_windows().into_values().next())
        })
        .and_then(|window| window.hwnd().ok())
        .ok_or("找不到面板窗口")?;
        let _guard =
            win::Clipboard::new_attempts_for(owner.0, 20).map_err(|_| "系统剪贴板忙，请重试")?;
        if let Some(marker) = marker {
            raw::set(marker, &[1, 0, 0, 0]).map_err(|_| "无法写入剪贴板标记")?;
        }
        match content {
            Content::Text(text) => raw::set_string_with(&text, NoClear),
            Content::Files(paths) => raw::set_file_list_with(&paths, NoClear),
            Content::Image(bytes) => {
                // DIB 供传统应用粘贴，PNG 原始字节同时供支持透明度的现代应用使用。
                raw::set_without_clear(formats::CF_DIB, &bmp.get_ref()[14..])
                    .map_err(|_| "无法写入剪贴板图片")?;
                if image::guess_format(&bytes).ok() == Some(image::ImageFormat::Png) {
                    let _ = raw::set_without_clear(format_id("PNG")?, &bytes);
                }
                Ok(())
            }
        }
        .map_err(|_| "复制失败，请重试".into())
    }
}

/// 读取当前前台窗口句柄，用于恢复到唤起面板的同一个窗口。
pub fn paste_target() -> i64 {
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() as i64 }
}

/// 面板还持有前台权限时请求切回原窗口，系统拒绝时保留手动粘贴。
pub fn prepare_paste(id: i64) -> Result<(), String> {
    if id != paste_target()
        && unsafe { windows_sys::Win32::UI::WindowsAndMessaging::SetForegroundWindow(id as _) } != 0
    {
        Ok(())
    } else {
        Err("已复制，无法返回原窗口，请按 Ctrl+V 粘贴".into())
    }
}

/// 再次核对窗口句柄后一次提交 Ctrl+V 的按下与释放事件，避免跨窗口输入。
pub fn send_paste(id: i64) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    let keys = [
        (VK_CONTROL, 0),
        (VK_V, 0),
        (VK_V, KEYEVENTF_KEYUP),
        (VK_CONTROL, KEYEVENTF_KEYUP),
    ]
    .map(|(key, flags)| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                dwFlags: flags,
                ..Default::default()
            },
        },
    });
    if paste_target() == id {
        unsafe {
            SendInput(
                keys.len() as u32,
                keys.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            );
        }
    }
}

/// 在前台仍是目标窗口时发送一组按键，避免回填内容落到其他窗口。
fn send_keys(id: i64, keys: &[(u16, u32)]) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    let inputs: Vec<INPUT> = keys
        .iter()
        .map(|&(key, flags)| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: key,
                    dwFlags: flags,
                    ..Default::default()
                },
            },
        })
        .collect();
    if paste_target() == id {
        unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            );
        }
    }
}

/// Windows 不读取无障碍焦点控件，回填时按「账号 → Tab → 密码」的固定顺序处理。
pub fn focused_field(_pid: i64) -> crate::notes::FieldKind {
    crate::notes::FieldKind::Unknown
}

/// Windows 暂不通过无障碍接口定位密码框，由调用方退回 Tab 切换。
pub fn focus_secure_field(_pid: i64) -> bool {
    false
}

pub fn send_tab(id: i64) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    send_keys(id, &[(VK_TAB, 0), (VK_TAB, KEYEVENTF_KEYUP)]);
}

pub fn send_return(id: i64) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    send_keys(id, &[(VK_RETURN, 0), (VK_RETURN, KEYEVENTF_KEYUP)]);
}

/// 粘贴前全选原内容，使新值替换旧值而不是追加。
pub fn send_select_all(id: i64) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    send_keys(
        id,
        &[
            (VK_CONTROL, 0),
            (VK_A, 0),
            (VK_A, KEYEVENTF_KEYUP),
            (VK_CONTROL, KEYEVENTF_KEYUP),
        ],
    );
}

/// 仅在剪贴板仍是刚写入的密码时清空，避免误删用户后来复制的内容。
pub fn clear_clipboard_if(text: &str) {
    let Ok(_guard) = win::Clipboard::new_attempts(10) else {
        return;
    };
    let current: Result<String, _> = win::get(formats::Unicode);
    if current.is_ok_and(|value| value == text) {
        let _ = raw::empty();
    }
}

/// 优先使用原窗口的系统插入点，无法获取或由托盘点击唤起时靠近指针，并限制在显示器工作区内。
pub fn position_popup(
    window: &tauri::WebviewWindow,
    id: i64,
    anchor_input: bool,
) -> tauri::Result<()> {
    use windows_sys::Win32::{Foundation::POINT, UI::WindowsAndMessaging::*};
    let cursor = window.cursor_position()?;
    let (mut x, mut y) = (cursor.x as i32, cursor.y as i32);
    if anchor_input {
        unsafe {
            let mut info = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(0, &mut info) != 0
                && info.hwndActive as i64 == id
                && !info.hwndCaret.is_null()
            {
                let mut point = POINT {
                    x: info.rcCaret.left,
                    y: info.rcCaret.bottom,
                };
                if windows_sys::Win32::Graphics::Gdi::ClientToScreen(info.hwndCaret, &mut point) != 0
                {
                    (x, y) = (point.x, point.y);
                }
            }
        }
    }
    if let Some(screen) = window.monitor_from_point(x as f64, y as f64)? {
        let area = screen.work_area();
        let size = window.outer_size()?;
        let w = size.width as i32;
        let h = size.height as i32;
        let right = area.position.x + area.size.width as i32;
        let bottom = area.position.y + area.size.height as i32;
        x = x.min(right - w).max(area.position.x);
        y = if y + 8 + h <= bottom {
            y + 8
        } else {
            y - h - 30
        }
        .max(area.position.y);
    }
    window.set_position(tauri::PhysicalPosition::new(x, y))
}
