import Foundation

/// Presentation only. Adapters own identity, ordering and authoritative state.
enum ManagedAgentTranscriptRole: String, Equatable, Sendable {
    case user, assistant, thought, tool, status, activity

    static func fromWire(_ value: String) -> Self {
        switch value {
        case "user", "user_message", "user_message_chunk": return .user
        case "assistant", "agent_message", "agent_message_chunk": return .assistant
        case "thought", "thinking", "agent_thought_chunk": return .thought
        case "tool", "tool_call", "tool_call_update", "toolResult", "tool_result": return .tool
        case "tool_output": return .activity
        case "status", "error", "delivery": return .status
        default: return .activity
        }
    }

    var isFoldable: Bool { self == .thought || self == .tool || self == .activity }
}

struct ManagedAgentTranscriptItem: Equatable, Sendable {
    let id: String
    let role: ManagedAgentTranscriptRole
    var text: String
    var title: String
    var detail: String
    var imageData: Data?
    var isStreaming: Bool
    var sentAt: Date?
    var targetDelivered: Bool

    init(id: String, role: ManagedAgentTranscriptRole, text: String, title: String = "",
         detail: String = "", imageData: Data? = nil, isStreaming: Bool = false,
         sentAt: Date? = nil, targetDelivered: Bool = false) {
        self.id = id; self.role = role; self.text = text; self.title = title
        self.detail = detail; self.imageData = imageData; self.isStreaming = isStreaming
        self.sentAt = sentAt; self.targetDelivered = targetDelivered
    }
}

/// Controller-owned state: a reused row never carries expansion across accounts or papers.
struct ManagedAgentTranscriptExpansion {
    private var scope: String?
    private var expanded = Set<String>()

    mutating func bind(scope next: String) {
        guard scope != next else { return }
        scope = next; expanded.removeAll()
    }
    func isExpanded(_ item: ManagedAgentTranscriptItem) -> Bool {
        !item.role.isFoldable || expanded.contains(item.id)
    }
    mutating func toggle(_ item: ManagedAgentTranscriptItem) {
        guard item.role.isFoldable else { return }
        if !expanded.insert(item.id).inserted { expanded.remove(item.id) }
    }
    mutating func retain(ids: Set<String>) { expanded.formIntersection(ids) }
}

/// A preview budget is not a data-retention budget. The reader and Copy All use full text.
enum ManagedAgentTranscriptPreview {
    static let expandedLimit = 12_000
    static let collapsedLimit = 240

    static func text(_ item: ManagedAgentTranscriptItem, expanded: Bool) -> String {
        let limit = item.role.isFoldable && !expanded ? collapsedLimit : expandedLimit
        let prefix = String(item.text.prefix(limit))
        return prefix.count < item.text.count ? prefix + "…" : prefix
    }
    static func isTruncated(_ item: ManagedAgentTranscriptItem, expanded: Bool) -> Bool {
        item.text.count > (item.role.isFoldable && !expanded ? collapsedLimit : expandedLimit)
    }
}
