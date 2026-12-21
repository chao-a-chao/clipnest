use crate::{
    clipboard,
    platform::{self, get_login_item, LoginStatus},
    resident::{Signal, QUIT_ALL},
    tools,
};
use std::{
    io::{BufRead, Write},
    sync::Mutex,
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

/// 仅在用户检查更新时请求版本清单，剪贴板和工具命令不经过此网络路径。
#[tauri::command]
async fn fetch_version(url: String) -> Result<serde_json::Value, String> {
    let url = Url::parse(&url).map_err(|_| "未配置版本地址")?;
    if url.scheme() != "https" || !url.path().ends_with("/version.json") {
        return Err("版本地址无效".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let agent = ureq::Agent::config_builder()
            .tls_config(
                ureq::tls::TlsConfig::builder()
                    .provider(ureq::tls::TlsProvider::NativeTls)
                    .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                    .build(),
            )
            .build()
            .new_agent();
        #[cfg(not(windows))]
        let agent = ureq::Agent::new_with_defaults();
        let response = agent
            .get(url.as_str())
            .header("Cache-Control", "no-cache")
            .config()
            .timeout_global(Some(std::time::Duration::from_secs(12)))
            .build()
            .call()
            .map_err(|_| "无法连接版本服务")?
            .body_mut()
            .read_to_string()
            .map_err(|_| "无法读取版本信息")?;
        serde_json::from_str(&response).map_err(|_| "版本信息格式无效".to_string())
    })
    .await
    .map_err(|_| "检查更新失败")?
}

/// 设置登录项并同步菜单勾选与设置页，注册失败时回显系统实际状态。
#[tauri::command]
fn set_login_item(app: AppHandle, enabled: bool) -> Result<LoginStatus, String> {
    let result = platform::change_login_item(enabled);
    let actual = get_login_item();
    #[cfg(windows)]
    let _ = writeln!(std::io::stdout(), "login-changed");
    let _ = app.emit_to("main", "login-changed", actual);
    result
}

/// 只有面板进程持有任务计数，文件操作完成前禁止因收起窗口而中断写入。
#[derive(Default)]
struct Jobs {
    count: usize,
    updating: bool,
    closing: Option<i32>,
    #[cfg(target_os = "macos")]
    disconnected: bool,
}

impl Jobs {
    /// 安装需要退出整个应用，先保证没有在途文件操作和自动粘贴，并禁止并行写入任务。
    fn start(&mut self, updating: bool) -> Result<(), String> {
        if self.updating {
            return Err("ClipNest 正在更新，请稍候".into());
        }
        if updating && (self.count != 0 || self.closing.is_some()) {
            return Err("请等待当前操作完成后再更新".into());
        }
        self.updating = updating;
        self.count += 1;
        Ok(())
    }

    /// 记录目标退出码。显式退出优先于收起，未完成文件写入时延迟退出。
    fn close(&mut self, code: i32) -> Option<i32> {
        if self.closing != Some(QUIT_ALL) {
            self.closing = Some(code);
        }
        self.closing.filter(|_| self.count == 0)
    }

    /// 只取消在途任务期间的普通收起。已经请求退出事件循环时不能再报告窗口已恢复。
    fn reopen(&mut self) -> bool {
        if self.closing == Some(QUIT_ALL) {
            return false;
        }
        #[cfg(target_os = "macos")]
        if self.disconnected || (self.closing.is_some() && self.count == 0) {
            return false;
        }
        self.closing = None;
        true
    }

    /// 注销一个文件操作，仅最后的操作结束时返回已请求的退出码。
    fn finish(&mut self) -> Option<i32> {
        self.count -= 1;
        self.updating = false;
        self.closing.filter(|_| self.count == 0)
    }
}

pub struct Job(AppHandle);

/// 在异步命令开始时登记文件任务，返回自动注销的句柄，所有错误和取消路径均生效。
pub fn begin_job(app: AppHandle) -> Result<Job, String> {
    app.state::<Mutex<Jobs>>().lock().unwrap().start(false)?;
    Ok(Job(app))
}

/// 注册独占更新任务。下载、验签或安装失败后，句柄析构会恢复文件操作和正常退出行为。
pub fn begin_update(app: AppHandle) -> Result<Job, String> {
    app.state::<Mutex<Jobs>>().lock().unwrap().start(true)?;
    Ok(Job(app))
}

impl Drop for Job {
    /// 最后一项任务返回并且用户没有再次打开面板时，释放等待中的面板进程。
    fn drop(&mut self) {
        let app = self.0.clone();
        let _ = self.0.run_on_main_thread(move || {
            let jobs = app.state::<Mutex<Jobs>>();
            let exit = jobs.lock().unwrap().finish();
            if let Some(code) = exit {
                app.exit(code);
            }
        });
    }
}

struct PasteTarget(Mutex<Option<i64>>);

/// 快捷键单独使用置顶小窗，不修改工具箱的位置、最小尺寸及手头任务。
fn open_popup(app: &AppHandle, id: i64) -> tauri::Result<()> {
    let window = match app.get_webview_window("quick") {
        Some(window) => window,
        None => WebviewWindowBuilder::new(app, "quick", WebviewUrl::App("index.html".into()))
            .title("剪贴板")
            .inner_size(440., 344.)
            .resizable(false)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(false)
            .focused(false)
            .initialization_script("window.clipnestPopup = true;")
            .on_navigation(internal)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build()?,
    };
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
        return Ok(());
    }
    *app.state::<PasteTarget>().0.lock().unwrap() = Some(id);
    platform::position_popup(&window, id)?;
    window.show()?;
    window.set_focus()?;
    let _ = writeln!(std::io::stdout(), "panel-visible");
    Ok(())
}

