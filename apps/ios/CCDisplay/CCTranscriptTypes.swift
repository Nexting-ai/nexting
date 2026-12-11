import Foundation
import UIKit

// Display-layer types of the production Claude Code paper, separated from the
// production session model. The open-source app builds these from the
// computer's transcript entries (see CCBlockProjection.swift); nothing here
// talks to a server.

/// Image metadata of a transcript row. Bytes are fetched from the paired
/// computer's own server and opened with the session key (CCMediaLoader).
struct CCTranscriptMedia: Codable, Equatable {
    var sourceRole: String? = nil
    var mediaId: String?
    var url: String?
    var filename: String?
    var mimeType: String?
    var sizeBytes: Int?
    var width: Int?
    var height: Int?
    var expiresAt: String?
    var degraded: Bool?
    var encrypted: Bool? = nil
    var e2eSessionId: String? = nil
    var thumbUrl: String? = nil
    var thumbMediaId: String? = nil
    var thumbnailMediaId: String? = nil
    var thumbnailUrl: String? = nil
    var fullMediaId: String? = nil
    var fullUrl: String? = nil
    var state: String? = nil
    var reason: String? = nil
    /// Claude Code user_text only: attachments the bridge lifted out of the text.
    var attachments: [CCTranscriptMedia]? = nil
    var kind: String? = nil
    var attachmentsOnly: Bool? = nil

    var isImageAttachment: Bool {
        kind == "image" || (kind == nil && (mimeType ?? "").hasPrefix("image/"))
    }
}

/// Thin read-accessor over a raw JSON value (the `input` of a control request).
/// Lets the AskUserQuestion view pull `questions[]` out without bespoke Codable.
struct CCJSON {
    let raw: Any
    init(_ raw: Any) { self.raw = raw }

    var dict: [String: Any]? { raw as? [String: Any] }
    var array: [Any]? { raw as? [Any] }
    var string: String? { raw as? String }
    var bool: Bool? { raw as? Bool }

    subscript(_ key: String) -> CCJSON? {
        guard let v = dict?[key] else { return nil }
        return CCJSON(v)
    }
    subscript(_ index: Int) -> CCJSON? {
        guard let arr = array, index >= 0, index < arr.count else { return nil }
        return CCJSON(arr[index])
    }
    var arrayValue: [CCJSON] { (array ?? []).map { CCJSON($0) } }
}

/// One visual unit in the live transcript. Streamed frames are folded into these.
struct CCBlock: Identifiable, Equatable {
    enum Kind {
        case user
        case assistant
        case thinking
        case toolUse
        case toolResult
        case image
        case system
        /// A local-only placeholder for a voice message being transcribed (STT in
        /// flight). Rendered as a distinct "ghost" bubble (mic + animated dots),
        /// NOT as a `.user` text bubble, and deliberately excluded from the
        /// working/active derivation so it never paints the agent "✻ Vibing…" row
        /// — the agent isn't working yet, the phone is. Becomes `.user` (with the
        /// transcript) once STT completes, or on failure.
        case voicePending
    }
    let id: String
    var kind: Kind
    var text: String
    var toolName: String?
    var toolUseId: String? = nil
    /// `"<absolute source index>.<row of that entry>"` for committed rows.
    /// Unique by construction, unlike `id` (several rows of one entry share
    /// its uuid). The paper's diff and height cache use `rowKey`; callbacks
    /// into the model keep `id`.
    var sourceKey: String? = nil
    var rowKey: String { sourceKey ?? id }
    /// Absolute source index of a committed row's record (nil for local rows).
    var sourceIndex: Int? = nil
    var sentAt: Date? = nil
    var handoffConfirmed = false
    var subagent: CCSubagentCardState? = nil
    var subagentObservationLive: Bool = false
    var media: CCTranscriptMedia? = nil
    var isError: Bool
    /// Stable streaming key: assistant/thinking deltas with the same key append.
    var streamKey: String?
    /// Optimistic user bubble whose delivery failed — rendered with a
    /// tap-to-retry row; stays on screen until retried successfully.
    var failed: Bool = false
    var retryAllowed: Bool = true
    /// Optimistic user bubble still waiting for delivery — spinner in front
    /// of the prompt, no separate status card.
    var sending: Bool = false
    /// Official TUI accepted this follow-up into Claude's own queue.
    var queued: Bool = false
    /// File-injected turn the official window will not paint. User stays cyan;
    /// the following AI blocks share one spanning dark rail.
    var hiddenOnOfficialWindow: Bool = false
    /// Non-nil means the failed user bubble is informational, not retryable
    /// delivery. Used for voice STT failures so tapping cannot send placeholder
    /// text like "Transcribing voice...".
    var failureText: String? = nil
    /// Why a retryable delivery failed (the computer's own reason, e.g. it could
    /// not tell which terminal window runs this session). Shown under the red
    /// Retry row; never a composer banner.
    var failureDetail: String? = nil
    /// Informational failures (voice STT) were never sent: exempt from
    /// tap-to-retry AND from auto-clear when their text lands in the
    /// committed transcript (a real send that landed late IS cleared).
    var isInformationalFailure: Bool { failed && failureText != nil }
    /// Why a retryable send failed (e.g. 未发送 · 附件太大). Unlike
    /// `failureText` it keeps Retry/Delete; nil shows the generic copy.
    var failureReason: String? = nil
    /// The phone itself is offline (or cannot reach Cloud) and this message was
    /// never handed off: 「等待连接」 with Delete, sent automatically when the
    /// network returns.
    var waiting: Bool = false
    /// Image row whose bounded recovery reads all came back without an address
    /// (or the computer reported the file gone): a real, tap-to-retry failure.
    var mediaUnavailable: Bool = false
    /// An image a tool read mid-turn (Claude Code `Read` of a screenshot, an
    /// MCP capture) that the user has not opened: one dim line, nothing fetched.
    var toolImageCollapsed: Bool = false
    /// Pending image attachment still on the phone: thumbnail read from the
    /// local outbox copy until the committed row replaces it.
    var localImageURL: URL? = nil
    /// Set only while expanding a user_text attachment or the user's outbox.
    var isUserImage: Bool = false
    /// Tool call still running (no result yet) → animated spinner row.
    var isRunning: Bool = false
    /// Text/thinking still streaming in → live cursor / forced-open body.
    var isStreaming: Bool = false
    /// Real per-turn stats from the jsonl — "↓ 1.2k tokens · 19s" (assistant only).
    var statsLine: String? = nil
    /// AskUserQuestion answers back-filled from the LATER answer tool_result
    /// (`question` text → chosen label(s), verbatim CLI encoding). Set on the
    /// *tool_use* block once the user answered, so the read-only card can mark
    /// the chosen options. CC-only: Codex has no AskUserQuestion tool. NOTE:
    /// this is the one field that mutates on an already-committed block —
    /// `CCTranscriptCollectionView`'s content-change comparison must include it.
    var askAnswers: [String: String]? = nil

