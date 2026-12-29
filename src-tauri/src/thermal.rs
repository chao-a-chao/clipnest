// macOS 面板与本机温控接口。每次只允许一个请求，避免页面刷新和策略切换并发写入。
// 用户明确应用的策略记在本机，常驻端启动或首次读取时自动恢复一次；交还系统后清除记录。
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::ffi::{CStr, CString};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

extern "C" {
    fn clipnest_thermal(json: *const libc::c_char) -> *mut libc::c_char;
}

#[derive(Deserialize, Serialize, Clone, PartialEq, Eq, Debug)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub enum Request {
    Read,
    Register,
    Uninstall,
    Auto,
    Apply { plan: Plan },
}

#[derive(Deserialize, Serialize, Clone, PartialEq, Eq, Debug)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    mode: Mode,
    rows: Vec<Vec<u8>>,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Manual,
    Curve,
}

const PLAN_FILE: &str = "fan-plan.json";
const RESTORE_FILE: &str = "fan-restore.json";
const MAX_STATE_BYTES: u64 = 1024;
/// 常驻端启动时 launchd 可能仍在拉起助手，连接失败时短暂重试。
const LAUNCH_ATTEMPTS: usize = 4;
const LAUNCH_RETRY: Duration = Duration::from_millis(750);

/// 将有限的温控动作交给原生客户端。助手还会根据实际设备再次验证策略和范围。
fn perform(request: Request) -> Result<Value, String> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "温控助手繁忙")?;
    let json = serde_json::to_vec(&request).map_err(|_| "无效的温控请求")?;
    if json.len() > 1024 {
        return Err("温控请求过长".into());
    }
    let input = CString::new(json).map_err(|_| "无效的温控请求")?;
    // 原生函数同步读取入参，返回由 strndup 分配的独立字符串；先解析再成对释放。
    unsafe {
        let result = clipnest_thermal(input.as_ptr());
        if result.is_null() {
            return Err("读取温控配置失败".into());
        }
        let data = serde_json::from_slice(CStr::from_ptr(result).to_bytes());
        libc::free(result.cast());
        data.map_err(|_| "无法解析温控状态".into())
    }
}

fn state_path(name: &str) -> Option<PathBuf> {
    dirs::data_dir().map(|dir| dir.join(env!("CLIPNEST_IDENTIFIER")).join(name))
}

/// 与助手侧相同的策略边界，避免把格式错误或越界的设置记下来。
fn valid_plan(plan: &Plan) -> bool {
    if plan.rows.is_empty() || plan.rows.len() > 2 {
        return false;
    }
    let width = match plan.mode {
        Mode::Manual => 1,
        Mode::Curve => 4,
    };
    plan.rows.iter().all(|row| {
        row.len() == width
            && row.iter().all(|value| *value <= 100)
            && row.windows(2).all(|pair| pair[0] <= pair[1])
    })
}

fn load_plan(path: &Path) -> Option<Plan> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_STATE_BYTES {
        return None;
    }
    let plan: Plan = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    valid_plan(&plan).then_some(plan)
}

/// 原子写入设置目录；写入失败时保留原记录，不影响已经生效的风扇策略。
fn store(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("设置目录无效")?;
    std::fs::create_dir_all(parent).map_err(|_| "无法创建设置目录")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|_| "无法写入设置文件")?;
    tmp.write_all(bytes)
        .and_then(|_| tmp.flush())
        .map_err(|_| "无法写入设置文件")?;
    tmp.persist(path)
        .map_err(|_| "无法保存设置文件".to_string())?;
    Ok(())
}

fn save_plan(path: &Path, plan: &Plan) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(plan).map_err(|_| "无法保存风扇设置")?;
    bytes.push(b'\n');
    store(path, &bytes)
}

fn restore_session(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_STATE_BYTES {
        return None;
    }
    let value: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    value.get("session")?.as_str().map(str::to_owned)
}

/// 记录本次常驻会话已经接管过风扇：之后助手主动交还（过热、停转、休眠）时不在同一会话内自动反复接管，
/// 只在下一次启动或重新授权后再恢复。
fn mark_session(saved: &Saved) {
    if let Ok(marker) = serde_json::to_vec(&json!({ "session": saved.session })) {
        let _ = store(&saved.restore, &marker);
    }
}

