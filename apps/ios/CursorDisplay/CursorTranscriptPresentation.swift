import Foundation
import UIKit

// Ported from the production Cursor display layer: the transcript block the
// production reducer builds, and the presentation that turns blocks into the
// official Cursor Agent rows (user bubble, Worked / Thought / explored /
// edited folds, Markdown reply). Session models, controllers and stores stay
// in the production app; the open-source app builds these blocks from the
// session protocol (CursorBlockProjection).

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

struct CursorArtifact: Identifiable, Equatable, Sendable {
    var id: String
    var title: String
    var mimeType: String?
    var imageData: Data?
}

struct CursorTranscriptBlock: Identifiable, Equatable, Sendable {
    enum Kind: String, Sendable {
        case user, assistant, thought, tool, system, plan, task, artifact
    }
    var id: String
    var kind: Kind
    var text: String
    var toolName: String?
    /// The file a tool touched, by its last path component only.
    var toolPath: String? = nil
    /// Tells two files of the same name apart (the full path stays on the computer).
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

enum CursorActivityPolicy {
    enum Kind {
        case file, search, edit, command, ignore
    }

    static func kind(of toolName: String?) -> Kind {
        switch (toolName ?? "").trimmingCharacters(in: .whitespacesAndNewlines) {
        case "Read", "Glob": return .file
        case "Grep", "SearchConversations": return .search
        case "StrReplace", "Write", "Delete": return .edit
        case "Shell": return .command
        default: return .ignore
        }
    }

    static func lineCount(_ text: String?) -> Int {
        guard let text, !text.isEmpty else { return 0 }
        return text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count
    }

    static func fileLabel(_ path: String) -> String {
        URL(fileURLWithPath: path).lastPathComponent
    }

    static func details(
        name: String?,
        path: String?,
        command: String?,
        oldString: String?,
        newString: String?,
        contents: String?
    ) -> (path: String?, command: String?, additions: Int, deletions: Int) {
        switch name {
        case "Write":
            return (path, command, lineCount(contents), 0)
        case "Delete":
            return (path, command, 0, max(1, lineCount(contents)))
        case "StrReplace":
            return (path, command, lineCount(newString), lineCount(oldString))
        default:
            return (path, command, 0, 0)
        }
    }

