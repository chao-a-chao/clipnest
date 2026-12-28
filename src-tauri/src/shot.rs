// 截图工具：选区、标注编辑与桌面固定。图片只在本机临时目录流转，不上传网络。
use crate::{history::Content, panel, platform, SystemClipboard};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    webview::NewWindowResponse, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager,
    WebviewUrl, WebviewWindowBuilder,
};

/// 正在二次编辑的贴图：隐藏原窗口，完成或取消后恢复显示。
struct Edit {
    id: String,
    width: f64,
    height: f64,
}

/// 面板进程持有的截图状态：源图、固定窗口图片和仍在显示的重叠窗口。
#[derive(Default)]
pub struct Shots {
    source: Mutex<Option<PathBuf>>,
    pins: Mutex<HashMap<String, PathBuf>>,
    overlays: Mutex<HashSet<String>>,
    edit: Mutex<Option<Edit>>,
    seq: AtomicU64,
    /// 截图前主界面是否可见，完成或取消后恢复。
    origin_main: AtomicBool,
    /// 本次截图是否以翻译模式打开：工具栏翻译按钮点亮，取消选区后不再自动弹出卡片。
    translate_mode: AtomicBool,
}

fn shot_dir() -> PathBuf {
    std::env::temp_dir().join("clipnest-shot")
}

/// 临时目录仅当前用户可访问，面板启动时清理上次残留。
pub fn init() {
    let dir = shot_dir();
    let _ = fs::remove_dir_all(&dir);
    let _ = prepare_dir();
}

fn prepare_dir() -> Result<PathBuf, String> {
    let dir = shot_dir();
    fs::create_dir_all(&dir).map_err(|_| "无法创建截图临时目录")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// 写入临时图片并限制为仅当前用户可读写。
fn write_private(path: &PathBuf, bytes: &[u8]) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|_| "无法写入截图临时文件")?;
    file.write_all(bytes).map_err(|_| "无法写入截图临时文件")?;
    Ok(())
}

fn data_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", STANDARD.encode(bytes))
}

/// 校验并解码前端传来的 PNG data URL，拒绝其他类型和无效内容。
pub fn decode_png(data_url: &str) -> Result<Vec<u8>, String> {
    let encoded = data_url
        .strip_prefix("data:image/png;base64,")
        .ok_or("截图数据格式无效")?;
    let bytes = STANDARD.decode(encoded).map_err(|_| "截图数据无法解码")?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("截图不是有效的 PNG 图片".into());
    }
    Ok(bytes)
}

/// 标记重叠窗口已打开；在创建窗口前登记，避免旧窗口销毁时误判为空闲。
pub fn mark_open(app: &AppHandle, label: &str) {
    app.state::<Shots>()
        .overlays
        .lock()
        .unwrap()
        .insert(label.to_string());
}

pub fn has_overlays(app: &AppHandle) -> bool {
    !app.state::<Shots>().overlays.lock().unwrap().is_empty()
}

/// 记录截图前主界面是否可见。
pub fn remember_origin(app: &AppHandle, main_visible: bool) {
    app.state::<Shots>()
        .origin_main
        .store(main_visible, Ordering::SeqCst);
}

/// 截图前主界面可见时，在选区/编辑/固定窗口都关闭后恢复显示。
fn restore_origin(app: &AppHandle) {
    if !app.state::<Shots>().origin_main.swap(false, Ordering::SeqCst) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
        let _ = app.emit_to("main", "panel-active", true);
        let _ = app.emit_to("main", "clipboard-changed", ());
        let _ = writeln!(std::io::stdout(), "panel-visible");
        let _ = writeln!(std::io::stdout(), "main-visible");
    }
}

/// 截图失败且尚未创建选区窗口时，恢复主界面并在没有其他窗口时结束面板进程。
pub fn abort_capture(app: &AppHandle) {
    restore_origin(app);
    panel::finish_if_idle(app);
}

