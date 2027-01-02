import Foundation

// Small production types the Codex paper reads, copied without the production
// session model, cloud client and delivery ledger. Field names follow the
// computer bridge's `TranscriptEntry` (packages/bridge/cc-bridge/src/types.ts).

/// A command the Codex app-server parsed out of a shell call (read, list,
/// search). Display only.
struct CodexCommandAction: Codable, Equatable {
    let type: String
    let command: String
    let name: String?
    let path: String?
    let query: String?

    enum CodingKeys: String, CodingKey {
        case type, command, cmd, name, path, query
    }

    init(type: String, command: String, name: String? = nil, path: String? = nil, query: String? = nil) {
        self.type = type
        self.command = command
        self.name = name
        self.path = path
        self.query = query
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        command = (try? c.decode(String.self, forKey: .command))
            ?? (try? c.decode(String.self, forKey: .cmd))
            ?? ""
        name = try? c.decode(String.self, forKey: .name)
        path = try? c.decodeIfPresent(String.self, forKey: .path)
        query = try? c.decodeIfPresent(String.self, forKey: .query)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(command, forKey: .command)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encodeIfPresent(path, forKey: .path)
        try c.encodeIfPresent(query, forKey: .query)
    }
}

/// One file of a Codex patch: path, add/delete/update (with rename target)
/// and its unified diff.
struct CodexFileUpdateChange: Codable, Equatable {
    let path: String
    let kindType: String
    let movePath: String?
    let diff: String

    enum CodingKeys: String, CodingKey { case path, kind, diff }
    enum KindCodingKeys: String, CodingKey {
        case type
        case movePath = "move_path"
    }

    init(path: String, kindType: String, movePath: String? = nil, diff: String) {
        self.path = path
        self.kindType = kindType
        self.movePath = movePath
        self.diff = diff
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = (try? c.decode(String.self, forKey: .path)) ?? ""
        diff = (try? c.decode(String.self, forKey: .diff)) ?? ""
        if let kind = try? c.nestedContainer(keyedBy: KindCodingKeys.self, forKey: .kind) {
            kindType = (try? kind.decode(String.self, forKey: .type)) ?? "update"
            movePath = try? kind.decodeIfPresent(String.self, forKey: .movePath)
        } else {
            kindType = (try? c.decode(String.self, forKey: .kind)) ?? "update"
            movePath = nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(path, forKey: .path)
        try c.encode(diff, forKey: .diff)
        var kind = c.nestedContainer(keyedBy: KindCodingKeys.self, forKey: .kind)
        try kind.encode(kindType, forKey: .type)
        try kind.encodeIfPresent(movePath, forKey: .movePath)
    }
}

/// A user answer to an asynchronous Codex question, quoted above the answer.
struct CodexQuestionReply: Codable, Equatable, Hashable {
    let question: String
    let answer: String
}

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

/// Where an optimistic user message sits before its committed copy arrives.
struct CodexLocalMessagePosition: Codable, Equatable {
    var entryIndex: Int
    var turnId: String? = nil
    var itemIndex: Int? = nil
    var afterMessageId: String? = nil
    var afterActivityId: String? = nil
}

/// Delivery of the person's own message. The open-source app has no cloud
/// queue: a message is on its way, not confirmed, refused, waiting for the
/// connection, or delivered.
enum CodexDeliveryState: String, Codable, Equatable {
    case confirming
    case unconfirmed
    case failedRetryable
    case delivered
    case waitingForConnection
}

struct CodexDeliveryStatus: Codable, Equatable {
    var state: CodexDeliveryState
    var checkAgainAvailable: Bool
    var waitingSince: Date? = nil
    var failureReason: String? = nil
    var handOffUnknown: Bool? = nil

