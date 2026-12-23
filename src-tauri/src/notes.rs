// 本机密码本：明文 JSON 保存在应用数据目录，不上传网络。
// 回填只向唤起悬浮窗时记录的目标进程发送粘贴与按键，剪贴板写入始终带隐私标记。
use crate::{history::Content, platform, SystemClipboard};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// 目标窗口当前焦点控件的类型，用于决定回填账号还是密码。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldKind {
    /// 密码框（AXSecureTextField）。
    Secure,
    /// 普通文本输入框（账号、搜索等）。
    Text,
    /// 无法判断或平台不支持，按「账号 → 切到密码框 → 密码」处理。
    Unknown,
}

/// 一条密码本记录。字段名使用 camelCase 直接传给前端。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub note: String,
    /// auto：按焦点控件判断；both：账号 → 切换密码框 → 密码；password：仅密码；username：仅账号。
    #[serde(default = "default_mode")]
    pub mode: String,
    /// 回填完成后是否发送回车提交。
    #[serde(default)]
    pub submit: bool,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub last_used_at: i64,
}

fn default_mode() -> String {
    "auto".into()
}

/// 落盘格式，保留版本号以便以后迁移。
#[derive(Serialize, Deserialize)]
struct File {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    notes: Vec<Note>,
}

fn default_version() -> u32 {
    1
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn next_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    format!("n{:x}{:x}", now_ms(), SEQ.fetch_add(1, Ordering::Relaxed))
}

fn valid_mode(mode: &str) -> bool {
    matches!(mode, "auto" | "both" | "password" | "username")
}

/// 密码本文件与内存中的条目列表。所有写入先落盘成功再替换内存，避免半途失败留下不一致状态。
pub struct Store {
    path: PathBuf,
    notes: Vec<Note>,
    /// 已用过的最大修改时间，保证同一毫秒内连续保存也严格递增。
    stamp: i64,
}

impl Store {
    /// 与剪贴板历史相同的应用数据目录，权限仅当前用户可读写。
    pub fn local() -> Result<Self, String> {
        let dir = dirs::data_dir()
            .ok_or("无法定位应用数据目录")?
            .join(env!("CLIPNEST_IDENTIFIER"))
            .join("notes");
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(&dir)
            .map_err(|_| "无法创建密码本目录")?;
        Self::open(&dir.join("notes.json"))
    }

    /// 打开指定文件，首次使用没有记录；内容损坏时明确报错而不是覆盖原文件。
    pub fn open(path: &Path) -> Result<Self, String> {
        let notes = match fs::read_to_string(path) {
            Ok(text) => {
                let file: File = serde_json::from_str(&text)
                    .map_err(|_| "密码本文件格式无效，请检查本机 notes.json")?;
                file.notes
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(_) => return Err("无法读取密码本文件".into()),
        };
        let stamp = notes.iter().map(|note| note.updated_at).max().unwrap_or(0);
        Ok(Self {
            path: path.to_path_buf(),
            notes,
            stamp,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 最近修改的排前面，时间相同按编号稳定排序。
    pub fn list(&self) -> Vec<Note> {
        let mut notes = self.notes.clone();
        notes.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        notes
    }

    pub fn get(&self, id: &str) -> Result<Note, String> {
        self.notes
            .iter()
            .find(|note| note.id == id)
            .cloned()
            .ok_or_else(|| "密码条目不存在或已删除".into())
    }

    /// 写入临时文件后改名替换，失败时不留下半截文件。
    fn write_notes(&self, notes: &[Note]) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|_| "无法创建密码本目录")?;
        }
        let text = serde_json::to_string_pretty(&File {
            version: 1,
            notes: notes.to_vec(),
        })
        .map_err(|_| "无法生成密码本内容")?;
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, format!("{text}\n")).map_err(|_| "无法写入密码本")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &self.path).map_err(|_| "无法保存密码本")?;
        Ok(())
    }

    fn commit(&mut self, notes: Vec<Note>) -> Result<(), String> {
        self.write_notes(&notes)?;
        self.notes = notes;
        Ok(())
    }

    /// 新建或更新一条记录，返回带编号与时间戳的结果。
    pub fn save(&mut self, mut note: Note) -> Result<Note, String> {
        note.title = note.title.trim().to_string();
        note.username = note.username.trim().to_string();
        if note.title.is_empty() {
            note.title = if note.username.is_empty() {
                "未命名".into()
            } else {
                note.username.clone()
            };
        }
        if !valid_mode(&note.mode) {
            note.mode = "auto".into();
        }
        // 系统时钟精度有限，连续保存可能落在同一毫秒；这里强制递增，保证修改顺序稳定。
        let now = now_ms();
        self.stamp = if now > self.stamp { now } else { self.stamp + 1 };
        note.updated_at = self.stamp;
        let mut notes = self.notes.clone();
        if note.id.trim().is_empty() {
            note.id = next_id();
            note.last_used_at = 0;
            notes.push(note.clone());
        } else if let Some(existing) = notes.iter_mut().find(|item| item.id == note.id) {
            note.last_used_at = existing.last_used_at;
            *existing = note.clone();
        } else {
            notes.push(note.clone());
        }
        self.commit(notes)?;
        Ok(note)
    }

    pub fn delete(&mut self, id: &str) -> Result<(), String> {
        let notes: Vec<Note> = self
            .notes
            .iter()
            .filter(|note| note.id != id)
            .cloned()
            .collect();
        if notes.len() == self.notes.len() {
            return Ok(());
        }
        self.commit(notes)
    }

    /// 记录最近一次回填时间，写盘失败不阻止本次回填。
    pub fn touch(&mut self, id: &str) {
        let now = now_ms();
        let notes: Vec<Note> = self
            .notes
            .iter()
            .map(|note| {
                if note.id == id {
                    Note {
                        last_used_at: now,
                        ..note.clone()
                    }
                } else {
                    note.clone()
                }
            })
            .collect();
        let _ = self.commit(notes);
    }
}

