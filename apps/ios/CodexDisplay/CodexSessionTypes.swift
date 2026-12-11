import Foundation

// Display types of the production Codex paper (production CodexSessionTypes.swift),
// without the session model. The open-source app builds `CodexBlock` rows from
// the computer's transcript records in CodexBlockProjection.swift.

enum CodexActivityPhase: String, Equatable {
    case idle
    case working
    case thinking
    case writing
    case reading
    case searching
    case listing
    case runningCommand
    case editing
    /// A transient stream retry, distinct from generic work.
    case reconnecting

    init(rawBridgeValue: String?) {
        guard let rawBridgeValue,
              let phase = CodexActivityPhase(rawValue: rawBridgeValue) else {
            self = .working
            return
        }
        self = phase
    }
}

struct CodexActivityState: Equatable {
    var phase: CodexActivityPhase
    var active: Bool
    var summary: String? = nil
    var count: Int? = nil
    var stepCurrent: Int? = nil
    var stepTotal: Int? = nil
    var filesChanged: Int? = nil
    var added: Int? = nil
    var removed: Int? = nil
    var actionSummary: String? = nil
    var sourceLocale: String? = nil
    /// Official Mac timestamp for this activity key. Phone elapsed uses this
    /// only — never a local Date() invented for a missing field.
    var startedAt: Date? = nil

    var isActive: Bool {
        active && phase != .idle
    }

    /// Official Desktop turn card: live command, or the step/diff chrome
    /// that stays up while Desktop is thinking after tools.
    var showsOfficialLiveBox: Bool {
        guard isActive else { return false }
        switch phase {
        case .runningCommand, .reading, .searching, .listing, .editing:
            return true
        default:
            return stepTotal != nil || (filesChanged ?? 0) > 0 || !(actionSummary ?? "").isEmpty
        }
    }
}

enum CodexPromptKind {
    case permission
    case question
}

enum CodexPromptRoute {
    case runner(controlRequestId: String)
    case term(termId: String, promptId: String)
}

struct CodexPromptOption: Identifiable {
    let id: Int
    let label: String
    let selected: Bool
    /// Typed app-server result fragment for this choice. Terminal prompts leave
    /// this nil and continue routing by option index.
    let response: [String: Any]?
    let denies: Bool

    init(
        id: Int,
        label: String,
        selected: Bool,
        response: [String: Any]? = nil,
        denies: Bool = false
    ) {
        self.id = id
        self.label = label
        self.selected = selected
        self.response = response
        self.denies = denies
    }
}

/// The chat card describes the actual request. The option payload and routing stay on CodexPrompt.
struct CodexApprovalSummary: Equatable {
    struct Field: Equatable { let label: String; let value: String }
    let heading: String
    let reason: String?
    let fields: [Field]
    let rawDetails: String

    init(heading: String, detail: String?) {
        self.heading = heading
        reason = nil
        rawDetails = detail ?? ""
        fields = rawDetails.isEmpty ? [] : [.init(label: L10n.isZh ? "请求内容" : "Requested action", value: rawDetails)]
    }

