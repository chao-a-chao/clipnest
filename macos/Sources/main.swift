// ClipNest for macOS — 原生外壳：一个 WKWebView 窗口加载内置的网页版资源。
// 无第三方依赖，只用 AppKit + WebKit；构建脚本见 macos/scripts/build-macos.sh。

import AppKit
import WebKit

private let appName = "ClipNest"

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var window: NSWindow?
    private var webView: WKWebView?

    // MARK: - 生命周期

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMainMenu()

        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let config = WKWebViewConfiguration()
        let controller = WKUserContentController()
        controller.add(self, name: "clipnest")
        controller.addUserScript(WKUserScript(
            source: "window.__CLIPNEST_NATIVE__ = { platform: 'macos', version: '\(version)' };",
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
        win.center()
        win.setFrameAutosaveName("ClipNestMainWindow")
        win.makeKeyAndOrderFront(nil)

        self.window = win
        self.webView = web

        loadWeb()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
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

    // MARK: - 原生通道：应用内「检查更新」通过 URLSession 读取线上 version.json

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "clipnest",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }
        if action == "fetchVersion", let urlString = body["url"] as? String, let url = URL(string: urlString) {
            fetchVersion(url: url)
        }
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

    // MARK: - 菜单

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
        viewMenu.addItem(withTitle: "回到主界面", action: #selector(goHome), keyEquivalent: "0")
        viewMenu.addItem(withTitle: "重新载入", action: #selector(reloadPage), keyEquivalent: "r")
        viewItem.submenu = viewMenu
        main.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = main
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
app.setActivationPolicy(.regular)
app.run()