/// 只关闭浮窗。工具箱仍可见时保留页面及其独立的文件任务。
#[tauri::command]
fn close_popup(app: AppHandle) {
    if let Some(window) = app.get_webview_window("quick") {
        *app.state::<PasteTarget>().0.lock().unwrap() = None;
        let _ = window.hide();
        if app
            .get_webview_window("main")
            .is_some_and(|w| w.is_visible().unwrap_or(false))
        {
            let _ = window.destroy();
        } else {
            dismiss(&app, 0);
        }
    }
}

/// 复制成功后回到唤起时的目标。仅允许前台面板触发一次，权限不足时保留手动粘贴。
#[tauri::command]
fn paste_selection(
    app: AppHandle,
    window: tauri::WebviewWindow,
    target: tauri::State<'_, PasteTarget>,
) -> Result<(), String> {
    let slot = target.0.lock().unwrap();
    let id = slot
        .filter(|id| *id != 0)
        .ok_or("已复制，未找到原窗口，请手动粘贴")?;
    if window.label() != "quick" || !window.is_focused().unwrap_or(false) {
        return Err("已复制，焦点已改变，请手动粘贴".into());
    }
    drop(slot);
    // 防止面板退出打断系统切换焦点，待原窗口重新成为前台后才发送粘贴。
    let job = begin_job(app.clone())?;
    platform::prepare_paste(id)?;
    close_popup(app.clone());
    std::thread::spawn(move || {
        let _job = job;
        for _ in 0..25 {
            std::thread::sleep(std::time::Duration::from_millis(20));
            if platform::paste_target() == id {
                platform::send_paste(id);
                break;
            }
        }
    });
    Ok(())
}

/// 收起即释放整个面板和 WebView。仅在有尚未完成的文件工作时短暂保留隐藏窗口。
fn dismiss(app: &AppHandle, code: i32) {
    if let Some(popup) = app.get_webview_window("quick") {
        let _ = popup.hide();
        *app.state::<PasteTarget>().0.lock().unwrap() = None;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = app.emit_to("main", "panel-active", false);
        let _ = window.hide();
    }
    let jobs = app.state::<Mutex<Jobs>>();
    // 父进程可能已先退出，断开的状态管道不能影响文件收尾。
    let _ = writeln!(std::io::stdout(), "panel-hidden");
    let exit = jobs.lock().unwrap().close(code);
    if let Some(code) = exit {
        app.exit(code);
    }
}

/// 在主线程处理父进程信号。网页只收到状态变化，重新读取数据库即可取得最新结果。
fn handle_signal(app: &AppHandle, signal: Signal) {
    match signal {
        Signal::Changed(notice) => {
            app.state::<clipboard::Clipboard>().update_notice(notice);
            if app.state::<Mutex<Jobs>>().lock().unwrap().closing.is_none() {
                if let Some(popup) = app.get_webview_window("quick") {
                    let _ = popup.eval("window.refreshClipboard?.()");
                }
                let _ = app.emit_to("main", "clipboard-changed", ());
            }
        }
        Signal::Login => {
            let _ = app.emit_to("main", "login-changed", get_login_item());
        }
        Signal::Hide => dismiss(app, 0),
        Signal::Shortcut(status) => {
            *app.state::<Mutex<crate::shortcut::Status>>()
                .lock()
                .unwrap() = status.clone();
            let _ = app.emit_to("main", "shortcut-changed", status);
        }
        Signal::QuickPaste(id) => {
            if app.state::<Mutex<Jobs>>().lock().unwrap().reopen() {
                if let Err(error) = open_popup(app, id) {
                    eprintln!("无法显示剪贴板浮窗：{error}");
                }
            }
        }
        Signal::Show | Signal::Toggle | Signal::Launcher => {
            let window = match app.get_webview_window("main") {
                Some(window) => window,
                None => match build_panel(app) {
                    Ok(window) => window,
                    Err(error) => {
                        eprintln!("无法创建工具箱：{error}");
                        return;
                    }
                },
            };
            if matches!(signal, Signal::Toggle)
                && window.is_visible().unwrap_or(false)
                && window.is_focused().unwrap_or(false)
            {
                dismiss(app, 0);
            } else {
                if !app.state::<Mutex<Jobs>>().lock().unwrap().reopen() {
                    return;
                }
                if let Some(popup) = app.get_webview_window("quick") {
                    let _ = popup.destroy();
                    *app.state::<PasteTarget>().0.lock().unwrap() = None;
                }
                let _ = window.unminimize();
                let _ = window.show();
                let _ = writeln!(std::io::stdout(), "panel-visible");
                let _ = window.set_focus();
                let _ = app.emit_to("main", "panel-active", true);
                if matches!(signal, Signal::Launcher) {
                    let _ = app.emit_to("main", "launcher-open", ());
                }
                let _ = app.emit_to("main", "clipboard-changed", ());
            }
        }
    }
}

