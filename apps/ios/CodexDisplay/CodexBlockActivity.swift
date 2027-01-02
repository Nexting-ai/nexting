import Foundation

/// The host owns navigation and the bounds of a page. Presentation only groups visible records.
enum CodexBlockActivity {
    static func subagentLabel(_ activity: CodexSubagentActivity) -> String {
        let state: String
        switch activity.kind {
        case "started": state = L10n.isZh ? "已启动" : "Started"
        case "interacted": state = L10n.isZh ? "已交互" : "Interacted"
        case "completed": state = L10n.Codex.stopFinished
        case "interrupted": state = L10n.Codex.interrupted
        default: state = activity.kind
        }
        return "↳ " + L10n.Codex.subagent + " · " + String(activity.displayName.prefix(120)) + " · " + state
    }

    static func livePaperKind(_ kind: CodexBlock.Kind) -> CodexLivePaperKind {
        switch kind {
        case .user: return .user
        case .queuedUser: return .queuedUser
        case .assistant: return .assistant
        case .reasoningSummary: return .reasoningSummary
        default: return .other
        }
    }

    /// While a turn runs, tool calls after the last result are still
    /// executing and a tail that is not an answer means work in between.
    static func applyActivity(_ blocks: [CodexBlock], active: Bool) -> (blocks: [CodexBlock], shapeWorking: Bool) {
        guard active, let last = blocks.last else { return (blocks, false) }
        var out = blocks
        let lastResult = out.lastIndex(where: { $0.kind == .toolResult })
        for i in out.indices where out[i].kind == .toolUse && (lastResult == nil || i > lastResult!) {
            if CodexSourceItemMetadata(out[i].text) == nil { out[i].isRunning = true }
        }
        let shapeWorking = last.kind != .assistant && last.kind != .system && last.kind != .voicePending
        return (out, shapeWorking)
    }

    /// Consecutive Read/List/Search calls are one "Explored" row and
    /// consecutive image views one "Viewed images" row, like Codex Desktop.
    static func compactToolActivity(
        _ blocks: [CodexBlock], spanning: (ArraySlice<CodexBlock>) -> Range<Int>?
    ) -> [CodexBlock] {
        var out: [CodexBlock] = []
        var index = 0
        while index < blocks.count {
            let block = blocks[index]
            if CodexTUIFormatting.isImageViewBlock(block) {
                var cursor = index + 1
                while cursor < blocks.count, CodexTUIFormatting.isImageViewBlock(blocks[cursor]) { cursor += 1 }
                let views = blocks[index..<cursor]
                var summary = block
                summary.text = CodexTUIFormatting.imageViewGroupText(
                    files: views.map { CodexTUIFormatting.imageViewFile($0.text) })
                summary.isError = false
                summary.isRunning = false
                summary.historyRange = spanning(views)
                out.append(summary)
                index = cursor
                continue
            }
            guard block.kind == .toolUse, CodexTUIFormatting.isCodexExploringBlock(block) else {
                out.append(block)
                index += 1
                continue
            }
            var toolUses: [CodexBlock] = []
            var cursor = index
            while cursor < blocks.count {
                let current = blocks[cursor]
                if current.kind == .toolUse {
                    guard CodexTUIFormatting.isCodexExploringBlock(current) else { break }
                    toolUses.append(current)
                    cursor += 1
                    continue
                }
                // The exploring row shows parsed actions, not command output.
                if current.kind == .toolResult { cursor += 1; continue }
                break
            }
            guard !toolUses.isEmpty else {
                out.append(block)
                index += 1
                continue
            }
            var summary = toolUses[0]
            summary.text = toolUses.map(\.text).joined(separator: "\n")
            summary.toolName = nil
            summary.isError = toolUses.contains(where: \.isError)
            summary.isRunning = toolUses.contains(where: \.isRunning)
            summary.commandActions = toolUses.flatMap { $0.commandActions ?? [] }
            summary.commandSource = toolUses.first(where: { $0.commandSource != nil })?.commandSource
            summary.displayTitle = CodexTUIFormatting.compactToolActivityTitle(for: toolUses)
            summary.historyRange = spanning(blocks[index..<cursor])
            out.append(summary)
            index = max(cursor, index + 1)
        }
        return out
    }
}
