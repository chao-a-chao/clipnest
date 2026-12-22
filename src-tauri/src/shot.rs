// 截图工具：选区、标注编辑与桌面固定。图片只在本机临时目录流转，不上传网络。
use crate::{history::Content, panel, platform, SystemClipboard};
use base64::{engine::general_purpose::STANDARD, Engine};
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
    webview::NewWindowResponse, AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder,
};

/// 面板进程持有的截图状态：源图、编辑图、固定窗口图片和仍在显示的重叠窗口。
#[derive(Default)]
pub struct Shots {
    source: Mutex<Option<PathBuf>>,
    editor: Mutex<Option<PathBuf>>,
    pins: Mutex<HashMap<String, PathBuf>>,
    overlays: Mutex<HashSet<String>>,
    seq: AtomicU64,
    /// 截图前主界面是否可见，完成或取消后恢复。
    origin_main: AtomicBool,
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
    }
    // 新截图会先销毁旧编辑窗口再写入新文件；只有窗口确实不存在时才清理当前编辑图。
    if label == "editor" && app.get_webview_window("editor").is_none() {
        if let Some(path) = shots.editor.lock().unwrap().take() {
            let _ = fs::remove_file(path);
        }
    }
    // 选区与编辑窗口都关闭后即可恢复主界面；桌面固定窗口可以继续留在屏幕上。
    let editing = shots
        .overlays
        .lock()
        .unwrap()
        .iter()
        .any(|label| label == "capture" || label == "editor");
    if !editing {
        restore_origin(app);
    }
    if !has_overlays(app) {
        panel::finish_if_idle(app);
    }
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
    *app.state::<Shots>().source.lock().unwrap() = Some(path);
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
}

/// 取消截图：关闭选区窗口，由销毁回调恢复主界面或结束面板。
#[tauri::command]
pub fn shot_cancel(app: AppHandle) {
    if let Some(window) = app.get_webview_window("capture") {
        let _ = window.destroy();
    } else {
        abort_capture(&app);
    }
}

/// 关闭指定的截图重叠窗口，只允许选区与编辑窗口。
#[tauri::command]
pub fn shot_close(app: AppHandle, label: String) -> Result<(), String> {
    if label != "capture" && label != "editor" {
        return Err("窗口不可关闭".into());
    }
    if let Some(window) = app.get_webview_window(&label) {
        window.destroy().map_err(|_| "无法关闭窗口")?;
    }
    Ok(())
}

/// 打开标注编辑窗口，并把选区裁剪图写入临时文件。
#[tauri::command]
pub fn shot_open_editor(
    app: AppHandle,
    data_url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let bytes = decode_png(&data_url)?;
    let shots = app.state::<Shots>();
    if let Some(old) = app.get_webview_window("editor") {
        let _ = old.destroy();
    }
    let dir = prepare_dir()?;
    let seq = shots.seq.fetch_add(1, Ordering::Relaxed) + 1;
    let path = dir.join(format!("editor-{seq}.png"));
    write_private(&path, &bytes)?;
    *shots.editor.lock().unwrap() = Some(path);
    let window = WebviewWindowBuilder::new(&app, "editor", WebviewUrl::App("editor.html".into()))
        .title("ClipNest 截图编辑")
        .inner_size(width.max(320.), height.max(220.))
        .position(x, y)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(true)
        .focused(true)
        .on_navigation(panel::internal)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()
        .map_err(|error| format!("无法打开编辑窗口：{error}"))?;
    mark_open(&app, "editor");
    let _ = platform::elevate_overlay(&window);
    let _ = window.show();
    let _ = window.set_focus();
    if let Some(capture) = app.get_webview_window("capture") {
        let _ = capture.destroy();
    }
    Ok(())
}

#[tauri::command]
pub fn shot_editor_image(shots: tauri::State<'_, Shots>) -> Result<String, String> {
    load_url(shots.editor.lock().unwrap().clone())
}

/// 把图片固定到桌面：创建无边框置顶窗口，双击或 Esc 关闭，拖动移动。
#[tauri::command]
pub fn shot_pin(
    app: AppHandle,
    data_url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    from_editor: Option<bool>,
) -> Result<String, String> {
    let bytes = decode_png(&data_url)?;
    let dir = prepare_dir()?;
    let shots = app.state::<Shots>();
    let id = (shots.seq.fetch_add(1, Ordering::Relaxed) + 1).to_string();
    let label = format!("pin-{id}");
    let path = dir.join(format!("{label}.png"));
    write_private(&path, &bytes)?;
    shots.pins.lock().unwrap().insert(id.clone(), path);
    let window = WebviewWindowBuilder::new(
        &app,
        &label,
        WebviewUrl::App("pin.html".into()),
    )
    .title("ClipNest 截图")
    .inner_size(width.max(40.), height.max(40.))
    .position(x, y)
    .decorations(false)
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
    let _ = platform::elevate_overlay(&window);
    let _ = window.show();
    let _ = window.set_focus();
    let source = if from_editor.unwrap_or(false) {
        app.get_webview_window("editor")
    } else {
        app.get_webview_window("capture")
    };
    if let Some(old) = source {
        let _ = old.destroy();
    }
    Ok(id)
}

#[tauri::command]
pub fn shot_pin_image(shots: tauri::State<'_, Shots>, id: String) -> Result<String, String> {
    let path = shots.pins.lock().unwrap().get(&id).cloned();
    load_url(path)
}

/// 关闭桌面固定窗口，由销毁回调删除临时图片并检查面板是否可以退出。
#[tauri::command]
pub fn shot_close_pin(app: AppHandle, id: String) -> Result<(), String> {
    let label = format!("pin-{id}");
    if let Some(window) = app.get_webview_window(&label) {
        window.destroy().map_err(|_| "无法关闭固定窗口")?;
    }
    Ok(())
}

/// 固定窗口按下时交给系统拖动，保持无边框窗口的原生移动手感。
#[tauri::command]
pub fn shot_drag_pin(app: AppHandle, id: String) -> Result<(), String> {
    let label = format!("pin-{id}");
    let window = app
        .get_webview_window(&label)
        .ok_or("固定窗口已关闭")?;
    window.start_dragging().map_err(|_| "无法移动窗口".into())
}

/// 把编辑后的图片写入系统剪贴板，不进入剪贴板历史。
#[tauri::command]
pub fn shot_copy(data_url: String) -> Result<(), String> {
    let bytes = decode_png(&data_url)?;
    platform::Clipboard::write(Content::Image(bytes), false)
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

/// 主界面侧栏按钮触发截图。
#[tauri::command]
pub fn screenshot_capture(app: AppHandle) {
    panel::start_capture(app);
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
}