/// 截图窗口销毁后的清理：移除登记、删除固定图片，并在最后一个重叠窗口关闭时收尾。
pub fn on_destroyed(app: &AppHandle, label: &str) {
    let shots = app.state::<Shots>();
    shots.overlays.lock().unwrap().remove(label);
    if let Some(id) = label.strip_prefix("pin-") {
        if let Some(path) = shots.pins.lock().unwrap().remove(id) {
            let _ = fs::remove_file(path);
        }
    }
    if label == "capture" && app.get_webview_window("capture").is_none() {
        if let Some(path) = shots.source.lock().unwrap().take() {
            let _ = fs::remove_file(path);
        }
        // 选区窗口被意外关闭时，把正在编辑的贴图重新显示出来，避免贴图消失。
        let edit = shots.edit.lock().unwrap().take();
        if let Some(edit) = edit {
            show_pin(app, &edit.id);
        }
    }
    // 选区、编辑与桌面贴图全部关闭后才恢复主界面，避免刚贴图就被主界面盖住。
    if !has_overlays(app) {
        restore_origin(app);
        panel::finish_if_idle(app);
    }
}

/// 把贴图窗口重新提到最前并交给用户操作。
fn show_pin(app: &AppHandle, id: &str) -> Option<tauri::WebviewWindow> {
    let window = app.get_webview_window(&format!("pin-{id}"))?;
    let _ = platform::elevate_pin(&window);
    let _ = window.show();
    let _ = window.set_focus();
    platform::activate_app();
    Some(window)
}

/// 使用系统原生对话框报告无法截图的原因，避免为提示再启动一个网页。
pub fn alert(title: &str, error: &str) {
    rfd::MessageDialog::new()
        .set_title(title)
        .set_description(error)
        .show();
}

/// 创建覆盖主显示器的无边框选区窗口，等待页面加载截图后再显示。
pub fn open_capture(app: &AppHandle, png: Vec<u8>) -> Result<(), String> {
    let dir = prepare_dir()?;
    let path = dir.join("source.png");
    write_private(&path, &png)?;
    let shots = app.state::<Shots>();
    *shots.source.lock().unwrap() = Some(path);
    *shots.edit.lock().unwrap() = None;
    capture_window(app)
}

/// 创建覆盖主显示器的选区/编辑窗口；显示时机由页面加载完截图后决定，避免白屏。
fn capture_window(app: &AppHandle) -> Result<(), String> {
    let monitor = app
        .primary_monitor()
        .map_err(|_| "无法读取屏幕信息")?
        .ok_or("未找到可用显示器")?;
    let scale = monitor.scale_factor();
    let window = WebviewWindowBuilder::new(app, "capture", WebviewUrl::App("capture.html".into()))
        .title("ClipNest 截图")
        .inner_size(
            monitor.size().width as f64 / scale,
            monitor.size().height as f64 / scale,
        )
        .position(
            monitor.position().x as f64 / scale,
            monitor.position().y as f64 / scale,
        )
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(false)
        .focused(true)
        .on_navigation(panel::internal)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()
        .map_err(|error| format!("无法打开截图选区：{error}"))?;
    mark_open(app, "capture");
    let _ = platform::elevate_overlay(&window);
    Ok(())
}

/// 从本机临时文件读取 PNG 并转为 data URL，供截图页面直接显示。
fn load_url(path: Option<PathBuf>) -> Result<String, String> {
    let path = path.ok_or("截图内容已失效，请重新截图")?;
    let bytes = fs::read(&path).map_err(|_| "无法读取截图内容")?;
    Ok(data_url(&bytes))
}

#[tauri::command]
pub fn shot_source(shots: tauri::State<'_, Shots>) -> Result<String, String> {
    load_url(shots.source.lock().unwrap().clone())
}

/// 截图页面加载完成后显示并聚焦选区窗口，macOS 上再抬高一层覆盖菜单栏。
#[tauri::command]
pub fn shot_overlay_ready(window: tauri::WebviewWindow) {
    if window.label() != "capture" {
        return;
    }
    let _ = platform::elevate_overlay(&window);
    let _ = window.show();
    let _ = window.set_focus();
    platform::activate_app();
}