    init?(method: String?, params: [String: Any]) {
        func title(_ zh: String, _ en: String) -> String { L10n.isZh ? zh : en }
        func describe(_ value: Any?) -> String? {
            guard let value, !(value is NSNull) else { return nil }
            if let text = value as? String { return text.isEmpty ? nil : text }
            guard JSONSerialization.isValidJSONObject(value),
                  let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
            else { return String(describing: value) }
            return String(decoding: data, as: UTF8.self)
        }
        let permissionNames = [
            "network": title("网络", "Network"), "fileSystem": title("文件系统", "File system"),
            "read": title("读取", "Read"), "write": title("写入", "Write"),
            "enabled": title("启用", "Enabled"), "host": title("主机", "Host"), "protocol": title("协议", "Protocol")
        ]
        func scope(_ value: Any) -> String {
            if let map = value as? [String: Any], !map.isEmpty {
                return map.keys.sorted().compactMap { key in
                    map[key].map { (permissionNames[key] ?? key) + " · " + scope($0) }
                }.joined(separator: "\n")
            }
            if let list = value as? [Any], !list.isEmpty { return list.map(scope).joined(separator: "\n") }
            if let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
                return number.boolValue ? title("是", "Yes") : title("否", "No")
            }
            return describe(value) ?? "—"
        }
        var items: [Field] = []
        func append(_ name: String, _ value: Any?) {
            if let text = describe(value) { items.append(.init(label: name, value: text)) }
        }
        func appendScope(_ name: String, _ value: Any?) {
            guard let value, !(value is NSNull) else { return }
            items.append(.init(label: name, value: scope(value)))
        }
        switch method {
        case "item/commandExecution/requestApproval":
            heading = title("允许执行这条命令？", "Allow this command?")
            append(title("命令", "Command"), params["command"])
        case "item/fileChange/requestApproval":
            heading = title("允许修改文件？", "Allow file changes?")
            if let changes = params["changes"] as? [String: Any], !changes.isEmpty {
                append(title("涉及文件", "Affected files"), changes.keys.sorted().joined(separator: "\n"))
            }
            append(title("写入范围", "Write access"), params["grantRoot"])
        case "item/permissions/requestApproval":
            heading = title("允许访问这些资源？", "Grant this access?")
            appendScope(title("请求的权限", "Requested permissions"), params["permissions"])
        default: return nil
        }
        append(title("工作目录", "Working folder"), params["cwd"])
        appendScope(title("网络访问", "Network access"), params["networkApprovalContext"])
        appendScope(title("附加权限", "Additional permissions"), params["additionalPermissions"])
        appendScope(title("执行策略变更", "Execution policy change"), params["proposedExecpolicyAmendment"])
        appendScope(title("网络策略变更", "Network policy changes"), params["proposedNetworkPolicyAmendments"])
        reason = describe(params["reason"])
        fields = items
        rawDetails = describe(params) ?? ""
    }
}

struct CodexPrompt: Identifiable {
    let id: String
    let route: CodexPromptRoute
    let kind: CodexPromptKind
    let title: String
    let detail: String?
    let options: [CodexPromptOption]
    let multiSelect: Bool
    let input: CCJSON?
    let questionText: String?
    /// Stable across a retry of the same visible card, making phone submissions
    /// idempotent on the computer.
    let responseId: String
    var approval: CodexApprovalSummary? = nil
}

enum CodexConfirmingPolicy {
    /// Official Confirming is one sentence per turn that replaces in place.
    static func compact(_ blocks: [CodexBlock]) -> [CodexBlock] {
        var result: [CodexBlock] = []
        var turn: [CodexBlock] = []
        func flush() {
            let last = turn.lastIndex { $0.kind == .reasoningSummary }
            for (index, block) in turn.enumerated() {
                if block.kind == .reasoningSummary, index != last { continue }
                result.append(block)
            }
            turn.removeAll(keepingCapacity: true)
        }
        for block in blocks {
            if block.kind == .user || block.kind == .queuedUser {
                flush()
            }
            turn.append(block)
        }
        flush()
        return result
    }
}

/// Codex App shows a turn's generated images as one gallery after the turn's
/// final answer (`generated-image-output-visibility`), not where the generation
/// happened mid-turn. The turn's "Processed" footer follows the gallery.
enum CodexGeneratedImagePolicy {
    static let subtype = "codex_generated_image"

    static func placeAtTurnEnd(_ blocks: [CodexBlock]) -> [CodexBlock] {
        guard blocks.contains(where: \.isGeneratedImage) else { return blocks }
        var result: [CodexBlock] = []
        var turn: [CodexBlock] = []
        func flush() {
            var images = turn.filter(\.isGeneratedImage)
            guard !images.isEmpty else {
                result.append(contentsOf: turn)
                turn.removeAll(keepingCapacity: true)
                return
            }
            var rest = turn.filter { !$0.isGeneratedImage }
            if let answer = rest.lastIndex(where: { $0.kind == .assistant }),
               let stats = rest[answer].statsLine {
                rest[answer].statsLine = nil
                images[images.count - 1].statsLine = stats
                // The goal footnote travels with the "Processed" footer.
                images[images.count - 1].goalAchievedText = rest[answer].goalAchievedText
                rest[answer].goalAchievedText = nil
            }
            result.append(contentsOf: rest)
            result.append(contentsOf: images)
            turn.removeAll(keepingCapacity: true)
        }
        for block in blocks {
            if block.kind == .user || block.kind == .queuedUser { flush() }
            turn.append(block)
        }
        flush()
        return result
    }
}

