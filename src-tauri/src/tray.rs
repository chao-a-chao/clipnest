// macOS 常驻入口只初始化 AppKit 菜单栏和采集线程。窗口、文件工具和网页完全在子进程内运行。
use crate::{
    platform,
    resident::{Host, Signal},
};
use objc2::{
    define_class, msg_send,
    rc::{autoreleasepool, Retained},
    runtime::ProtocolObject,
    sel, DefinedClass, MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSApplicationDelegate, NSEventMask,
    NSEventModifierFlags, NSEventType, NSImage, NSMenu, NSMenuItem, NSSquareStatusItemLength,
    NSStatusBar, NSStatusItem,
};
use objc2_foundation::{ns_string, NSNotification, NSObject, NSObjectProtocol};
use std::cell::OnceCell;

#[derive(Default)]
struct Tray {
    host: Host,
    item: OnceCell<Retained<NSStatusItem>>,
}

define_class!(
    // 委托由主线程持有至事件循环结束。菜单的弱引用在此期间始终有效。
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[ivars = Tray]
    struct Delegate;
    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl NSApplicationDelegate for Delegate {
        /// 创建状态栏按钮并启动一次监听；仅手动打开时需要额外启动控制面板。
        #[unsafe(method(applicationDidFinishLaunching:))]
        fn started(&self, _notification: &NSNotification) {
            let item = NSStatusBar::systemStatusBar().statusItemWithLength(NSSquareStatusItemLength);
            if let Some(button) = item.button(self.mtm()) {
                if let Some(icon) = NSImage::imageWithSystemSymbolName_accessibilityDescription(
                    ns_string!("clipboard"), Some(ns_string!("ClipNest"))
                ) {
                    icon.setTemplate(true);
                    button.setImage(Some(&icon));
                }
                button.setToolTip(Some(ns_string!("ClipNest · 点击展开悬浮窗，右键打开主界面或退出")));
                // clicked: 与下方实现一一对应，目标对象在 app.run() 返回前不会释放。
                unsafe {
                    button.setTarget(Some(self));
                    button.setAction(Some(sel!(clicked:)));
                }
                button.sendActionOn(NSEventMask::LeftMouseUp | NSEventMask::RightMouseUp);
            }
            let _ = self.ivars().item.set(item);
            crate::shortcut::init(self.ivars().host.clone());
            if let Err(error) = self.ivars().host.listen::<platform::Clipboard>() {
                alert("无法启动剪贴板监听", error);
            }
            if !platform::background_launch() {
                self.send(Signal::Show);
            }
        }

        /// 处理用户从访达或启动台再次打开应用的事件，不重复启动监听。
        #[unsafe(method(applicationShouldHandleReopen:hasVisibleWindows:))]
        fn reopen(&self, _app: &NSApplication, _visible: bool) -> bool {
            self.send(Signal::Show);
            false
        }

        /// 状态栏和应用菜单的全退都在 AppKit 主线程清理图标与热键，普通关窗不经过这里。
        #[unsafe(method(applicationWillTerminate:))]
        fn will_terminate(&self, _notification: &NSNotification) {
            crate::shortcut::shutdown();
            if let Some(item) = self.ivars().item.get() {
                NSStatusBar::systemStatusBar().removeStatusItem(item);
            }
        }
    }

    impl Delegate {
        /// 左键切换悬浮窗，不直接呼出主界面；右键与控制键点击仍显示主界面菜单。
        #[unsafe(method(clicked:))]
        fn clicked(&self, _sender: &NSObject) {
            let app = NSApplication::sharedApplication(self.mtm());
            let Some(event) = app.currentEvent() else { return; };
            if event.r#type() != NSEventType::RightMouseUp && !event.modifierFlags().contains(NSEventModifierFlags::Control) {
                self.send(Signal::Popup(platform::paste_target()));
                return;
            }
            let Some(button) = self.ivars().item.get().and_then(|i| i.button(self.mtm())) else { return; };
            let menu = NSMenu::new(self.mtm());
            let title = if self.ivars().host.has_main() {ns_string!("隐藏主界面")} else {ns_string!("打开主界面")};
            // 下列选择器均接收单个菜单项，执行完弹出菜单后即释放临时对象。
            unsafe {
                let toggle = menu.addItemWithTitle_action_keyEquivalent(title, Some(sel!(panel:)), ns_string!(""));
                toggle.setTarget(Some(self));
                let shot = menu.addItemWithTitle_action_keyEquivalent(ns_string!("截图"), Some(sel!(shot:)), ns_string!(""));
                shot.setTarget(Some(self));
                let shot_translate = menu.addItemWithTitle_action_keyEquivalent(ns_string!("截图翻译"), Some(sel!(shotTranslate:)), ns_string!(""));
                shot_translate.setTarget(Some(self));
                let restore = menu.addItemWithTitle_action_keyEquivalent(ns_string!("恢复鼠标穿透的截图"), Some(sel!(restorePins:)), ns_string!(""));
                restore.setTarget(Some(self));
                let close_pins = menu.addItemWithTitle_action_keyEquivalent(ns_string!("关闭全部贴图"), Some(sel!(closePins:)), ns_string!(""));
                close_pins.setTarget(Some(self));
                let login = menu.addItemWithTitle_action_keyEquivalent(ns_string!("登录时自动启动"), Some(sel!(login:)), ns_string!(""));
                login.setTarget(Some(self));
                login.setState(platform::get_login_item().enabled as isize);
                menu.addItem(&NSMenuItem::separatorItem(self.mtm()));
                let quit = menu.addItemWithTitle_action_keyEquivalent(ns_string!("退出 ClipNest"), Some(sel!(quit:)), ns_string!("q"));
                quit.setTarget(Some(self));
            }
            NSMenu::popUpContextMenu_withEvent_forView(&menu, &event, &button);
        }

        /// 右键菜单的显示和隐藏动作只依赖主界面状态，无需面板抢占焦点。
        #[unsafe(method(panel:))]
        fn panel(&self, _sender: &NSMenuItem) {
            self.send(if self.ivars().host.has_main() {Signal::Hide} else {Signal::Show});
        }

        /// 右键菜单直接进入截图选区，不先显示主界面。
        #[unsafe(method(shot:))]
        fn shot(&self, _sender: &NSMenuItem) {
            self.send(Signal::Screenshot);
        }

        /// 右键菜单直接进入截图翻译：框选后自动识别并翻译。
        #[unsafe(method(shotTranslate:))]
        fn shot_translate(&self, _sender: &NSMenuItem) {
            self.send(Signal::ScreenshotTranslate);
        }

        /// 托盘菜单关闭所有固定截图的鼠标穿透，避免穿透后无法点击窗口。
        #[unsafe(method(restorePins:))]
        fn restore_pins(&self, _sender: &NSMenuItem) {
            self.send(Signal::RestorePins);
        }

        /// 托盘菜单关闭所有贴图窗口，穿透或页面无响应时也能清理屏幕。
        #[unsafe(method(closePins:))]
        fn close_pins(&self, _sender: &NSMenuItem) {
            self.send(Signal::ClosePins);
        }

        /// 修改系统登录项并通知已打开的设置页读取真实状态。
        #[unsafe(method(login:))]
        fn login(&self, _sender: &NSMenuItem) {
            if let Err(error) = platform::change_login_item(!platform::get_login_item().enabled) {
                alert("无法设置登录时自动启动",error);
            }
            self.send(Signal::Login);
        }

        /// 主动退出先停用快捷键并让面板完成在途写入，等待子进程时不阻塞主线程。
        #[unsafe(method(quit:))]
        fn quit(&self, _sender: &NSMenuItem) {
            let ready = self.ivars().host.begin_quit();
            crate::shortcut::shutdown();
            if ready {
                NSApplication::sharedApplication(self.mtm()).terminate(None);
            }
        }
    }
);

impl Delegate {
    /// 传递菜单命令，子进程无法启动时直接向用户报告。
    fn send(&self, signal: Signal) {
        if let Err(error) = self.ivars().host.control(signal) {
            alert("无法启动控制面板", error);
        }
    }
}

/// 只在系统操作失败时创建原生错误对话框，不为提示信息启动网页。
fn alert(title: &str, error: impl std::fmt::Display) {
    rfd::MessageDialog::new()
        .set_title(title)
        .set_description(error.to_string())
        .show();
}

/// 在系统主线程启动菜单栏应用，保持无程序坞图标的原有交互。
pub fn run() {
    // 启动时在后台恢复上次记住的风扇设置；需要授权或助手待修复时由面板提示处理。
    std::thread::spawn(crate::thermal::restore_on_launch);
    autoreleasepool(|_| {
        let mtm = MainThreadMarker::new().expect("菜单栏需要主线程");
        let app = NSApplication::sharedApplication(mtm);
        let object = Delegate::alloc(mtm).set_ivars(Tray::default());
        // Delegate 继承 NSObject，调用无参数初始化方法后由 Retained 负责释放。
        let delegate: Retained<Delegate> = unsafe { msg_send![super(object), init] };
        app.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
        app.run();
    });
}