/// 取消截图：关闭选区窗口，由销毁回调恢复主界面或结束面板；编辑贴图时等价于放弃编辑并恢复贴图。
#[tauri::command]
pub fn shot_cancel(app: AppHandle) {
    // 先释放锁再处理，避免销毁窗口时回调 on_destroyed 再次加锁造成死锁。
    let editing = app.state::<Shots>().edit.lock().unwrap().is_some();
    if editing {
        shot_edit_cancel(app);
        return;
    }
    if let Some(window) = app.get_webview_window("capture") {
        let _ = window.destroy();
    } else {
        abort_capture(&app);
    }
}

/// 贴图窗口为投影预留的透明边距（逻辑像素），与 desktop/pin.js 的 PAD 保持一致。
const PIN_PAD: f64 = 14.0;

/// 把图片贴到桌面（Snipaste 式贴图）：创建带透明边距的无边框置顶窗口，页面负责阴影、悬停工具条与各种变换。
#[tauri::command]
pub fn shot_pin(
    app: AppHandle,
    data_url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<String, String> {
    let bytes = decode_png(&data_url)?;
    let dir = prepare_dir()?;
    let shots = app.state::<Shots>();
    let id = (shots.seq.fetch_add(1, Ordering::Relaxed) + 1).to_string();
    let label = format!("pin-{id}");
    let path = dir.join(format!("{label}.png"));
    write_private(&path, &bytes)?;
    shots.pins.lock().unwrap().insert(id.clone(), path);
    let image_w = width.max(40.0);
    let image_h = height.max(40.0);
    let window = WebviewWindowBuilder::new(
        &app,
        &label,
        WebviewUrl::App("pin.html".into()),
    )
    .title("ClipNest 截图")
    .inner_size(image_w + PIN_PAD * 2.0, image_h + PIN_PAD * 2.0)
    .position(x - PIN_PAD, y - PIN_PAD)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .focused(true)
    .initialization_script(&format!(
        "window.__SHOT_ID = {};",
        serde_json::to_string(&id).unwrap_or_else(|_| "\"\"".into())
    ))
    .on_navigation(panel::internal)
    .on_new_window(|_, _| NewWindowResponse::Deny)
    .build()
    .map_err(|error| {
        if let Some(path) = shots.pins.lock().unwrap().remove(&id) {
            let _ = fs::remove_file(path);
        }
        format!("无法固定截图：{error}")
    })?;
    mark_open(&app, &label);
    let _ = platform::elevate_pin(&window);
    let _ = window.show();
    let _ = window.set_focus();
    platform::activate_app();
    // 贴图后关闭贴图不再弹回主界面：截图前的窗口状态不恢复。
    shots.origin_main.store(false, Ordering::SeqCst);
    // 贴图同时写入系统剪贴板并记入历史，方便直接粘贴到其他应用。
    if let Err(error) =
        platform::Clipboard::write(Content::Image(bytes), crate::WriteMode::Record)
    {
        eprintln!("贴图写入剪贴板失败：{error}");
    }
    if let Some(capture) = app.get_webview_window("capture") {
        let _ = capture.destroy();
    }
    Ok(id)
}

#[tauri::command]
pub fn shot_pin_image(shots: tauri::State<'_, Shots>, id: String) -> Result<String, String> {
    let path = shots.pins.lock().unwrap().get(&id).cloned();
    load_url(path)
}

/// 选区窗口当前是否处于贴图编辑模式，以及贴图在屏幕上的逻辑尺寸（用于排版编辑视图）。
#[derive(Serialize)]
pub struct EditState {
    editing: bool,
    width: f64,
    height: f64,
}

#[tauri::command]
pub fn shot_edit_state(shots: tauri::State<'_, Shots>) -> EditState {
    match shots.edit.lock().unwrap().as_ref() {
        Some(edit) => EditState {
            editing: true,
            width: edit.width,
            height: edit.height,
        },
        None => EditState {
            editing: false,
            width: 0.0,
            height: 0.0,
        },
    }
}

/// 二次编辑贴图（Snipaste 的贴图编辑）：隐藏贴图窗口，用同一张图打开选区标注界面，完成后写回并重新贴出。
#[tauri::command]
pub fn shot_edit_pin(app: AppHandle, id: String) -> Result<(), String> {
    if app.get_webview_window("capture").is_some() {
        return Err("请先完成当前截图".into());
    }
    let window = pin_window(&app, &id)?;
    let scale = window.scale_factor().map_err(|_| "无法读取窗口缩放")?;
    let size = window
        .inner_size()
        .map_err(|_| "无法读取窗口尺寸")?
        .to_logical::<f64>(scale);
    let shots = app.state::<Shots>();
    let path = shots
        .pins
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or("截图内容已失效")?;
    let bytes = fs::read(&path).map_err(|_| "无法读取截图内容")?;
    let dir = prepare_dir()?;
    // 编辑时使用独立副本作为选区源图，避免选区关闭清理时误删贴图本体。
    let source = dir.join("source.png");
    write_private(&source, &bytes)?;
    *shots.source.lock().unwrap() = Some(source);
    *shots.edit.lock().unwrap() = Some(Edit {
        id: id.clone(),
        width: (size.width - PIN_PAD * 2.0).max(40.0),
        height: (size.height - PIN_PAD * 2.0).max(40.0),
    });
    let _ = window.hide();
    if let Err(error) = capture_window(&app) {
        *shots.edit.lock().unwrap() = None;
        show_pin(&app, &id);
        return Err(error);
    }
    Ok(())
}

/// 完成贴图编辑：把带标注的新图片写回贴图并重新显示，随后关闭编辑窗口。
#[tauri::command]
pub fn shot_edit_done(app: AppHandle, data_url: String) -> Result<(), String> {
    let bytes = decode_png(&data_url)?;
    let shots = app.state::<Shots>();
    let edit = shots.edit.lock().unwrap().take();
    let Some(edit) = edit else {
        return Err("当前不在编辑贴图".into());
    };
    let path = shots.pins.lock().unwrap().get(&edit.id).cloned();
    let Some(path) = path else {
        // 贴图已在编辑期间被关闭：直接关闭编辑窗口即可。
        if let Some(capture) = app.get_webview_window("capture") {
            let _ = capture.destroy();
        }
        return Ok(());
    };
    if let Err(error) = write_private(&path, &bytes) {
        *shots.edit.lock().unwrap() = Some(edit);
        return Err(error);
    }
    if show_pin(&app, &edit.id).is_some() {
        let _ = app.emit_to(format!("pin-{}", edit.id), "pin-reload", ());
    }
    if let Some(capture) = app.get_webview_window("capture") {
        let _ = capture.destroy();
    }
    Ok(())
}

/// 放弃贴图编辑：不改动贴图，恢复显示原窗口并关闭编辑窗口。
#[tauri::command]
pub fn shot_edit_cancel(app: AppHandle) {
    let edit = app.state::<Shots>().edit.lock().unwrap().take();
    if let Some(edit) = edit {
        show_pin(&app, &edit.id);
    }
    if let Some(capture) = app.get_webview_window("capture") {
        let _ = capture.destroy();
    }
}

/// 关闭桌面固定窗口，由销毁回调删除临时图片并检查面板是否可以退出。
/// 销毁失败时恢复显示并报错，页面收到错误后可再次尝试关闭，不会卡在“正在关闭”状态。
#[tauri::command]
pub fn shot_close_pin(app: AppHandle, id: String) -> Result<(), String> {
    let label = format!("pin-{id}");
    let editing = app
        .state::<Shots>()
        .edit
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|edit| edit.id == id);
    if editing {
        // 正在编辑的贴图：先退出编辑模式，避免选区窗口留在空编辑状态。
        shot_edit_cancel(app.clone());
    }
    match app.get_webview_window(&label) {
        Some(window) => {
            if window.destroy().is_err() {
                let _ = window.set_ignore_cursor_events(false);
                let _ = window.show();
                return Err("无法关闭固定窗口，请再试一次".into());
            }
        }
        // 窗口已经不在了（例如重复点击）：补齐登记与临时文件清理。
        None => on_destroyed(&app, &label),
    }
    Ok(())
}