/// 面板进程持有的密码本状态。文件损坏时保留错误，后续命令返回同一提示。
pub struct Notes(Mutex<Result<Store, String>>);

impl Notes {
    pub fn new() -> Self {
        Self(Mutex::new(Store::local()))
    }

    fn with<T>(&self, work: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.0.lock().map_err(|_| "密码本暂不可用")?;
        work(guard.as_mut().map_err(|error| error.clone())?)
    }

    pub fn list(&self) -> Result<Vec<Note>, String> {
        self.with(|store| Ok(store.list()))
    }

    pub fn get(&self, id: &str) -> Result<Note, String> {
        self.with(|store| store.get(id))
    }

    pub fn save(&self, note: Note) -> Result<Note, String> {
        self.with(|store| store.save(note))
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        self.with(|store| store.delete(id))
    }

    pub fn touch(&self, id: &str) {
        let _ = self.with(|store| {
            store.touch(id);
            Ok(())
        });
    }

    pub fn location(&self) -> Result<String, String> {
        self.with(|store| Ok(store.path().display().to_string()))
    }
}

/// 回填计划：是否填账号、是否填密码、填密码前是否需要先切到密码框。
#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    pub user: bool,
    pub pass: bool,
    pub move_to_password: bool,
}

/// 根据回填方式与焦点控件类型决定动作。没有账号或密码时自动跳过对应步骤。
pub fn fill_plan(mode: &str, field: FieldKind, has_user: bool, has_pass: bool) -> Plan {
    let (user, pass, move_focus) = match mode {
        "password" => (false, true, false),
        "username" => (true, false, false),
        "both" => (true, true, true),
        _ => match field {
            FieldKind::Secure => (false, true, false),
            FieldKind::Text => (true, true, true),
            FieldKind::Unknown => (true, true, true),
        },
    };
    let user = user && has_user;
    let pass = pass && has_pass;
    Plan {
        user,
        pass,
        move_to_password: user && pass && move_focus,
    }
}

fn pause(ms: u64) {
    thread::sleep(Duration::from_millis(ms));
}

/// 写入一个值：全选替换，避免已有内容被追加；剪贴板带隐私标记，不进入历史。
fn write_value(pid: i64, value: &str, last: &mut String) -> Result<(), String> {
    platform::Clipboard::write(Content::Text(value.to_string()), crate::WriteMode::Private)?;
    *last = value.to_string();
    pause(70);
    platform::send_select_all(pid);
    pause(35);
    platform::send_paste(pid);
    pause(130);
    Ok(())
}

