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
    fn write(content: Content, private: bool) -> Result<(), String> {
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
        let marker = format_id(if private {
            "ExcludeClipboardContentFromMonitorProcessing"
        } else {
            "app.clipnest.replay"
        })?;
        // EmptyClipboard 后需要真实的所有者窗口才能可靠写回，不能用空句柄打开。
        let owner = APP
            .get()
            .and_then(|app| app.get_webview_window("main"))
            .and_then(|window| window.hwnd().ok())
            .ok_or("找不到面板窗口")?;
        let _guard =
            win::Clipboard::new_attempts_for(owner.0, 20).map_err(|_| "系统剪贴板忙，请重试")?;
        raw::set(marker, &[1, 0, 0, 0]).map_err(|_| "无法写入剪贴板标记")?;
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
