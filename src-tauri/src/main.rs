#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clipboard;
mod diagnostics;
mod gateway;
mod history;
mod polling;
mod monitor;
mod notes;
mod panel;
mod resident;
mod shot;
mod shortcut;
#[cfg(target_os = "macos")]
mod thermal;
mod tools;
mod translate;
mod update;

#[cfg(target_os = "macos")]
mod pasteboard;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod platform;
#[cfg(target_os = "macos")]
#[path = "macos_files.rs"]
mod platform_files;
#[cfg(target_os = "macos")]
#[path = "macos_ocr.rs"]
mod platform_ocr;
#[cfg(target_os = "macos")]
mod tray;

#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows_files.rs"]
mod platform_files;
#[cfg(windows)]
#[path = "windows_ocr.rs"]
mod platform_ocr;
#[cfg(windows)]
#[path = "windows_tray.rs"]
mod tray;

/// 剪贴板写入方式：历史回写与隐私内容带排除标记，新产生的截图等内容不加标记，由常驻端记入历史。
#[derive(Clone, Copy, PartialEq, Eq)]
enum WriteMode {
    Replay,
    Private,
    Record,
}

/// 系统适配层只产生复制事件和回写原始内容。Windows 通过 WM_CLIPBOARDUPDATE 接收变更。
trait SystemClipboard {
    /// 持续上报来源与复制内容，空事件用于解除错误提示，接收端退出后结束监听。
    fn observe(publish: impl FnMut(Result<Option<(String, history::Content)>, String>) -> bool);
    /// 按写入方式回写内容：历史回写与隐私内容带排除标记，新内容交给常驻端采集。
    fn write(content: history::Content, mode: WriteMode) -> Result<(), String>;
}

/// 复用相同签名、应用标识和数据目录。仅面板子进程创建 WebView，Windows 托盘复用 Tauri 消息循环。
fn main() {
    if std::env::args().any(|a| a == "--panel") {
        panel::run();
    } else {
        tray::run();
    }
}
