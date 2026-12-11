import Foundation

// Production Grok Build paper: TUI fold math, row kinds, paging and patch
// classification from the Nexting app, copied for the open-source app. The
// media type is the open-source wire reference.

/// One scrollback block for official TUI fold math. Foundation-only so the
/// replica check can compile without SwiftUI.
struct GrokTUIBlock: Equatable {
    let id: String
    let kind: String
    let text: String
    let isUser: Bool
    var delivery: String? = nil
    var sentAt: Date? = nil
    var media: [GrokTranscriptMedia]? = nil
    var deliveryReason: String? = nil
    /// `GrokTranscriptBlock.handOffUnknown`: a waiting row without 删除.
    var handOffUnknown: Bool = false
}

/// One user prompt plus the thought / tool / assistant blocks that follow it.
/// Grouping is for locate / pin, not a collapse control.
struct GrokTUITurn: Equatable {
    let id: String
    let title: String
    let blocks: [GrokTUIBlock]
    let isLatest: Bool
}

/// Official Grok Build TUI block folds (thinking / tool / execute).
/// Phone does not copy pager turn-fold (`❙` stubs / user-prompt `›`).
enum GrokTUIFold {
    private static let groupableVerbs: Set<String> = [
        "read", "search", "list", "grep", "glob",
        "read_file", "list_dir", "list_files",
    ]

    static func turns(from blocks: [GrokTUIBlock]) -> [GrokTUITurn] {
        var groups: [[GrokTUIBlock]] = []
        var current: [GrokTUIBlock] = []
        for block in blocks {
            if block.isUser || block.kind == "user" {
                if !current.isEmpty { groups.append(current) }
                current = [block]
            } else if current.isEmpty {
                current = [block]
            } else {
                current.append(block)
            }
        }
        if !current.isEmpty { groups.append(current) }
        return groups.enumerated().map { index, items in
            let titleSource = items.first(where: { $0.isUser || $0.kind == "user" }) ?? items[0]
            return GrokTUITurn(
                id: items[0].id,
                title: firstLine(titleSource.text),
                blocks: items,
                isLatest: index == groups.count - 1)
        }
    }

    static func groupedTools(_ tools: [GrokTUIBlock]) -> [[GrokTUIBlock]] {
        // Phone preserves one independently expandable row per call.
        tools.map { [$0] }
    }

    static func toolGroupTitle(_ tools: [GrokTUIBlock]) -> String {
        guard let first = tools.first else { return "" }
        let verb = toolVerb(first.text)
        if tools.count == 1 { return toolHeader(first.text) }
        if tools.allSatisfy({ toolVerb($0.text) == verb }) {
            return "\(verb) ×\(tools.count)"
        }
        return "\(tools.count) tools"
    }

    static func toolHeader(_ text: String) -> String {
        firstLine(text)
    }

    static func executePreview(
        _ text: String,
        first: Int = GrokTUIChrome.executeFirstLines,
        last: Int = GrokTUIChrome.executeLastLines
    ) -> (shown: String, truncated: Bool) {
        let lines = splitLines(text)
        if lines.count <= first + last {
            return (text, false)
        }
        let head = lines.prefix(first)
        let tail = lines.suffix(last)
        let shown = (Array(head) + [GrokTUIChrome.hunkSeparator] + Array(tail))
            .joined(separator: "\n")
        return (shown, true)
    }

