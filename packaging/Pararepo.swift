import AppKit
import WebKit
#if canImport(Sparkle)
import Sparkle
#endif

private struct LaunchRecord: Decodable {
    let url: URL
    let build: String
}

private struct LaunchFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private var updateTestHome: String? {
    Bundle.main.object(forInfoDictionaryKey: "PararepoUpdateTestHome") as? String
}

private func runLauncher(_ args: [String]) throws -> Data {
    guard let resources = Bundle.main.resourceURL else {
        throw LaunchFailure(message: "找不到 Pararepo 应用资源。")
    }
    let process = Process()
    let output = Pipe()
    let errors = Pipe()
    process.executableURL = resources.appendingPathComponent("runtime/bin/node")
    process.arguments = [resources.appendingPathComponent("launcher/open.mjs").path] + args
    if let home = updateTestHome {
        var environment = ProcessInfo.processInfo.environment
        environment["HOME"] = home
        environment["PARAREPO_HOME"] = home + "/.pararepo"
        environment["CODEX_HOME"] = home + "/.codex"
        process.environment = environment
    }
    process.standardOutput = output
    process.standardError = errors
    try process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    let details = errors.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        let detail = String(decoding: details, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        throw LaunchFailure(message: detail.isEmpty ? "Pararepo 服务启动失败。" : detail)
    }
    return data
}

@MainActor
private final class Desktop: NSObject, NSApplicationDelegate, WKNavigationDelegate, NSWindowDelegate, WKScriptMessageHandler {
    private let verifyWindow: Bool
    private var window: NSWindow?
    private var webView: WKWebView?
    private var record: LaunchRecord?
    private var startup: Task<Void, Never>?
    private var verifyStatus: Int32 = 1
    private var closing = false
#if canImport(Sparkle)
    private var updaterController: SPUStandardUpdaterController?
    private var updater: SPUUpdater?
    private var waitingForInstallation = false
    private var dashboardStoppedForUpdate = false
#endif
    private let localError = "无法加载本机工作区。"

    init(verifyWindow: Bool) {
        self.verifyWindow = verifyWindow
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard isInstalled else {
            let message = "请将 Pararepo 拖入「应用程序」后打开。若旧版位于个人「应用程序」文件夹，请把新版拖入同一文件夹替换旧版。"
            if verifyWindow {
                FileHandle.standardError.write(Data((message + "\n").utf8))
            } else {
                let alert = NSAlert()
                alert.messageText = "请先安装 Pararepo"
                alert.informativeText = message
                alert.runModal()
            }
            NSApp.terminate(nil)
            return
        }
#if canImport(Sparkle)
        if !verifyWindow {
            startUpdater()
        }
#endif
        installMenus()
        openWindow()
        startup = Task {
            do {
                let data = try await Task.detached { try runLauncher(["--desktop-json"]) }.value
                let value = try JSONDecoder().decode(LaunchRecord.self, from: data)
                guard value.url.scheme == "http", value.url.host == "127.0.0.1", value.url.port != nil,
                      value.url.path.isEmpty || value.url.path == "/", value.url.user == nil, value.url.password == nil,
                      value.url.query == nil, value.url.fragment == nil else {
                    throw LaunchFailure(message: "本机工作区地址无效。")
                }
                record = value
                if !closing { load(value.url) }
            } catch {
                if !closing { failed(error.localizedDescription) }
            }
        }
        if verifyWindow {
            Task {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                if !closing { failed("窗口验证超时。") }
            }
        }
    }

    private var isInstalled: Bool {
        let bundle = Bundle.main.bundleURL.resolvingSymlinksInPath().standardizedFileURL
        let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
        let folders = updateTestHome.map { [$0 + "/Applications"] } ?? ["/Applications", home + "/Applications"]
        return folders.contains { folder in
            let expected = URL(fileURLWithPath: folder, isDirectory: true)
                .resolvingSymlinksInPath()
                .appendingPathComponent("Pararepo.app").standardizedFileURL
            return bundle.path == expected.path
        }
    }

