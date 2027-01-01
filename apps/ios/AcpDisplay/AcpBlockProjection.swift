import Foundation

/// One ACP agent transcript record as the session protocol carries it
/// (`AcpBlock` v1 in apps/web/src/acp-transcript.ts, folded on the computer by
/// packages/bridge/cc-bridge/src/selfhost/acp-transcript.ts).
struct AcpWireBlock: Codable, Equatable {
    let seq: Int
    let kind: String
    var text: String? = nil
    var role: String? = nil
    var mimeType: String? = nil
    var data: String? = nil
    var omitted: String? = nil
    var toolCallId: String? = nil
    var title: String? = nil
    var toolKind: String? = nil
    var status: String? = nil
    /// Raw tool input / output as compact JSON text.
    var input: String? = nil
    var output: String? = nil
    var content: [AcpWireContent]? = nil
    /// "pending" (waiting for the phone) or "denied", with why it was refused.
    var permission: String? = nil
    var permissionReason: String? = nil
    var entries: [AcpWirePlanEntry]? = nil
    var update: String? = nil
    var requestId: String? = nil
    var truncated: Bool? = nil
}

struct AcpWireContent: Codable, Equatable {
    let type: String
    var text: String? = nil
    var mimeType: String? = nil
    var data: String? = nil
    var omitted: String? = nil
    var path: String? = nil
    var oldText: String? = nil
    var newText: String? = nil
    var terminalId: String? = nil
}

struct AcpWirePlanEntry: Codable, Equatable {
    let content: String
    let status: String
    var priority: String? = nil
}

/// A paper line: a record from the computer, or the person's own bubble.
struct AcpPaperLine: Equatable {
    let id: String
    let role: String
    let text: String
    var block: AcpWireBlock? = nil
    var delivery: String? = nil
    var sentAt: Date? = nil
    var reason: String? = nil
}

/// Builds the production ACP paper rows (`ManagedAgentTranscriptItem`) from
/// records. Each engine keeps its production reduction: Kimi Code and OpenCode
/// use the Kimi paper (a tool row plus its output row), Antigravity the same
/// rows worded like its terminal, DeepSeek Harness its own paper (one tool row with everything), and Pi the Pi paper
/// (a titled tool row with one row per output block). Hermes and OpenClaw have
/// no production ACP page and use the Kimi paper.
enum AcpBlockProjection {
    static let engines: Set<String> = ["opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"]
    /// The person's bubbles: `local:<message id>` so taps can name them.
    static let localPrefix = "local:"

    enum Paper { case kimi, antigravity, dsh, pi }

    static func paper(_ engine: String) -> Paper {
        switch engine {
        case "dsh": return .dsh
        case "pi": return .pi
        case "antigravity": return .antigravity
        default: return .kimi
        }
    }

    /// The name production gives each engine; it also selects the cells.
    static func engineTitle(_ engine: String) -> String {
        switch engine {
        case "kimi": return "Kimi Code"
        case "opencode": return "OpenCode"
        case "antigravity": return "Antigravity"
        case "dsh": return "DeepSeek Harness"
        case "pi": return "Pi"
        case "hermes": return "Hermes"
        case "openclaw": return "OpenClaw"
        default: return engine
        }
    }

    private static func copy(_ zh: String, _ en: String) -> String { L10n.isZh ? zh : en }

    /// Pretty JSON as production prints it (sorted keys); other text as is.
    static func pretty(_ json: String) -> String {
        guard let data = json.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { return json }
        return pretty(value: value)
    }

