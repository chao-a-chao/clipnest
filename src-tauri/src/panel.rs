use crate::{
    clipboard,
    platform::{self, get_login_item, LoginStatus},
    resident::{Signal, QUIT_ALL},
    tools, SystemClipboard,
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

/// 最近一次唤起悬浮窗时的目标进程，供主界面「回填到当前窗口」使用。
struct LastTarget(Mutex<Option<i64>>);

/// 快捷键唤起的剪贴板浮窗（逻辑像素）：只展示剪贴板内容，接近系统原生面板。
const CLIPBOARD_SIZE: (f64, f64) = (440., 600.);
/// 菜单栏图标展开的完整面板（逻辑像素）：剪贴板、密码本、本机硬件与风扇分区展示。
const FULL_PANEL_SIZE: (f64, f64) = (380., 660.);
/// 失焦后稍等再收起，让菜单栏图标的再次点击切换为关闭，而不是先收起再重新弹出。
const BLUR_HIDE_DELAY: std::time::Duration = std::time::Duration::from_millis(140);

/// 悬浮窗的固定与操作保护状态。固定或正在提交时失焦不自动收起。
#[derive(Default)]
struct PopupState {
    pinned: bool,
    hold: bool,
    blur_token: u64,
}

impl PopupState {
    /// 只有同一次失焦仍然有效，并且既未固定也不在提交中时才自动收起。
    fn should_hide(&self, token: u64) -> bool {
        self.blur_token == token && !self.pinned && !self.hold
    }

    /// 使所有在途的失焦收起失效，返回新的令牌。
    fn invalidate_blur(&mut self) -> u64 {
        self.blur_token = self.blur_token.wrapping_add(1);
        self.blur_token
    }
}

/// 使已经安排的失焦收起失效，例如重新显示窗口或点击固定按钮时。
fn cancel_pending_blur(app: &AppHandle) {
    app.state::<Mutex<PopupState>>()
        .lock()
        .unwrap()
        .invalidate_blur();
}

/// 重置悬浮窗的固定和提交状态，并通知页面恢复未固定外观。
fn reset_popup_state(app: &AppHandle) {
    {
        let state = app.state::<Mutex<PopupState>>();
        let mut state = state.lock().unwrap();
        state.pinned = false;
        state.hold = false;
        state.invalidate_blur();
    }
    let _ = app.emit_to("quick", "popup-pinned", false);
}

/// 延迟检查失焦结果：窗口仍可见且未固定、未在提交时收起悬浮窗。
fn schedule_blur_hide(app: AppHandle) {
    let token = app
        .state::<Mutex<PopupState>>()
        .lock()
        .unwrap()
        .invalidate_blur();
    std::thread::spawn(move || {
        std::thread::sleep(BLUR_HIDE_DELAY);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let hide = {
                let state = handle.state::<Mutex<PopupState>>();
                let state = state.lock().unwrap();
                state.should_hide(token)
            };
            if hide
                && handle
                    .get_webview_window("quick")
                    .is_some_and(|w| w.is_visible().unwrap_or(false))
            {
                close_popup(handle.clone());
            }
        });
    });
}

/// 菜单栏点击与快捷键共用同一个悬浮窗，不修改主界面的位置、最小尺寸及手头任务。
/// `anchor_input` 为真时优先贴近原应用输入框，否则贴近指针（菜单栏图标）位置。
fn open_popup(app: &AppHandle, id: i64, anchor_input: bool) -> tauri::Result<()> {
    cancel_pending_blur(app);
    app.state::<Mutex<PopupState>>().lock().unwrap().hold = false;
    // 快捷键贴近输入框时只展示剪贴板；菜单栏图标贴近指针时展示完整分区面板。
    let full = !anchor_input;
    let (width, height) = if full { FULL_PANEL_SIZE } else { CLIPBOARD_SIZE };
    // 有截图或贴图时面板进程会短暂保留隐藏窗口；模式或尺寸不符时重建，避免沿用另一种悬浮窗。
    let mut existing = app.get_webview_window("quick");
    if let Some(window) = &existing {
        let size = window.inner_size().ok();
        let scale = window.scale_factor().unwrap_or(1.);
        let same = size.is_some_and(|s| {
            (f64::from(s.width) / scale - width).abs() < 1.
                && (f64::from(s.height) / scale - height).abs() < 1.
        });
        if !same {
            let _ = window.destroy();
            existing = None;
        }
    }
    let window = match existing {
        Some(window) => window,
        None => {
            let script = if full {
                "window.clipnestPopup = true; window.clipnestPopupMode = 'full';"
            } else {
                "window.clipnestPopup = true; window.clipnestPopupMode = 'clipboard';"
            };
            let builder = WebviewWindowBuilder::new(app, "quick", WebviewUrl::App("index.html".into()))
                .title("ClipNest")
                .inner_size(width, height)
                .resizable(false)
                .decorations(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .visible(false)
                .focused(false)
                .initialization_script(script)
                .on_navigation(internal)
                .on_new_window(|_, _| NewWindowResponse::Deny);
            #[cfg(target_os = "macos")]
            let builder = builder.transparent(true);
            let window = builder.build()?;
            platform::apply_vibrancy(&window);
            window
        }
    };
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
        return Ok(());
    }
    *app.state::<PasteTarget>().0.lock().unwrap() = Some(id);
    if id != 0 {
        *app.state::<LastTarget>().0.lock().unwrap() = Some(id);
    }
    platform::position_popup(&window, id, anchor_input)?;
    window.show()?;
    window.set_focus()?;
    // 显示和聚焦期间可能产生短暂失焦事件，聚焦完成后再作废一次待执行的收起。
    cancel_pending_blur(app);
    let _ = app.emit_to("quick", "popup-active", true);
    let _ = writeln!(std::io::stdout(), "panel-visible");
    Ok(())
}