    static func row(
        from tools: [CursorTranscriptBlock],
        isZh: Bool
    ) -> CursorTranscriptPresentation.Row? {
        var fileOrder: [String] = []
        var fileSeen = Set<String>()
        var searches = 0
        var editOrder: [String] = []
        var editSeen = Set<String>()
        var commands: [String] = []
        var additions = 0
        var deletions = 0
        var hasExplore = false
        var hasEdit = false
        var hasCommand = false

        func remember(_ path: String?, key pathKey: String?, fallback: String, into order: inout [String], seen: inout Set<String>) {
            let key = pathKey ?? path ?? fallback
            guard seen.insert(key).inserted else { return }
            order.append(path.map(fileLabel) ?? fallback)
        }

        for tool in tools {
            switch kind(of: tool.toolName) {
            case .ignore:
                continue
            case .search:
                searches += 1
            case .file:
                hasExplore = true
                remember(tool.toolPath, key: tool.toolPathKey, fallback: tool.toolName ?? "Read", into: &fileOrder, seen: &fileSeen)
            case .edit:
                hasEdit = true
                additions += tool.additions
                deletions += tool.deletions
                remember(tool.toolPath, key: tool.toolPathKey, fallback: tool.toolName ?? "Edit", into: &editOrder, seen: &editSeen)
            case .command:
                hasCommand = true
                let line = (tool.toolCommand ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                commands.append(line.isEmpty ? (tool.toolName ?? "Shell") : line)
            }
        }
        guard hasExplore || hasEdit || hasCommand || searches > 0 else { return nil }
        let caption: String
        let files: [String]
        if hasEdit || hasCommand {
            caption = editCaption(
                edited: editOrder.count,
                explored: fileOrder.count,
                commands: commands.count,
                additions: additions,
                deletions: deletions,
                isZh: isZh)
            var seen = Set(editOrder)
            files = editOrder + fileOrder.filter { seen.insert($0).inserted }
        } else {
            caption = exploreCaption(files: fileOrder.count, searches: searches, isZh: isZh)
            files = fileOrder
        }
        return CursorTranscriptPresentation.Row(
            id: "activity:\(tools.first?.id ?? "tools")",
            kind: .activity,
            text: caption,
            files: files,
            commands: commands,
            additions: additions,
            deletions: deletions)
    }

    static func exploreCaption(files: Int, searches: Int, isZh: Bool) -> String {
        var parts: [String] = []
        if files > 0 {
            parts.append(isZh ? "已探索 \(filesWord(files, isZh: true))" : "Explored \(filesWord(files, isZh: false))")
        }
        if searches > 0 {
            parts.append(isZh ? "\(searches) 次搜索" : "\(searchesWord(searches, isZh: false))")
        }
        if parts.isEmpty { return isZh ? "已工作" : "Worked" }
        return isZh ? parts.joined(separator: "，") : parts.joined(separator: ", ")
    }

    static func editCaption(
        edited: Int,
        explored: Int,
        commands: Int,
        additions: Int,
        deletions: Int,
        isZh: Bool
    ) -> String {
        var parts: [String] = []
        if edited > 0 {
            parts.append(isZh ? "已编辑 \(filesWord(edited, isZh: true))" : "Edited \(filesWord(edited, isZh: false))")
        }
        if explored > 0 {
            parts.append(isZh ? "探索了 \(filesWord(explored, isZh: true))" : "explored \(filesWord(explored, isZh: false))")
        }
        if commands > 0 {
            parts.append(isZh ? "运行了 \(commandsWord(commands, isZh: true))" : "ran \(commandsWord(commands, isZh: false))")
        }
        var caption = parts.isEmpty ? (isZh ? "已工作" : "Worked") : parts.joined(separator: isZh ? "，" : ", ")
        if additions > 0 || deletions > 0 {
            caption += " +\(additions) -\(deletions)"
        }
        return caption
    }

    private static func filesWord(_ count: Int, isZh: Bool) -> String {
        if isZh { return "\(count) 个文件" }
        return count == 1 ? "1 file" : "\(count) files"
    }

    private static func searchesWord(_ count: Int, isZh: Bool) -> String {
        if isZh { return "\(count) 次搜索" }
        return count == 1 ? "1 search" : "\(count) searches"
    }

    private static func commandsWord(_ count: Int, isZh: Bool) -> String {
        if isZh { return "\(count) 条命令" }
        return count == 1 ? "1 command" : "\(count) commands"
    }
}

/// Official Cursor Agent fold rows: compact left-aligned title with the
/// chevron immediately after the title. Never RTL-flip the control —
/// `forceRightToLeft` + `.leading` parks the whole caption on the right.
enum CursorFoldHeaderLayoutPolicy {
    static let hugsLeadingEdge = true
    static let chevronAfterTitle = true
    static let usesRightToLeftSemantics = false
}

/// Gray user bubble is text only. Screenshots sit outside it; an image-only
/// row must not keep an empty capsule.
enum CursorUserBubblePolicy {
    static func showsBubble(text: String) -> Bool {
        !text.isEmpty
    }

    static func shouldAttach(
        existingText: String,
        existingHasMedia: Bool,
        incomingText: String,
        incomingHasMedia: Bool
    ) -> Bool {
        if !existingText.isEmpty && !incomingText.isEmpty { return false }
        if incomingText.isEmpty && incomingHasMedia { return true }
        if existingText.isEmpty && existingHasMedia && !incomingText.isEmpty { return true }
        return false
    }
}

/// Official Cursor Agent conversation, inverted for Nexting's light canvas.
/// User bubble, images outside it, collapsible Worked / Thought / explored /
/// edited summaries, then assistant Markdown. Compacted turns may repeat
/// that last reply below. Never hammers, never injection dumps.
enum CursorTranscriptPresentation {
    enum RowKind: String, Equatable, Sendable {
        case user
        case assistant
        case thought
        case worked
        case activity
        case notice
    }

    struct Row: Equatable, Sendable, Identifiable {
        var id: String
        var kind: RowKind
        var text: String
        var sending: Bool = false
        var failed: Bool = false
        /// Waiting for the phone's network: Delete, no Retry, not red.
        var waiting: Bool = false
        /// Retry is offered only when the delivery protocol allows it.
        var canRetry: Bool = false
        var deliveryText: String? = nil
        var checkDelivery: Bool = false
        var sentAt: Date? = nil
        var handoffConfirmed: Bool = false
        var hiddenOnOfficialWindow: Bool = false
        var isStreaming: Bool = false
        var media: [CursorPaintedMedia]? = nil
        var files: [String] = []
        var commands: [String] = []
        var additions: Int = 0
        var deletions: Int = 0
        var sourceSessionId: String? = nil
    }