/// 关闭所有桌面贴图，供托盘菜单兜底（贴图开启鼠标穿透或页面无响应时仍可清理屏幕）。
#[tauri::command]
pub fn shot_close_pins(app: AppHandle) -> Result<(), String> {
    close_pins(&app);
    Ok(())
}

pub fn close_pins(app: &AppHandle) {
    let labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| label.starts_with("pin-"))
        .cloned()
        .collect();
    let shots = app.state::<Shots>();
    let editing = shots.edit.lock().unwrap().take().is_some();
    if editing {
        if let Some(capture) = app.get_webview_window("capture") {
            let _ = capture.destroy();
        }
    }
    for label in &labels {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.destroy();
        }
    }
    for label in labels {
        if app.get_webview_window(&label).is_none() {
            on_destroyed(app, &label);
        }
    }
}

/// 固定窗口的逻辑坐标与尺寸，供前端拖动时计算新位置。
#[derive(Serialize)]
pub struct PinBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn pin_window(app: &AppHandle, id: &str) -> Result<tauri::WebviewWindow, String> {
    let label = format!("pin-{id}");
    app.get_webview_window(&label).ok_or_else(|| "固定窗口已关闭".into())
}

/// 读取固定窗口当前的位置与尺寸（逻辑像素）。
#[tauri::command]
pub fn shot_pin_bounds(app: AppHandle, id: String) -> Result<PinBounds, String> {
    let window = pin_window(&app, &id)?;
    let scale = window.scale_factor().map_err(|_| "无法读取窗口缩放")?;
    let size = window
        .inner_size()
        .map_err(|_| "无法读取窗口尺寸")?
        .to_logical::<f64>(scale);
    let pos = window
        .outer_position()
        .map_err(|_| "无法读取窗口位置")?
        .to_logical::<f64>(scale);
    Ok(PinBounds {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}

/// 按前端计算好的屏幕坐标移动固定窗口，保证鼠标拖动跟手且不丢失事件。
#[tauri::command]
pub fn shot_move_pin(app: AppHandle, id: String, x: f64, y: f64) -> Result<(), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("窗口位置无效".into());
    }
    let window = pin_window(&app, &id)?;
    window
        .set_position(LogicalPosition::new(x, y))
        .map_err(|_| "无法移动固定窗口".into())
}

