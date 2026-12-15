import SwiftUI
import AppKit

typealias Object = [String: Any]
let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
let violet = Color(red: 0.41, green: 0.31, blue: 0.92)

enum Bridge {
    static func send(_ action: String, _ payload: Object) throws -> Object {
        let task = Process()
        let stdin = Pipe(), stdout = Pipe()
        let base = Bundle.main.bundleURL.appendingPathComponent("Contents")
        task.executableURL = base.appendingPathComponent("MacOS/node")
        task.arguments = [base.appendingPathComponent("Resources/promptx.cjs").path, "mac-desktop"]
        task.currentDirectoryURL = base.appendingPathComponent("Resources")
        task.standardInput = stdin
        task.standardOutput = stdout
        task.standardError = FileHandle.nullDevice
        let data = try JSONSerialization.data(withJSONObject: ["action": action, "payload": payload])
        try task.run()
        try stdin.fileHandleForWriting.write(contentsOf: data)
        try stdin.fileHandleForWriting.close()
        let response = stdout.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        guard task.terminationStatus == 0, let result = try JSONSerialization.jsonObject(with: response) as? Object
        else { throw CocoaError(.fileReadUnknown) }
        return result
    }
}

@MainActor final class Settings: ObservableObject {
    @Published var connected = false
    @Published var busy = false
    @Published var enabled = false
    @Published var login = false
    @Published var clients: [String] = []
    @Published var switches: [String: Bool] = [:]
    @Published var notice = ""
    @Published var failed = false
    @Published var custom = false
    @Published var endpoint = ""
    @Published var model = ""
    @Published var key = ""
    @Published var hasKey = false
    @Published var api = "responses"
    @Published var history: [[String: String]] = []
    @Published var port = 18789
    private var reading = false
    var optimizer: Object {
        ["mode": custom ? "custom" : "client", "protocol": api, "baseUrl": endpoint, "model": model, "apiKey": key]
    }
    func send(_ action: String, _ payload: Object = [:]) {
        let background = action == "history"
        if busy || (background && reading) { return }
        if background { reading = true } else { busy = true; failed = false; notice = "" }
        DispatchQueue.global(qos: .userInitiated).async {
            let result = (try? Bridge.send(action, payload)) ?? ["error": "无法读取本地服务，请检查应用安装位置。"]
            DispatchQueue.main.async {
                if background {
                    self.reading = false
                    if let rows = result["records"] as? [[String: String]], rows != self.history { self.history = rows }
                    return
                }
                self.busy = false
                if let error = result["error"] as? String {
                    self.failed = true
                    self.notice = error
                    return
                }
                self.notice = result["notice"] as? String ?? ""
                if action == "test" { return }
                self.connected = result["connected"] as? Bool ?? false
                self.enabled = result["enabled"] as? Bool ?? false
                self.login = result["login"] as? Bool ?? false
                self.clients = result["clients"] as? [String] ?? []
                self.switches = result["clientEnabled"] as? [String: Bool] ?? [:]
                self.port = result["port"] as? Int ?? 18789
                if action == "remove" { self.key = ""; self.history = [] }
                if let config = result["optimizer"] as? Object, action == "status" || action == "connect" || payload["optimizer"] != nil {
                    self.custom = (config["mode"] as? String) == "custom"
                    self.api = config["protocol"] as? String ?? "responses"
                    self.endpoint = config["baseUrl"] as? String ?? ""
                    self.model = config["model"] as? String ?? ""
                    self.hasKey = config["hasApiKey"] as? Bool ?? false
                    self.key = ""
                }
            }
        }
    }
}

struct Panel<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 14) { content }
            .padding(18).frame(maxWidth: .infinity, alignment: .leading)
            .background(.background, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(.secondary.opacity(0.16)))
    }
}