    /// A `.user`-kind block that CC auto-injected (skill bootstrap, image path
    /// markers, slash-command expansions, system reminders) rather than something
    /// the human typed. These ride the SAME `user_text` role as a real prompt, so
    /// the only signal is the leading text. The sticky question bar / locator must
    /// skip these — pinning "Base directory for this skill:" reads as if the USER
    /// said it, which misleads. NOT a render filter: these blocks still show in the
    /// transcript; they're just not eligible as "the user's question".
    var isSyntheticUserInjection: Bool {
        guard kind == .user else { return false }
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let markers = [
            "Base directory for this skill:",
            "[Image: source:",
            "<command-",
            "<local-command",
            "<system-reminder",
            // Harness / orchestrator injections that ride the user role but the
            // human never typed — must never anchor the locator (a
            // `<task-notification>` was pinning as if it were the user's question).
            "<task-notification",
            "<task-id",
            "[SYSTEM NOTIFICATION",
            "Caveat:",
            "[Request interrupted",
        ]
        return markers.contains { t.hasPrefix($0) }
    }
}

enum CCPromptKind {
    case permission
    case question
}

enum CCPromptRoute {
    case runner(controlRequestId: String)
    case term(termId: String, promptId: String)
}

struct CCPromptOption: Identifiable {
    let id: Int
    let label: String
    let selected: Bool
}

struct CCPrompt: Identifiable {
    let id: String
    let route: CCPromptRoute
    let kind: CCPromptKind
    let title: String
    let detail: String?
    let options: [CCPromptOption]
    let multiSelect: Bool
    let input: CCJSON?
    let questionText: String?
}

/// One option of an answerable `ask_user` question.
struct CCAskOption: Equatable {
    let label: String
    let description: String?
}

/// One question inside an answerable `ask_user` request.
struct CCAskQuestion: Equatable {
    let question: String       // exact text — used as the answer-map key
    let header: String?
    let multiSelect: Bool
    let options: [CCAskOption]
}

/// Where an answerable ask came from — determines the submit endpoint.
enum CCAskRoute: Equatable {
    case runner(controlRequestId: String)
    /// headless `ask_user` MCP tool (label answers).
    case askUser(requestId: String)
    /// terminal-session AskUserQuestion detected from the live TUI menu →
    /// terminal prompt answer (index answers; the bridge drives keystrokes).
    case term(termId: String, promptId: String)
}

/// An answerable AskUserQuestion. Either pushed by the bridge `ask_user` MCP tool
/// (headless sessions) OR built from a terminal session's live TUI menu (term
/// sessions). Unlike the read-only `AskUserQuestion` tool_use block, this is
/// answerable; the `route` selects how the answer is submitted. One active request
/// per open session (replaced by a newer one, cleared when resolved/gone).
@MainActor
final class CCAskAnswerState {
    var selected: Set<Int> = [] { didSet { onChange?() } }
    var otherText = "" { didSet { onChange?() } }
    var onChange: (() -> Void)?
}

