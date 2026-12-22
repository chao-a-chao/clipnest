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
/// 截图快捷键固定注册，不与剪贴板快捷键共用可编辑配置。
#[cfg(target_os = "macos")]
const SHOT: &str = "Meta+Shift+KeyA";
#[cfg(windows)]
const SHOT: &str = "Control+Alt+KeyA";
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Status {
    binding: String,
    error: Option<String>,
}

struct Registration {
    manager: GlobalHotKeyManager,
    current: Option<HotKey>,
    binding: String,
    shot: Option<HotKey>,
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
fn path() -> std::io::Result<PathBuf> {
    dirs::data_dir()
        .map(|p| p.join(env!("CLIPNEST_IDENTIFIER")).join("shortcut.json"))
        .ok_or_else(|| std::io::Error::other("无法定位设置目录"))
}

/// 在目标目录原子替换已验证的快捷键，避免中途退出破坏旧值。
fn persist(binding: &str) -> std::io::Result<()> {
    let file = path()?;
    let parent = file.parent().unwrap();
    std::fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut tmp, binding)?;
    tmp.persist(file)?;
    Ok(())
}

impl Registration {
    /// 先向系统申请新组合，失败时旧组合继续生效。只有主动设置才写盘。
    fn apply(&mut self, binding: String, save: bool) -> Result<(), String> {
        let key = parse(&binding)?;
        if self.current == Some(key) {
            return Ok(());
        }
        self.manager
            .register(key)
            .map_err(|_| "快捷键已被占用或系统不支持，请换一组")?;
        if save && persist(&binding).is_err() {
            let _ = self.manager.unregister(key);
            return Err("快捷键保存失败，请检查设置目录权限".into());
        }
        if let Some(old) = self.current.replace(key) {
            let _ = self.manager.unregister(old);
        }
        self.binding = binding;
        Ok(())
    }
}

/// 主线程接收面板变更或应用启动时的注册请求，并回传当前可用值和失败原因。
pub fn change(host: &Host, binding: String, save: bool) {
    REGISTRATION.with(|slot| {
        let mut guard = slot.borrow_mut();
        let status = match guard.as_mut() {
            Some(reg) => {
                let error = reg.apply(binding, save).err();
                Status {
                    binding: reg.binding.clone(),
                    error,
                }
            }
            None => Status {
                binding: String::new(),
                error: Some("无法初始化全局快捷键".into()),
            },
        };
        host.shortcut(status);
    });
}

/// 启动时恢复上次组合，仅处理已注册热键的按下通知，不读取其他按键。
pub fn init(host: Host) {
    let binding = path()
        .and_then(std::fs::read)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<String>(&bytes).ok())
        .filter(|v| parse(v).is_ok())
        .unwrap_or_else(|| DEFAULT.into());
    REGISTRATION.with(|slot| {
        *slot.borrow_mut() = GlobalHotKeyManager::new().ok().map(|manager| {
            let mut registration = Registration {
                manager,
                current: None,
                binding: String::new(),
                shot: None,
            };
            match SHOT.parse::<HotKey>() {
                Ok(key) if registration.manager.register(key).is_ok() => {
                    registration.shot = Some(key);
                }
                _ => eprintln!("截图快捷键不可用，可能已被其他应用占用"),
            }
            registration
        })
    });
    change(&host, binding, false);
    GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
        if event.state != HotKeyState::Pressed {
            return;
        }
        let shot = REGISTRATION.with(|slot| {
            slot.borrow()
                .as_ref()
                .and_then(|registration| registration.shot.as_ref())
                .is_some_and(|key| key.id() == event.id)
        });
        if shot {
            let _ = host.control(crate::resident::Signal::Screenshot);
        } else {
            let _ = host.control(crate::resident::Signal::QuickPaste(
                crate::platform::paste_target(),
            ));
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

#[cfg(test)]
mod tests {
    use super::*;
    /// 两个平台均支持相同的物理键序列，不把普通输入、换行或纯修饰键交给系统。
    #[test]
    fn validate_shortcut() {
        for valid in [DEFAULT, "Shift+Meta+KeyK", "Control+Digit2", "Alt+F12"] {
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
}