struct History: View {
    @ObservedObject var state: Settings
    @State private var selected = ""
    let timer = Timer.publish(every: 3, on: .main, in: .common).autoconnect()
    func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
    var body: some View {
        VStack(alignment: .leading) {
            HStack {
                Text("最近 10 条 · 仅保存在本机").foregroundStyle(.secondary)
                Spacer()
                Button("刷新") { state.send("history") }
            }
            if state.history.isEmpty {
                Text("成功优化后，原文和改写结果会显示在这里。").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HStack(alignment: .top, spacing: 14) {
                    ScrollView {
                        VStack(spacing: 6) {
                            ForEach(state.history.indices, id: \.self) { i in
                                let r = state.history[i]
                                let stamp = r["timestamp"] ?? ""
                                Button { selected = stamp } label: {
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text((r["client"] ?? "").capitalized + "   " + String(stamp.prefix(16)).replacingOccurrences(of: "T", with: " ") + " UTC").font(.caption).foregroundStyle(.secondary)
                                        Text(r["original_prompt"] ?? "").lineLimit(2).multilineTextAlignment(.leading)
                                    }.padding(10).frame(maxWidth: .infinity, alignment: .leading)
                                    .background(violet.opacity(selected == stamp || (selected.isEmpty && i == 0) ? 0.15 : 0.04), in: RoundedRectangle(cornerRadius: 9))
                                }.buttonStyle(.plain)
                            }
                        }
                    }.frame(width: 182)
                    let row = state.history.first(where: { $0["timestamp"] == selected }) ?? state.history[0]
                    ScrollView {
                        VStack(spacing: 12) {
                            ForEach(["original_prompt", "optimized_prompt"], id: \.self) { key in
                                Panel {
                                    HStack {
                                        Text(key == "original_prompt" ? "原始提示词" : "优化后的提示词").font(.headline)
                                        Spacer()
                                        Button("复制") { copy(row[key] ?? "") }.controlSize(.small)
                                    }
                                    Text(row[key] ?? "").textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            if let level = row["level"] {
                                Panel {
                                    Text("模型自检   ·   \(row["task"] ?? "")   \(level)").font(.headline)
                                    ForEach(["意图清晰", "上下文", "约束精确", "语义准确", "可操作"], id: \.self) { dimension in
                                        HStack { Text(dimension); Spacer(); Text(row["check_" + dimension] ?? "未评估").foregroundStyle(violet) }
                                    }
                                    if let text = row["improvements"], !text.isEmpty { Text(text).textSelection(.enabled) }
                                    if let text = row["missing"], !text.isEmpty { Text("待补充  ·  " + text).foregroundStyle(.orange) }
                                }
                            }
                        }
                    }.id(row["timestamp"])
                }
            }
        }.onAppear { state.send("history") }.onReceive(timer) { _ in state.send("history") }
    }
}

struct MainView: View {
    @StateObject var state = Settings()
    @State private var page = 0
    @State private var remove = false
    let tabs = ["优化设置", "优化记录", "应用管理"]
    let icons = ["slider.horizontal.3", "clock.arrow.circlepath", "gearshape"]
    let installationNeeded = Bundle.main.bundlePath.hasPrefix("/Volumes/") || Bundle.main.bundlePath.contains("/AppTranslocation/")
    func client(_ id: String, _ name: String) -> some View {
        let available = state.clients.contains(id)
        return Toggle(isOn: Binding(get: { available && (state.switches[id] ?? false) },
            set: { value in state.send("save", ["clientEnabled": [id: value]]) })) {
                Text(name)
                if !available { Text("未检测到可用配置").font(.caption) }
            }.disabled(!available)
    }
    var setup: some View {
        ScrollView {
            VStack(spacing: 14) {
                Panel {
                    Toggle(isOn: Binding(get: { state.enabled }, set: { state.send("save", ["enabled": $0]) })) {
                        Text("自动优化").font(.headline)
                    }
                    Text("发送前改写主动输入。关闭后恢复直连，保留各客户端的选择。").foregroundStyle(.secondary)
                    Divider()
                    client("codex", "Codex")
                    client("claude", "Claude Code")
                    client("pi", "Pi")
                }
                Panel {
                    Text("改写模型").font(.headline)
                    Picker("", selection: $state.custom) {
                        Text("复用客户端模型").tag(false)
                        Text("独立改写模型").tag(true)
                    }.labelsHidden().pickerStyle(.segmented)
                    if state.custom {
                        Picker("接口", selection: $state.api) {
                            Text("OpenAI Responses").tag("responses")
                            Text("OpenAI Chat Completions").tag("chat")
                            Text("Anthropic Messages").tag("anthropic")
                        }
                        TextField("服务地址，例如 https://example.com/v1", text: $state.endpoint)
                        TextField("模型名称", text: $state.model)
                        SecureField(state.hasKey ? "已保存密钥，留空沿用" : "API Key", text: $state.key)
                        Text("密钥由本机钥匙串保护。测试会发送一条固定示例。").font(.caption).foregroundStyle(.secondary)
                    }
                    HStack {
                        Button("保存模型") { state.send("save", ["optimizer": state.optimizer]) }.buttonStyle(.borderedProminent)
                        if state.custom { Button("测试模型") { state.send("test", ["optimizer": state.optimizer]) } }
                        if state.hasKey { Button("清除密钥") { state.send("save", ["optimizer": ["mode": "client", "clearApiKey": true] as Object]) } }
                    }
                }
            }
        }
    }
    var manage: some View {
        VStack {
            Panel {
                Text("本地服务").font(.headline)
                Text("端口 \(String(state.port))   ·   版本 \(version)").foregroundStyle(.secondary)
                Toggle("登录时启动服务", isOn: Binding(get: { state.login }, set: { state.send("login", ["enabled": $0]) }))
                Text("重新检测会短暂重启网关，请先等待正在进行的请求完成。").font(.caption).foregroundStyle(.secondary)
                Button("重新检测客户端") { state.send("connect") }
                Link("查看 GitHub 发布版本", destination: URL(string: "https://github.com/chenxicore/PromptX/releases")!)
            }
            Panel {
                Text("移除接入").font(.headline)
                Text("请先退出 AI 客户端。移除会恢复直连、关闭网关并取消登录自启，保留本地设置和记录。")
                Button("移除 PromptX 接入", role: .destructive) { remove = true }
            }
            Spacer()
        }.alert("确认恢复直连并移除接入？", isPresented: $remove) {
            Button("取消", role: .cancel) {}
            Button("移除", role: .destructive) { state.send("remove") }
        }
    }
    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Image(nsImage: NSApplication.shared.applicationIconImage).resizable().frame(width: 44, height: 44)
                    Text("PromptX").font(.title2.bold())
                }.padding(.bottom, 16)
                ForEach(tabs.indices, id: \.self) { i in
                    Button { page = i } label: {
                        Label(tabs[i], systemImage: icons[i]).frame(maxWidth: .infinity, alignment: .leading)
                            .padding(11).background(violet.opacity(page == i ? 0.15 : 0), in: RoundedRectangle(cornerRadius: 10))
                    }.buttonStyle(.plain).disabled(!state.connected && i != 0)
                }
                Spacer()
                Text("PromptX  \(version)").foregroundStyle(.secondary)
            }.padding(16).frame(width: 184).background(.thinMaterial)
            Divider()
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text(tabs[page]).font(.title.bold())
                    Spacer()
                    if state.busy { ProgressView().controlSize(.small) }
                    Text(state.enabled ? "优化已开启" : "优化已关闭").foregroundColor(state.enabled ? .green : .secondary)
                }
                if !state.notice.isEmpty { Text(state.notice).foregroundColor(state.failed ? .red : .secondary).textSelection(.enabled) }
                if !state.connected {
                    Panel {
                        if installationNeeded {
                            Text("请先把 PromptX 拖入应用程序文件夹，推出磁盘映像，再打开应用。")
                        } else {
                            Text("连接本机 AI 客户端").font(.headline)
                            Text("接入会安装输入扩展并设置登录时启动本地服务。默认关闭优化。开启后，改写模型会接收输入和最近的对话，可能产生额外费用。")
                            Button("接入客户端") { page = 0; state.send("connect") }.buttonStyle(.borderedProminent)
                        }
                    }
                    Spacer()
                } else if page == 0 { setup } else if page == 1 { History(state: state) } else { manage }
            }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }.toggleStyle(.switch).tint(violet).disabled(state.busy)
        .frame(minWidth: 820, minHeight: 570)
        .onAppear { if !installationNeeded { state.send("status") } }
    }
}

@main struct PromptX: App {
    var body: some Scene {
        Window("PromptX", id: "main") { MainView() }.defaultSize(width: 940, height: 680)
    }
}