struct CCAskRequest: Identifiable {
    let id: String             // requestId ("au_...") or term promptId
    let questions: [CCAskQuestion]
    let route: CCAskRoute
    let answerStates: [CCAskAnswerState]
    var submitting = false
    var submissionRevision = 0
    var attemptId: String?
    var sentAnswers: [String: Any]?
    var awaitingConfirmation = false

    @MainActor
    init(id: String, questions: [CCAskQuestion], route: CCAskRoute) {
        self.id = id
        self.questions = questions
        self.route = route
        self.answerStates = questions.map { _ in CCAskAnswerState() }
    }

    /// Parse the raw `payload.questions` JSON objects (MCP ask_user path).
    @MainActor static func parse(requestId: String, raw: [[String: Any]]) -> CCAskRequest? {
        let questions: [CCAskQuestion] = raw.compactMap { q in
            guard let text = q["question"] as? String, !text.isEmpty else { return nil }
            let options = (q["options"] as? [[String: Any]] ?? []).compactMap { o -> CCAskOption? in
                guard let label = o["label"] as? String else { return nil }
                return CCAskOption(label: label, description: o["description"] as? String)
            }
            return CCAskQuestion(
                question: text,
                header: q["header"] as? String,
                multiSelect: q["multiSelect"] as? Bool ?? false,
                options: options
            )
        }
        guard !questions.isEmpty else { return nil }
        return CCAskRequest(id: requestId, questions: questions, route: .askUser(requestId: requestId))
    }

}

// BEGIN CCAskPresentationPolicy
/// Joins live interaction authority to canonical transcript content. Presentation
/// never rewrites the request's answer keys, option indices, route or draft.
enum CCAskPresentationPolicy {
    struct Presentation {
        var hiddenBlockId: String?
        var questions: [CCAskQuestion] = []
        var resolved = false
    }

    static func resolve(blocks: [CCBlock], ask: CCAskRequest?) -> Presentation {
        guard let ask else { return Presentation() }
        let fallback = Presentation(questions: ask.questions)
        guard !ask.questions.isEmpty else { return fallback }
        let toolId: String?
        if case .runner(let id) = ask.route, id.hasPrefix("tui-ask:") {
            toolId = id.split(separator: ":").dropFirst().first.map(String.init)
        } else { toolId = nil }
        if let toolId, blocks.contains(where: { $0.kind == .toolResult && $0.toolUseId == toolId }) {
            return Presentation(questions: ask.questions, resolved: true)
        }
        // A terminal menu has no tool ID. Only the newest ask in this user turn
        // is eligible; never search older matching text across turn boundaries.
        let index: Int?
        if let toolId {
            index = blocks.lastIndex { $0.kind == .toolUse && $0.toolName == "AskUserQuestion" && $0.toolUseId == toolId }
        } else {
            let floor = blocks.lastIndex { $0.kind == .user } ?? -1
            index = blocks.indices.reversed().first { $0 > floor && blocks[$0].kind == .toolUse && blocks[$0].toolName == "AskUserQuestion" }
        }
        guard let index else { return fallback }
        let record = blocks[index]
        guard let data = record.text.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let items = raw["questions"] as? [[String: Any]] else { return fallback }
        let canonical = items.compactMap { item -> CCAskQuestion? in
            guard let question = item["question"] as? String,
                  let options = item["options"] as? [[String: Any]] else { return nil }
            let parsed = options.compactMap { opt -> CCAskOption? in
                guard let label = opt["label"] as? String else { return nil }
                return CCAskOption(label: label, description: opt["description"] as? String)
            }
            guard !parsed.isEmpty, parsed.count == options.count else { return nil }
            return CCAskQuestion(question: question, header: item["header"] as? String,
                                 multiSelect: item["multiSelect"] as? Bool ?? false, options: parsed)
        }
        guard canonical.count == items.count else { return fallback }
        let isTerm: Bool
        if case .term = ask.route { isTerm = true } else { isTerm = false }
        var matched: [CCAskQuestion] = []
        for live in ask.questions {
            let candidates = canonical.filter { q in
                guard q.multiSelect == live.multiSelect,
                      q.options.map({ compact($0.label) }) == live.options.map({ compact($0.label) }) else { return false }
                if toolId != nil { return true }
                let title = compact(live.question), full = compact(q.question)
                if title == full { return true }
                // Terminal clipping/spacing is presentation loss, not a new ask.
                return isTerm && title.count >= 12 && full.hasSuffix(title)
            }
            let exact = candidates.filter { compact($0.question) == compact(live.question) }
            let choices = exact.isEmpty ? candidates : exact
            guard choices.count == 1, !matched.contains(choices[0]) else { return fallback }
            matched.append(choices[0])
        }
        let resolved = record.askAnswers != nil || (record.toolUseId != nil && blocks.dropFirst(index + 1).contains {
            $0.kind == .toolResult && $0.toolUseId == record.toolUseId
        })
        return Presentation(hiddenBlockId: resolved ? nil : record.rowKey, questions: matched, resolved: resolved)
    }

    private static func compact(_ text: String) -> String {
        String(text.filter { !$0.isWhitespace && $0 != "│" && $0 != "┃" })
    }
}