/// 固定窗口缩放下限与上限（逻辑像素），保持图片宽高比。
const PIN_MIN_SIDE: f64 = 40.0;
const PIN_MAX_SIDE: f64 = 4096.0;

/// 计算缩放后的固定窗口位置与尺寸：保持宽高比、限制在最小/最大边长内，并让锚点下的画面保持不动。
pub fn resize_pin_box(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    factor: f64,
    anchor_x: f64,
    anchor_y: f64,
) -> (f64, f64, f64, f64) {
    let width = width.max(1.0);
    let height = height.max(1.0);
    if !factor.is_finite() || factor <= 0.0 {
        return (x, y, width, height);
    }
    // 同时约束宽高：先求允许的缩放范围，再把本次比例夹在其中。
    let min_factor = (PIN_MIN_SIDE / width).max(PIN_MIN_SIDE / height);
    let max_factor = (PIN_MAX_SIDE / width).min(PIN_MAX_SIDE / height);
    if min_factor > max_factor {
        return (x, y, width, height);
    }
    let factor = factor.clamp(min_factor, max_factor);
    if (factor - 1.0).abs() < 1e-4 {
        return (x, y, width, height);
    }
    let new_width = width * factor;
    let new_height = height * factor;
    let ax = if anchor_x.is_finite() { anchor_x.clamp(0.0, 1.0) } else { 0.5 };
    let ay = if anchor_y.is_finite() { anchor_y.clamp(0.0, 1.0) } else { 0.5 };
    let new_x = x + (width - new_width) * ax;
    let new_y = y + (height - new_height) * ay;
    (new_x, new_y, new_width, new_height)
}

