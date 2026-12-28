// 只在常驻端持有系统注册对象，面板退出不会释放快捷键。
use crate::resident::Host;
use global_hotkey::{hotkey::HotKey, GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use serde::{Deserialize, Serialize};
use std::{cell::RefCell, path::PathBuf, sync::Mutex};

// macOS 的 Option 对应 Alt，使用物理 V 键避免受输入法影响。
#[cfg(target_os = "macos")]
const DEFAULT: &str = "Alt+KeyV";
#[cfg(windows)]
const DEFAULT: &str = "Control+Alt+Space";
/// 截图快捷键默认组合；被占用时依次尝试备选，用户也可在设置中自行录入。
#[cfg(target_os = "macos")]
const SHOT: &str = "Meta+Shift+KeyA";
#[cfg(windows)]
const SHOT: &str = "Control+Alt+KeyA";
#[cfg(target_os = "macos")]
const SHOT_FALLBACKS: &[&str] = &["Control+Shift+KeyA", "Meta+Shift+KeyS", "Alt+Shift+KeyX"];
#[cfg(windows)]
const SHOT_FALLBACKS: &[&str] = &["Control+Shift+KeyA", "Alt+Shift+KeyA", "Control+Shift+KeyS"];
/// 截图翻译快捷键：macOS 使用 Option+Shift+A，Windows 使用 Ctrl+Alt+T。
#[cfg(target_os = "macos")]
const TRANSLATE: &str = "Alt+Shift+KeyA";
#[cfg(windows)]
const TRANSLATE: &str = "Control+Alt+KeyT";
#[cfg(target_os = "macos")]
const TRANSLATE_FALLBACKS: &[&str] = &["Alt+Shift+KeyT", "Control+Shift+KeyX", "Meta+Shift+KeyD"];
#[cfg(windows)]
const TRANSLATE_FALLBACKS: &[&str] = &["Control+Shift+KeyT", "Alt+Shift+KeyT", "Control+Shift+KeyD"];
const BUSY: &str = "快捷键已被其他应用占用，请换一组";
const SHOT_BUSY: &str = "截图快捷键已被其他应用占用，请换一组";
const TRANSLATE_BUSY: &str = "截图翻译快捷键已被其他应用占用，请换一组";
const SAME: &str = "与另一个快捷键重复，请换一组";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    binding: String,
    error: Option<String>,
    shot: String,
    shot_error: Option<String>,
    translate: String,
    translate_error: Option<String>,
}

struct Registration {
    manager: GlobalHotKeyManager,
    current: Option<HotKey>,
    binding: String,
    error: Option<String>,
    shot: Option<HotKey>,
    shot_binding: String,
    shot_error: Option<String>,
    translate: Option<HotKey>,
    translate_binding: String,
    translate_error: Option<String>,
}

thread_local! {
    static REGISTRATION: RefCell<Option<Registration>> = const { RefCell::new(None) };
}

/// 解析面板录入的物理键。禁止单键和纯修饰键，以免全局拦截普通输入。
fn parse(binding: &str) -> Result<HotKey, String> {
    let invalid = "请使用修饰键加字母、数字、空格或 F1 至 F12";
    let (mods, key) = binding.rsplit_once('+').ok_or(invalid)?;
    let letter = key
        .strip_prefix("Key")
        .is_some_and(|v| v.len() == 1 && v.as_bytes()[0].is_ascii_uppercase());
    let digit = key
        .strip_prefix("Digit")
        .is_some_and(|v| v.len() == 1 && v.as_bytes()[0].is_ascii_digit());
    let function = key
        .strip_prefix('F')
        .and_then(|v| v.parse::<u8>().ok())
        .is_some_and(|v| (1..=12).contains(&v));
    if binding.len() > 40
        || !mods
            .split('+')
            .all(|v| matches!(v, "Control" | "Shift" | "Alt" | "Meta"))
        || !(letter || digit || function || key == "Space")
    {
        return Err(invalid.into());
    }
    binding.parse().map_err(|_| invalid.into())
}