/// 依次把账号和密码回填到目标进程当前焦点所在的输入框，结束后清理仍留在剪贴板里的密码。
pub fn fill_sequence(pid: i64, note: &Note) -> Result<&'static str, String> {
    let field = platform::focused_field(pid);
    let plan = fill_plan(&note.mode, field, !note.username.is_empty(), !note.password.is_empty());
    if !plan.user && !plan.pass {
        return Err("这条记录没有可回填的账号或密码".into());
    }
    let mut last = String::new();
    if plan.user {
        write_value(pid, &note.username, &mut last)?;
    }
    if plan.pass {
        if plan.move_to_password {
            // 优先用无障碍接口直接聚焦密码框，读不到时退回 Tab 切换。
            if !platform::focus_secure_field(pid) {
                platform::send_tab(pid);
            }
            pause(90);
        }
        write_value(pid, &note.password, &mut last)?;
    }
    if note.submit && plan.pass {
        platform::send_return(pid);
        pause(40);
    }
    if !last.is_empty() {
        platform::clear_clipboard_if(&last);
    }
    Ok(if plan.user && plan.pass {
        "已回填账号和密码"
    } else if plan.pass {
        "已回填密码"
    } else {
        "已回填账号"
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(title: &str, username: &str, password: &str) -> Note {
        Note {
            title: title.into(),
            username: username.into(),
            password: password.into(),
            mode: "auto".into(),
            ..Note::default()
        }
    }

    #[test]
    fn saves_lists_updates_and_reloads_notes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes").join("notes.json");
        let mut store = Store::open(&path).unwrap();
        assert!(store.list().is_empty());

        let first = store.save(sample("商家后台", " merchant@test ", "Pass@123")).unwrap();
        assert!(!first.id.is_empty());
        assert_eq!(first.username, "merchant@test");
        assert!(first.updated_at > 0);
        let second = store.save(sample("", "", "")).unwrap();
        assert_eq!(second.title, "未命名");

        let mut updated = first.clone();
        updated.password = "NewPass#456".into();
        updated.mode = "unknown-mode".into();
        updated.last_used_at = 123;
        let saved = store.save(updated).unwrap();
        assert_eq!(saved.mode, "auto");
        assert_eq!(saved.last_used_at, 0, "前端不能改写最近使用时间");
        assert_eq!(store.list().len(), 2);
        // 列表按最近修改排序：first 刚刚被修改，应排到最前，即使两次保存落在同一毫秒。
        assert_eq!(store.list()[0].id, first.id, "最近修改的排在最前");

        store.touch(&first.id);
        let reloaded = Store::open(&path).unwrap();
        let notes = reloaded.list();
        assert_eq!(notes.len(), 2);
        let found = reloaded.get(&first.id).unwrap();
        assert_eq!(found.password, "NewPass#456");
        assert!(found.last_used_at > 0);
        // 回填只更新最近使用时间，不改变编辑顺序。
        assert_eq!(notes[0].id, first.id, "回填不改变列表顺序");
        assert_eq!(notes[1].id, second.id);

        // 重新打开后继续保存，时间戳仍严格递增。
        let mut reopened = Store::open(&path).unwrap();
        let third = reopened.save(sample("第三个", "u3", "p3")).unwrap();
        assert!(third.updated_at > saved.updated_at);
        assert_eq!(reopened.list()[0].id, third.id, "新保存的排在最前");

        store.delete(&first.id).unwrap();
        store.delete("missing").unwrap();
        assert_eq!(Store::open(&path).unwrap().list().len(), 1);
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn corrupt_file_reports_error_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.json");
        fs::write(&path, "not json").unwrap();
        assert!(Store::open(&path).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "not json");
    }

    #[test]
    fn fill_plan_follows_mode_and_focused_field() {
        let auto = |field| fill_plan("auto", field, true, true);
        assert_eq!(
            auto(FieldKind::Secure),
            Plan { user: false, pass: true, move_to_password: false }
        );
        assert_eq!(
            auto(FieldKind::Text),
            Plan { user: true, pass: true, move_to_password: true }
        );
        assert_eq!(
            auto(FieldKind::Unknown),
            Plan { user: true, pass: true, move_to_password: true }
        );
        assert_eq!(
            fill_plan("password", FieldKind::Text, true, true),
            Plan { user: false, pass: true, move_to_password: false }
        );
        assert_eq!(
            fill_plan("username", FieldKind::Secure, true, true),
            Plan { user: true, pass: false, move_to_password: false }
        );
        assert_eq!(
            fill_plan("both", FieldKind::Secure, true, true),
            Plan { user: true, pass: true, move_to_password: true }
        );
        assert_eq!(
            fill_plan("both", FieldKind::Text, false, true),
            Plan { user: false, pass: true, move_to_password: false }
        );
        assert_eq!(
            fill_plan("auto", FieldKind::Text, true, false),
            Plan { user: true, pass: false, move_to_password: false }
        );
    }
}