    /// One-line sticky-header preview. Collapses whitespace like CC/Codex.
    static func stickyPreview(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    static func promptPreview(
        _ text: String,
        lines: Int = GrokTUIChrome.promptMinLines
    ) -> (shown: String, truncated: Bool) {
        let parts = splitLines(text)
        if parts.count <= lines { return (text, false) }
        return (parts.prefix(lines).joined(separator: "\n"), true)
    }

    static func isTool(_ block: GrokTUIBlock) -> Bool {
        block.kind == "tool_call" || block.kind == "tool_call_update"
    }

    static func isExecute(_ block: GrokTUIBlock) -> Bool {
        let kind = block.kind.lowercased()
        if kind.contains("execute") || kind.contains("shell") || kind.contains("command") {
            return true
        }
        let head = firstLine(block.text).lowercased()
        return head.hasPrefix("$")
            || head.hasPrefix("run ")
            || head.contains("run_terminal_command")
    }

    static func isEdit(_ block: GrokTUIBlock) -> Bool {
        GrokTUIEditPolicy.isEdit(block.text)
    }

    static func isGroupableTool(_ block: GrokTUIBlock) -> Bool {
        isTool(block)
            && !isEdit(block)
            && groupableVerbs.contains(toolVerb(block.text).lowercased())
    }

    static func displayRows(in turn: GrokTUITurn) -> [GrokTUIRow] {
        var rows: [GrokTUIRow] = []
        var toolBuffer: [GrokTUIBlock] = []
        func flushTools() {
            guard !toolBuffer.isEmpty else { return }
            for group in groupedTools(toolBuffer) {
                if group.count == 1, let only = group.first {
                    if isEdit(only) {
                        rows.append(.edit(only))
                    } else if isExecute(only) {
                        rows.append(.execute(only))
                    } else {
                        rows.append(.tool(only))
                    }
                } else {
                    rows.append(.toolGroup(group, title: toolGroupTitle(group)))
                }
            }
            toolBuffer = []
        }
        for block in turn.blocks {
            if isTool(block) || isExecute(block) {
                toolBuffer.append(block)
                continue
            }
            flushTools()
            if block.isUser || block.kind == "user" {
                rows.append(.user(block))
            } else if block.kind == "thought" {
                rows.append(.thinking(block))
            } else if block.kind == "unavailable" {
                rows.append(.unavailable(block))
            } else {
                rows.append(.assistant(block))
            }
        }
        flushTools()
        return rows
    }

    /// One UICollectionView / LazyColumn item per TUI row so a long turn
    /// can recycle like paper, instead of one giant hosting cell.
    /// Every loaded turn stays expanded — no `❙` stubs.
    static func paintItems(turns: [GrokTUITurn]) -> [GrokPaintItem] {
        var out: [GrokPaintItem] = []
        for turn in turns {
            for row in displayRows(in: turn) {
                out.append(GrokPaintItem(
                    id: row.id,
                    turnId: turn.id,
                    turn: turn,
                    row: row))
            }
        }
        return out
    }

    private static func toolVerb(_ text: String) -> String {
        let head = firstLine(text)
        let token = head.split(whereSeparator: { $0.isWhitespace || $0 == "(" || $0 == ":" }).first
        return token.map(String.init) ?? head
    }

    private static func firstLine(_ text: String) -> String {
        var remaining = text[...]
        while !remaining.isEmpty {
            let line = remaining.prefix(while: { !$0.isNewline })
            if !line.trimmingCharacters(in: .whitespaces).isEmpty { return String(line) }
            remaining = remaining.dropFirst(line.count)
            remaining = remaining.drop(while: { $0.isNewline })
        }
        return ""
    }

    private static func splitLines(_ text: String) -> [String] {
        text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
    }
}

/// Phone Grok must not paint turn-stop / ACP control noise as if the
/// session itself died. The pin bar is the open session.
/// Live SSE must paint like Mac history.ts: concatenate thought/text chunks
/// onto the last matching row. A new cell per chunk forces reloadData.
enum GrokLivePaintPolicy {
    /// A watcher opened mid-call knows the source id but may not have its
    /// header/body. Apply the explicit delta without discarding cached ink.
    static func toolUpdateText(existing: String, incoming: String, mode: String?) -> String {
        let parts = existing.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        switch mode {
        case "none": return existing
        case "body":
            if existing.hasPrefix("Edit "), parts.count > 1,
               String(parts[1]).range(of: #"(?m)^[+-]\d+  "#, options: .regularExpression) != nil {
                return existing.hasSuffix(incoming) ? existing : existing + "\n" + incoming
            }
            return "\(parts.first.map(String.init) ?? "Tool")\n\(incoming)"
        case "header": return incoming + (parts.count > 1 ? "\n" + String(parts[1]) : "")
        default: return incoming.isEmpty ? existing : incoming
        }
    }

    static func appendsToLast(lastKind: String?, incomingKind: String) -> Bool {
        lastKind == incomingKind && (incomingKind == "thought" || incomingKind == "text")
    }

    /// What the TUI actually paints. Hidden thinking / tool tails must not
    /// invalidate the last row — that was the SSE hitch.
    static func visibleSignature(kind: String, text: String) -> String {
        switch kind {
        case "thought":
            let preview = GrokTUIMarkdown.thinkingPreview(text)
            return "thought:\(preview.truncated ? 1 : 0):\(preview.shown)"
        case "tool_call", "tool_call_update":
            return "tool:\(GrokTUIFold.toolHeader(text)):\(text.contains("\n"))"
        default:
            return "\(kind):\(text)"
        }
    }

    /// Image slot states repaint the row in place; the slot box keeps its height.
    static func mediaSignature(_ media: [GrokTranscriptMedia]?) -> String {
        guard let media, !media.isEmpty else { return "0" }
        return media.map { "\($0.ref ?? "")|\($0.state ?? "")|\($0.thumbUrl ?? $0.url ?? "")" }
            .joined(separator: ",")
    }

