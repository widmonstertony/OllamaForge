import AppKit
import WebKit

// Render the icon at each native scale without downloading artwork.
func icons(_ folder: String) throws {
    for n in [16,32,128,256,512] {
        for scale in [1,2] {
            let px = n * scale
            let bitmap = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:px,pixelsHigh:px,bitsPerSample:8,
                samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep:bitmap)
            let g = NSGraphicsContext.current!.cgContext
            g.scaleBy(x:CGFloat(px)/100,y:CGFloat(px)/100)
            let tile = NSBezierPath(roundedRect:NSRect(x:6,y:6,width:88,height:88),xRadius:21,yRadius:21)
            NSGradient(starting:NSColor(srgbRed:0.17,green:0.54,blue:1,alpha:1),
                       ending:NSColor(srgbRed:0.10,green:0.16,blue:0.76,alpha:1))!.draw(in:tile,angle:-74)
            NSColor.white.setStroke()
            let mark = NSBezierPath()
            mark.lineCapStyle = .round
            mark.lineJoinStyle = .round
            mark.lineWidth = 7
            mark.move(to:NSPoint(x:32,y:45))
            mark.line(to:NSPoint(x:32,y:71))
            mark.line(to:NSPoint(x:48,y:71))
            mark.curve(to:NSPoint(x:48,y:29),controlPoint1:NSPoint(x:79,y:71),controlPoint2:NSPoint(x:79,y:29))
            mark.line(to:NSPoint(x:29,y:29))
            mark.move(to:NSPoint(x:46,y:43))
            mark.line(to:NSPoint(x:53,y:50))
            mark.line(to:NSPoint(x:46,y:57))
            mark.stroke()
            NSGraphicsContext.restoreGraphicsState()
            let name = "icon_\(n)x\(n)" + (scale == 2 ? "@2x" : "") + ".png"
            try bitmap.representation(using:.png, properties:[:])!.write(to:URL(fileURLWithPath:folder).appendingPathComponent(name))
        }
    }
}