/// 恢复按常驻端进程归属：面板进程沿用父进程（常驻端）的 PID，面板反复开关不会重复尝试；
/// 常驻端重启后 PID 变化，才会再次自动恢复。
fn session_id() -> String {
    let panel = std::env::args().any(|arg| arg == "--panel");
    let pid = if panel {
        unsafe { libc::getppid() }
    } else {
        std::process::id() as libc::pid_t
    };
    if pid > 1 {
        pid.to_string()
    } else {
        format!("self-{}", std::process::id())
    }
}

/// 记住的策略与本次常驻端会话的恢复标记，测试可指向临时目录。
struct Saved {
    plan: PathBuf,
    restore: PathBuf,
    session: String,
}

impl Saved {
    fn new(plan: PathBuf, restore: PathBuf, session: String) -> Self {
        Self { plan, restore, session }
    }
}

/// 助手确认策略已生效：没有错误且返回了策略。
fn applied(output: &Value) -> bool {
    output.get("error").is_none() && output.get("plan").is_some_and(|plan| !plan.is_null())
}

fn restore_failure(output: &Value) -> Value {
    let message = output
        .get("error")
        .and_then(Value::as_str)
        .map(|error| format!("未能自动恢复上次的风扇设置：{error}"))
        .unwrap_or_else(|| "未能自动恢复上次的风扇设置".into());
    json!(message)
}

/// 助手已授权、当前没有生效策略且没有外部手动控制时，按读取结果恢复一次上次记住的策略。
fn try_restore(saved: &Saved, call: &dyn Fn(Request) -> Result<Value, String>, read: Value) -> Value {
    let active = read.get("plan").is_some_and(|plan| !plan.is_null());
    let manual = read["fans"]
        .as_array()
        .is_some_and(|fans| fans.iter().any(|fan| fan["manual"] == true));
    if read.get("error").is_some()
        || read.get("connectionError").is_some()
        || read["service"] != "enabled"
        || active
        || manual
    {
        return read;
    }
    let Some(plan) = load_plan(&saved.plan) else {
        return read;
    };
    if restore_session(&saved.restore).as_deref() == Some(saved.session.as_str()) {
        return read;
    }
    // 先记录本次会话已尝试：恢复失败或被助手交还后，同一会话不会反复接管风扇。
    let Ok(marker) = serde_json::to_vec(&json!({ "session": saved.session })) else {
        return read;
    };
    if store(&saved.restore, &marker).is_err() {
        return read;
    }
    match call(Request::Apply { plan }) {
        Ok(mut output) if applied(&output) => {
            output["restored"] = json!(true);
            output
        }
        Ok(output) => {
            let mut output_read = read;
            output_read["notice"] = restore_failure(&output);
            output_read
        }
        Err(_) => {
            let mut output_read = read;
            output_read["notice"] = json!("未能自动恢复上次的风扇设置");
            output_read
        }
    }
}

/// 处理一次温控请求：应用成功才记住策略，交还系统或移除助手时清除；授权完成后自动恢复记住的策略。
fn process(
    request: Request,
    call: &dyn Fn(Request) -> Result<Value, String>,
    saved: &Saved,
) -> Result<Value, String> {
    let mut output = call(request.clone())?;
    if output.get("error").is_none() {
        match &request {
            Request::Apply { plan } => {
                // 记住失败不影响已经生效的策略，只在结果中提示。
                if applied(&output) && valid_plan(plan) {
                    mark_session(saved);
                    if save_plan(&saved.plan, plan).is_err() {
                        output["notice"] = json!("已应用，但未能记住这次设置");
                    }
                }
            }
            Request::Auto | Request::Uninstall => {
                let _ = std::fs::remove_file(&saved.plan);
            }
            Request::Register => {
                let active = output.get("plan").is_some_and(|plan| !plan.is_null());
                if output["service"] == "enabled" && !active {
                    if let Some(plan) = load_plan(&saved.plan) {
                        mark_session(saved);
                        match call(Request::Apply { plan }) {
                            Ok(mut restored) if applied(&restored) => {
                                restored["restored"] = json!(true);
                                output = restored;
                            }
                            Ok(failed) => output["notice"] = restore_failure(&failed),
                            Err(_) => output["notice"] = json!("未能自动恢复上次的风扇设置"),
                        }
                    }
                }
            }
            Request::Read => output = try_restore(saved, call, output),
        }
    }
    if let Some(plan) = load_plan(&saved.plan) {
        if let Ok(value) = serde_json::to_value(plan) {
            output["savedPlan"] = value;
        }
    }
    Ok(output)
}

