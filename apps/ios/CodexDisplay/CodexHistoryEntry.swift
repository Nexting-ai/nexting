import Foundation

/// One answer quoted with the user's next message.
struct CodexTranscriptReply: Codable, Equatable, Hashable {
    let question: String
    let answer: String
}

/// Fields used by the transcript reader after a record has arrived.
/// The host resolves the text and media, identifies the row and owns any actions.
protocol CodexHistoryEntry {
    var kind: String { get }
    var subtype: String? { get }
    var uuid: String? { get }
    var text: String? { get }
    var timestamp: String? { get }
    var outputTokens: Int? { get }
    var fileChangeStatus: String? { get }
    var codexSubagent: CodexSubagentActivity? { get }
    var questionReplies: [CodexTranscriptReply]? { get }
}

extension CodexHistoryEntry {
    var historyKind: CodexBlock.Kind? {
        if codexSubagent != nil { return .system }
        switch kind {
        case "user_text": return .user
        case "assistant_text": return .assistant
        case "thinking", "reasoning_summary":
            // An empty signature in history must not become a live thinking indicator.
            guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return kind == "thinking" ? .thinking : .reasoningSummary
        case "tool_use": return .toolUse
        case "tool_result": return .toolResult
        case "file_change": return .fileChange
        case "image": return .image
        case "system":
            switch subtype {
            case "turn_aborted", "context_compacted", "codex_subagent_activity": return .system
            default: return nil
            }
        default: return nil
        }
    }

    func applyHistory(
        to block: inout CodexBlock,
        turnStart: Date?,
        parseTime: (String?) -> Date?,
        subagentLabel: (CodexSubagentActivity) -> String
    ) {
        if kind == "file_change" { block.isRunning = fileChangeStatus == "inProgress" }
        if kind == "image" { block.subtype = subtype }
        if kind == "user_text" {
            block.questionReplies = questionReplies
            block.sentAt = turnStart
            block.handoffConfirmed = true
        }
        if kind == "tool_use" || kind == "tool_result" { block.sourceMessageId = uuid }
        if kind == "tool_use", let source = CodexSourceItemMetadata(block.text) {
            block.sourceTurnId = source.turnId
            block.sourceItemIndex = source.itemIndex
            block.isRunning = false // a historical tool record does not establish live execution
        }
        if kind == "reasoning_summary" { block.streamKey = uuid }
        if kind == "assistant_text" {
            block.sourceMessageId = uuid
            block.statsLine = ChatTranscriptFormatting.statsLine(
                tokens: outputTokens, started: turnStart, finished: parseTime(timestamp))
        }
        // Project metadata from the original tool body before a summary replaces it.
        if codexSubagent != nil || subtype == "codex_subagent_activity" {
            block.subagentActivity = codexSubagent
            block.text = codexSubagent.map(subagentLabel) ?? L10n.Codex.subagent
        }
    }
}