    static func visibleSignature(_ row: GrokTUIRow) -> String {
        switch row {
        case .user(let block):
            return "user:\(block.sentAt?.timeIntervalSince1970 ?? 0):\(block.delivery ?? ""):\(block.deliveryReason ?? ""):\(mediaSignature(block.media)):\(block.text)"
        case .thinking(let block):
            return visibleSignature(kind: "thought", text: block.text)
        case .tool(let block):
            return visibleSignature(kind: "tool_call", text: block.text)
        case .toolGroup(_, let title):
            return "g:\(title)"
        case .execute(let block):
            let preview = GrokTUIFold.executePreview(block.text)
            return "exec:\(preview.truncated ? 1 : 0):\(preview.shown)"
        case .edit(let block):
            return "edit:\(block.text)"
        case .assistant(let block):
            let caption = block.text.replacingOccurrences(
                of: #"!\[[^\]]*\]\([^)]+\)"#,
                with: "",
                options: .regularExpression)
            return "asst:\(mediaSignature(block.media)):\(caption)"
        case .unavailable(let block):
            return "unavail:\(block.text)"
        }
    }
}

enum GrokTranscriptPolicy {
    static func isBenignStatus(_ raw: String) -> Bool {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "cancelled", "canceled", "cancel":
            return true
        default:
            return false
        }
    }

    /// Background URLSession drops and ACP control-plane misses are not
    /// the session dying. Live thought must be allowed to keep going.
    static func isControlNoise(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if isBenignStatus(trimmed) { return true }
        let lower = trimmed.lowercased()
        if lower.contains("network connection was lost") { return true }
        if lower.contains("nsurlerrornetworkconnectionlost") { return true }
        if trimmed.contains("网络连接已中断") { return true }
        if trimmed.contains("网络连接丢失") { return true }
        if lower.contains("the request timed out") { return true }
        if lower.contains("-32601"), lower.contains("method not found") { return true }
        if lower == "cancel_failed" || lower.contains("cancel timeout") { return true }
        return false
    }

    static func bannerText(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isControlNoise(trimmed) else { return nil }
        return trimmed
    }

    static func isDisplayableKind(_ kind: String) -> Bool {
        switch kind {
        case "user", "thought", "text", "tool_call", "tool_call_update", "plan", "error",
             "unavailable":
            return true
        default:
            return false
        }
    }

