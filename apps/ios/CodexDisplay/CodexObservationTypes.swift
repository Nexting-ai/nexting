import Foundation

/// A Codex subagent (collaboration agent) started from this conversation.
struct CodexSubagentActivity: Codable, Equatable {
    let id: String
    let kind: String
    let parentThreadId: String
    let parentTurnId: String
    let agentThreadId: String
    var agentPath: String?
    var status: String?
    var itemIndex: Int? = nil
    var afterMessageId: String? = nil
    var beforeMessageId: String? = nil

    var displayName: String {
        let leaf = agentPath?.split(separator: "/").last.map(String.init) ?? agentThreadId
        return leaf.replacingOccurrences(of: "_", with: " ")
    }
}

struct CodexTurnWorkStatus: Equatable {
    let visible: Bool
    let animating: Bool
    let title: String
}

/// Read-only metadata inside the Codex tool input envelope (`__codex`).
struct CodexSourceItemMetadata {
    let sourceId: String
    let turnId: String?
    let itemIndex: Int?
    let status: String
    let title: String
    let text: String
    let sourceType: String

    init?(_ json: String) {
        guard let data = json.data(using: .utf8), data.count <= 128 * 1024,
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        let source = root["__codex"] as? [String: Any] ?? root
        guard source["projectionVersion"] as? Int == 2,
              let id = source["sourceId"] as? String, !id.isEmpty else { return nil }
        sourceId = id
        turnId = (source["turnId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        itemIndex = (source["itemIndex"] as? Int).flatMap { $0 >= 0 ? $0 : nil }
        status = source["status"] as? String ?? "unknown"
        title = String((root["title"] as? String ?? "").prefix(200))
        text = String((root["text"] as? String ?? "").prefix(16_384))
        sourceType = String((source["sourceType"] as? String ?? "").prefix(96))
    }
    var isRunning: Bool { status == "inProgress" || status == "running" }
}
