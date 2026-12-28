use crate::{
    platform,
    resident::{Host, Signal},
};
use tauri::{
    menu::{CheckMenuItem, MenuBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager,
};

/// 同步来自设置页和托盘的登录状态，失败时以注册表的实际值为准。
pub fn sync_login() {
    if let Some(app) = platform::APP.get() {
        if let Some(login) = app.try_state::<CheckMenuItem<tauri::Wry>>() {
            let _ = login.set_checked(platform::get_login_item().enabled);
        }
    }
}

/// 启动 Windows 消息循环，不创建网页。再次启动只通知已有实例展开工具入口。
pub fn run() {
    let host = Host::default();
    let again = host.clone();
    let tray_host = host.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(move |_, args, _| {
            if !args.iter().any(|s| s == "--autostart") {
                let _ = again.control(Signal::Show);
            }
        }))
        .setup(move |app| {
            let _ = platform::APP.set(app.handle().clone());
            let login = CheckMenuItem::with_id(
                app,
                "login",
                "登录时自动启动",
                true,
                platform::get_login_item().enabled,
                None::<&str>,
            )?;
            let menu = MenuBuilder::new(app)
                .text("open", "打开主界面")
                .text("screenshot", "截图")
                .text("screenshot-translate", "截图翻译")
                .text("restore-pins", "恢复鼠标穿透的截图")
                .text("close-pins", "关闭全部贴图")
                .item(&login)
                .separator()
                .text("quit", "退出 ClipNest")
                .build()?;
            app.manage(login);
            let click = tray_host.clone();
            TrayIconBuilder::new()
                .tooltip("ClipNest · 点击展开悬浮窗")
                .icon(
                    app.default_window_icon()
                        .ok_or("缺少 ClipNest 图标")?
                        .clone(),
                )
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(move |_, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        let _ = click.control(Signal::Popup(platform::paste_target()));
                    }
                })
                .build(app)?;
            crate::shortcut::init(tray_host.clone());
            tray_host.listen::<platform::Clipboard>()?;
            if !platform::background_launch() {
                tray_host.control(Signal::Show)?;
            }
            Ok(())
        })
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => {
                let _ = host.control(Signal::Show);
            }
            "screenshot" => {
                let _ = host.control(Signal::Screenshot);
            }
            "screenshot-translate" => {
                let _ = host.control(Signal::ScreenshotTranslate);
            }
            "restore-pins" => {
                let _ = host.control(Signal::RestorePins);
            }
            "close-pins" => {
                let _ = host.control(Signal::ClosePins);
            }
            "login" => {
                if let Err(message) =
                    platform::change_login_item(!platform::get_login_item().enabled)
                {
                    rfd::MessageDialog::new()
                        .set_title("登录项设置失败")
                        .set_description(message)
                        .show();
                }
                sync_login();
                let _ = host.control(Signal::Login);
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("无法启动 Windows 托盘");
}
