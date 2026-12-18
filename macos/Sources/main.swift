// ClipNest for macOS — 原生外壳：一个 WKWebView 控制面板 + 菜单栏图标（LSUIElement）。
// 无第三方依赖，只用 AppKit + WebKit + ServiceManagement；构建脚本见 macos/scripts/build-macos.sh。

import AppKit
import WebKit
import ServiceManagement

private let appName = "ClipNest"
private let kOpenApplicationEventID: AEEventID = 0x6F617070   // 'oapp'
private let kPropDataKeyword: AEKeyword = 0x70726474          // 'prdt'
private let kLaunchedAsLoginItemKeyword: AEKeyword = 0x6C676974 // 'lgit'

struct LoginItemError: Error {
    let message: String
}

/// 登录时自动启动（SMAppService.mainApp，macOS 13+）。
enum LoginItem {
    static var isEnabled: Bool { SMAppService.mainApp.status == .enabled }

    static var statusKey: String {
        switch SMAppService.mainApp.status {
        case .enabled: return "enabled"
        case .notRegistered: return "notRegistered"
        case .requiresApproval: return "requiresApproval"
        case .notFound: return "notFound"
        @unknown default: return "unknown"
        }
    }

    static func setEnabled(_ enabled: Bool) -> Result<Bool, LoginItemError> {
        do {
            if enabled {
                if SMAppService.mainApp.status != .enabled { try SMAppService.mainApp.register() }
            } else {
                if SMAppService.mainApp.status != .notRegistered { try SMAppService.mainApp.unregister() }
            }
            return .success(isEnabled)
        } catch {
            return .failure(LoginItemError(message: "无法设置登录时自动启动：\(error.localizedDescription)。请确认 ClipNest 已拖入「应用程序」文件夹，并从那里打开后再试。"))
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var window: NSWindow?
    private var webView: WKWebView?
    private var statusItem: NSStatusItem?

    // MARK: - 生命周期

    func applicationDidFinishLaunching(_ notification: Notification) {
        // 菜单栏应用：不在程序坞（Dock）显示图标，只在屏幕顶部菜单栏右侧显示小图标。
        NSApp.setActivationPolicy(.accessory)
        buildMainMenu()

        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let config = WKWebViewConfiguration()
        let controller = WKUserContentController()
        controller.add(self, name: "clipnest")
        controller.addUserScript(WKUserScript(
            source: "window.__CLIPNEST_NATIVE__ = { platform: 'macos', version: '\(version)' }; (function () { function mark() { if (document.documentElement) document.documentElement.classList.add('native-app'); } if (document.documentElement) mark(); else document.addEventListener('DOMContentLoaded', mark); })();",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        config.userContentController = controller
        config.websiteDataStore = .default()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false

        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = appName
        win.minSize = NSSize(width: 980, height: 660)
        win.contentView = web
        win.delegate = self
        win.isReleasedWhenClosed = false
        win.center()
        win.setFrameAutosaveName("ClipNestMainWindow")

        self.window = win
        self.webView = web

        setupStatusItem()
        loadWeb()

        // 从启动台 / 应用程序 / 访达打开（或已在运行时再点一次）→ 自动展开控制面板；
        // 通过「登录时自动启动」拉起 → 只在菜单栏后台待命，不弹出面板。
        if !Self.launchedInBackground() {
            showPanel()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        // 关闭面板只隐藏到菜单栏，不退出应用。
        false
    }

    /// 再次打开已在运行的应用（启动台 / 应用程序 / 访达双击）时展开控制面板。
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showPanel()
        return false
    }

    /// 是否为「登录时自动启动」拉起的后台启动。
    private static func launchedInBackground() -> Bool {
        let args = CommandLine.arguments
        if args.contains("--autostart") || args.contains("--background") { return true }
        // ServiceManagement / 登录项以登录项方式启动时，初始的 open application 事件会带 lgit 参数。
        if let event = NSAppleEventManager.shared().currentAppleEvent, event.eventID == kOpenApplicationEventID {
            if event.paramDescriptor(forKeyword: kLaunchedAsLoginItemKeyword) != nil { return true }
            if let prop = event.paramDescriptor(forKeyword: kPropDataKeyword), prop.enumCodeValue == kLaunchedAsLoginItemKeyword {
                return true
            }
        }
        // 兜底：部分系统版本的 SMAppService 登录项可能不带 lgit 参数；若已开启登录时自动启动，
        // 且本次启动发生在用户登录会话开始后的很短时间内，也按后台启动处理（避免每次登录弹面板）。
        // 已开启登录项时应用在登录后已驻留菜单栏，用户此时再点图标走的是 reopen，不受此判断影响。
        if LoginItem.isEnabled, let sessionStart = consoleSessionStart() {
            let age = Date().timeIntervalSince(sessionStart)
            if age >= 0 && age < loginLaunchWindow { return true }
        }
        return false
    }

    private static let loginLaunchWindow: TimeInterval = 120

    /// 当前用户图形登录会话（console）的开始时间，来自 utmpx（与 `who` 相同，无需权限）。
    private static func consoleSessionStart() -> Date? {
        let user = NSUserName()
        setutxent()
        defer { endutxent() }
        var latest: Date?
        while let record = getutxent() {
            let entry = record.pointee
            guard Int32(entry.ut_type) == USER_PROCESS,
                  fixedCString(entry.ut_line) == "console",
                  fixedCString(entry.ut_user) == user else { continue }
            let at = Date(timeIntervalSince1970: TimeInterval(entry.ut_tv.tv_sec) + TimeInterval(entry.ut_tv.tv_usec) / 1_000_000)
            if latest.map({ at > $0 }) ?? true { latest = at }
        }
        return latest
    }

    private static func fixedCString<T>(_ tuple: T) -> String {
        withUnsafeBytes(of: tuple) { raw in
            let bytes = raw.prefix { $0 != 0 }
            return String(decoding: bytes, as: UTF8.self)
        }
    }

    // MARK: - 菜单栏图标

    private func setupStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = item.button {
            let config = NSImage.SymbolConfiguration(pointSize: 15, weight: .medium)
            var image: NSImage?
            if let symbol = NSImage(systemSymbolName: "clipboard", accessibilityDescription: "ClipNest")?.withSymbolConfiguration(config) {
                image = symbol
            } else if let symbol = NSImage(systemSymbolName: "doc.on.clipboard", accessibilityDescription: "ClipNest")?.withSymbolConfiguration(config) {
                image = symbol
            } else {
                image = NSImage(named: NSImage.applicationIconName)
            }
            image?.isTemplate = true
            button.image = image
            button.toolTip = "ClipNest · 点击展开控制面板，右键查看更多"
            button.target = self
            button.action = #selector(statusItemClicked(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
        statusItem = item
    }

    @objc private func statusItemClicked(_ sender: Any?) {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
            showStatusMenu()
        } else {
            togglePanel()
        }
    }

    private func showStatusMenu() {
        guard let item = statusItem, let button = item.button else { return }
        let menu = NSMenu()
        let panelItem = NSMenuItem(
            title: (window?.isVisible ?? false) ? "隐藏控制面板" : "打开控制面板",
            action: #selector(togglePanelAction),
            keyEquivalent: ""
        )
        panelItem.target = self
        menu.addItem(panelItem)

        let loginItem = NSMenuItem(title: "登录时自动启动", action: #selector(toggleLoginItemAction), keyEquivalent: "")
        loginItem.target = self
        loginItem.state = LoginItem.isEnabled ? .on : .off
        menu.addItem(loginItem)

        menu.addItem(.separator())
        let quitItem = NSMenuItem(title: "退出 \(appName)", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.height + 5), in: button)
    }

    // MARK: - 控制面板显示 / 隐藏

    private func showPanel() {
        guard let win = window else { return }
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
    }

    private func hidePanel() {
        window?.orderOut(nil)
    }

    private func togglePanel() {
        guard let win = window else { return }
        if win.isVisible && NSApp.isActive {
            hidePanel()
        } else {
            showPanel()
        }
    }

    @objc private func togglePanelAction() {
        togglePanel()
    }

    @objc private func toggleLoginItemAction() {
        let target = !LoginItem.isEnabled
        if case .failure(let error) = LoginItem.setEnabled(target) {
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "无法设置登录时自动启动"
            alert.informativeText = error.message
            alert.addButton(withTitle: "好")
            alert.runModal()
        }
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // 点红色关闭按钮只隐藏面板，应用继续在菜单栏待命。
        hidePanel()
        return false
    }

    // MARK: - 加载内置网页

    private func webDirectory() -> URL? {
        Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true)
    }

    private func loadWeb() {
        guard let dir = webDirectory() else {
            showMissingResourcesAlert()
            return
        }
        let index = dir.appendingPathComponent("index.html")
        guard FileManager.default.fileExists(atPath: index.path) else {
            showMissingResourcesAlert()
            return
        }
        webView?.loadFileURL(index, allowingReadAccessTo: dir)
    }

    private func showMissingResourcesAlert() {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "未找到内置网页资源"
        alert.informativeText = "ClipNest.app 内的 Resources/web 不完整，请重新下载安装包。"
        alert.addButton(withTitle: "退出")
        alert.runModal()
        NSApp.terminate(nil)
    }

    // MARK: - 导航策略：站内 file 页面留在窗口内，http(s) / mailto 交给默认浏览器

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "http" || scheme == "https" || scheme == "mailto" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if url.isFileURL {
                webView.load(URLRequest(url: url))
            } else {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    // MARK: - 原生通道：检查更新 / 本机工具（解压、压缩、哈希、选择文件）/ 登录项

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "clipnest",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }
        let callId = body["callId"] as? String ?? ""

        switch action {
        case "fetchVersion":
            if let urlString = body["url"] as? String, let url = URL(string: urlString) {
                fetchVersion(url: url)
            }
        case "getLoginItem":
            resolveCall(callId, payload: ["enabled": LoginItem.isEnabled, "status": LoginItem.statusKey])
        case "setLoginItem":
            let enabled = body["enabled"] as? Bool ?? false
            switch LoginItem.setEnabled(enabled) {
            case .success(let on):
                resolveCall(callId, payload: ["enabled": on, "status": LoginItem.statusKey])
            case .failure(let error):
                resolveCall(callId, error: error.message)
            }
        case "pickArchive":
            pickArchive(callId: callId)
        case "pickFile":
            pickFile(callId: callId)
        case "pickFolder":
            pickFolder(callId: callId)
        case "chooseFolder":
            chooseFolder(callId: callId)
        case "listArchive":
            guard let path = body["path"] as? String else { resolveCall(callId, error: "缺少文件路径"); return }
            DispatchQueue.global(qos: .userInitiated).async {
                switch ArchiveTools.listEntries(archive: path) {
                case .success(let entries):
                    let preview = Array(entries.prefix(500))
                    self.resolveCall(callId, payload: ["entries": preview, "total": entries.count])
                case .failure(let error):
                    self.resolveCall(callId, error: error.message)
                }
            }
        case "extractArchive":
            guard let path = body["path"] as? String, let dest = body["dest"] as? String else {
                resolveCall(callId, error: "缺少压缩包或目标路径")
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                switch ArchiveTools.extract(archive: path, to: dest) {
                case .success(let result):
                    self.resolveCall(callId, payload: ["dest": result.dest, "files": result.files])
                case .failure(let error):
                    self.resolveCall(callId, error: error.message)
                }
            }
        case "hashFile":
            guard let path = body["path"] as? String else { resolveCall(callId, error: "缺少文件路径"); return }
            DispatchQueue.global(qos: .userInitiated).async {
                switch ArchiveTools.hashes(file: path) {
                case .success(let hashes):
                    self.resolveCall(callId, payload: [
                        "name": hashes.name,
                        "size": hashes.size,
                        "md5": hashes.md5,
                        "sha1": hashes.sha1,
                        "sha256": hashes.sha256,
                        "sha512": hashes.sha512
                    ])
                case .failure(let error):
                    self.resolveCall(callId, error: error.message)
                }
            }
        case "zipFolder":
            guard let path = body["path"] as? String else { resolveCall(callId, error: "缺少文件夹路径"); return }
            DispatchQueue.global(qos: .userInitiated).async {
                switch ArchiveTools.zipFolder(path) {
                case .success(let result):
                    self.resolveCall(callId, payload: [
                        "path": result.path,
                        "name": URL(fileURLWithPath: result.path).lastPathComponent,
                        "size": result.size
                    ])
                case .failure(let error):
                    self.resolveCall(callId, error: error.message)
                }
            }
        case "reveal":
            if let path = body["path"] as? String, FileManager.default.fileExists(atPath: path) {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            }
            resolveCall(callId)
        default:
            break
        }
    }

    private func resolveCall(_ callId: String, payload: Any? = nil, error: String? = nil) {
        let object: [String: Any] = [
            "id": callId,
            "payload": payload ?? NSNull(),
            "error": error ?? NSNull()
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.__clipnestNativeResolve && window.__clipnestNativeResolve(\(json));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func fileInfo(for url: URL) -> [String: Any] {
        let size = ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber)?.int64Value ?? 0
        return ["path": url.path, "name": url.lastPathComponent, "size": size]
    }

    private func pickArchive(callId: String) {
        let panel = NSOpenPanel()
        panel.title = "选择压缩包"
        panel.message = "支持 ZIP、RAR、7Z、TAR、GZ、BZ2、XZ、TGZ、CAB、ISO 等常见格式"
        panel.prompt = "选择"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else {
            resolveCall(callId, payload: NSNull())
            return
        }
        var info = fileInfo(for: url)
        info["defaultDest"] = ArchiveTools.defaultDestination(for: url.path)
        resolveCall(callId, payload: info)
    }

    private func pickFile(callId: String) {
        let panel = NSOpenPanel()
        panel.title = "选择要校验的文件"
        panel.message = "将在本机分块读取并计算 MD5、SHA-1、SHA-256、SHA-512"
        panel.prompt = "选择"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else {
            resolveCall(callId, payload: NSNull())
            return
        }
        resolveCall(callId, payload: fileInfo(for: url))
    }

    private func pickFolder(callId: String) {
        let panel = NSOpenPanel()
        panel.title = "选择要压缩的文件夹"
        panel.message = "将在文件夹旁边生成同名 .zip"
        panel.prompt = "选择"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else {
            resolveCall(callId, payload: NSNull())
            return
        }
        resolveCall(callId, payload: ["path": url.path, "name": url.lastPathComponent])
    }

    private func chooseFolder(callId: String) {
        let panel = NSOpenPanel()
        panel.title = "选择解压位置"
        panel.prompt = "选择"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else {
            resolveCall(callId, payload: NSNull())
            return
        }
        resolveCall(callId, payload: ["path": url.path])
    }

    private func fetchVersion(url: URL) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 12)
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            var payload = "null"
            if let data = data,
               let text = String(data: data, encoding: .utf8),
               (try? JSONSerialization.jsonObject(with: data)) is [String: Any] {
                payload = text
            }
            DispatchQueue.main.async {
                let js = "window.__clipnestResolveVersion && window.__clipnestResolveVersion(\(payload));"
                self?.webView?.evaluateJavaScript(js, completionHandler: nil)
            }
        }.resume()
    }

    // MARK: - 菜单（快捷键用：⌘C / ⌘V / ⌘Q 等）

    private func buildMainMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 \(appName)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 \(appName)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 \(appName)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        viewMenu.addItem(withTitle: "打开控制面板", action: #selector(showPanelAction), keyEquivalent: "0")
        viewMenu.addItem(withTitle: "回到主界面", action: #selector(goHome), keyEquivalent: "")
        viewMenu.addItem(withTitle: "重新载入", action: #selector(reloadPage), keyEquivalent: "r")
        viewItem.submenu = viewMenu
        main.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "关闭面板", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = main
    }

    @objc private func showPanelAction() {
        showPanel()
    }

    @objc private func reloadPage() {
        webView?.reload()
    }

    @objc private func goHome() {
        guard let dir = webDirectory() else { return }
        let index = dir.appendingPathComponent("index.html")
        if FileManager.default.fileExists(atPath: index.path) {
            webView?.loadFileURL(index, allowingReadAccessTo: dir)
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