    static func stickySessionTitle(sessionTitle: String, lastPrompt: String) -> String {
        let prompt = lastPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !prompt.isEmpty { return prompt }
        return sessionTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum GrokTUIRow: Equatable {
    case user(GrokTUIBlock)
    case thinking(GrokTUIBlock)
    case tool(GrokTUIBlock)
    case toolGroup([GrokTUIBlock], title: String)
    case execute(GrokTUIBlock)
    case edit(GrokTUIBlock)
    case assistant(GrokTUIBlock)
    case unavailable(GrokTUIBlock)

    var id: String {
        switch self {
        case .user(let block), .thinking(let block), .tool(let block),
             .execute(let block), .edit(let block), .assistant(let block),
             .unavailable(let block):
            return block.id
        case .toolGroup(let tools, let title):
            return tools.first?.id ?? title
        }
    }
}

struct GrokPaintItem: Equatable {
    let id: String
    let turnId: String
    let turn: GrokTUITurn
    let row: GrokTUIRow
    let pageIndex: Int
    let pageCount: Int
    let pageText: String?

    init(
        id: String,
        turnId: String,
        turn: GrokTUITurn,
        row: GrokTUIRow,
        pageIndex: Int = 0,
        pageCount: Int = 1,
        pageText: String? = nil
    ) {
        self.id = id
        self.turnId = turnId
        self.turn = turn
        self.row = row
        self.pageIndex = pageIndex
        self.pageCount = pageCount
        self.pageText = pageText
    }

    var isContinuation: Bool { pageIndex > 0 }
    var isLastPage: Bool { pageIndex == max(pageCount, 1) - 1 }

    var paintedText: String {
        if let pageText { return pageText }
        switch row {
        case .user(let block), .thinking(let block), .tool(let block),
             .execute(let block), .edit(let block), .assistant(let block),
             .unavailable(let block):
            return block.text
        case .toolGroup(_, let title):
            return title
        }
    }
}

/// Splits a long TUI row into paper cells so the user keeps scrolling.
/// Official Grok Build never invents 阅读全文; the phone must not either.
/// Budgets are tighter than Codex prose tiles because Grok markdown/tables
/// paint taller than plain text against the 2400pt crash-proof cell cap.
extension GrokPaperPagePolicy {
    // `split` (800 characters / 30 lines per page) lives with the shared
    // Grok typography in Shared/EnginePresentation.swift.

    static func items(from rows: [GrokPaintItem], expanded: Set<String>) -> [GrokPaintItem] {
        rows.flatMap { page($0, expanded: expanded.contains($0.row.id)) }
    }

    private static func page(_ item: GrokPaintItem, expanded: Bool) -> [GrokPaintItem] {
        guard let source = pageableSource(item.row, expanded: expanded) else {
            return [item]
        }
        let pages = split(source)
        guard pages.count > 1 else { return [item] }
        return pages.enumerated().map { index, text in
            GrokPaintItem(
                id: index == 0 ? item.row.id : "\(item.row.id)#p\(index)",
                turnId: item.turnId,
                turn: item.turn,
                row: item.row,
                pageIndex: index,
                pageCount: pages.count,
                pageText: text)
        }
    }

    private static func pageableSource(_ row: GrokTUIRow, expanded: Bool) -> String? {
        switch row {
        case .assistant(let block), .user(let block), .unavailable(let block), .edit(let block):
            return block.text
        case .thinking(let block), .execute(let block), .tool(let block):
            return expanded ? block.text : nil
        case .toolGroup:
            return nil
        }
    }
}

enum GrokTranscriptPatch: Equatable {
    case none
    case updateLast
    case insertSuffix(count: Int)
    /// Shared prefix stays; from `from` onward the old tail is deleted and
    /// the new tail is inserted. Live Read-grouping plus new rows used to
    /// miss insertSuffix/updateLast and `reloadData` the whole paper.
    case replaceTail(from: Int, oldCount: Int)
    /// Rows joined above the paper (an archived or Mac page); the rest is
    /// unchanged. Bounded window.
    case insertHead(count: Int)
    /// The oldest rows left the paper (far above the reader).
    case removeHead(count: Int)
    case full

    static func classify(
        oldIds: [String],
        newIds: [String],
        lastTextGrew: Bool,
        oldOlderSlot: Int = 0,
        newOlderSlot: Int = 0,
        sessionReset: Bool = false
    ) -> GrokTranscriptPatch {
        if sessionReset { return .full }
        if oldOlderSlot != newOlderSlot { return .full }
        if oldIds.isEmpty { return newIds.isEmpty ? .none : .full }
        if oldIds == newIds { return lastTextGrew ? .updateLast : .none }
        if newIds.count > oldIds.count, Array(newIds.prefix(oldIds.count)) == oldIds {
            return .insertSuffix(count: newIds.count - oldIds.count)
        }
        if newIds.count == oldIds.count,
           newIds.count > 0,
           Array(newIds.dropLast()) == Array(oldIds.dropLast())
        {
            return .updateLast
        }
        if newIds.count > oldIds.count, Array(newIds.suffix(oldIds.count)) == oldIds {
            return .insertHead(count: newIds.count - oldIds.count)
        }
        if newIds.count < oldIds.count, !newIds.isEmpty, Array(oldIds.suffix(newIds.count)) == newIds {
            return .removeHead(count: oldIds.count - newIds.count)
        }
        var prefix = 0
        let limit = min(oldIds.count, newIds.count)
        while prefix < limit, oldIds[prefix] == newIds[prefix] { prefix += 1 }
        if prefix == 0 { return .full }
        return .replaceTail(from: prefix, oldCount: oldIds.count)
    }
}

enum GrokTUIEditLineKind: Equatable {
    case eq
    case del
    case ins
    case gap
}

struct GrokTUIEditLine: Equatable {
    let kind: GrokTUIEditLineKind
    let text: String
}

enum GrokTUIEditPolicy {
    static func isEdit(_ text: String) -> Bool {
        let head = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
        let trimmed = head.trimmingCharacters(in: .whitespaces)
        return trimmed.lowercased().hasPrefix("edit ") || trimmed.lowercased().hasPrefix("edit`")
    }

    static func parse(_ text: String) -> (header: String, lines: [GrokTUIEditLine]) {
        let parts = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
        let header = parts.first(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }) ?? "Edit"
        let body = parts.dropFirst()
        let lines = body.map(parseLine)
        return (header, Array(lines))
    }

    private static func parseLine(_ raw: String) -> GrokTUIEditLine {
        if raw == "…" || raw == "..." { return GrokTUIEditLine(kind: .gap, text: "…") }
        if raw.hasPrefix("-"), !raw.hasPrefix("---") {
            return GrokTUIEditLine(kind: .del, text: String(raw.dropFirst()))
        }
        if raw.hasPrefix("+"), !raw.hasPrefix("+++") {
            return GrokTUIEditLine(kind: .ins, text: String(raw.dropFirst()))
        }
        let text = raw.hasPrefix(" ") ? String(raw.dropFirst()) : raw
        return GrokTUIEditLine(kind: .eq, text: text)
    }
}