/// 获取应用专用的设置文件，不读取或改写旧的网页存储及历史库。
fn path_for(name: &str) -> std::io::Result<PathBuf> {
    dirs::data_dir()
        .map(|p| p.join(env!("CLIPNEST_IDENTIFIER")).join(name))
        .ok_or_else(|| std::io::Error::other("无法定位设置目录"))
}

fn path() -> std::io::Result<PathBuf> {
    path_for("shortcut.json")
}

/// 截图快捷键单独存放，保持旧版剪贴板快捷键文件格式不变。
fn shot_path() -> std::io::Result<PathBuf> {
    path_for("shortcut-shot.json")
}

/// 截图翻译快捷键同样使用独立文件，不改写另外两组设置。
fn translate_path() -> std::io::Result<PathBuf> {
    path_for("shortcut-translate.json")
}

/// 在目标目录原子替换已验证的快捷键，避免中途退出破坏旧值。
fn persist_to(file: &PathBuf, binding: &str) -> std::io::Result<()> {
    let parent = file.parent().unwrap();
    std::fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut tmp, binding)?;
    tmp.persist(file)?;
    Ok(())
}

fn stored(name: &str) -> Option<String> {
    let file = path_for(name).ok()?;
    std::fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<String>(&bytes).ok())
        .filter(|value| parse(value).is_ok())
}

impl Registration {
    fn status(&self) -> Status {
        Status {
            binding: self.binding.clone(),
            error: self.error.clone(),
            shot: self.shot_binding.clone(),
            shot_error: self.shot_error.clone(),
            translate: self.translate_binding.clone(),
            translate_error: self.translate_error.clone(),
        }
    }

    /// 先向系统申请新组合，失败时旧组合继续生效。只有主动设置才写盘。
    fn apply(&mut self, binding: String, save: bool) -> Result<(), String> {
        let key = parse(&binding)?;
        if self.current == Some(key) {
            return Ok(());
        }
        if self.shot == Some(key) || self.translate == Some(key) {
            return Err(SAME.into());
        }
        self.manager.register(key).map_err(|_| BUSY.to_string())?;
        if save && path().and_then(|file| persist_to(&file, &binding)).is_err() {
            let _ = self.manager.unregister(key);
            return Err("快捷键保存失败，请检查设置目录权限".into());
        }
        if let Some(old) = self.current.replace(key) {
            let _ = self.manager.unregister(old);
        }
        self.binding = binding;
        Ok(())
    }

    /// 截图快捷键与剪贴板快捷键互不覆盖：注册失败或与另一组合重复时保留旧值。
    fn apply_shot(&mut self, binding: String, save: bool) -> Result<(), String> {
        let key = parse(&binding)?;
        if self.shot == Some(key) {
            return Ok(());
        }
        if self.current == Some(key) || self.translate == Some(key) {
            return Err(SAME.into());
        }
        self.manager
            .register(key)
            .map_err(|_| SHOT_BUSY.to_string())?;
        if save && shot_path().and_then(|file| persist_to(&file, &binding)).is_err() {
            let _ = self.manager.unregister(key);
            return Err("快捷键保存失败，请检查设置目录权限".into());
        }
        if let Some(old) = self.shot.replace(key) {
            let _ = self.manager.unregister(old);
        }
        self.shot_binding = binding;
        Ok(())
    }

    /// 截图翻译快捷键与另外两组互不覆盖，失败时保留旧值。
    fn apply_translate(&mut self, binding: String, save: bool) -> Result<(), String> {
        let key = parse(&binding)?;
        if self.translate == Some(key) {
            return Ok(());
        }
        if self.current == Some(key) || self.shot == Some(key) {
            return Err(SAME.into());
        }
        self.manager
            .register(key)
            .map_err(|_| TRANSLATE_BUSY.to_string())?;
        if save && translate_path().and_then(|file| persist_to(&file, &binding)).is_err() {
            let _ = self.manager.unregister(key);
            return Err("快捷键保存失败，请检查设置目录权限".into());
        }
        if let Some(old) = self.translate.replace(key) {
            let _ = self.manager.unregister(old);
        }
        self.translate_binding = binding;
        Ok(())
    }
}