    static let confirming = Self(state: .confirming, checkAgainAvailable: false)
    static let failedRetryable = Self(state: .failedRetryable, checkAgainAvailable: false)
    static let delivered = Self(state: .delivered, checkAgainAvailable: false)
    static func unconfirmed(checkAgainAvailable: Bool = true) -> Self {
        Self(state: .unconfirmed, checkAgainAvailable: checkAgainAvailable)
    }
    static func failedRetryable(reason: String?) -> Self {
        Self(state: .failedRetryable, checkAgainAvailable: false, failureReason: reason)
    }
    static func waitingForConnection(since: Date, handOffUnknown: Bool = false) -> Self {
        Self(state: .waitingForConnection, checkAgainAvailable: false, waitingSince: since,
             handOffUnknown: handOffUnknown ? true : nil)
    }

    var showsSpinner: Bool { state == .confirming }
    var showsStatusCard: Bool {
        switch state {
        case .unconfirmed, .failedRetryable, .waitingForConnection: return true
        case .confirming, .delivered: return false
        }
    }
    var promisesAutomaticReplay: Bool { state == .waitingForConnection }
    var allowsRetry: Bool {
        switch state {
        case .unconfirmed, .failedRetryable: return true
        case .confirming, .delivered, .waitingForConnection: return false
        }
    }
    var allowsDiscard: Bool {
        allowsRetry || (state == .waitingForConnection && handOffUnknown != true)
    }
    var presentationIsHidden: Bool { state == .delivered }
}

/// Late results of a subagent read are dropped after the account changes.
/// The open-source app has one paired computer per session list.
@MainActor enum CodexInterruptStore {
    private(set) static var generation = UUID()
    static func clear() { generation = UUID() }
}

struct CodexOlderPageRequestGate {
    private var isUserScrolling = false
    private var requestedDuringGesture = false

    mutating func beginUserScroll() {
        isUserScrolling = true
        requestedDuringGesture = false
    }

    mutating func endDragging(willDecelerate: Bool) {
        if !willDecelerate { isUserScrolling = false }
    }

    mutating func endDecelerating() {
        isUserScrolling = false
    }

    mutating func cancelUserScroll() {
        isUserScrolling = false
        requestedDuringGesture = false
    }

    mutating func shouldRequest(hasOlder: Bool, visibleItem: Int, total: Int) -> Bool {
        guard isUserScrolling, !requestedDuringGesture, hasOlder, total > 0,
              visibleItem >= max(0, total - 4)
        else { return false }
        requestedDuringGesture = true
        return true
    }
}

enum CodexQuestionPolicy {
    /// Local Skip never dispatches an answer or permission decision.
    static func canDismiss(isMessageAsync: Bool, submitting: Bool, unconfirmed: Bool, available: Bool) -> Bool {
        isMessageAsync || (!submitting && !unconfirmed && available)
    }
}

struct CodexQuestionAnswerDraft: Codable, Equatable {
    var selected: Set<Int> = []
    var otherText = ""
}

/// In-memory draft of an answer card. The open-source paper shows questions
/// read-only; answers go through the session's approval cards.
@MainActor final class CodexQuestionDraftState {
    var answers: [String: CodexQuestionAnswerDraft] = [:]
    var available = true
    var submitting = false
    var unconfirmed = false
    var error: String?
    private(set) var responseId: String

    init(responseId: String = UUID().uuidString) { self.responseId = responseId }

    func beginSubmission() -> Bool {
        guard !unconfirmed else { return false }
        unconfirmed = true
        return true
    }

    func allowRetry() {
        responseId = UUID().uuidString
        unconfirmed = false
        error = nil
    }
}

enum CodexLinkPolicy {
    /// A link to the computer's own loopback address (a dev server the agent
    /// started). It only resolves on the computer.
    static func isLoopbackLink(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
            || host == "0.0.0.0" || host.hasSuffix(".localhost") || host.hasPrefix("127.")
    }
}

enum CodexPaperMetrics {
    static let radiusLG: CGFloat = 16

    /// A text-size change re-renders the paper's cached Markdown.
    @MainActor static func purgeMarkdownCaches() {
        PaperMarkdownRenderer.codex.purgeCachedRenders()
        CodexMarkdownNSRenderer.purgeCachedRenders()
    }
}