/// An image attached to an optimistic user message: the phone's own bytes
/// (the outbox copy), painted until the canonical image row replaces it.
/// Identity is the outbox attachment id; the bytes never change for an id.
struct CodexPendingImage: Equatable {
    let id: String
    let filename: String
    let mediaType: String
    let data: Data

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
}

struct CodexBlock: Identifiable {
    enum Kind {
        case user
        case queuedUser
        case assistant
        case thinking
        /// Official Codex gray box: reasoning.summary text only.
        case reasoningSummary
        case toolUse
        case toolResult
        case image
        case fileChange
        case system
        /// Local-only placeholder for a voice message being transcribed (STT in
        /// flight). Rendered as a distinct "ghost" bubble, NOT a `.user` text
        /// bubble, and excluded from the working/active derivation so it never
        /// paints the agent working row — the agent isn't working yet, the phone
        /// is. Becomes `.user` once STT completes or fails.
        case voicePending
    }

    var id: String
    var kind: Kind
    var text: String
    var toolName: String?
    var preparedToolPresentation: CodexPreparedToolPresentation? = nil
    var media: CCTranscriptMedia? = nil
    /// Transcript entry subtype; on images, `codex_generated_image` marks Codex output.
    var subtype: String? = nil
    var isGeneratedImage: Bool { kind == .image && subtype == CodexGeneratedImagePolicy.subtype }
    var isUserImage: Bool {
        kind == .image && (media?.sourceRole == "user" || pendingImage != nil)
    }
    var commandActions: [CodexCommandAction]? = nil
    var commandSource: String? = nil
    var fileChanges: [CodexFileUpdateChange]? = nil
    var fileChangeStatus: String? = nil
    var fileChangeItemId: String? = nil
    var patchFingerprint: String? = nil
    var fileChangeActionState: CodexFileChangeActionState = .unavailable(nil)
    var isError: Bool
    var streamKey: String?
    /// Non-nil means the failed user bubble is informational, not retryable
    /// delivery. Used for voice STT failures so tapping cannot send placeholder
    /// text like "Transcribing voice...".
    var failureText: String? = nil
    /// Why a retryable send failed (shown under 「未送达」; Retry stays).
    var failureDetail: String? = nil
    /// Exactly one delivery truth for optimistic user messages. A nil status is
    /// reserved for committed transcript rows and local-only voice placeholders.
    var deliveryStatus: CodexDeliveryStatus? = nil
    var sentAt: Date? = nil
    var handoffConfirmed = false
    /// True only during local attachment preparation; cleared before handoff.
    var attachmentUploadPending: Bool = false
    /// Local outbox ownership; never infer this from filename text in the bubble.
    var hasAttachmentOutbox: Bool = false
    var attachmentDeliveryUncertain: Bool {
        hasAttachmentOutbox && (deliveryStatus?.state == .confirming ||
            deliveryStatus?.state == .unconfirmed)
            && !attachmentUploadPending
    }
    /// Committed image row whose bounded media recovery ran out without a
    /// readable URL. Only this is a real failure (tap to retry); a row that
    /// is still waiting for the computer's upload stays a loading placeholder.
    var mediaUnavailable: Bool = false
    /// Optimistic user message only: its images, painted as image rows right
    /// below the bubble — the same shape the canonical turn will have.
    var pendingImages: [CodexPendingImage] = []
    /// Image row derived from `pendingImages`: drawn from these local bytes,
    /// never from a URL (there is none until the computer's turn lands).
    var pendingImage: CodexPendingImage? = nil
    /// User-initiated reconciliation progress. Background polling never toggles
    /// this, so an unconfirmed bubble remains calm.
    var deliveryCheckInProgress: Bool = false
    /// Earliest absolute transcript entry that may settle this optimistic bubble.
    /// Prevents historical same-text rows from consuming a new intent.
    var canonicalEntryFloor: Int? = nil
    var localMessagePosition: CodexLocalMessagePosition? = nil
    var failed: Bool {
        failureText != nil || deliveryStatus?.allowsRetry == true
    }
    /// Delete is offered on every undelivered optimistic message, including
    /// one waiting for the phone's connection.
    var discardable: Bool {
        failed || deliveryStatus?.allowsDiscard == true
    }
    var isRunning: Bool = false
    var isStreaming: Bool = false
    var isTurnInProgress: Bool = false
    var statsLine: String? = nil
    /// Codex thread goal footnote on the latest final answer (「已在 … 内达成目标」).
    var goalAchievedText: String? = nil
    var displayTitle: String? = nil
    var subagentActivity: CodexSubagentActivity? = nil
    var sourceMessageId: String? = nil
    var sourceTurnId: String? = nil
    var sourceItemIndex: Int? = nil
    var queueItemId: String? = nil
    var queueCanResume: Bool = false
    var queuedPosition: Int? = nil
    var queuedCreatedAt: String? = nil
    var canSteerQueuedItem: Bool = false
    /// Absolute source span survives tool compaction and Markdown tile IDs.
    var historyRange: Range<Int>? = nil
    /// Async-answer user rows: the questions quoted above the answer.
    var questionReplies: [CodexQuestionReply]? = nil
}