    static func pretty(value: Any) -> String {
        guard JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]),
              let text = String(data: data, encoding: .utf8) else { return String(describing: value) }
        return text
    }

    private static func contentValue(_ item: AcpWireContent) -> [String: Any] {
        var value: [String: Any] = ["type": item.type]
        for (key, field) in [("path", item.path), ("oldText", item.oldText), ("newText", item.newText), ("terminalId", item.terminalId)] {
            if let field { value[key] = field }
        }
        return value
    }

    /// The text a content item shows in a tool's output.
    private static func contentText(_ item: AcpWireContent) -> String {
        switch item.type {
        case "text": return item.text ?? ""
        case "image": return copy("图片", "Image")
        default: return pretty(value: contentValue(item))
        }
    }

    private static func image(_ data: String?) -> Data? { data.flatMap { Data(base64Encoded: $0) } }

    private static func isNativeContext(_ text: String) -> Bool {
        text.hasPrefix("<system-reminder>") && text.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix("</system-reminder>")
    }

    static func rows(lines: [AcpPaperLine], engine: String) -> [ManagedAgentTranscriptItem] {
        let paper = paper(engine)
        return lines.flatMap { line -> [ManagedAgentTranscriptItem] in
            guard let block = line.block else { return plain(line) }
            return records(block, paper: paper)
        }
    }

    /// A line without a record: the person's bubble, or a text event.
    private static func plain(_ line: AcpPaperLine) -> [ManagedAgentTranscriptItem] {
        let role = ManagedAgentTranscriptRole.fromWire(line.role)
        guard role == .user, let delivery = line.delivery else {
            return [.init(id: line.id, role: role, text: line.text)]
        }
        let detail: String
        switch delivery {
        case "waiting": detail = copy("等待电脑连接后发送", "Sends when the computer is back")
        case "unknown": detail = copy("未确认送达，轻点核对", "Not confirmed. Tap to check")
        case "refused", "failed":
            detail = copy("电脑未接受，轻点重试或删除", "Not taken by the computer. Tap to retry or delete")
                + (line.reason.map { "\n" + $0 } ?? "")
        default: detail = ""
        }
        return [.init(id: localPrefix + line.id, role: .user, text: line.text, detail: detail,
                      sentAt: line.sentAt, targetDelivered: ["received", "completed"].contains(delivery))]
    }

    private static func records(_ block: AcpWireBlock, paper: Paper) -> [ManagedAgentTranscriptItem] {
        let id = "acp:\(block.seq)"
        switch block.kind {
        case "user", "assistant", "thought":
            let text = block.text ?? ""
            if block.kind == "user", paper == .kimi || paper == .antigravity, isNativeContext(text) {
                return [.init(id: id, role: .activity, text: text, title: copy("原生上下文", "Native context"))]
            }
            let role: ManagedAgentTranscriptRole = block.kind == "user" ? .user : block.kind == "assistant" ? .assistant : .thought
            return [.init(id: id, role: role, text: text, targetDelivered: role == .user)]
        case "image":
            let role = ManagedAgentTranscriptRole.fromWire(block.role ?? "assistant")
            let data = image(block.data)
            let detail = data != nil ? "" : block.omitted == "too_large"
                ? copy("图片较大，请在电脑上查看", "Large image. View it on the computer")
                : copy("这张图片无法在手机上显示", "This image cannot be shown here")
            return [.init(id: id, role: role, text: copy("图片", "Image"), detail: detail, imageData: data, targetDelivered: role == .user)]
        case "tool":
            switch paper {
            case .kimi: return kimiTool(block, id: id)
            case .antigravity: return antigravityTool(block, id: id)
            case .dsh: return [dshTool(block, id: id)]
            case .pi: return piTool(block, id: id)
            }
        case "plan":
            let entries: [[String: Any]] = (block.entries ?? []).map { entry in
                var value: [String: Any] = ["content": entry.content, "status": entry.status]
                if let priority = entry.priority { value["priority"] = priority }
                return value
            }
            return [activity(id: id, update: ["sessionUpdate": "plan", "entries": entries], paper: paper, wire: "plan")]
        default:
            return [activity(id: id, update: ["sessionUpdate": block.update ?? "unknown"], paper: paper, wire: block.update ?? "activity")]
        }
    }

    /// Native activity the paper does not draw itself, as production shows it.
    private static func activity(id: String, update: [String: Any], paper: Paper, wire: String) -> ManagedAgentTranscriptItem {
        switch paper {
        case .kimi, .antigravity: return .init(id: id, role: .activity, text: pretty(value: update), title: copy("原生活动", "Native activity"))
        case .dsh: return .init(id: id, role: .fromWire(wire), text: pretty(value: update))
        case .pi: return .init(id: id, role: .activity, text: copy("Pi 活动", "Pi activity"), detail: pretty(value: update))
        }
    }

    /// Why a tool waits or did not run, when its permission request says so.
    static func permissionNote(_ block: AcpWireBlock) -> String? {
        if block.permission == "pending" { return copy("等待你批准", "Waiting for your approval") }
        guard block.permission == "denied" else { return nil }
        switch block.permissionReason {
        case "rejected": return copy("你已拒绝这次权限请求", "You declined this permission request")
        case "stopped": return copy("已停止，权限请求已取消", "Stopped; the permission request was cancelled")
        case "ended": return copy("Agent 已结束本轮，权限请求已取消", "The agent ended this turn; the permission request was cancelled")
        default: return copy("手机端不能批准，已拒绝这次权限请求", "Permission requests cannot be approved from the phone; this one was declined")
        }
    }

    /// Kimi paper: the tool row (first title, input, status) and, once the call
    /// produced output, its output row. Arguments the agent echoes into the
    /// content before `rawInput` arrives are not output.
    private static func kimiTool(_ block: AcpWireBlock, id: String) -> [ManagedAgentTranscriptItem] {
        let state = block.status ?? ""
        let input = block.input.map(pretty) ?? ""
        let tool = ManagedAgentTranscriptItem(id: id, role: .tool, text: input,
            title: block.title ?? copy("工具", "Tool"), detail: permissionNote(block) ?? state)
        let rendered = (block.content ?? []).map(contentText).filter { !$0.isEmpty }.joined(separator: "\n")
        let echoesInput: Bool = {
            guard let input = block.input, let data = rendered.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) else { return false }
            return pretty(value: object) == pretty(input)
        }()
        let output = !rendered.isEmpty && !echoesInput ? rendered : (block.output.map(pretty) ?? "")
        let terminal = ["completed", "failed"].contains(state)
        guard terminal || block.output != nil || (block.input != nil && !echoesInput), !output.isEmpty else { return [tool] }
        return [tool, .init(id: id + ":result", role: .activity, text: output.trimmingCharacters(in: .newlines), detail: state)]
    }

    /// The computer sends the first 16 KB of each side of an edit (`ACP_JSON_MAX`).
    private static let editTextLimit = 16 * 1024

    /// Antigravity paper: the Kimi rows, with the step worded as Antigravity's
    /// terminal does and an edit shown as its changed lines.
    private static func antigravityTool(_ block: AcpWireBlock, id: String) -> [ManagedAgentTranscriptItem] {
        var rows = kimiTool(block, id: id)
        let input = block.input?.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        // A step still waiting for the phone, or refused, has not happened.
        let status = block.permission == nil || block.status == "completed" ? block.status ?? "" : "pending"
        rows[0].title = AntigravityToolPresentation.line(title: block.title ?? copy("工具", "Tool"), kind: block.toolKind,
                                                         input: input, status: status).text
        if rows.count > 1, let content = block.content, content.contains(where: { $0.type == "diff" }) {
            rows[1].text = content.map {
                $0.type == "diff" ? AntigravityToolPresentation.diff(path: $0.path, old: $0.oldText, new: $0.newText, cutAt: editTextLimit, input: input) : contentText($0)
            }.filter { !$0.isEmpty }.joined(separator: "\n")
        }
        return rows
    }

    /// DeepSeek Harness paper: one tool row with title, status, input, content and output.
    private static func dshTool(_ block: AcpWireBlock, id: String) -> ManagedAgentTranscriptItem {
        var text = [block.title, block.status].compactMap { $0 }.joined(separator: " · ")
        if let input = block.input { text += "\n" + pretty(input) }
        for item in block.content ?? [] { text += "\n" + contentText(item) }
        if let output = block.output { text += "\n" + pretty(output) }
        return .init(id: id, role: .tool, text: text, title: block.title ?? "", detail: permissionNote(block) ?? block.status ?? "")
    }

    /// Pi paper: "name · status" with the input, then one row per output block.
    private static func piTool(_ block: AcpWireBlock, id: String) -> [ManagedAgentTranscriptItem] {
        let status: (label: String, running: Bool, failed: Bool)? = {
            switch block.status {
            case "pending", "in_progress": return (copy("执行中", "Running"), true, false)
            case "completed": return (copy("完成", "Completed"), false, false)
            case "failed": return (copy("失败", "Failed"), false, true)
            default: return nil
            }
        }()
        let name = block.title ?? ""
        let title = status.map { (name.isEmpty ? "Tool" : name) + " · " + $0.label } ?? name
        var rows: [ManagedAgentTranscriptItem] = [.init(id: id, role: .tool, text: block.input.map(pretty) ?? "", title: title,
            detail: permissionNote(block) ?? "", isStreaming: status?.running == true)]
        var output = block.content ?? []
        if output.isEmpty, let raw = block.output { output = [AcpWireContent(type: "text", text: pretty(raw))] }
        for (index, item) in output.enumerated() {
            let data = item.type == "image" ? image(item.data) : nil
            rows.append(.init(id: id + ":output:\(index)", role: .activity,
                text: item.type == "image" ? (data == nil ? copy("图片暂不可用", "Image unavailable") : "") : contentText(item),
                detail: status?.failed == true ? "failed" : "", imageData: data, isStreaming: status?.running == true))
        }
        return rows
    }
}
