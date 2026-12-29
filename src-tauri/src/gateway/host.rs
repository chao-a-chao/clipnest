// 常驻进程侧的网关运行时：读取 gateway.json 决定是否监听 127.0.0.1，配置变化时热更新快照或重启监听，
// 并把运行状态写入 gateway-status.json 供面板读取（面板进程随窗口关闭而退出，网关需要随常驻端常驻）。
use crate::gateway::config::{self, GatewayConfig, Secrets};
use crate::gateway::http::ServerHandle;
use crate::gateway::processor::{now_ms, GatewayContext};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    sync::{Arc, Mutex, OnceLock},
};

pub const STATE_STOPPED: &str = "stopped";
pub const STATE_STARTING: &str = "starting";
pub const STATE_RUNNING: &str = "running";
pub const STATE_FAILED: &str = "failed";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayStatus {
    /// stopped | starting | running | failed
    pub state: String,
    pub port: u16,
    pub error: Option<String>,
    pub updated_at: i64,
}

impl Default for GatewayStatus {
    fn default() -> Self {
        Self {
            state: STATE_STOPPED.into(),
            port: config::DEFAULT_PORT,
            error: None,
            updated_at: 0,
        }
    }
}

impl GatewayStatus {
    fn new(state: &str, port: u16, error: Option<String>) -> Self {
        Self {
            state: state.into(),
            port,
            error,
            updated_at: now_ms(),
        }
    }
}

pub fn read_status() -> GatewayStatus {
    config::status_path()
        .ok()
        .and_then(|path| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<GatewayStatus>(&bytes).ok())
        .unwrap_or_default()
}

fn write_status(status: &GatewayStatus) {
    if let Ok(path) = config::status_path() {
        if let Ok(bytes) = serde_json::to_vec_pretty(status) {
            let _ = config::persist_atomic(&path, &bytes, false);
        }
    }
}

struct Running {
    handle: ServerHandle,
    port: u16,
    /// 保存首份上下文以持有共享的冷却 / 粘性映射 / 计数状态；热更新时从它派生新快照。
    context: Arc<GatewayContext>,
}

static RUNTIME: OnceLock<Mutex<Option<Running>>> = OnceLock::new();

fn runtime() -> &'static Mutex<Option<Running>> {
    RUNTIME.get_or_init(|| Mutex::new(None))
}

/// 常驻端启动时调用：初始化数据库，并按已保存配置决定是否开始监听。
pub fn start() {
    if let Ok(path) = config::db_path() {
        let _ = crate::gateway::db::open(&path);
    }
    reload();
}

/// 重新读取配置与密钥并应用；面板保存配置后通过管道消息触发。
pub fn reload() {
    let config = config::load_config();
    let secrets = config::load_secrets();
    apply(&config, &secrets);
}

pub fn apply(config: &GatewayConfig, secrets: &Secrets) {
    let mut guard = runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    if !config.enabled {
        stop_locked(&mut guard);
        write_status(&GatewayStatus::new(STATE_STOPPED, config.port, None));
        return;
    }
    let issues = config::validate(config, &secrets.server_key);
    if let Some(issue) = issues.first() {
        stop_locked(&mut guard);
        write_status(&GatewayStatus::new(STATE_FAILED, config.port, Some(issue.message.clone())));
        return;
    }
    let snapshot = config::build_snapshot(config, secrets);
    if !snapshot.has_usable_route() {
        stop_locked(&mut guard);
        write_status(&GatewayStatus::new(
            STATE_FAILED,
            config.port,
            Some("至少需要一个可用模型别名与渠道".into()),
        ));
        return;
    }

    // 端口未变且服务在运行：只替换请求快照，不打断进行中的请求，冷却与粘性映射继续保留
    if let Some(running) = guard.as_mut() {
        if running.port == snapshot.port {
            let next = running.context.derive(snapshot);
            running.handle.update_context(next);
            write_status(&GatewayStatus::new(STATE_RUNNING, running.port, None));
            return;
        }
    }

    stop_locked(&mut guard);
    write_status(&GatewayStatus::new(STATE_STARTING, config.port, None));
    let db_path = config::db_path().unwrap_or_default();
    let holder = Arc::new(GatewayContext::new(snapshot.clone(), db_path.clone()));
    let server_context = holder.derive(snapshot);
    match ServerHandle::start(config.port, server_context) {
        Ok(handle) => {
            let port = handle.port();
            *guard = Some(Running {
                handle,
                port,
                context: holder,
            });
            write_status(&GatewayStatus::new(STATE_RUNNING, port, None));
        }
        Err(error) => {
            write_status(&GatewayStatus::new(STATE_FAILED, config.port, Some(error)));
        }
    }
}

fn stop_locked(guard: &mut Option<Running>) {
    if let Some(mut running) = guard.take() {
        running.handle.stop();
    }
}