/// 按比例缩放固定窗口，并以指针在窗口内的相对位置为锚点，让指针下的画面保持不动。
#[tauri::command]
pub fn shot_resize_pin(
    app: AppHandle,
    id: String,
    factor: f64,
    anchor_x: f64,
    anchor_y: f64,
) -> Result<(), String> {
    if !factor.is_finite() || factor <= 0.0 {
        return Err("缩放比例无效".into());
    }
    let window = pin_window(&app, &id)?;
    let scale = window.scale_factor().map_err(|_| "无法读取窗口缩放")?;
    let size = window
        .inner_size()
        .map_err(|_| "无法读取窗口尺寸")?
        .to_logical::<f64>(scale);
    let pos = window
        .outer_position()
        .map_err(|_| "无法读取窗口位置")?
        .to_logical::<f64>(scale);
    let (x, y, new_width, new_height) = resize_pin_box(
        pos.x, pos.y, size.width, size.height, factor, anchor_x, anchor_y,
    );
    if (new_width - size.width.max(1.0)).abs() < 0.01 && (new_height - size.height.max(1.0)).abs() < 0.01 {
        return Ok(());
    }
    window
        .set_size(LogicalSize::new(new_width, new_height))
        .map_err(|_| "无法调整固定窗口大小")?;
    window
        .set_position(LogicalPosition::new(x, y))
        .map_err(|_| "无法移动固定窗口")?;
    Ok(())
}

/// 旋转 90°：交换窗口宽高并保持中心点不变，页面负责旋转图片本身。
#[tauri::command]
pub fn shot_swap_pin(app: AppHandle, id: String) -> Result<(), String> {
    let window = pin_window(&app, &id)?;
    let scale = window.scale_factor().map_err(|_| "无法读取窗口缩放")?;
    let size = window
        .inner_size()
        .map_err(|_| "无法读取窗口尺寸")?
        .to_logical::<f64>(scale);
    let pos = window
        .outer_position()
        .map_err(|_| "无法读取窗口位置")?
        .to_logical::<f64>(scale);
    let width = size.width.max(1.0);
    let height = size.height.max(1.0);
    let x = pos.x + (width - height) / 2.0;
    let y = pos.y + (height - width) / 2.0;
    window
        .set_size(LogicalSize::new(height, width))
        .map_err(|_| "无法旋转固定窗口")?;
    window
        .set_position(LogicalPosition::new(x, y))
        .map_err(|_| "无法移动固定窗口")?;
    Ok(())
}

/// 切换固定窗口是否始终置顶；重新置顶时恢复高于普通窗口的层级。
#[tauri::command]
pub fn shot_pin_top(app: AppHandle, id: String, top: bool) -> Result<(), String> {
    let window = pin_window(&app, &id)?;
    window
        .set_always_on_top(top)
        .map_err(|_| "无法切换置顶状态")?;
    if top {
        let _ = platform::elevate_pin(&window);
    }
    Ok(())
}

/// 切换鼠标穿透：开启后鼠标事件直接落到下层窗口，可在托盘菜单恢复。
#[tauri::command]
pub fn shot_pin_through(app: AppHandle, id: String, through: bool) -> Result<(), String> {
    let window = pin_window(&app, &id)?;
    window
        .set_ignore_cursor_events(through)
        .map_err(|_| "无法切换鼠标穿透")?;
    Ok(())
}

/// 恢复所有固定窗口的鼠标操作（关闭鼠标穿透），由托盘菜单调用。
pub fn restore_pins(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label.starts_with("pin-") {
            let _ = window.set_ignore_cursor_events(false);
            let _ = app.emit_to(label.as_str(), "pin-restore", ());
        }
    }
}

