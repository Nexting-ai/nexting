import Foundation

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