fn paths() -> Option<Saved> {
    Some(Saved::new(
        state_path(PLAN_FILE)?,
        state_path(RESTORE_FILE)?,
        session_id(),
    ))
}

fn execute(request: Request) -> Result<Value, String> {
    match paths() {
        Some(saved) => process(request, &perform, &saved),
        None => perform(request),
    }
}

/// 在工作线程中读取或显式更新温控，避免 IOKit 和 XPC 等待占用窗口事件循环。
#[tauri::command]
pub async fn thermal_control(request: Request) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || execute(request))
        .await
        .map_err(|_| "温控任务失败")?
}

/// 常驻端启动时调用一次：助手已授权且仍与包内助手一致时，直接恢复上次记住的风扇设置。
/// 需要重新授权或助手待修复时不在这里处理；用户交还系统后记录已清除，不会恢复。
pub fn restore_on_launch() {
    let Some(saved) = paths() else { return };
    if load_plan(&saved.plan).is_none() {
        return;
    }
    let mut read = None;
    for attempt in 0..LAUNCH_ATTEMPTS {
        let value = perform(Request::Read).ok();
        let failed = value
            .as_ref()
            .is_none_or(|value| value.get("connectionError").is_some());
        read = value.or(read);
        if !failed {
            break;
        }
        if attempt + 1 < LAUNCH_ATTEMPTS {
            std::thread::sleep(LAUNCH_RETRY);
        }
    }
    if let Some(read) = read {
        let _ = try_restore(&saved, &perform, read);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    type Calls = Rc<RefCell<Vec<&'static str>>>;

    fn saved(dir: &tempfile::TempDir, session: &str) -> Saved {
        Saved::new(
            dir.path().join("settings/fan-plan.json"),
            dir.path().join("settings/fan-restore.json"),
            session.to_owned(),
        )
    }

    fn name(request: &Request) -> &'static str {
        match request {
            Request::Read => "read",
            Request::Register => "register",
            Request::Uninstall => "uninstall",
            Request::Auto => "auto",
            Request::Apply { .. } => "apply",
        }
    }

    fn curve() -> Plan {
        Plan { mode: Mode::Curve, rows: vec![vec![20, 40, 60, 80]] }
    }

    fn enabled(plan: Option<Plan>) -> Value {
        json!({
            "service": "enabled",
            "cpu": 50.5,
            "fans": [{ "rpm": 1800, "min": 1200, "max": 5600, "manual": plan.is_some() }],
            "plan": plan,
        })
    }

    /// 只检查反序列化边界，不触发系统授权或硬件写入。
    #[test]
    fn only_typed_fan_plans() {
        for invalid in [
            r#"{"action":"write","key":"FTST"}"#,
            r#"{"action":"apply","plan":{"mode":"curve","rows":[[-1]]}}"#,
            r#"{"action":"apply","plan":{"mode":"manual","rows":[[30]],"pid":1}}"#,
        ] {
            assert!(serde_json::from_str::<Request>(invalid).is_err());
        }
        let valid = r#"{"action":"apply","plan":{"mode":"curve","rows":[[20,35,70,100]]}}"#;
        let request = serde_json::from_str::<Request>(valid).unwrap();
        assert_eq!(serde_json::to_string(&request).unwrap(), valid);
    }

    /// 记住的设置必须落在合法范围内；手工改坏的文件、超长文件都不能触发自动接管。
    #[test]
    fn remembered_plan_is_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/fan-plan.json");
        let plan = curve();
        save_plan(&path, &plan).unwrap();
        assert_eq!(load_plan(&path), Some(plan.clone()));
        let dual = Plan { mode: Mode::Manual, rows: vec![vec![30], vec![50]] };
        assert!(valid_plan(&dual));
        let mut long = plan.clone();
        long.rows = vec![vec![20, 40, 60, 70], vec![10, 20, 30, 40], vec![5, 5, 5, 5]];
        assert!(!valid_plan(&long));
        for (bad, valid) in [
            (r#"{"mode":"manual","rows":[]}"#, false),
            (r#"{"mode":"manual","rows":[[101]]}"#, false),
            (r#"{"mode":"manual","rows":[[50],[50]]}"#, true),
            (r#"{"mode":"curve","rows":[[15,35,65]]}"#, false),
            (r#"{"mode":"curve","rows":[[15,70,65,100]]}"#, false),
            (r#"{"mode":"auto","rows":[[50]]}"#, false),
            (r#"{"mode":"manual","rows":[[50]],"pid":1}"#, false),
        ] {
            std::fs::write(&path, bad).unwrap();
            assert_eq!(load_plan(&path).is_some(), valid, "{bad}");
        }
        std::fs::write(&path, vec![b' '; MAX_STATE_BYTES as usize + 1]).unwrap();
        assert!(load_plan(&path).is_none());
        // 设置目录不可写时返回失败，且不会破坏已有文件。
        save_plan(&path, &plan).unwrap();
        let blocked = dir.path().join("blocked");
        std::fs::write(&blocked, b"x").unwrap();
        assert!(save_plan(&blocked.join("fan-plan.json"), &dual).is_err());
        assert_eq!(load_plan(&path), Some(plan));
    }

    #[test]
    fn apply_remembers_and_auto_forgets() {
        let dir = tempfile::tempdir().unwrap();
        let saved = saved(&dir, "resident-1");
        let calls: Calls = Calls::default();
        let log = calls.clone();
        let call = move |request: Request| -> Result<Value, String> {
            log.borrow_mut().push(name(&request));
            match request {
                Request::Apply { .. } => Ok(enabled(Some(curve()))),
                Request::Auto => Ok(enabled(None)),
                _ => Ok(enabled(None)),
            }
        };
        let applied = process(Request::Apply { plan: curve() }, &call, &saved).unwrap();
        assert!(applied.get("error").is_none());
        assert_eq!(applied["savedPlan"], serde_json::to_value(curve()).unwrap());
        assert_eq!(load_plan(&saved.plan), Some(curve()));
        // 同一会话内已经接管过，助手随后交还系统时不会在读取时自动再次接管。
        assert_eq!(restore_session(&saved.restore).as_deref(), Some("resident-1"));
        let released = process(Request::Read, &call, &saved).unwrap();
        assert!(released.get("restored").is_none());
        assert!(released["plan"].is_null());
        // 常驻端重启后（新会话）才恢复记住的策略。
        let next = saved_with_session(&saved, "resident-2");
        let restored = process(Request::Read, &call, &next).unwrap();
        assert_eq!(restored["restored"], true);
        assert_eq!(&*calls.borrow(), &["apply", "read", "read", "apply"]);

        // 应用失败不能覆盖已记住的设置。
        let failed = process(
            Request::Apply { plan: Plan { mode: Mode::Manual, rows: vec![vec![70]] } },
            &|_| Ok(json!({ "service": "enabled", "error": "无法启用此策略" })),
            &saved,
        )
        .unwrap();
        assert_eq!(failed["error"], "无法启用此策略");
        assert_eq!(load_plan(&saved.plan), Some(curve()));

        let auto = process(Request::Auto, &call, &saved).unwrap();
        assert!(auto.get("savedPlan").is_none());
        assert!(load_plan(&saved.plan).is_none());
        assert_eq!(&*calls.borrow(), &["apply", "read", "read", "apply", "auto"]);
    }

    #[test]
    fn first_read_restores_once_per_session() {
        let dir = tempfile::tempdir().unwrap();
        let saved = saved(&dir, "resident-7");
        save_plan(&saved.plan, &curve()).unwrap();
        let calls: Calls = Calls::default();
        let log = calls.clone();
        let call = move |request: Request| -> Result<Value, String> {
            log.borrow_mut().push(name(&request));
            match request {
                Request::Apply { .. } => Ok(enabled(Some(curve()))),
                _ => Ok(enabled(None)),
            }
        };
        let restored = process(Request::Read, &call, &saved).unwrap();
        assert_eq!(restored["restored"], true);
        assert_eq!(restored["savedPlan"], serde_json::to_value(curve()).unwrap());
        assert_eq!(restored["plan"], serde_json::to_value(curve()).unwrap());
        assert_eq!(&*calls.borrow(), &["read", "apply"]);
        assert_eq!(restore_session(&saved.restore).as_deref(), Some("resident-7"));

        // 助手随后交还系统（如过热、休眠）：同一会话内再次读取不会自动接管。
        let released = process(Request::Read, &call, &saved).unwrap();
        assert!(released.get("restored").is_none());
        assert!(released["plan"].is_null());
        assert_eq!(released["savedPlan"], serde_json::to_value(curve()).unwrap());
        assert_eq!(&*calls.borrow(), &["read", "apply", "read"]);

        // 常驻端重启后（新会话）才再次恢复。
        let next = saved_with_session(&saved, "resident-8");
        let again = process(Request::Read, &call, &next).unwrap();
        assert_eq!(again["restored"], true);
        assert_eq!(&*calls.borrow(), &["read", "apply", "read", "read", "apply"]);
    }

    fn saved_with_session(saved: &Saved, session: &str) -> Saved {
        Saved::new(saved.plan.clone(), saved.restore.clone(), session.to_owned())
    }

    #[test]
    fn read_skips_restore_when_unsafe_or_unauthorized() {
        let dir = tempfile::tempdir().unwrap();
        let saved = saved(&dir, "resident-1");
        save_plan(&saved.plan, &curve()).unwrap();
        for service in ["available", "update", "repair", "unsigned"] {
            let mut read = enabled(None);
            read["service"] = json!(service);
            let result = process(Request::Read, &|_| Ok(read.clone()), &saved).unwrap();
            assert!(result.get("restored").is_none(), "{service}");
            assert_eq!(result["savedPlan"], serde_json::to_value(curve()).unwrap());
        }
        let mut external = enabled(None);
        external["fans"][0]["manual"] = json!(true);
        assert!(process(Request::Read, &|_| Ok(external.clone()), &saved).unwrap().get("restored").is_none());
        let mut failed = enabled(None);
        failed["error"] = json!("温控助手未响应");
        assert!(process(Request::Read, &|_| Ok(failed.clone()), &saved).unwrap().get("restored").is_none());
        assert!(restore_session(&saved.restore).is_none(), "跳过的读取不应占用会话标记");
    }

    #[test]
    fn register_after_update_restores_or_explains() {
        let dir = tempfile::tempdir().unwrap();
        let saved = saved(&dir, "resident-1");
        save_plan(&saved.plan, &curve()).unwrap();
        let calls: Calls = Calls::default();
        let log = calls.clone();
        let call = move |request: Request| -> Result<Value, String> {
            log.borrow_mut().push(name(&request));
            match request {
                Request::Register => Ok(enabled(None)),
                Request::Apply { .. } => Ok(enabled(Some(curve()))),
                _ => Ok(enabled(None)),
            }
        };
        let result = process(Request::Register, &call, &saved).unwrap();
        assert_eq!(result["service"], "enabled");
        assert_eq!(result["restored"], true);
        assert_eq!(result["plan"], serde_json::to_value(curve()).unwrap());
        assert_eq!(&*calls.borrow(), &["register", "apply"]);
        assert_eq!(restore_session(&saved.restore).as_deref(), Some("resident-1"));

        // 助手拒绝恢复时保留记住的设置，并把原因带回界面。
        let calls: Calls = Calls::default();
        let log = calls.clone();
        let reject = move |request: Request| -> Result<Value, String> {
            log.borrow_mut().push(name(&request));
            match request {
                Request::Register => Ok(enabled(None)),
                Request::Apply { .. } => Ok(json!({ "service": "enabled", "error": "风扇已被占用或设备拒绝调速" })),
                _ => Ok(enabled(None)),
            }
        };
        let result = process(Request::Register, &reject, &saved).unwrap();
        assert_eq!(result["service"], "enabled");
        assert!(result.get("restored").is_none());
        assert_eq!(result["notice"], "未能自动恢复上次的风扇设置：风扇已被占用或设备拒绝调速");
        assert_eq!(result["savedPlan"], serde_json::to_value(curve()).unwrap());
        assert_eq!(load_plan(&saved.plan), Some(curve()));

        // 已处于接管状态时不重复提交策略。
        let result = process(Request::Register, &|_| Ok(enabled(Some(curve()))), &saved).unwrap();
        assert!(result.get("restored").is_none());
        assert!(result["plan"].is_object());
    }

    #[test]
    fn uninstall_forgets_and_failures_keep_memory() {
        let dir = tempfile::tempdir().unwrap();
        let saved = saved(&dir, "resident-1");
        save_plan(&saved.plan, &curve()).unwrap();
        let failed = process(
            Request::Uninstall,
            &|_| Ok(json!({ "service": "update", "installed": true, "error": "旧助手尚未确认恢复系统控制" })),
            &saved,
        )
        .unwrap();
        assert_eq!(failed["error"], "旧助手尚未确认恢复系统控制");
        assert_eq!(load_plan(&saved.plan), Some(curve()));
        let removed = process(Request::Uninstall, &|_| Ok(json!({ "service": "available" })), &saved).unwrap();
        assert_eq!(removed["service"], "available");
        assert!(removed.get("savedPlan").is_none());
        assert!(load_plan(&saved.plan).is_none());
    }
}