/// 弹出固定窗口的原生右键菜单；菜单勾选状态反映当前不透明度与置顶设置。
#[tauri::command]
pub fn shot_pin_menu(app: AppHandle, id: String, opacity: u32, top: bool) -> Result<(), String> {
    let window = pin_window(&app, &id)?;
    let prefix = format!("pinmenu:{id}:");
    let fail = |_| "无法创建菜单".to_string();
    let copy = MenuItem::with_id(&app, format!("{prefix}copy"), "复制图片", true, None::<&str>).map_err(fail)?;
    let save = MenuItem::with_id(&app, format!("{prefix}save"), "另存为 PNG…", true, None::<&str>).map_err(fail)?;
    let edit = MenuItem::with_id(&app, format!("{prefix}edit"), "编辑贴图", true, None::<&str>).map_err(fail)?;
    let rotate = MenuItem::with_id(&app, format!("{prefix}rotate"), "旋转 90°", true, None::<&str>).map_err(fail)?;
    let flip_h = MenuItem::with_id(&app, format!("{prefix}fliph"), "水平翻转", true, None::<&str>).map_err(fail)?;
    let flip_v = MenuItem::with_id(&app, format!("{prefix}flipv"), "垂直翻转", true, None::<&str>).map_err(fail)?;
    let through = MenuItem::with_id(&app, format!("{prefix}through"), "鼠标穿透", true, None::<&str>).map_err(fail)?;
    let reset = MenuItem::with_id(&app, format!("{prefix}reset"), "重置缩放", true, None::<&str>).map_err(fail)?;
    let collapse = MenuItem::with_id(&app, format!("{prefix}collapse"), "收起工具条", true, None::<&str>).map_err(fail)?;
    let close = MenuItem::with_id(&app, format!("{prefix}close"), "关闭", true, None::<&str>).map_err(fail)?;
    let mut levels = Vec::new();
    for value in [100u32, 75, 50, 25, 10] {
        levels.push(
            CheckMenuItem::with_id(
                &app,
                format!("{prefix}opacity:{value}"),
                format!("{value}%"),
                true,
                opacity == value,
                None::<&str>,
            )
            .map_err(fail)?,
        );
    }
    let level_refs: Vec<&dyn IsMenuItem<tauri::Wry>> = levels
        .iter()
        .map(|item| item as &dyn IsMenuItem<tauri::Wry>)
        .collect();
    let opacity_menu = Submenu::with_items(&app, "不透明度", true, &level_refs).map_err(fail)?;
    let top_item = CheckMenuItem::with_id(&app, format!("{prefix}top"), "始终置顶", true, top, None::<&str>).map_err(fail)?;
    let sep1 = PredefinedMenuItem::separator(&app).map_err(fail)?;
    let sep2 = PredefinedMenuItem::separator(&app).map_err(fail)?;
    let sep3 = PredefinedMenuItem::separator(&app).map_err(fail)?;
    let items: [&dyn IsMenuItem<tauri::Wry>; 15] = [
        &copy,
        &save,
        &edit,
        &sep1,
        &rotate,
        &flip_h,
        &flip_v,
        &opacity_menu,
        &sep2,
        &top_item,
        &through,
        &reset,
        &sep3,
        &collapse,
        &close,
    ];
    let menu = Menu::with_items(&app, &items).map_err(fail)?;
    window.popup_menu(&menu).map_err(|_| "无法显示菜单".into())
}

/// 把截图写入系统剪贴板，并让常驻端采集为剪贴板历史条目，方便在列表中再次复制。
#[tauri::command]
pub fn shot_copy(data_url: String) -> Result<(), String> {
    let bytes = decode_png(&data_url)?;
    platform::Clipboard::write(Content::Image(bytes), crate::WriteMode::Record)
}

/// 仅保留文件名本身，确保保存对话框的默认名安全且以 .png 结尾。
pub fn safe_name(name: Option<&str>) -> String {
    let cleaned: String = name
        .unwrap_or_default()
        .chars()
        .filter(|ch| !matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') && !ch.is_control())
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "ClipNest-截图.png".into()
    } else if trimmed.to_ascii_lowercase().ends_with(".png") {
        trimmed.to_string()
    } else {
        format!("{trimmed}.png")
    }
}

/// 由用户选择保存位置，把 PNG 写入本机；取消选择时不写入。
#[tauri::command]
pub async fn shot_save(
    app: AppHandle,
    data_url: String,
    name: Option<String>,
) -> Result<Option<String>, String> {
    let bytes = decode_png(&data_url)?;
    let _job = panel::begin_job(app)?;
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("保存截图")
        .set_file_name(&safe_name(name.as_deref()))
        .add_filter("PNG 图片", &["png"])
        .save_file()
        .await
    else {
        return Ok(None);
    };
    file.write(&bytes).await.map_err(|_| "无法保存截图文件")?;
    Ok(Some(file.path().display().to_string()))
}

/// 查询或请求录屏权限，仅 macOS 需要。
#[tauri::command]
pub fn shot_permission(request: bool) -> bool {
    platform::screen_permission(request)
}

/// 主界面侧栏按钮触发截图；传入 translate 可直接以翻译模式打开。
#[tauri::command]
pub fn screenshot_capture(app: AppHandle, translate: Option<bool>) {
    panel::start_capture(app, translate.unwrap_or(false));
}