/// 只关闭悬浮窗。主界面仍可见时保留页面及其独立的文件任务。
#[tauri::command]
fn close_popup(app: AppHandle) {
    if let Some(window) = app.get_webview_window("quick") {
        reset_popup_state(&app);
        let _ = app.emit_to("quick", "popup-active", false);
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

/// 固定或取消固定悬浮窗。固定后失去焦点不会自动收起。
#[tauri::command]
fn set_popup_pinned(app: AppHandle, pinned: bool) {
    {
        let state = app.state::<Mutex<PopupState>>();
        let mut state = state.lock().unwrap();
        state.pinned = pinned;
        if pinned {
            state.invalidate_blur();
        }
    }
    if !pinned
        && app.get_webview_window("quick").is_some_and(|w| {
            w.is_visible().unwrap_or(false) && !w.is_focused().unwrap_or(false)
        })
    {
        schedule_blur_hide(app);
    }
}

/// 提交温控等需要系统验证的操作期间暂缓失焦收起，结束后恢复。
#[tauri::command]
fn set_popup_hold(app: AppHandle, hold: bool) {
    app.state::<Mutex<PopupState>>().lock().unwrap().hold = hold;
    if !hold
        && app.get_webview_window("quick").is_some_and(|w| {
            w.is_visible().unwrap_or(false) && !w.is_focused().unwrap_or(false)
        })
    {
        schedule_blur_hide(app);
    }
}

/// 面板「主界面」「偏好设置」请求打开的具体页面，冷启动主窗口时由页面读取。
struct LaunchView(Mutex<Option<String>>);

/// 悬浮窗的「主界面」按钮：收起悬浮窗，并在主窗口打开工具箱入口或指定页面。
#[tauri::command]
fn open_main(app: AppHandle, view: Option<String>) {
    *app.state::<PasteTarget>().0.lock().unwrap() = None;
    reset_popup_state(&app);
    *app.state::<LaunchView>().0.lock().unwrap() =
        view.filter(|name| matches!(name.as_str(), "launcher" | "settings" | "notes" | "clipboard" | "thermal"));
    handle_signal(&app, Signal::Launcher);
}

/// 主窗口加载完成后读取尚未消费的目标页面，避免事件早于页面订阅而丢失。
#[tauri::command]
fn take_launch_view(app: AppHandle) -> Option<String> {
    app.state::<LaunchView>().0.lock().unwrap().take()
}

/// 悬浮窗底栏「退出 ClipNest」：结束面板并通知常驻端一起退出。
#[tauri::command]
fn quit_app(app: AppHandle) {
    dismiss(&app, QUIT_ALL);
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

/// 列出本机密码本条目（最近修改的排前面），数据只来自本机 notes.json。
#[tauri::command]
fn notes_list(store: tauri::State<'_, crate::notes::Notes>) -> Result<Vec<crate::notes::Note>, String> {
    store.list()
}

/// 新建或更新一条记录，返回带编号与时间戳的完整内容。
#[tauri::command]
fn notes_save(
    store: tauri::State<'_, crate::notes::Notes>,
    note: crate::notes::Note,
) -> Result<crate::notes::Note, String> {
    store.save(note)
}

#[tauri::command]
fn notes_delete(store: tauri::State<'_, crate::notes::Notes>, id: String) -> Result<(), String> {
    store.delete(&id)
}

/// 返回本机密码本文件的完整路径，便于界面显示数据保存位置。
#[tauri::command]
fn notes_location(store: tauri::State<'_, crate::notes::Notes>) -> Result<String, String> {
    store.location()
}

/// 打开保存密码本的文件夹，数据仅保存在本机。
#[tauri::command]
fn notes_open_folder(store: tauri::State<'_, crate::notes::Notes>) -> Result<(), String> {
    let path = std::path::PathBuf::from(store.location()?);
    let dir = path.parent().ok_or("无法定位密码本目录")?;
    open::that_detached(dir).map_err(|_| "无法打开密码本文件夹".into())
}

/// 把密码本条目回填到唤起悬浮窗前所在的窗口。主界面没有目标窗口时复制密码作为回退。
#[tauri::command]
fn notes_fill(
    app: AppHandle,
    window: tauri::WebviewWindow,
    target: tauri::State<'_, PasteTarget>,
    last: tauri::State<'_, LastTarget>,
    store: tauri::State<'_, crate::notes::Notes>,
    id: String,
    submit: Option<bool>,
) -> Result<String, String> {
    let mut note = store.get(&id)?;
    if let Some(submit) = submit {
        note.submit = submit;
    }
    let popup = window.label() == "quick";
    let pid = if popup {
        let slot = target.0.lock().unwrap();
        let pid = slot
            .filter(|id| *id != 0)
            .ok_or("已复制，未找到原窗口，请手动粘贴")?;
        if !window.is_focused().unwrap_or(false) {
            return Err("已复制，焦点已改变，请手动粘贴".into());
        }
        pid
    } else {
        last.0.lock().unwrap().unwrap_or(0)
    };
    let copy_password = |note: &crate::notes::Note| {
        platform::Clipboard::write(crate::history::Content::Text(note.password.clone()), crate::WriteMode::Private)
    };
    if pid == 0 {
        copy_password(&note)?;
        return Ok("已复制密码，请到输入框按 ⌘V 粘贴".into());
    }
    // 悬浮窗回填后会收起，用任务句柄保证面板进程在按键发送完成前不退出。
    let job = if popup {
        Some(begin_job(app.clone())?)
    } else {
        None
    };
    if let Err(error) = platform::prepare_paste(pid) {
        drop(job);
        let _ = copy_password(&note);
        return Err(error);
    }
    store.touch(&id);
    if popup {
        close_popup(app.clone());
    }
    std::thread::spawn(move || {
        let _job = job;
        for _ in 0..30 {
            std::thread::sleep(std::time::Duration::from_millis(20));
            if platform::paste_target() == pid {
                break;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(60));
        if let Err(error) = crate::notes::fill_sequence(pid, &note) {
            eprintln!("回填失败：{error}");
        }
    });
    Ok(if popup {
        "正在回填…".into()
    } else {
        "正在回填到刚才的窗口…".into()
    })
}

/// 在隐藏主界面与悬浮窗后捕获屏幕并打开选区，避免把面板自身截进画面。
pub fn start_capture(app: AppHandle, translate: bool) {
    if app.get_webview_window("capture").is_some() {
        return;
    }
    crate::shot::set_translate_mode(&app, translate);
    let main_visible = app
        .get_webview_window("main")
        .is_some_and(|w| w.is_visible().unwrap_or(false));
    crate::shot::remember_origin(&app, main_visible);
    if main_visible {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.hide();
        }
        let _ = app.emit_to("main", "panel-active", false);
        let _ = writeln!(std::io::stdout(), "main-hidden");
    }
    if let Some(popup) = app.get_webview_window("quick") {
        if popup.is_visible().unwrap_or(false) {
            reset_popup_state(&app);
            let _ = app.emit_to("quick", "popup-active", false);
            *app.state::<PasteTarget>().0.lock().unwrap() = None;
            let _ = popup.hide();
        }
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(180));
        let result = platform::capture_screen();
        let target = handle.clone();
        let _ = handle.run_on_main_thread(move || match result {
            Ok(png) => {
                if let Err(error) = crate::shot::open_capture(&target, png) {
                    crate::shot::abort_capture(&target);
                    crate::shot::alert("无法截图", &error);
                }
            }
            Err(error) => {
                crate::shot::abort_capture(&target);
                crate::shot::alert("无法截图", &error);
            }
        });
    });
}

/// 主界面与悬浮窗均不可见且没有截图重叠窗口时，结束按需启动的面板进程。
pub fn finish_if_idle(app: &AppHandle) {
    let visible = ["main", "quick"].iter().any(|label| {
        app.get_webview_window(label)
            .is_some_and(|w| w.is_visible().unwrap_or(false))
    });
    if !visible && !crate::shot::has_overlays(app) {
        dismiss(app, 0);
    }
}

/// 收起即释放整个面板和 WebView。仅在有尚未完成的文件工作时短暂保留隐藏窗口。
fn dismiss(app: &AppHandle, code: i32) {
    if let Some(popup) = app.get_webview_window("quick") {
        reset_popup_state(app);
        let _ = app.emit_to("quick", "popup-active", false);
        let _ = popup.hide();
        *app.state::<PasteTarget>().0.lock().unwrap() = None;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = app.emit_to("main", "panel-active", false);
        let _ = window.hide();
    }
    // 还有选区、编辑或桌面固定窗口时保持面板进程存活，待最后一个窗口关闭后再退出。
    if code != QUIT_ALL && crate::shot::has_overlays(app) {
        return;
    }
    let jobs = app.state::<Mutex<Jobs>>();
    // 父进程可能已先退出，断开的状态管道不能影响文件收尾。
    let _ = writeln!(std::io::stdout(), "panel-hidden");
    let _ = writeln!(std::io::stdout(), "main-hidden");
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
        Signal::Screenshot => {
            if app.state::<Mutex<Jobs>>().lock().unwrap().reopen() {
                start_capture(app.clone(), false);
            }
        }
        Signal::ScreenshotTranslate => {
            if app.state::<Mutex<Jobs>>().lock().unwrap().reopen() {
                start_capture(app.clone(), true);
            }
        }
        Signal::RestorePins => crate::shot::restore_pins(app),
        Signal::ClosePins => crate::shot::close_pins(app),
        Signal::Shortcut(status) => {
            *app.state::<Mutex<crate::shortcut::Status>>()
                .lock()
                .unwrap() = status.clone();
            let _ = app.emit_to("main", "shortcut-changed", status);
        }
        Signal::Trend(samples) => app.state::<crate::monitor::Monitor>().set_trend(samples),
        Signal::QuickPaste(id) => {
            if app.state::<Mutex<Jobs>>().lock().unwrap().reopen() {
                if let Err(error) = open_popup(app, id, true) {
                    eprintln!("无法显示悬浮窗：{error}");
                }
            }
        }
        Signal::Popup(id) => {
            if app
                .get_webview_window("quick")
                .is_some_and(|w| w.is_visible().unwrap_or(false))
            {
                close_popup(app.clone());
                return;
            }
            if app.state::<Mutex<Jobs>>().lock().unwrap().reopen() {
                if let Err(error) = open_popup(app, id, false) {
                    eprintln!("无法显示悬浮窗：{error}");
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
                    reset_popup_state(app);
                    let _ = popup.destroy();
                    *app.state::<PasteTarget>().0.lock().unwrap() = None;
                }
                let _ = window.unminimize();
                let _ = window.show();
                let _ = writeln!(std::io::stdout(), "panel-visible");
                let _ = writeln!(std::io::stdout(), "main-visible");
                let _ = window.set_focus();
                let _ = app.emit_to("main", "panel-active", true);
                if matches!(signal, Signal::Launcher) {
                    let view = app.state::<LaunchView>().0.lock().unwrap().clone();
                    let _ = app.emit_to("main", "launcher-open", view);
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
pub(crate) fn internal(url: &Url) -> bool {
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
    app.manage(LastTarget(Mutex::new(None)));
    app.manage(LaunchView(Mutex::new(None)));
    app.manage(crate::notes::Notes::new());
    app.manage(crate::shot::Shots::default());
    crate::shot::init();
    app.manage(Mutex::new(PopupState::default()));
    let launch = std::env::var("CLIPNEST_PASTE_TARGET")
        .ok()
        .and_then(|id| id.parse().ok())
        .map_or(Signal::Show, Signal::QuickPaste);
    // 快捷键或菜单栏点击冷启动只创建悬浮窗，避免同时加载工具箱、争抢焦点。
    if let Signal::QuickPaste(id) = launch {
        let anchor_input = std::env::var_os("CLIPNEST_POPUP_MOUSE").is_none();
        open_popup(app.handle(), id, anchor_input)?;
    } else if std::env::var_os("CLIPNEST_SCREENSHOT_TRANSLATE").is_some() {
        // 截图翻译冷启动：同样先建立隐藏主窗口，再以翻译模式进入选区。
        build_panel(app.handle())?;
        start_capture(app.handle().clone(), true);
    } else if std::env::var_os("CLIPNEST_SCREENSHOT").is_some() {
        // 截图冷启动先建立隐藏主窗口（Windows 剪贴板写入需要所有者窗口），再进入选区。
        build_panel(app.handle())?;
        start_capture(app.handle().clone(), false);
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
            let app = w.app_handle();
            let label = w.label();
            match event {
                WindowEvent::CloseRequested { api, .. } => match label {
                    "quick" => {
                        api.prevent_close();
                        close_popup(app.clone());
                    }
                    "main" => {
                        api.prevent_close();
                        dismiss(app, 0);
                    }
                    _ => {}
                },
                // 悬浮窗失去焦点时自动收起；固定或正在提交的操作由 PopupState 保护。
                WindowEvent::Focused(false) if label == "quick" => {
                    schedule_blur_hide(app.clone());
                }
                WindowEvent::Destroyed
                    if label == "capture" || label.starts_with("pin-") =>
                {
                    crate::shot::on_destroyed(app, label);
                }
                _ => {}
            }
        })
        .on_menu_event(|app, event| {
            let window = app.get_webview_window("main");
            // 固定窗口的右键菜单：把动作发回对应页面执行。
            if let Some(rest) = event.id().as_ref().strip_prefix("pinmenu:") {
                if let Some((pin, action)) = rest.split_once(':') {
                    let _ = app.emit_to(format!("pin-{pin}"), "pin-menu", action);
                }
                return;
            }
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
            crate::shortcut::set_shot_shortcut,
            crate::shortcut::set_translate_shortcut,
            crate::translate::translate_config_get,
            crate::translate::translate_config_set,
            crate::translate::translate_secret_set,
            crate::translate::translate_secret_clear,
            crate::translate::translate_text,
            crate::translate::translate_test,
            crate::gateway::gateway_config_get,
            crate::gateway::gateway_config_set,
            crate::gateway::gateway_enabled_set,
            crate::gateway::gateway_secret_set,
            crate::gateway::gateway_secret_clear,
            crate::gateway::gateway_status,
            crate::gateway::gateway_channel_test,
            crate::gateway::gateway_history_list,
            crate::gateway::gateway_history_delete,
            crate::gateway::gateway_history_clear,
            crate::gateway::gateway_history_facets,
            crate::gateway::gateway_stats,
            crate::monitor::system_snapshot,
            #[cfg(target_os = "macos")]
            crate::thermal::thermal_control,
            platform::get_login_item,
            set_login_item,
            tools::file_tool,
            tools::cancel_file_tool,
            clipboard::clipboard_list,
            clipboard::clipboard_thumbnail,
            clipboard::clipboard_preview,
            clipboard::clipboard_ocr,
            clipboard::clipboard_pin,
            clipboard::clipboard_remove,
            clipboard::clipboard_copy,
            close_popup,
            set_popup_pinned,
            set_popup_hold,
            open_main,
            take_launch_view,
            quit_app,
            #[cfg(target_os = "macos")]
            platform::paste_permission,
            paste_selection,
            clipboard::copy_private,
            clipboard::export_local,
            crate::diagnostics::export_diagnostics,
            notes_list,
            notes_save,
            notes_delete,
            notes_location,
            notes_open_folder,
            notes_fill,
            crate::shot::shot_source,
            crate::shot::shot_overlay_ready,
            crate::shot::shot_cancel,
            crate::shot::shot_pin,
            crate::shot::shot_pin_image,
            crate::shot::shot_close_pin,
            crate::shot::shot_close_pins,
            crate::shot::shot_edit_state,
            crate::shot::shot_edit_pin,
            crate::shot::shot_edit_done,
            crate::shot::shot_edit_cancel,
            crate::shot::shot_pin_bounds,
            crate::shot::shot_move_pin,
            crate::shot::shot_resize_pin,
            crate::shot::shot_swap_pin,
            crate::shot::shot_pin_top,
            crate::shot::shot_pin_through,
            crate::shot::shot_pin_menu,
            crate::shot::shot_copy,
            crate::shot::shot_save,
            crate::shot::shot_permission,
            crate::shot::screenshot_capture,
            crate::shot::shot_translate_mode,
            crate::shot::shot_ocr,
            crate::shot::shot_translate,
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

    /// 失焦收起必须匹配最新令牌，固定或提交期间不收起，重新显示后旧令牌失效。
    #[test]
    fn blur_hide_respects_pin_hold_and_stale_token() {
        let mut state = PopupState::default();
        let token = state.invalidate_blur();
        assert!(state.should_hide(token));
        assert!(!state.should_hide(token.wrapping_sub(1)));
        state.pinned = true;
        assert!(!state.should_hide(token));
        state.pinned = false;
        state.hold = true;
        assert!(!state.should_hide(token));
        state.hold = false;
        let next = state.invalidate_blur();
        assert!(!state.should_hide(token) && state.should_hide(next));
    }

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