/// 创建现有中文应用菜单和快捷键，文字编辑动作由系统发送到当前 WebView 控件。
#[cfg(target_os = "macos")]
fn main_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItem, SubmenuBuilder};
    let hide = MenuItem::with_id(
        app,
        "hide-panel",
        "隐藏 ClipNest",
        true,
        Some("CmdOrCtrl+H"),
    )?;
    let quit = MenuItem::with_id(app, "quit", "退出 ClipNest", true, Some("CmdOrCtrl+Q"))?;
    let main = SubmenuBuilder::new(app, "ClipNest")
        .about_with_text("关于 ClipNest", None)
        .separator()
        .item(&hide)
        .hide_others_with_text("隐藏其他")
        .show_all_with_text("全部显示")
        .separator()
        .item(&quit)
        .build()?;
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("拷贝")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;
    let show = MenuItem::with_id(app, "panel", "打开控制面板", true, Some("CmdOrCtrl+0"))?;
    let reload = MenuItem::with_id(app, "reload", "重新载入", true, Some("CmdOrCtrl+R"))?;
    let view = SubmenuBuilder::new(app, "显示")
        .item(&show)
        .text("home", "回到主界面")
        .item(&reload)
        .build()?;
    let window = SubmenuBuilder::new(app, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .close_window_with_text("关闭面板")
        .build()?;
    MenuBuilder::new(app)
        .items(&[&main, &edit, &view, &window])
        .build()
}

/// 只让内置页面留在窗口中，网页和邮件链接交由系统打开。
fn internal(url: &Url) -> bool {
    #[cfg(windows)]
    if matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost") {
        return true;
    }
    if matches!(url.scheme(), "https" | "http" | "mailto") {
        let _ = open::that_detached(url.as_str());
        return false;
    }
    url.scheme() == "tauri" && url.host_str() == Some("localhost")
}

/// 根据唤起入口初始化窗口和只读控制管道。常驻进程退出时管道自动关闭，不遗留独立网页。
fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(windows)]
    let _ = platform::APP.set(app.handle().clone());
    app.manage(clipboard::Clipboard::new());
    app.manage(Mutex::new(crate::shortcut::Status::default()));
    app.manage(crate::monitor::Monitor::default());
    app.manage(Mutex::new(Jobs::default()));
    app.manage(crate::update::PendingUpdate::default());
    app.manage(PasteTarget(Mutex::new(None)));
    let launch = std::env::var("CLIPNEST_PASTE_TARGET")
        .ok()
        .and_then(|id| id.parse().ok())
        .map_or(Signal::Show, Signal::QuickPaste);
    // 快捷键冷启动只创建浮窗，避免同时加载工具箱、争抢焦点。
    if let Signal::QuickPaste(id) = launch {
        open_popup(app.handle(), id)?;
    } else {
        build_panel(app.handle())?;
        handle_signal(app.handle(), launch);
    }
    let handle = app.handle().clone();
    std::thread::Builder::new()
        .name("panel-control".into())
        .spawn(move || {
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                let Ok(signal) = serde_json::from_str(&line) else {
                    continue;
                };
                let app = handle.clone();
                if handle
                    .run_on_main_thread(move || handle_signal(&app, signal))
                    .is_err()
                {
                    return;
                }
            }
            let app = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                // 断开后禁止系统重开。意外断开也只结束面板，全退只能由菜单明确发起。
                #[cfg(target_os = "macos")]
                {
                    app.state::<Mutex<Jobs>>().lock().unwrap().disconnected = true;
                }
                dismiss(&app, 0);
            });
        })?;
    Ok(())
}