fn empty_status() -> Status {
    Status {
        binding: String::new(),
        error: Some("无法初始化全局快捷键".into()),
        shot: String::new(),
        shot_error: None,
        translate: String::new(),
        translate_error: None,
    }
}

/// 主线程接收面板变更或应用启动时的注册请求，并回传当前可用值和失败原因。
pub fn change(host: &Host, binding: String, save: bool) {
    REGISTRATION.with(|slot| {
        let mut guard = slot.borrow_mut();
        let status = match guard.as_mut() {
            Some(reg) => {
                reg.error = reg.apply(binding, save).err();
                reg.status()
            }
            None => empty_status(),
        };
        host.shortcut(status);
    });
}

/// 修改截图快捷键：注册成功后写入独立设置文件，失败时旧组合继续生效。
pub fn change_shot(host: &Host, binding: String, save: bool) {
    REGISTRATION.with(|slot| {
        let mut guard = slot.borrow_mut();
        let status = match guard.as_mut() {
            Some(reg) => {
                reg.shot_error = reg.apply_shot(binding, save).err();
                reg.status()
            }
            None => empty_status(),
        };
        host.shortcut(status);
    });
}

/// 修改截图翻译快捷键：注册成功后写入独立设置文件，失败时旧组合继续生效。
pub fn change_translate(host: &Host, binding: String, save: bool) {
    REGISTRATION.with(|slot| {
        let mut guard = slot.borrow_mut();
        let status = match guard.as_mut() {
            Some(reg) => {
                reg.translate_error = reg.apply_translate(binding, save).err();
                reg.status()
            }
            None => empty_status(),
        };
        host.shortcut(status);
    });
}

/// 启动时恢复上次组合，仅处理已注册热键的按下通知，不读取其他按键。
pub fn init(host: Host) {
    let binding = stored("shortcut.json").unwrap_or_else(|| DEFAULT.into());
    let saved_shot = stored("shortcut-shot.json");
    let saved_translate = stored("shortcut-translate.json");
    REGISTRATION.with(|slot| {
        *slot.borrow_mut() = GlobalHotKeyManager::new().ok().map(|manager| Registration {
            manager,
            current: None,
            binding: String::new(),
            error: None,
            shot: None,
            shot_binding: String::new(),
            shot_error: None,
            translate: None,
            translate_binding: String::new(),
            translate_error: None,
        });
    });
    change(&host, binding, false);
    REGISTRATION.with(|slot| {
        let mut guard = slot.borrow_mut();
        let Some(reg) = guard.as_mut() else {
            return;
        };
        // 用户录入过的组合只尝试一次；首次启动默认组合被占用时依次尝试备选，保证开箱即可截图。
        let candidates: Vec<String> = match &saved_shot {
            Some(saved) => vec![saved.clone()],
            None => std::iter::once(SHOT)
                .chain(SHOT_FALLBACKS.iter().copied())
                .map(str::to_string)
                .collect(),
        };
        let mut last_error = None;
        for candidate in candidates {
            match reg.apply_shot(candidate, false) {
                Ok(()) => {
                    last_error = None;
                    break;
                }
                Err(error) => last_error = Some(error),
            }
        }
        reg.shot_error = last_error;
        // 截图翻译快捷键同样在首次启动时逐个尝试备选组合。
        let translate_candidates: Vec<String> = match &saved_translate {
            Some(saved) => vec![saved.clone()],
            None => std::iter::once(TRANSLATE)
                .chain(TRANSLATE_FALLBACKS.iter().copied())
                .map(str::to_string)
                .collect(),
        };
        let mut translate_error = None;
        for candidate in translate_candidates {
            match reg.apply_translate(candidate, false) {
                Ok(()) => {
                    translate_error = None;
                    break;
                }
                Err(error) => translate_error = Some(error),
            }
        }
        reg.translate_error = translate_error;
        let status = reg.status();
        host.shortcut(status);
    });
    GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
        if event.state != HotKeyState::Pressed {
            return;
        }
        let matched = REGISTRATION.with(|slot| {
            slot.borrow().as_ref().map(|registration| {
                (
                    registration
                        .shot
                        .as_ref()
                        .is_some_and(|key| key.id() == event.id),
                    registration
                        .current
                        .as_ref()
                        .is_some_and(|key| key.id() == event.id),
                    registration
                        .translate
                        .as_ref()
                        .is_some_and(|key| key.id() == event.id),
                )
            })
        });
        match matched {
            Some((true, _, _)) => {
                let _ = host.control(crate::resident::Signal::Screenshot);
            }
            Some((_, true, _)) => {
                let _ = host.control(crate::resident::Signal::QuickPaste(
                    crate::platform::paste_target(),
                ));
            }
            Some((_, _, true)) => {
                let _ = host.control(crate::resident::Signal::ScreenshotTranslate);
            }
            _ => {}
        }
    }));
}