    struct CursorPaintedMedia: Codable, Equatable, Sendable {
        var url: String? = nil
        var thumbUrl: String? = nil
        var mediaId: String? = nil
        var thumbMediaId: String? = nil
        var thumbnailUrl: String? = nil
        var thumbnailMediaId: String? = nil
        var fullUrl: String? = nil
        var fullMediaId: String? = nil
        var filename: String? = nil
        var mimeType: String? = nil
        var encrypted: Bool? = nil
        var e2eSessionId: String? = nil
        /// Still being produced on the computer (no URL yet).
        var loading: Bool? = nil
        /// The computer reported it could not produce this image.
        var failed: Bool? = nil
        /// Source pixel size when the computer knows it; fixes the frame ratio.
        var width: Int? = nil
        var height: Int? = nil

        var isReadable: Bool { (thumbUrl ?? thumbnailUrl ?? url ?? fullUrl) != nil }
    }

    /// Paper repaint key: a placeholder turning into failed must repaint.
    static func mediaFingerprint(_ media: CursorPaintedMedia) -> String {
        media.thumbUrl ?? media.url ?? (media.failed == true ? "failed" : "pending")
    }

    /// Fixed thumbnail frame. Known dimensions fix the ratio (clamped); the
    /// decoded bitmap never changes the frame.
    /// Same 160 x 108 bounding box as Android `CursorImageFramePolicy`, so a
    /// portrait image has one frame on both phones.
    static let thumbnailBox = CGSize(width: 160, height: 108)

    static func thumbnailSize(_ media: CursorPaintedMedia) -> CGSize {
        let box = thumbnailBox
        guard let w = media.width, let h = media.height, w > 0, h > 0 else { return box }
        let ratio = min(2.0, max(0.5, CGFloat(w) / CGFloat(h)))
        return ratio >= box.width / box.height
            ? CGSize(width: box.width, height: (box.width / ratio).rounded())
            : CGSize(width: (box.height * ratio).rounded(), height: box.height)
    }