/// 仅在面板进程中加载内置页面，拒绝额外网页窗口。
fn build_panel(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let handle = app.clone();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("ClipNest")
        .inner_size(1280., 860.)
        .min_inner_size(980., 660.)
        .center()
        .visible(false)
        .focused(false)
        .on_navigation(internal)
        .on_new_window(move |url, _| {
            if internal(&url) {
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .build()?;
    platform::restore_frame(&window)?;
    Ok(window)
}

/// 运行按需启动的面板。点关闭只释放面板，从应用菜单退出则同时通知常驻端退出。
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(main_menu);
    let app = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(setup)
        .on_window_event(|w, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if w.label() == "quick" {
                    close_popup(w.app_handle().clone());
                } else {
                    dismiss(w.app_handle(), 0);
                }
            }
        })
        .on_menu_event(|app, event| {
            let window = app.get_webview_window("main");
            match event.id().as_ref() {
                "panel" | "home" => handle_signal(app, Signal::Launcher),
                "hide-panel"
                    if app
                        .get_webview_window("quick")
                        .is_some_and(|w| w.is_focused().unwrap_or(false)) =>
                {
                    close_popup(app.clone())
                }
                "hide-panel" => dismiss(app, 0),
                "reload" => {
                    if let Some(window) = window {
                        let _ = window.reload();
                    }
                }
                "quit" => dismiss(app, QUIT_ALL),
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            fetch_version,
            crate::update::check_update,
            crate::update::install_update,
            crate::shortcut::get_shortcut,
            crate::shortcut::set_shortcut,
            crate::monitor::system_snapshot,
            #[cfg(target_os = "macos")]
            crate::thermal::thermal_control,
            platform::get_login_item,
            set_login_item,
            tools::file_tool,
            clipboard::clipboard_list,
            clipboard::clipboard_thumbnail,
            clipboard::clipboard_pin,
            clipboard::clipboard_remove,
            clipboard::clipboard_copy,
            close_popup,
            #[cfg(target_os = "macos")]
            platform::paste_permission,
            paste_selection,
            clipboard::copy_private,
            clipboard::export_local,
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 ClipNest");
    // Tao 在 Ready 之前应用启动策略。等到 setup 才设置会先以普通 Dock 应用启动。
    #[cfg(target_os = "macos")]
    let app = {
        let mut app = app;
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        app
    };
    app.run(|_app, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            handle_signal(_app, Signal::Show);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 更新和普通文件操作互斥，失败释放更新句柄后仍能正常登记任务。
    #[test]
    fn update_excludes_file_jobs_and_releases_slot() {
        let mut jobs = Jobs::default();
        assert!(jobs.start(false).is_ok());
        assert!(jobs.start(true).is_err());
        jobs.finish();
        assert!(jobs.start(true).is_ok());
        assert!(jobs.start(false).is_err());
        assert!(jobs.start(true).is_err());
        jobs.finish();
        assert!(jobs.start(false).is_ok());
    }

    /// 无在途写入时关窗立即结束进程，后续打开请求应由常驻端重建窗口。
    #[cfg(target_os = "macos")]
    #[test]
    fn closing_panel_cannot_acknowledge_reopen_after_exit_request() {
        let mut jobs = Jobs::default();
        assert_eq!(jobs.close(0), Some(0));
        assert!(!jobs.reopen());
        assert_eq!(jobs.closing, Some(0));
    }

    /// 管道断开后仍保护文件写入，系统重开不能取消退出，也不能将异常断开上报为用户主动全退。
    #[cfg(target_os = "macos")]
    #[test]
    fn disconnect_waits_for_file_without_requesting_host_quit() {
        let mut jobs = Jobs {
            count: 1,
            ..Jobs::default()
        };
        jobs.disconnected = true;
        assert_eq!(jobs.close(0), None);
        assert!(!jobs.reopen());
        assert_eq!(jobs.finish(), Some(0));
    }

    /// 收起后重开会取消自动退出，主动退出则要等所有文件任务成功或失败后统一退出。
    #[test]
    fn closing_waits_for_all_jobs_and_reopen_cancels_only_hide() {
        let mut jobs = Jobs {
            count: 2,
            ..Jobs::default()
        };
        assert_eq!(jobs.close(0), None);
        assert!(jobs.reopen());
        assert_eq!(jobs.finish(), None);
        assert_eq!(jobs.close(QUIT_ALL), None);
        assert!(!jobs.reopen());
        assert_eq!(jobs.close(0), None);
        assert_eq!(jobs.finish(), Some(QUIT_ALL));
        assert_eq!(Jobs::default().close(0), Some(0));
    }
}
