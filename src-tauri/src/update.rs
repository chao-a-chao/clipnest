use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, State, WebviewWindow};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<Update>>);

/// 检查发布清单并保存对应平台的候选包，只向设置页返回待确认的版本号。
#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    window: WebviewWindow,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<serde_json::Value>, String> {
    if window.label() != "main" {
        return Err("请在 ClipNest 设置中检查更新".into());
    }
    *pending.0.lock().unwrap() = None;
    let public_key = option_env!("CLIPNEST_UPDATER_PUBLIC_KEY")
        .filter(|key| !key.trim().is_empty())
        .ok_or("此构建未配置应用内更新，请前往发布页下载")?;
    let builder = app
        .updater_builder()
        .pubkey(public_key.trim())
        .timeout(Duration::from_secs(20))
        .header("Cache-Control", "no-cache")
        .map_err(|_| "无法初始化应用内更新")?
        .configure_client(|client| client.connect_timeout(Duration::from_secs(12)));
    // Windows 的面板带 --panel 启动。升级后必须重新启动托盘入口，由托盘创建新面板。
    #[cfg(windows)]
    let builder = builder
        .restart_after_install(false)
        .installer_args(["/R", "/ARGS", "--updated"])
        .on_before_exit(|| notify_resident(crate::resident::UPDATE_HANDOFF));
    let update = builder
        .build()
        .map_err(|_| "无法初始化应用内更新")?
        .check()
        .await
        .map_err(|error| {
            eprintln!("更新检查失败：{error}");
            "无法检查更新，请稍后重试"
        })?;
    if update
        .as_ref()
        .is_some_and(|update| update.download_url.scheme() != "https")
    {
        return Err("更新包下载地址无效".into());
    }
    let info = update
        .as_ref()
        .map(|update| serde_json::json!({"version": update.version}));
    *pending.0.lock().unwrap() = update;
    Ok(info)
}

/// 安装用户确认的候选版本。验证签名和签名中的版本号后，才交由平台安装并重启。
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    window: WebviewWindow,
    pending: State<'_, PendingUpdate>,
    version: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请在 ClipNest 设置中确认更新".into());
    }
    let _job = crate::panel::begin_update(app.clone())?;
    let mut update = pending
        .0
        .lock()
        .unwrap()
        .take()
        .filter(|update| update.version == version)
        .ok_or("待安装的版本已失效，请重新检查更新")?;
    update.timeout = Some(Duration::from_secs(180));
    #[cfg(target_os = "macos")]
    let restart = macos_restart_command()?;
    // Windows NSIS 负责等待或关闭占用安装目录的旧进程，并在安装成功后启动托盘。
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|error| {
            #[cfg(windows)]
            notify_resident(crate::resident::UPDATE_HANDOFF_FAILED);
            eprintln!("更新安装失败：{error}");
            match error {
                Error::Minisign(_)
                | Error::Base64(_)
                | Error::SignatureUtf8(_)
                | Error::SignedVersionMismatch { .. }
                | Error::MissingSignedVersion => "更新包签名或版本验证失败，请重新检查更新".into(),
                Error::Reqwest(_) | Error::Network(_) => "更新下载失败，请检查网络后重试".into(),
                Error::PreviousAppNotRestored(path) => {
                    format!("更新安装失败，原应用保留在 {}", path.display())
                }
                _ => "无法安装更新，请重试或前往发布页下载安装包".into(),
            }
        })?;
    #[cfg(target_os = "macos")]
    {
        let mut restart = restart;
        restart
            .spawn()
            .map_err(|_| "更新已安装，请退出并重新打开 ClipNest")?;
        // 常驻端收到子进程退出码后自行释放菜单栏、快捷键和剪贴板监听。
        app.exit(crate::resident::QUIT_ALL);
    }
    Ok(())
}

/// 复用面板状态管道通知托盘安装程序接管状态，安装程序拉起失败时保留原托盘。
#[cfg(windows)]
fn notify_resident(message: &str) {
    use std::io::Write;

    let mut output = std::io::stdout().lock();
    let _ = writeln!(output, "{message}");
    let _ = output.flush();
}

/// 捕获原安装路径和父子进程，替换后等待两者退出，再通过 Launch Services 打开新应用。
#[cfg(target_os = "macos")]
fn macos_restart_command() -> Result<std::process::Command, String> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    let executable = std::env::current_exe().map_err(|_| "无法读取当前安装路径")?;
    let bundle = executable
        .ancestors()
        .nth(3)
        .filter(|bundle| {
            bundle
                .extension()
                .is_some_and(|extension| extension == "app")
        })
        .ok_or("请先将 ClipNest 安装到应用程序目录")?;
    let resident = unsafe { libc::getppid() };
    if resident <= 1 {
        return Err("请重新打开 ClipNest 后继续更新".into());
    }
    let mut command = Command::new("/bin/sh");
    // 固定脚本仅等待旧进程。PID 和可能含空格的路径始终作为独立参数传入。
    command
        .args([
            "-c",
            r#"
        remaining=300
        while kill -0 "$1" 2>/dev/null || kill -0 "$2" 2>/dev/null; do
            [ "$remaining" -gt 0 ] || exit 1
            remaining=$((remaining - 1))
            /bin/sleep 0.1
        done
        /usr/bin/open -n "$3" --args --updated || exec "$3/Contents/MacOS/ClipNest" --updated
    "#,
            "clipnest-relaunch",
        ])
        .arg(std::process::id().to_string())
        .arg(resident.to_string())
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    Ok(command)
}