    /// Single-line form for titles, sticky locate, and emptiness checks.
    static func visibleText(_ raw: String) -> String {
        visibleTextMemo.value(raw) { raw in
            visibleBody(raw)
                .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    /// The text cleaners are pure functions of the raw text and run regex
    /// passes (`visibleBody` ~70). Paper rows rebuild from every block on each
    /// publish, so unchanged blocks reuse their results instead of re-running them.
    final class TextMemo: @unchecked Sendable {
        private let cache = NSCache<NSString, NSString>()
        init() {
            cache.countLimit = 50_000
            cache.totalCostLimit = 32 * 1024 * 1024
        }
        func value(_ raw: String, _ compute: (String) -> String) -> String {
            // Empty text is memoized too: image-only user rows have no text and
            // the regex compile cost does not depend on the input length.
            let key = raw as NSString
            if let hit = cache.object(forKey: key) { return hit as String }
            let value = compute(raw)
            cache.setObject(value as NSString, forKey: key, cost: raw.utf8.count + value.utf8.count)
            return value
        }
    }
    private static let visibleBodyMemo = TextMemo()
    private static let visibleTextMemo = TextMemo()
    private static let stripImageMemo = TextMemo()

    /// Official Agent body: strip Cursor wrappers / redacted spans, keep
    /// newlines and markdown so the bubble and reply match the desktop pane.
    /// Desktop paints `<user_query>` only; jsonl context records stay hidden.
    static func visibleBody(_ raw: String) -> String {
        visibleBodyMemo.value(raw, computeVisibleBody)
    }

    /// The uncached `visibleBody` (also the reference for its equivalence check).
    static func computeVisibleBody(_ raw: String) -> String {
        var text = raw
        let queries = userQueryBodies(raw)
        if !queries.isEmpty {
            text = queries.joined(separator: "\n\n")
        } else if isStandaloneContext(raw) {
            return ""
        } else {
            text = stripInjections(text)
            if isHiddenInjection(text) { return "" }
        }
        text = text.replacingOccurrences(
            of: #"<timestamp>[\s\S]*?</timestamp>"#,
            with: "",
            options: .regularExpression)
        text = text.replacingOccurrences(of: "❯", with: "")
        text = text.replacingOccurrences(
            of: #"\[REDACTED[^\]]*\]"#,
            with: "",
            options: .regularExpression)
        text = text.replacingOccurrences(
            of: #"</?(?:user_query|timestamp)>"#,
            with: "",
            options: .regularExpression)
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        var cleaned: [String] = []
        var blankRun = 0
        for line in lines {
            let trimmed = String(line)
                .replacingOccurrences(of: #"[ \t]+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                blankRun += 1
                if blankRun <= 2 { cleaned.append("") }
            } else {
                blankRun = 0
                cleaned.append(trimmed)
            }
        }
        return cleaned.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func displayTitle(_ raw: String) -> String {
        let collapsed = visibleText(raw)
        if collapsed.isEmpty { return raw }
        if collapsed.count <= 48 { return collapsed }
        return String(collapsed.prefix(47)) + "…"
    }

    static func isDisplayableText(_ text: String) -> Bool {
        let visible = visibleText(stripImageMarkdown(text))
        return !visible.isEmpty && visible != "…"
    }

    static func isDisplayable(_ block: CursorTranscriptBlock) -> Bool {
        guard block.kind == .user else { return false }
        return isDisplayableText(block.text) || !(block.media ?? []).isEmpty
    }

    static func stripImageMarkdown(_ text: String) -> String {
        stripImageMemo.value(text) { text in
            text.replacingOccurrences(
                of: #"!\[[^\]]*\]\([^)]+\)"#,
                with: "",
                options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    /// Locate bar and last-user fallback must skip Desktop injection records.
    static func displayableUserIds(in blocks: [CursorTranscriptBlock]) -> [String] {
        blocks.compactMap { block in
            guard isDisplayable(block) else { return nil }
            return block.id
        }
    }

    static func lastDisplayableUser(in blocks: [CursorTranscriptBlock]) -> CursorTranscriptBlock? {
        blocks.last(where: isDisplayable)
    }

    static func rows(from blocks: [CursorTranscriptBlock], isZh: Bool) -> [Row] {
        var out: [Row] = []
        var turn: [CursorTranscriptBlock] = []

        func flushTurn() {
            out.append(contentsOf: rowsForTurn(turn, isZh: isZh))
            turn = []
        }

        for block in blocks {
            if block.kind == .system && block.id.hasPrefix("continuation:") {
                flushTurn()
                out.append(Row(id: block.id, kind: .notice, text: block.text))
                continue
            }
            if block.kind == .user {
                flushTurn()
                let text = stripImageMarkdown(visibleBody(block.text))
                let media = block.media
                guard !text.isEmpty || !(media ?? []).isEmpty else { continue }
                if let last = out.indices.last, out[last].kind == .user,
                   CursorUserBubblePolicy.shouldAttach(
                    existingText: out[last].text,
                    existingHasMedia: !(out[last].media ?? []).isEmpty,
                    incomingText: text,
                    incomingHasMedia: !(media ?? []).isEmpty)
                {
                    if !text.isEmpty { out[last].text = text }
                    var items = out[last].media ?? []
                    items.append(contentsOf: media ?? [])
                    out[last].media = items.isEmpty ? nil : items
                    if block.sending { out[last].sending = true }
                    if block.failed { out[last].failed = true }
                    if block.waiting { out[last].waiting = true }
                    if block.canRetry { out[last].canRetry = true }
                    if let delivery = block.deliveryText { out[last].deliveryText = delivery }
                    if block.checkDelivery { out[last].checkDelivery = true }
                    out[last].sentAt = out[last].sentAt ?? block.sentAt
                    out[last].handoffConfirmed = out[last].handoffConfirmed || block.handoffConfirmed
                    if block.hiddenOnOfficialWindow { out[last].hiddenOnOfficialWindow = true }
                    continue
                }
                out.append(Row(
                    id: block.id,
                    kind: .user,
                    text: text,
                    sending: block.sending,
                    failed: block.failed,
                    waiting: block.waiting,
                    canRetry: block.canRetry,
                    deliveryText: block.deliveryText,
                    checkDelivery: block.checkDelivery,
                    sentAt: block.sentAt,
                    handoffConfirmed: block.handoffConfirmed,
                    hiddenOnOfficialWindow: block.hiddenOnOfficialWindow,
                    media: media))
                continue
            }
            turn.append(block)
        }
        flushTurn()
        return out
    }

    private static func rowsForTurn(_ blocks: [CursorTranscriptBlock], isZh: Bool) -> [Row] {
        let counted = blocks.contains {
            $0.kind == .tool && CursorActivityPolicy.kind(of: $0.toolName) != .ignore
        }
        let thoughtText = blocks.contains {
            $0.kind == .thought && !visibleBody($0.text).isEmpty
        }
        let hasWork = counted || thoughtText
        var out: [Row] = []
        if hasWork {
            let anchor = blocks.first?.id ?? "turn"
            out.append(Row(
                id: "worked:\(anchor)",
                kind: .worked,
                text: isZh ? "已工作" : "Worked"))
        }
        var pendingTools: [CursorTranscriptBlock] = []
        var emittedText = false

        func flushTools() {
            if let row = CursorActivityPolicy.row(from: pendingTools, isZh: isZh) {
                out.append(row)
            }
            pendingTools = []
        }

        for block in blocks {
            if block.kind == .tool {
                pendingTools.append(block)
                continue
            }
            let text = visibleBody(block.text)
            if text.isEmpty { continue }
            flushTools()
            if block.kind == .thought || (!emittedText && hasWork) {
                out.append(Row(
                    id: block.id,
                    kind: .thought,
                    text: text,
                    isStreaming: block.isStreaming))
            } else {
                out.append(Row(
                    id: block.id,
                    kind: .assistant,
                    text: text,
                    isStreaming: block.isStreaming,
                    sourceSessionId: block.sourceSessionId))
            }
            emittedText = true
        }
        flushTools()
        return out
    }

    /// Cursor Desktop `context-stripping.ts` LVu, plus jsonl wrappers the
    /// official Agents pane never paints as a composer bubble.
    private static let injectionBlockNames = [
        "user_info",
        "project_layout",
        "rules",
        "always_applied_workspace_rules",
        "agent_requestable_workspace_rules",
        "user_rules",
        "agent_skills",
        "available_skills",
        "cloud_instructions",
        "cloud_task_instructions",
        "open_and_recently_viewed_files",
        "system_reminder",
        "system-reminder",
        "mcp_instructions",
        "mcp_file_system",
        "mcp_file_system_servers",
        "git_status",
        "agent_transcripts",
        "cursor_rules_context",
        "attached_files",
        "system_notification",
        "task_notification",
        "agent_notification",
        "mcp_meta_tools",
        "mcp_meta_tool_servers",
        "mcp_meta_tool_server",
        "hooks_context",
        "EXTREMELY_IMPORTANT",
        "EXTREMELY-IMPORTANT",
        "SUBAGENT-STOP",
        "image_files",
        "dynamic_tools",
        "dynamic_tool_namespaces",
        "manually_attached_skills",
        "external_links",
    ]

    /// Cursor Desktop writes these as user-role jsonl for the model only.
    /// The official pane never paints them as a bubble.
    static func stripInjections(_ raw: String) -> String {
        var text = raw
        for name in injectionBlockNames {
            let escaped = NSRegularExpression.escapedPattern(for: name)
            text = text.replacingOccurrences(
                of: "<\(escaped)(?:\\s[^>]*)?>[\\s\\S]*?</\(escaped)>",
                with: "",
                options: .regularExpression)
            text = text.replacingOccurrences(
                of: "<\(escaped)(?:\\s[^>]*)?/>",
                with: "",
                options: .regularExpression)
        }
        return withoutImagePrefix(text)
    }

    static func isStandaloneContext(_ raw: String) -> Bool {
        let body = withoutImagePrefix(raw)
        return injectionBlockNames.contains { body.hasPrefix("<\($0)") }
    }

    static func isHiddenInjection(_ text: String) -> Bool {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if body.isEmpty { return true }
        if body.contains("You have access to MCP (Model Context Protocol)")
            && body.contains("GetMcpTools") {
            return true
        }
        if body.contains("You have access to tools through dynamic namespaces")
            && body.contains("GetDynamicTools") {
            return true
        }
        return body.hasPrefix("If the available MCP tools do not fully support")
            || body.hasPrefix("If the available dynamic tools do not fully support")
            || body.hasPrefix("This is the git status at the start of the conversation")
            || body.hasPrefix("The user has manually attached the following skills")
    }

    private static func withoutImagePrefix(_ raw: String) -> String {
        raw.replacingOccurrences(
            of: #"^\[Image\]\s*"#,
            with: "",
            options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func userQueryBodies(_ text: String) -> [String] {
        guard let regex = try? NSRegularExpression(
            pattern: #"<user_query>\s*([\s\S]*?)\s*</user_query>"#) else { return [] }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.matches(in: text, range: range).compactMap { match in
            guard match.numberOfRanges > 1,
                  let captured = Range(match.range(at: 1), in: text) else { return nil }
            let value = String(text[captured])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return value.isEmpty ? nil : value
        }
    }
}