/// 面板在抓屏前写入本次是否为翻译模式，截图页面就绪后读取。
pub fn set_translate_mode(app: &AppHandle, translate: bool) {
    app.state::<Shots>()
        .translate_mode
        .store(translate, Ordering::SeqCst);
}

#[tauri::command]
pub fn shot_translate_mode(shots: tauri::State<'_, Shots>) -> bool {
    shots.translate_mode.load(Ordering::SeqCst)
}

/// 对截取出的 PNG 在本机做离线文字识别，不上传图片。
#[tauri::command]
pub async fn shot_ocr(data_url: String) -> Result<String, String> {
    let bytes = decode_png(&data_url)?;
    tauri::async_runtime::spawn_blocking(move || crate::platform_ocr::recognize(&bytes))
        .await
        .map_err(|_| "文字识别任务异常中止".to_string())?
}

/// 翻译截图选区中识别出的文字片段，在线请求只发送文字。
#[tauri::command]
pub async fn shot_translate(
    segments: Vec<String>,
    source: Option<String>,
    target: Option<String>,
) -> Result<crate::translate::TranslateOutput, String> {
    crate::translate::translate_text(segments, source, target).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = include_bytes!("../../assets/icon-256.png");

    #[test]
    fn decodes_only_png_data_urls() {
        let url = data_url(PNG);
        assert_eq!(decode_png(&url).unwrap(), PNG);
        assert!(decode_png("data:image/jpeg;base64,AAAA").is_err());
        assert!(decode_png("data:image/png;base64,not-base64!").is_err());
        assert!(decode_png(&data_url(b"plain text")).is_err());
        assert!(decode_png("").is_err());
    }

    #[test]
    fn save_name_keeps_single_png_file_name() {
        assert_eq!(safe_name(None), "ClipNest-截图.png");
        assert_eq!(safe_name(Some("截图-2026.png")), "截图-2026.png");
        assert_eq!(safe_name(Some("a/b\\c")), "abc.png");
        assert_eq!(safe_name(Some("  ...  ")), "ClipNest-截图.png");
        assert_eq!(safe_name(Some("shot.PNG")), "shot.PNG");
    }

    #[test]
    fn pin_resize_keeps_ratio_and_anchor() {
        // 中心锚点放大 1.25 倍：位置向左上各偏移四分之一增量，宽高比不变。
        let (x, y, w, h) = resize_pin_box(100.0, 120.0, 300.0, 200.0, 1.25, 0.5, 0.5);
        assert!((w - 375.0).abs() < 1e-6 && (h - 250.0).abs() < 1e-6);
        assert!((x - 62.5).abs() < 1e-6 && (y - 95.0).abs() < 1e-6);
        // 以指针为锚点（左上角）：窗口位置不动。
        let (x, y, w, h) = resize_pin_box(100.0, 120.0, 300.0, 200.0, 0.5, 0.0, 0.0);
        assert!((x - 100.0).abs() < 1e-6 && (y - 120.0).abs() < 1e-6);
        assert!((w - 150.0).abs() < 1e-6 && (h - 100.0).abs() < 1e-6);
        // 缩放下限：边长不会小于 40。
        let (_, _, w, h) = resize_pin_box(0.0, 0.0, 300.0, 200.0, 0.01, 0.5, 0.5);
        assert!((w - 60.0).abs() < 1e-6 && (h - 40.0).abs() < 1e-6);
        // 放大上限：最长边不超过 4096。
        let (_, _, w, h) = resize_pin_box(0.0, 0.0, 300.0, 200.0, 100.0, 0.5, 0.5);
        assert!((w - 4096.0).abs() < 1e-6 && (h - 4096.0 * 200.0 / 300.0).abs() < 1e-6);
        // 非法比例保持原样。
        assert_eq!(resize_pin_box(1.0, 2.0, 30.0, 20.0, 0.0, 0.5, 0.5), (1.0, 2.0, 30.0, 20.0));
        assert_eq!(resize_pin_box(1.0, 2.0, 30.0, 20.0, f64::NAN, 0.5, 0.5), (1.0, 2.0, 30.0, 20.0));
    }
}