final class Desktop: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    let window = NSWindow(contentRect:NSRect(x:0,y:0,width:1120,height:760),
                          styleMask:[.titled,.closable,.miniaturizable,.resizable],backing:.buffered,defer:false)
    let view = WKWebView()
    let label = NSTextField(labelWithString:"正在连接本机 DeepSeek")
    var port: Int?
    var opening = false
    let testing = CommandLine.arguments.contains("--smoke")
    func applicationDidFinishLaunching(_ note: Notification) {
        let bar = NSMenu()
        let main = bar.addItem(withTitle:"DeepSeek",action:nil,keyEquivalent:"")
        let app = NSMenu(title:"DeepSeek")
        main.submenu = app
        app.addItem(withTitle:"重新连接",action:#selector(connect),keyEquivalent:"r").target = self
        app.addItem(withTitle:"关闭窗口",action:#selector(NSWindow.performClose(_:)),keyEquivalent:"w")
        app.addItem(withTitle:"退出 DeepSeek",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        let edit = NSMenu(title:"编辑")
        bar.addItem(withTitle:"编辑",action:nil,keyEquivalent:"").submenu = edit
        for (name,cmd,key) in [("撤销","undo:","z"),("重做","redo:","Z"),("剪切","cut:","x"),
                               ("复制","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")] {
            edit.addItem(withTitle:name,action:Selector(cmd),keyEquivalent:key)
        }
        NSApp.mainMenu = bar
        window.title = "DeepSeek Harness"
        window.minSize = NSSize(width:540,height:440)
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("OllamaForgeHarness")
        view.navigationDelegate = self
        view.uiDelegate = self
        view.configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let host = window.contentView!
        label.alignment = .center
        label.maximumNumberOfLines = 4
        label.lineBreakMode = .byWordWrapping
        for item in [view,label] as [NSView] {
            host.addSubview(item)
            item.translatesAutoresizingMaskIntoConstraints = false
        }
        NSLayoutConstraint.activate([view.leadingAnchor.constraint(equalTo:host.leadingAnchor),
          view.trailingAnchor.constraint(equalTo:host.trailingAnchor),view.topAnchor.constraint(equalTo:host.topAnchor),
          view.bottomAnchor.constraint(equalTo:host.bottomAnchor),label.centerXAnchor.constraint(equalTo:host.centerXAnchor),
          label.centerYAnchor.constraint(equalTo:host.centerYAnchor),label.widthAnchor.constraint(lessThanOrEqualTo:host.widthAnchor,multiplier:0.8)])
        window.makeKeyAndOrderFront(nil)
        if !testing { NSApp.activate(ignoringOtherApps:true) }
        if testing { DispatchQueue.main.asyncAfter(deadline:.now()+45) { exit(2) } }
        connect()
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication) -> Bool { true }
    func fail(_ message:String) {
        opening = false
        label.isHidden = false
        view.isHidden = true
        label.stringValue = message + "\n按 ⌘R 重试"
        if testing { print(message); exit(1) }
    }
    @objc func connect() {
        guard !opening else {return}
        opening = true
        view.isHidden = true
        label.isHidden = false
        label.stringValue = "正在连接本机 DeepSeek"
        guard let root = Bundle.main.infoDictionary?["ForgeRoot"] as? String,
              let node = Bundle.main.infoDictionary?["ForgeNode"] as? String else {return fail("请重新安装应用")}
        let task = Process(), output = Pipe()
        task.executableURL = URL(fileURLWithPath:node)
        task.currentDirectoryURL = URL(fileURLWithPath:root)
        task.arguments = ["macos/deepseek-desktop.mjs","window"]
        var env = ProcessInfo.processInfo.environment
        env["FORGE_DESKTOP_PIPE"] = "1"
        env["PATH"] = URL(fileURLWithPath:node).deletingLastPathComponent().path + ":/opt/homebrew/bin:/usr/local/bin:" + (env["PATH"] ?? "/usr/bin:/bin")
        task.environment = env
        task.standardOutput = output
        task.standardError = FileHandle.nullDevice
        task.terminationHandler = { process in
            let data = output.fileHandleForReading.readDataToEndOfFile()
            DispatchQueue.main.async {
                guard process.terminationStatus == 0, let str = String(data:data,encoding:.utf8),
                      let url = URL(string:str),url.scheme == "http",url.host == "127.0.0.1",let number = url.port,
                      url.user == nil,url.password == nil else {return self.fail("无法连接本机服务　请检查 Harness 安装和端口")}
                self.port = number
                self.view.load(URLRequest(url:url,cachePolicy:.reloadIgnoringLocalCacheData))
            }
        }
        do { try task.run() } catch { fail("找不到 Node 或 OllamaForge 目录　请重新安装应用") }
    }
    func webView(_ webView:WKWebView,decidePolicyFor action:WKNavigationAction,
                 decisionHandler:@escaping (WKNavigationActionPolicy)->Void) {
        guard let u = action.request.url else {return decisionHandler(.cancel)}
        if u.scheme == "http", u.host == "127.0.0.1", u.port == port, u.user == nil, u.password == nil {
            if action.targetFrame == nil { webView.load(action.request); return decisionHandler(.cancel) }
            return decisionHandler(.allow)
        }
        if action.navigationType == .linkActivated && ["https","http"].contains(u.scheme ?? "") && u.host != "127.0.0.1" {
            NSWorkspace.shared.open(u)
        }
        decisionHandler(.cancel)
    }
    func webView(_ webView:WKWebView,didFinish navigation:WKNavigation!) {
        opening = false
        view.isHidden = false
        label.isHidden = true
        if testing { verify(30) }
    }
    func verify(_ left:Int) {
        // Probe control types only, never conversation text or values.
        view.evaluateJavaScript("Boolean(document.querySelector('textarea,[contenteditable=true],[role=textbox]') && document.querySelector('button') && !location.search.includes('token='))") { result,_ in
            if result as? Bool == true {print("WKWebView composer ready");exit(0)}
            if left == 0 {print("Composer not ready");exit(3)}
            DispatchQueue.main.asyncAfter(deadline:.now()+1){self.verify(left-1)}
        }
    }
    func webView(_ webView:WKWebView,didFailProvisionalNavigation navigation:WKNavigation!,withError error:Error) {
        if (error as NSError).code != NSURLErrorCancelled {fail("连接失败　请检查本机服务")}
    }
    func webViewWebContentProcessDidTerminate(_ webView:WKWebView) {fail("页面已退出　后台任务不受影响")}
    func webView(_ webView:WKWebView,runOpenPanelWith parameters:WKOpenPanelParameters,
                 initiatedByFrame frame:WKFrameInfo,completionHandler:@escaping ([URL]?)->Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for:window){completionHandler($0 == .OK ? panel.urls : nil)}
    }
}
if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--iconset" {
    try icons(CommandLine.arguments[2])
} else {
    let app = NSApplication.shared
    let delegate = Desktop()
    app.setActivationPolicy(.regular)
    app.delegate = delegate
    app.run()
}