struct CodexQuestionRequest: Identifiable {
    let id: String
    let toolName: String
    let input: CCJSON
}

// MARK: - Answerable ask_user request (Codex-owned)

/// Codex counterpart of `CCAskOption` — kept separate per the CC/Codex isolation
/// rule (no shared session/prompt types across engines).
struct CodexAskOption {
    let label: String
    let description: String?
}

struct CodexAskQuestion {
    enum ValueKind: Equatable {
        case string
        case number
        case integer
        case boolean
        case stringArray
    }

    let responseKey: String
    let question: String       // exact text — answer-map key
    let header: String?
    let multiSelect: Bool
    let options: [CodexAskOption]
    let allowsOther: Bool
    let isSecret: Bool
    let valueKind: ValueKind
}

enum CodexAskRoute {
    case askUser
    case controlUserInput(controlRequestId: String, responseId: String)
    case controlMcp(
        controlRequestId: String,
        responseId: String,
        meta: Any?
    )
}

/// An answerable AskUserQuestion pushed by the Codex bridge `ask_user` MCP tool.
/// Carries a `requestId` the phone POSTs back to `/codex/ask-user/answer`.
struct CodexAskRequest: Identifiable {
    let id: String
    let questions: [CodexAskQuestion]
    let route: CodexAskRoute
    var isBlocking = true
    var isMessageAsync = false
    var turnId: String? = nil
    var draftState: CodexQuestionDraftState? = nil

    static func parse(requestId: String, raw: [[String: Any]]) -> CodexAskRequest? {
        let questions: [CodexAskQuestion] = raw.compactMap { q in
            guard let text = q["question"] as? String, !text.isEmpty else { return nil }
            let options = (q["options"] as? [[String: Any]] ?? []).compactMap { o -> CodexAskOption? in
                guard let label = o["label"] as? String else { return nil }
                return CodexAskOption(label: label, description: o["description"] as? String)
            }
            return CodexAskQuestion(
                responseKey: text,
                question: text,
                header: q["header"] as? String,
                multiSelect: q["multiSelect"] as? Bool ?? false,
                options: options,
                allowsOther: true,
                isSecret: false,
                valueKind: q["multiSelect"] as? Bool == true ? .stringArray : .string
            )
        }
        guard !questions.isEmpty else { return nil }
        return CodexAskRequest(id: requestId, questions: questions, route: .askUser)
    }
}
