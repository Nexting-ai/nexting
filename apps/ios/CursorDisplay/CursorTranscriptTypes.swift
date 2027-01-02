import Foundation

struct CursorTodo: Identifiable, Equatable, Sendable {
    var id: String
    var text: String
    var completed: Bool
}

struct CursorTask: Identifiable, Equatable, Sendable {
    var id: String
    var title: String
    var status: String
    var detail: String?
}

struct CursorTranscriptBlock: Identifiable, Equatable, Sendable {
    enum Kind: String, Sendable {
        case user, assistant, thought, tool, system, plan, task, artifact
    }
    var id: String
    var kind: Kind
    var text: String
    var toolName: String?
    /// The tool’s file label. The session protocol supplies only a basename.
    var toolPath: String? = nil
    /// Optional opaque identity for same-named files. Without a key the label is the identity.
    var toolPathKey: String? = nil
    var toolCommand: String? = nil
    var additions: Int = 0
    var deletions: Int = 0
    var isStreaming: Bool = false
    var sending: Bool = false
    var failed: Bool = false
    /// Waiting for the phone's network: status card, Delete, no Retry.
    var waiting: Bool = false
    var canRetry: Bool = false
    var hiddenOnOfficialWindow: Bool = false
    var media: [CursorTranscriptPresentation.CursorPaintedMedia]? = nil
    var intentId: String? = nil
    var deliveryText: String? = nil
    var checkDelivery: Bool = false
    var sentAt: Date? = nil
    var handoffConfirmed: Bool = false
    /// Sequence of the event that created the block: the bounded paper
    /// window unloads and attaches whole events.
    var sequence: Int? = nil
    /// The event's session, including when source history appears beside its CLI continuation.
    var sourceSessionId: String? = nil
}
