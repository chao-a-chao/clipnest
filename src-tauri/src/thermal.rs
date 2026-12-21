// macOS 面板与本机温控接口。每次只允许一个请求，避免页面刷新和策略切换并发写入。
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::{CStr, CString};

extern "C" {
    fn clipnest_thermal(json: *const libc::c_char) -> *mut libc::c_char;
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub enum Request {
    Read,
    Register,
    Uninstall,
    Auto,
    Apply { plan: Plan },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    mode: Mode,
    rows: Vec<Vec<u8>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Manual,
    Curve,
}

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

/// 在工作线程中读取或显式更新温控，避免 IOKit 和 XPC 等待占用窗口事件循环。
#[tauri::command]
pub async fn thermal_control(request: Request) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || perform(request))
        .await
        .map_err(|_| "温控任务失败")?
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