/// 仅在 macOS 常驻端退出时由主线程释放注册对象。管理器析构会注销所有组合并移除事件处理器。
#[cfg(target_os = "macos")]
pub fn shutdown() {
    REGISTRATION.with(|slot| drop(slot.borrow_mut().take()));
}

/// 面板先读取初始状态，接下来的改动通过事件推送。
#[tauri::command]
pub fn get_shortcut(state: tauri::State<'_, Mutex<Status>>) -> Status {
    state.lock().unwrap().clone()
}

/// 仅向父进程传递已验证的组合，注册结果以父进程的返回通知为准。
#[tauri::command]
pub fn set_shortcut(binding: String) -> Result<(), String> {
    use std::io::Write;
    parse(&binding)?;
    writeln!(std::io::stdout(), "shortcut:{}", serde_json::json!(binding))
        .map_err(|_| "无法连接常驻进程".into())
}

/// 录入新的截图快捷键，注册与保存由常驻端完成。
#[tauri::command]
pub fn set_shot_shortcut(binding: String) -> Result<(), String> {
    use std::io::Write;
    parse(&binding)?;
    writeln!(
        std::io::stdout(),
        "shot-shortcut:{}",
        serde_json::json!(binding)
    )
    .map_err(|_| "无法连接常驻进程".into())
}

/// 录入新的截图翻译快捷键，注册与保存由常驻端完成。
#[tauri::command]
pub fn set_translate_shortcut(binding: String) -> Result<(), String> {
    use std::io::Write;
    parse(&binding)?;
    writeln!(
        std::io::stdout(),
        "translate-shortcut:{}",
        serde_json::json!(binding)
    )
    .map_err(|_| "无法连接常驻进程".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    /// 两个平台均支持相同的物理键序列，不把普通输入、换行或纯修饰键交给系统。
    #[test]
    fn validate_shortcut() {
        for valid in [DEFAULT, SHOT, TRANSLATE, "Shift+Meta+KeyK", "Control+Digit2", "Alt+F12"] {
            assert!(parse(valid).is_ok(), "{valid}");
        }
        for valid in SHOT_FALLBACKS.iter().chain(TRANSLATE_FALLBACKS) {
            assert!(parse(valid).is_ok(), "{valid}");
        }
        for invalid in [
            "+KeyA",
            "KeyA",
            "Meta",
            "Control+Shift",
            "Control+KeyA\n",
            "Alt+F13",
            "Alt+Enter",
        ] {
            assert!(parse(invalid).is_err(), "{invalid}");
        }
    }

    /// 默认截图快捷键与备选、剪贴板快捷键互不重复，避免启动时抢占同一组合。
    #[test]
    fn shot_shortcuts_are_distinct() {
        let mut seen = vec![DEFAULT];
        for candidate in std::iter::once(SHOT)
            .chain(SHOT_FALLBACKS.iter().copied())
            .chain(std::iter::once(TRANSLATE))
            .chain(TRANSLATE_FALLBACKS.iter().copied())
        {
            assert!(!seen.contains(&candidate), "{candidate}");
            seen.push(candidate);
        }
    }
}