    private func openWindow() {
        let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1160, height: 760),
                             styleMask: [.titled, .closable, .miniaturizable, .resizable],
                             backing: .buffered, defer: false)
        panel.title = "Pararepo"
        panel.titleVisibility = .hidden
        panel.minSize = NSSize(width: 600, height: 460)
        panel.isReleasedWhenClosed = false
        panel.delegate = self
        let content = NSView()
        let progress = NSProgressIndicator()
        progress.translatesAutoresizingMaskIntoConstraints = false
        progress.style = .spinning
        progress.startAnimation(nil)
        content.addSubview(progress)
        NSLayoutConstraint.activate([
            progress.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            progress.centerYAnchor.constraint(equalTo: content.centerYAnchor)
        ])
        panel.contentView = content
        window = panel
        panel.center()
        panel.makeKeyAndOrderFront(nil)
        if !verifyWindow { NSApp.activate(ignoringOtherApps: true) }
    }

    private func load(_ url: URL) {
        let configuration = WKWebViewConfiguration()
#if canImport(Sparkle)
        if updater != nil || verifyWindow {
            configuration.userContentController.add(self, name: "pararepoCheckForUpdates")
        }
#endif
        let web = WKWebView(frame: .zero, configuration: configuration)
        web.navigationDelegate = self
        webView = web
        window?.contentView = web
        web.load(URLRequest(url: url))
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window?.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
#if canImport(Sparkle)
        if dashboardStoppedForUpdate { return .terminateNow }
        if waitingForInstallation { return .terminateCancel }
#endif
        if closing { return .terminateLater }
        closing = true
        Task {
            await startup?.value
            if let build = record?.build {
                do {
                    _ = try await Task.detached { try runLauncher(["--stop", build]) }.value
                } catch {
                    FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
                    verifyStatus = 1
                }
            }
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
#if canImport(Sparkle)
        let origin = message.frameInfo.securityOrigin
        guard !closing, !waitingForInstallation, message.name == "pararepoCheckForUpdates",
              message.webView === webView, message.frameInfo.isMainFrame,
              origin.protocol == "http", origin.host == "127.0.0.1", origin.port == record?.url.port,
              message.body as? String == "check",
              updater?.canCheckForUpdates == true else { return }
        updater?.checkForUpdates()
#endif
    }

    func applicationWillTerminate(_ notification: Notification) {
        if verifyWindow { exit(verifyStatus) }
    }

    private func failed(_ message: String) {
        guard !closing else { return }
        if verifyWindow {
            FileHandle.standardError.write(Data((message + "\n").utf8))
        } else if let window {
            let alert = NSAlert()
            alert.messageText = localError
            alert.informativeText = message
            alert.addButton(withTitle: "关闭")
            alert.beginSheetModal(for: window) { _ in NSApp.terminate(nil) }
            return
        }
        NSApp.terminate(nil)
    }

    private func sameOrigin(_ url: URL?) -> Bool {
        guard let url, let local = record?.url else { return false }
        return url.scheme == local.scheme && url.host == local.host && url.port == local.port
            && url.user == nil && url.password == nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if sameOrigin(navigationAction.request.url) {
            if navigationAction.targetFrame == nil {
                decisionHandler(.cancel)
                webView.load(navigationAction.request)
            } else {
                decisionHandler(.allow)
            }
            return
        }
        if navigationAction.navigationType == .linkActivated,
           let url = navigationAction.request.url, url.scheme == "https" {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(sameOrigin(navigationResponse.response.url) ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleNavigationError(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleNavigationError(error)
    }

    private func handleNavigationError(_ error: Error) {
        let reason = error as NSError
        if reason.domain == NSURLErrorDomain && reason.code == NSURLErrorCancelled { return }
        failed(error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        failed("请重新打开 Pararepo。")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
#if PARAREPO_UPDATE_TEST
        if testingUpdate {
            Task {
                do { try await UpdateTestDriver.testButton(in: webView) }
                catch { FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8)) }
            }
            return
        }
#endif
        guard verifyWindow else { return }
        webView.evaluateJavaScript("document.title") { [weak self] result, error in
            guard let self, !closing else { return }
            guard error == nil, let title = result as? String, !title.isEmpty,
                  window?.isVisible == true, sameOrigin(webView.url),
                  let url = webView.url?.absoluteString else {
                failed("工作区未在应用窗口内加载。")
                return
            }
            if let output = try? JSONSerialization.data(withJSONObject: [
                "visible": true, "title": title, "url": url
            ]) {
                FileHandle.standardOutput.write(output + Data([10]))
                verifyStatus = 0
            }
            NSApp.terminate(nil)
        }
    }

    private func installMenus() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出 Pararepo", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        for (title, action, key) in [("拷贝", "copy:", "c"), ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] {
            editMenu.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
        }
        editItem.submenu = editMenu
        main.addItem(editItem)
        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.windowsMenu = windowMenu
        NSApp.mainMenu = main
    }
}

#if canImport(Sparkle)
extension Desktop: SPUUpdaterDelegate {
#if PARAREPO_UPDATE_TEST
    private var testingUpdate: Bool {
        updateTestHome != nil && CommandLine.arguments.contains("--verify-update")
    }
#endif

    private func startUpdater() {
#if PARAREPO_UPDATE_TEST
        if testingUpdate {
            let testUpdater = SPUUpdater(hostBundle: .main, applicationBundle: .main,
                                         userDriver: UpdateTestDriver(), delegate: self)
            do {
                try testUpdater.start()
                updater = testUpdater
            } catch {
                FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            }
            return
        }
#endif
        let controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: nil)
        updaterController = controller
        updater = controller.updater
    }

    func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem,
                 untilInvokingBlock installHandler: @escaping () -> Void) -> Bool {
        waitingForInstallation = true
        Task {
            await startup?.value
            if let build = record?.build {
                do {
                    _ = try await Task.detached { try runLauncher(["--stop-for-update", build]) }.value
                } catch {
                    // Keep the downloaded update pending and allow the user to retry or quit.
                    waitingForInstallation = false
                    let alert = NSAlert()
                    alert.messageText = "Pararepo 暂时无法安装更新"
                    alert.informativeText = error.localizedDescription
                    alert.addButton(withTitle: "重试")
                    alert.addButton(withTitle: "退出 Pararepo")
                    if alert.runModal() == .alertFirstButtonReturn {
                        _ = self.updater(updater, shouldPostponeRelaunchForUpdate: item, untilInvokingBlock: installHandler)
                    } else {
                        NSApp.terminate(nil)
                    }
                    return
                }
            }
            dashboardStoppedForUpdate = true
            waitingForInstallation = false
            installHandler()
        }
        return true
    }
}
#endif

@main
private struct PararepoApplication {
    @MainActor
    static func main() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        if arguments == ["--no-open"] || arguments.first == "--stop" {
            do {
                FileHandle.standardOutput.write(try runLauncher(arguments))
            } catch {
                FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
                exit(1)
            }
            return
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let desktop = Desktop(verifyWindow: arguments == ["--verify-window"])
        app.delegate = desktop
        app.run()
        withExtendedLifetime(desktop) {}
    }
}
