import Foundation
import UIKit

struct CodexOutputPreview {
    let lines: [String]
    let omittedLines: Int?
    private let truncated: Bool

    init(lines: [String], omittedLines: Int?, isTruncated: Bool? = nil) {
        self.lines = lines
        self.omittedLines = omittedLines
        self.truncated = isTruncated ?? (omittedLines != nil)
    }

    var isTruncated: Bool { truncated }
}

struct CodexTextPreview {
    let text: String
    let isTruncated: Bool
}

struct CodexAutomationDetailRow: Equatable {
    let label: String
    let value: String
}

struct CodexAutomationCardDisplay: Equatable {
    let title: String
    let scheduleText: String
    let openTitle: String
    let systemImageName: String
    /// Read-only key→value view of every parameter the automation tool call
    /// carried, revealed when the user taps 打开/Open (the phone can't manage the
    /// automation — desktop-only — so this is a faithful read-only detail).
    var details: [CodexAutomationDetailRow] = []
}

struct CodexFileReferenceDisplay: Equatable {
    let title: String
    let subtitle: String
    let target: String
    let openTitle: String
}

struct CodexFileChangeFileDisplay: Equatable {
    let title: String
    let target: String
    let addedText: String?
    let removedText: String?
    let reference: CodexFileReferenceDisplay
}

struct CodexFileChangeDisplay: Equatable {
    let verb: String
    let pathText: String?
    let addedText: String?
    let removedText: String?
    let isRunning: Bool
    let hiddenFileCount: Int
    let files: [CodexFileChangeFileDisplay]
}

private enum CodexToolActivityBucket: Hashable {
    case read
    case searched
    case inspectedGit
    case edited
    case listed
    case fetched
    case ran
}

enum CodexTUIFormatting {
    static let toolCallMaxRows = 1
    static let statusDetailsMaxLines = 3
    private static let exactOutputAccountingLimit = 20_000
    private static let collapsedOutputLayoutChars = 260
    private static let collapsedOutputLineChars = 160
    private static let expandedLayoutChars = 12_000
    private static let expandedLayoutLines = 240
    private static let fileChangeCountedFileLimit = 200
    private static let diffCountLineLimit = 4_000
    private static let diffCountCharLimit = 120_000

    static func shouldRenderTranscriptBlock(_ block: CodexBlock) -> Bool {
        let hasVisibleText = !block.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        switch block.kind {
        case .toolUse:
            guard block.toolName == "codex_activity",
                  let source = CodexSourceItemMetadata(block.text),
                  source.sourceType == "configuration_update" else { return true }
            return !source.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !source.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .toolResult:
            return hasVisibleText || block.isError
        case .user, .queuedUser, .assistant:
            return hasVisibleText || block.failed || block.failureText != nil
        case .thinking, .reasoningSummary:
            return hasVisibleText
        case .fileChange:
            return CodexTranscriptPresentationPolicy.shouldRenderFileChange(
                changeCount: block.fileChanges?.count ?? 0
            )
        default:
            return true
        }
    }

    static func modelChipLabel(_ label: String) -> String {
        CodexTranscriptPresentationPolicy.modelChipLabel(label)
    }

    static func elapsedCompact(_ elapsedSecs: Int) -> String {
        let secs = max(0, elapsedSecs)
        if secs < 60 { return "\(secs)s" }
        if secs < 3600 {
            return String(format: "%dm %02ds", secs / 60, secs % 60)
        }
        return String(
            format: "%dh %02dm %02ds",
            secs / 3600,
            (secs % 3600) / 60,
            secs % 60
        )
    }

    static func collapsedOutputLines(
        _ source: String,
        maxRows: Int = toolCallMaxRows,
        expandHint: String = "tap to expand"
    ) -> CodexOutputPreview {
        let maxRows = max(1, maxRows)
        guard canUseExactOutputAccounting(source) else {
            return boundedOutputLines(source, maxRows: maxRows, expandHint: expandHint)
        }

        let allLines = logicalLines(source)
        guard allLines.count > maxRows else {
            if collapsedOutputNeedsCharClip(allLines) {
                return boundedOutputLines(source, maxRows: maxRows, expandHint: expandHint)
            }
            return CodexOutputPreview(lines: allLines, omittedLines: nil)
        }

        if maxRows == 1 {
            let omitted = allLines.count - 1
            return CodexOutputPreview(lines: [clippedCollapsedOutputLine(allLines[0])], omittedLines: omitted)
        }

        let headCount = max(1, (maxRows - 1) / 2)
        let tailCount = max(0, maxRows - headCount - 1)
        let omitted = max(0, allLines.count - headCount - tailCount)

        var shown = Array(allLines.prefix(headCount)).map(clippedCollapsedOutputLine)
        shown.append(ellipsis(omitted, hint: expandHint))
        if tailCount > 0 {
            shown.append(contentsOf: allLines.suffix(tailCount).map(clippedCollapsedOutputLine))
        }
        return CodexOutputPreview(lines: shown, omittedLines: omitted)
    }

    static func expandedOutputLines(_ source: String) -> CodexOutputPreview {
        let preview = boundedText(
            source,
            maxLines: expandedLayoutLines,
            maxChars: expandedLayoutChars,
            truncationSuffix: "\n\(layoutClipText())"
        )
        return CodexOutputPreview(
            lines: logicalLines(preview.text),
            omittedLines: nil,
            isTruncated: preview.isTruncated
        )
    }

    static func inputPreview(_ source: String, expanded: Bool) -> CodexTextPreview {
        boundedText(
            source,
            maxLines: expanded ? expandedLayoutLines : 12,
            maxChars: expanded ? expandedLayoutChars : 800,
            truncationSuffix: expanded ? "\n\(layoutClipText())" : "…"
        )
    }

    static func transcriptLayoutText(_ source: String) -> CodexTextPreview {
        let preview = boundedText(
            source,
            maxLines: expandedLayoutLines,
            maxChars: expandedLayoutChars,
            truncationSuffix: "\n\(layoutClipText())"
        )
        return CodexTextPreview(
            text: CodexFilePresentation.normalizedTranscript(preview.text),
            isTruncated: preview.isTruncated
        )
    }

    static func tokenText(_ tokens: Int) -> String {
        "\(formatTokensCompact(tokens)) tokens"
    }

    static func activityStatusText(
        _ state: CodexActivityState?,
        elapsedSeconds: Int
    ) -> String? {
        guard let state, state.isActive else { return nil }
        let verb = activityVerb(state)
        if elapsedSeconds <= 0 { return verb }
        return "\(verb) · \(elapsedCompact(elapsedSeconds))"
    }

    private static func activityVerb(_ state: CodexActivityState) -> String {
        activityCopy(
            phase: state.phase,
            summary: state.summary,
            count: state.count,
            sourceLocale: state.sourceLocale,
            past: false)
    }

    /// Completed-step label for the working row's task list — the past-tense
    /// form of the live spinner verb, no elapsed suffix.
    static func activityStepLabel(_ state: CodexActivityState) -> String {
        activityCopy(
            phase: state.phase,
            summary: state.summary,
            count: state.count,
            sourceLocale: state.sourceLocale,
            past: true)
    }

    /// Single phase→copy table for the live spinner line and the finished-step
    /// rows, so the two can never drift. zh done form = live form minus "正在".
    private static func activityCopy(
        phase: CodexActivityPhase,
        summary rawSummary: String?,
        count: Int?,
        sourceLocale: String?,
        past: Bool
    ) -> String {
        if phase == .idle { return "" }
        let summary = rawSummary?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfBlank
        let isZh = activityUsesChinese(sourceLocale)
        let verb: String
        if isZh {
            let base: String
            switch phase {
            case .idle: base = ""
            case .working: base = "处理"
            case .thinking: base = "思考"
            case .writing: base = "写入"
            case .reading: base = "读取"
            case .searching: base = "搜索"
            case .listing: base = "列目录"
            case .runningCommand: base = "运行"
            case .editing: base = "编辑"
            case .reconnecting: base = "重新连接"
            }
            verb = past ? base : "正在\(base)"
        } else {
            switch phase {
            case .idle: verb = ""
            case .working: verb = past ? "Worked" : "Working"
            case .thinking: verb = past ? "Thought" : "Thinking"
            case .writing: verb = past ? "Wrote" : "Writing"
            case .reading: verb = past ? "Read" : "Reading"
            case .searching: verb = past ? "Searched" : "Searching"
            case .listing: verb = past ? "Listed files" : "Listing files"
            case .runningCommand: verb = past ? "Ran" : "Running"
            case .editing: verb = past ? "Edited" : "Editing"
            case .reconnecting: verb = past ? "Reconnected" : "Reconnecting"
            }
        }
        var out = verb
        if phase == .editing, let count, count > 0 {
            out += isZh ? " \(count) 个文件" : " \(count) \(count == 1 ? "file" : "files")"
        }
        if let summary {
            out += " \(summary)"
        }
        return out
    }

    static func officialActionSummaryText(
        _ raw: String?,
        sourceLocale: String? = nil
    ) -> String? {
        let tokens = (raw ?? "")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else { return nil }
        if activityUsesChinese(sourceLocale) {
            return tokens.map { token -> String in
                switch token {
                case "edited_files": return "编辑了文件"
                case "read_files": return "读取文件"
                case "ran_commands": return "运行了命令"
                default: return token
                }
            }.joined()
        }
        return tokens.map { token -> String in
            switch token {
            case "edited_files": return "Edited files"
            case "read_files": return "Read files"
            case "ran_commands": return "Ran commands"
            default: return token
            }
        }.joined(separator: " · ")
    }

    struct OfficialWorkingSnapshot: Equatable {
        var stepLabels: [String]
        var commandTitle: String?
        var commandMeta: String?
        var liveLine: String
        var symbolName: String
        var showsCommandBox: Bool
    }

    static let maxVisibleWorkingSteps = 4

    /// Pinned above-compose card. Same verbs / command box as Desktop, not a
    /// generic「正在处理」one-liner.
    static func officialWorkingSnapshot(
        activity: CodexActivityState?,
        steps: [CodexActivityState],
        elapsedSeconds: Int
    ) -> OfficialWorkingSnapshot? {
        guard let activity, activity.isActive else { return nil }
        let completed = Array(steps.dropLast().suffix(maxVisibleWorkingSteps))
        let isZh = activityUsesChinese(activity.sourceLocale)
        let live = activityStatusText(activity, elapsedSeconds: elapsedSeconds)
            ?? (isZh ? "正在处理" : "Working")
        return OfficialWorkingSnapshot(
            stepLabels: completed.map(activityStepLabel),
            commandTitle: officialActionSummaryText(
                activity.actionSummary,
                sourceLocale: activity.sourceLocale)
                ?? (activity.showsOfficialLiveBox
                    ? activityStatusText(activity, elapsedSeconds: 0)
                    : nil),
            commandMeta: officialCommandMeta(
                stepCurrent: activity.stepCurrent,
                stepTotal: activity.stepTotal,
                filesChanged: activity.filesChanged,
                added: activity.added,
                removed: activity.removed,
                sourceLocale: activity.sourceLocale),
            liveLine: live,
            symbolName: activitySymbolName(activity.phase),
            showsCommandBox: activity.showsOfficialLiveBox
        )
    }

    static func officialCommandMeta(
        stepCurrent: Int?,
        stepTotal: Int?,
        filesChanged: Int?,
        added: Int?,
        removed: Int?,
        sourceLocale: String? = nil
    ) -> String? {
        let isZh = activityUsesChinese(sourceLocale)
        var parts: [String] = []
        if let stepCurrent, let stepTotal, stepTotal > 0 {
            parts.append(isZh
                ? "第 \(stepCurrent) / \(stepTotal) 步"
                : "Step \(stepCurrent) / \(stepTotal)")
        }
        if let filesChanged, filesChanged > 0 {
            var file = isZh
                ? "\(formatCount(filesChanged)) 个文件已更改"
                : "\(formatCount(filesChanged)) files changed"
            if let added, added > 0 { file += " +\(formatCount(added))" }
            if let removed, removed > 0 { file += " -\(formatCount(removed))" }
            parts.append(file)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func activityUsesChinese(_ sourceLocale: String?) -> Bool {
        CodexActivityLocalePolicy.usesChinese(
            sourceLocale: sourceLocale,
            phoneIsChinese: L10n.isZh)
    }

    private static func formatCount(_ n: Int) -> String {
        let value = abs(n)
        if value < 1000 { return "\(n < 0 ? "-" : "")\(value)" }
        var parts: [String] = []
        var rest = value
        while rest >= 1000 {
            parts.insert(String(format: "%03d", rest % 1000), at: 0)
            rest /= 1000
        }
        parts.insert("\(rest)", at: 0)
        return "\(n < 0 ? "-" : "")\(parts.joined(separator: ","))"
    }

    /// Official Codex App glyph for the live working row.
    static func activitySymbolName(_ phase: CodexActivityPhase) -> String {
        switch phase {
        case .idle, .working: return "circle.dotted"
        case .thinking: return "ellipsis.circle"
        case .writing: return "text.badge.plus"
        case .reading: return "doc.text"
        case .searching: return "magnifyingglass"
        case .listing: return "folder"
        case .runningCommand: return "terminal"
        case .editing: return "pencil"
        case .reconnecting: return "arrow.triangle.2.circlepath"
        }
    }

    static func sessionListMetaText(status: String, totalMessages: Int, hasSemanticBadge: Bool = false) -> String {
        let count = sessionListMessageCount(totalMessages)
        if hasSemanticBadge { return count }
        switch status {
        case "running":
            return [L10n.Codex.running, count].filter { !$0.isEmpty }.joined(separator: " · ")
        case "pending":
            return [L10n.Codex.pending, count].filter { !$0.isEmpty }.joined(separator: " · ")
        default:
            return count
        }
    }

    /// The Codex sidebar does not count transcript bodies; its zero is unknown.
    static func sessionListMessageCount(_ count: Int) -> String {
        guard count > 0 else { return "" }
        if L10n.isZh { return "\(count) \(L10n.Codex.messages)" }
        return "\(count) message\(count == 1 ? "" : "s")"
    }

    static func formatTokensCompact(_ tokens: Int) -> String {
        let value = max(0, tokens)
        guard value >= 1000 else { return "\(value)" }
        let units = ["K", "M", "B", "T"]
        var scaled = Double(value)
        var unit = "K"
        for next in units {
            unit = next
            scaled /= 1000
            if scaled < 1000 || next == units.last { break }
        }
        let decimals: Int
        if scaled < 10 {
            decimals = 2
        } else if scaled < 100 {
            decimals = 1
        } else {
            decimals = 0
        }
        var number = String(format: "%.\(decimals)f", scaled)
        while number.contains("."), number.last == "0" { number.removeLast() }
        if number.last == "." { number.removeLast() }
        return number + unit
    }

    static func commandSummary(_ text: String, toolName: String?) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return toolName ?? "tool" }
        guard let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return trimmed.replacingOccurrences(of: "\n", with: " ")
        }
        for key in ["command", "cmd", "path", "file_path", "query", "pattern", "url", "description"] {
            if let value = obj[key] as? String, !value.isEmpty {
                return value.replacingOccurrences(of: "\n", with: " ")
            }
        }
        return toolName ?? "tool"
    }

    // MARK: Codex Desktop image-view fold
    // Codex Desktop merges consecutive `imageView` items of a turn into one
    // muted, collapsed disclosure ("Viewed an image" / "Viewed # images");
    // any other item ends the run. The bridge emits one
    // `codex_activity` row per view (basename only, nothing uploaded), so the
    // phone folds them and the expansion lists the file names.

    static let imageViewGroupActivity = "image_view_group"

    static func isImageViewBlock(_ block: CodexBlock) -> Bool {
        block.kind == .toolUse && block.toolName == "codex_activity"
            && officialToolField(block.text, key: "activity") == "image_view"
    }

    static func imageViewFile(_ text: String) -> String {
        officialToolField(text, key: "file")
    }

    static func imageViewGroupText(files: [String]) -> String {
        let object: [String: Any] = ["activity": imageViewGroupActivity, "files": files]
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else { return "" }
        return text
    }

    static func imageViewGroupFiles(_ text: String, toolName: String?) -> [String]? {
        guard toolName == "codex_activity",
              text.contains(imageViewGroupActivity),
              let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              obj["activity"] as? String == imageViewGroupActivity,
              let files = obj["files"] as? [String] else { return nil }
        return files
    }

    /// Desktop copy: 「已查看 1 张图像」/「已查看 N 张图像」, "Viewed an image" / "Viewed N images".
    static func imageViewGroupTitle(count: Int) -> String {
        if L10n.isZh { return "已查看 \(count) 张图像" }
        return count == 1 ? "Viewed an image" : "Viewed \(count) images"
    }

    /// Expanded body: the file names only (the bridge never uploads views).
    static func imageViewGroupDetails(_ files: [String]) -> [CodexAutomationDetailRow] {
        let unnamed = L10n.isZh ? "（未命名）" : "(unnamed)"
        return [CodexAutomationDetailRow(
            label: L10n.isZh ? "文件" : "Files",
            value: files.map { $0.isEmpty ? unnamed : $0 }.joined(separator: "\n"))]
    }

    static func officialLeftoverToolTitle(_ text: String, toolName: String?) -> String? {
        switch toolName {
        case "codex_activity":
            if let files = imageViewGroupFiles(text, toolName: toolName) {
                return imageViewGroupTitle(count: files.count)
            }
            switch officialToolField(text, key: "activity") {
            case "image_view":
                let file = officialToolField(text, key: "file")
                let label = L10n.isZh ? "查看图片" : "Viewed image"
                return file.isEmpty ? label : "\(label) · \(file)"
            case "image_generation_failed":
                let reason = officialToolField(text, key: "reason")
                let label = L10n.isZh ? "图片生成失败" : "Image generation failed"
                return reason.isEmpty ? label : "\(label) · \(reason)"
            default: break
            }
            let source = CodexSourceItemMetadata(text)
            let title = source?.title ?? ""
            return title.isEmpty ? (L10n.isZh ? "Codex 活动" : "Codex activity") : title
        case "todo_list":
            let count = officialTodoCount(text)
            if L10n.isZh {
                return count > 0 ? "更新计划 · \(count) 项" : "更新计划"
            }
            return count > 0 ? "Updated plan · \(count) items" : "Updated plan"
        case "web_search":
            let query = officialToolField(text, key: "query")
            if L10n.isZh {
                return query.isEmpty ? "搜索网页" : "搜索网页 · \(query)"
            }
            return query.isEmpty ? "Searched web" : "Searched web · \(query)"
        case "mcp_tool":
            let title = officialToolField(text, key: "title").trimmingCharacters(in: .whitespacesAndNewlines)
            if !title.isEmpty { return String(title.prefix(200)) }
            let server = officialToolField(text, key: "server")
            let tool = officialToolField(text, key: "tool")
            let label = [server, tool].filter { !$0.isEmpty }.joined(separator: "/")
            if L10n.isZh {
                return label.isEmpty ? "调用工具" : "调用工具 · \(label)"
            }
            return label.isEmpty ? "Called tool" : "Called tool · \(label)"
        default:
            return nil
        }
    }

    private static func officialTodoCount(_ text: String) -> Int {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let items = obj["items"] as? [Any]
        else { return 0 }
        return items.count
    }

    private static func officialToolField(_ text: String, key: String) -> String {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let value = obj[key] as? String
        else { return "" }
        return value.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func toolStatusTitle(_ text: String, toolName: String?, isRunning: Bool) -> String {
        if let official = officialLeftoverToolTitle(text, toolName: toolName) {
            return official
        }
        if CodexSourceItemMetadata(text) != nil, toolName != "shell" {
            return (L10n.isZh ? "调用工具 · " : "Tool · ") + (toolName ?? "Codex")
        }
        if toolActivity(text: text, toolName: toolName).bucket == .ran {
            return L10n.isZh
                ? (isRunning ? "正在运行命令" : "已运行 1 条命令")
                : (isRunning ? "Running command" : "Ran 1 command")
        }
        let action = toolAction(text, toolName: toolName)
        return isRunning ? action + (L10n.isZh ? " · 运行中" : " · running") : action
    }

    static func loadedToolTitle(_ text: String, toolName: String?) -> String {
        if automationCardDisplay(text, toolName: toolName) != nil {
            return "Loaded a tool"
        }
        return toolStatusTitle(text, toolName: toolName, isRunning: false)
    }

    static func compactToolActivityTitle(for toolUses: [CodexBlock]) -> String? {
        codexExploringDisplayTitle(for: toolUses)
    }

    static func isCodexExploringBlock(_ block: CodexBlock) -> Bool {
        guard block.kind == .toolUse else { return false }
        guard block.commandSource != "userShell" else { return false }
        guard let actions = block.commandActions, !actions.isEmpty else { return false }
        return actions.allSatisfy { action in
            switch normalizedCommandActionType(action.type) {
            case "read", "listFiles", "search":
                return true
            default:
                return false
            }
        }
    }

    static func codexExploringDisplayTitle(for toolUses: [CodexBlock]) -> String? {
        let calls = toolUses.filter { $0.kind == .toolUse }
        guard !calls.isEmpty, calls.allSatisfy(isCodexExploringBlock) else { return nil }

        var lines: [String] = [calls.contains(where: \.isRunning) ? "Exploring" : "Explored"]
        var index = 0
        while index < calls.count {
            var actions = calls[index].commandActions ?? []
            if actions.allSatisfy({ normalizedCommandActionType($0.type) == "read" }) {
                index += 1
                while index < calls.count {
                    let nextActions = calls[index].commandActions ?? []
                    guard nextActions.allSatisfy({ normalizedCommandActionType($0.type) == "read" }) else {
                        break
                    }
                    actions.append(contentsOf: nextActions)
                    index += 1
                }
                lines.append("Read " + uniqueReadNames(from: actions).joined(separator: ", "))
                continue
            }

            for action in actions {
                switch normalizedCommandActionType(action.type) {
                case "read":
                    lines.append("Read " + (action.name?.nilIfBlank ?? action.path?.nilIfBlank ?? action.command))
                case "listFiles":
                    lines.append("List " + (action.path?.nilIfBlank ?? action.command))
                case "search":
                    if let query = action.query?.nilIfBlank, let path = action.path?.nilIfBlank {
                        lines.append("Search \(query) in \(path)")
                    } else if let query = action.query?.nilIfBlank {
                        lines.append("Search \(query)")
                    } else {
                        lines.append("Search " + action.command)
                    }
                default:
                    lines.append("Run " + action.command)
                }
            }
            index += 1
        }

        return lines.joined(separator: "\n")
    }

    static func processedStatusText(_ statsLine: String?) -> String? {
        guard let statsLine else { return nil }
        let parts = statsLine
            .split(separator: "·")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard let duration = parts.first(where: isDurationText) else { return nil }
        return L10n.isZh ? "已处理 \(duration)" : "Processed \(duration)"
    }

    /// Official Codex planning/confirming line: light, thin, not italic.
    /// `**bold**` stays a slightly heavier regular cut, still not italic.
    static func officialReasoningSummaryText(_ raw: String) -> NSAttributedString {
        let body = UIFont.systemFont(ofSize: 15, weight: .light)
        let bold = UIFont.systemFont(ofSize: 15, weight: .medium)
        let color = CodexTUITheme.faint
        let out = NSMutableAttributedString()
        var remainder = raw
        while let start = remainder.range(of: "**") {
            let before = String(remainder[remainder.startIndex..<start.lowerBound])
            if !before.isEmpty {
                out.append(NSAttributedString(string: before, attributes: [
                    .font: body, .foregroundColor: color,
                ]))
            }
            remainder = String(remainder[start.upperBound...])
            if let end = remainder.range(of: "**") {
                let inner = String(remainder[remainder.startIndex..<end.lowerBound])
                out.append(NSAttributedString(string: inner, attributes: [
                    .font: bold, .foregroundColor: color,
                ]))
                remainder = String(remainder[end.upperBound...])
            } else {
                out.append(NSAttributedString(string: "**" + remainder, attributes: [
                    .font: body, .foregroundColor: color,
                ]))
                remainder = ""
            }
        }
        if !remainder.isEmpty {
            out.append(NSAttributedString(string: remainder, attributes: [
                .font: body, .foregroundColor: color,
            ]))
        }
        // Uncached base draft at standard size; the paper-scale multiplier is
        // applied on the way out so the current level always wins.
        return ChatPaperTypography.applying(out)
    }

    /// Memoized card parse. `automationCardDisplay` is invoked ~3–4× per tool card
    /// per `configure` (once in `reuseId` for cell-type dispatch — which itself runs
    /// in both `cellForItemAt` AND the offscreen sizing pass — plus inside the cell's
    /// own `configure`), and `configure` runs on every scroll-in. Re-running
    /// `JSONSerialization` each time was a real scroll cost on transcripts full of
    /// tool cards. The result is pure over (language, toolName, text), so cache it —
    /// including the NIL result, so the common "ordinary tool card, not an
    /// automation" case stops re-parsing every scroll too.
    private static var cardParseCache: [String: CodexAutomationCardDisplay?] = [:]

    static func automationCardDisplay(_ text: String, toolName: String?) -> CodexAutomationCardDisplay? {
        let key = "\(L10n.isZh ? "z" : "e")\u{1}\(toolName ?? "")\u{1}\(text)"
        if let cached = cardParseCache[key] { return cached }
        let result = computeAutomationCardDisplay(text, toolName: toolName)
        if cardParseCache.count > 400 { cardParseCache.removeAll(keepingCapacity: true) }
        cardParseCache[key] = result
        return result
    }

    static func computeAutomationCardDisplay(_ text: String, toolName: String?) -> CodexAutomationCardDisplay? {
        guard let obj = jsonObject(text) else { return nil }
        let title = firstString(in: obj, keys: [
            "title", "name", "summary", "label", "automation_title", "jobName", "job_name",
        ])
        let rawSchedule = firstString(in: obj, keys: [
            "frequency", "schedule", "interval", "every", "cron", "rrule", "when", "delay",
        ]) ?? nestedString(in: obj, parent: "schedule", keys: [
            "label", "summary", "text", "description", "interval", "every", "cron",
        ])
        guard looksLikeAutomation(toolName: toolName, obj: obj) || (title != nil && rawSchedule != nil) else {
            return nil
        }

        return CodexAutomationCardDisplay(
            title: title ?? (L10n.isZh ? "自动化" : "Automation"),
            scheduleText: localizedSchedule(rawSchedule ?? (L10n.isZh ? "已设置" : "Scheduled")),
            openTitle: L10n.isZh ? "打开" : "Open",
            systemImageName: "clock",
            details: automationDetailRows(from: obj)
        )
    }

    /// Flatten the automation tool's parameter JSON into a stable, human-readable
    /// key→value list for the read-only detail. Recognized keys (title/schedule)
    /// float to the top; the rest follow alphabetically. Capped so a pathological
    /// payload can't blow up the cell height.
    private static func automationDetailRows(from obj: [String: Any]) -> [CodexAutomationDetailRow] {
        let priority = ["title", "name", "summary", "label", "frequency", "schedule",
                        "interval", "every", "cron", "rrule", "when", "delay", "prompt", "message"]
        let ordered = obj.keys.sorted { a, b in
            let ia = priority.firstIndex(of: a.lowercased()) ?? Int.max
            let ib = priority.firstIndex(of: b.lowercased()) ?? Int.max
            return ia != ib ? ia < ib : a.localizedCaseInsensitiveCompare(b) == .orderedAscending
        }
        var rows: [CodexAutomationDetailRow] = []
        for key in ordered.prefix(24) {
            guard let raw = obj[key] else { continue }
            let value = stringifyDetailValue(raw)
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            rows.append(CodexAutomationDetailRow(label: humanizeKey(key), value: trimmed))
        }
        return rows
    }

    private static func humanizeKey(_ key: String) -> String {
        key.replacingOccurrences(of: "_", with: " ")
            .split(separator: " ")
            .map { $0.prefix(1).uppercased() + $0.dropFirst() }
            .joined(separator: " ")
    }

    private static func stringifyDetailValue(_ value: Any) -> String {
        if let s = value as? String { return s }
        if let n = value as? NSNumber {
            // JSON booleans arrive as CFBoolean NSNumbers — n.stringValue would give
            // "1"/"0"; surface them as true/false.
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
            return n.stringValue
        }
        if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
           let s = String(data: data, encoding: .utf8) {
            return s
        }
        return String(describing: value)
    }

    static func fileReferences(in markdown: String, excludingTargets: [String] = []) -> [CodexFileReferenceDisplay] {
        var out: [CodexFileReferenceDisplay] = []
        var seen = Set<String>()
        let excluded = excludingTargets.map(canonicalFileTarget)
        var cursor = markdown.startIndex

        while cursor < markdown.endIndex {
            guard let openBracket = markdown[cursor...].firstIndex(of: "[") else { break }
            let labelStart = markdown.index(after: openBracket)
            guard let closeBracket = markdown[labelStart...].firstIndex(of: "]"),
                  markdown.index(after: closeBracket) < markdown.endIndex,
                  markdown[markdown.index(after: closeBracket)] == "(" else {
                cursor = markdown.index(after: openBracket)
                continue
            }

            let targetStart = markdown.index(closeBracket, offsetBy: 2)
            guard let closeParen = markdown[targetStart...].firstIndex(of: ")") else {
                cursor = markdown.index(after: openBracket)
                continue
            }

            // `![alt](path)` is an image the bridge already sends as its own
            // picture row; a file card for it would show the image twice.
            if openBracket > markdown.startIndex, markdown[markdown.index(before: openBracket)] == "!" {
                cursor = markdown.index(after: closeParen)
                continue
            }
            let rawLabel = String(markdown[labelStart..<closeBracket])
            let rawTarget = String(markdown[targetStart..<closeParen])
            let target = normalizedLinkTarget(rawTarget)
            if let ref = fileReference(label: rawLabel, target: target),
               !isExcludedFileTarget(ref.target, excluded: excluded),
               seen.insert(ref.target).inserted {
                out.append(ref)
            }
            cursor = markdown.index(after: closeParen)
        }

        return out
    }

    static func fileChangeDisplay(for block: CodexBlock, expanded: Bool = false) -> CodexFileChangeDisplay? {
        guard let changes = block.fileChanges, !changes.isEmpty else { return nil }
        let isRunning = block.fileChangeStatus == "inProgress" || block.isRunning
        let total = changes.prefix(Self.fileChangeCountedFileLimit).reduce((added: 0, removed: 0)) { partial, change in
            let counts = fileChangeLineCounts(change)
            return (partial.added + counts.added, partial.removed + counts.removed)
        }
        let verb = fileChangeVerb(changes: changes, isRunning: isRunning)
        let visibleLimit = expanded
            ? CodexTranscriptPresentationPolicy.fileChangeExpandedFileLimit
            : CodexTranscriptPresentationPolicy.fileChangeCollapsedFileLimit
        let visibleChanges = Array(changes.prefix(visibleLimit))
        return CodexFileChangeDisplay(
            verb: verb,
            pathText: changes.count == 1 ? displayFileChangePath(changes[0]) : nil,
            addedText: total.added > 0 ? "+\(total.added)" : nil,
            removedText: total.removed > 0 ? "-\(total.removed)" : nil,
            isRunning: isRunning,
            hiddenFileCount: max(0, changes.count - visibleChanges.count),
            files: visibleChanges.map(fileChangeFileDisplay)
        )
    }

    static func toolAction(_ text: String, toolName: String?) -> String {
        switch toolActivity(text: text, toolName: toolName).bucket {
        case .edited:
            return L10n.isZh ? "Edited files" : "Edited files"
        case .searched:
            return L10n.isZh ? "Searched code" : "Searched code"
        case .read:
            let command = commandValue(text)
            let count = readFileCount(command ?? "")
            if count > 1 {
                return "Read \(count) files"
            }
            return "Read a file"
        case .inspectedGit:
            return L10n.isZh ? "Inspected git" : "Inspected git"
        case .listed:
            return L10n.isZh ? "Listed files" : "Listed files"
        case .fetched:
            return L10n.isZh ? "Fetched URL" : "Fetched URL"
        case .ran:
            return L10n.isZh ? "Ran command" : "Ran command"
        }
    }

    private static func canUseExactOutputAccounting(_ source: String) -> Bool {
        source.index(source.startIndex, offsetBy: exactOutputAccountingLimit + 1, limitedBy: source.endIndex) == nil
    }

    private static func boundedOutputLines(
        _ source: String,
        maxRows: Int,
        expandHint: String
    ) -> CodexOutputPreview {
        if maxRows == 1 {
            return CodexOutputPreview(
                lines: [boundedText(source, maxLines: 1, maxChars: collapsedOutputLineChars,
                                    truncationSuffix: "…").text],
                omittedLines: nil,
                isTruncated: true
            )
        }

        let preview = boundedText(
            source,
            maxLines: max(1, maxRows - 1),
            maxChars: min(expandedLayoutChars, collapsedOutputLayoutChars),
            truncationSuffix: "\n\(ellipsisUnknown(hint: expandHint))"
        )
        return CodexOutputPreview(
            lines: logicalLines(preview.text).map(clippedCollapsedOutputLine),
            omittedLines: nil,
            isTruncated: true
        )
    }

    private static func collapsedOutputNeedsCharClip(_ lines: [String]) -> Bool {
        var total = 0
        for line in lines {
            let count = line.count
            if count > collapsedOutputLineChars { return true }
            total += count
            if total > collapsedOutputLayoutChars { return true }
        }
        return false
    }

    private static func clippedCollapsedOutputLine(_ line: String) -> String {
        guard line.index(line.startIndex, offsetBy: collapsedOutputLineChars + 1, limitedBy: line.endIndex) != nil else {
            return line
        }
        let end = line.index(line.startIndex, offsetBy: max(1, collapsedOutputLineChars - 1))
        return String(line[..<end]) + "…"
    }

    private static func boundedText(
        _ source: String,
        maxLines: Int,
        maxChars: Int,
        truncationSuffix: String
    ) -> CodexTextPreview {
        guard !source.isEmpty else { return CodexTextPreview(text: "", isTruncated: false) }
        let maxLines = max(1, maxLines)
        let maxChars = max(1, maxChars)
        var index = source.startIndex
        var end = source.startIndex
        var lines = 1
        var chars = 0
        var truncated = false

        while index < source.endIndex {
            if chars >= maxChars {
                truncated = true
                break
            }
            let ch = source[index]
            if ch == "\n", lines >= maxLines {
                truncated = true
                break
            }
            let next = source.index(after: index)
            end = next
            index = next
            chars += 1
            if ch == "\n" { lines += 1 }
        }
        if index < source.endIndex { truncated = true }

        let text = truncated
            ? String(source[..<end]) + truncationSuffix
            : source
        return CodexTextPreview(text: text, isTruncated: truncated)
    }

    private static func boundedLogicalLines(
        _ source: String,
        maxLines: Int,
        maxChars: Int
    ) -> [String] {
        logicalLines(boundedText(
            source,
            maxLines: maxLines,
            maxChars: maxChars,
            truncationSuffix: ""
        ).text)
    }

    private static func logicalLines(_ source: String) -> [String] {
        guard !source.isEmpty else { return [] }
        var parts = source.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        if source.hasSuffix("\n"), !parts.isEmpty {
            parts.removeLast()
        }
        return parts
    }

    private static func ellipsis(_ omitted: Int, hint: String) -> String {
        "… +\(omitted) lines (\(hint))"
    }

    private static func ellipsisUnknown(hint: String) -> String {
        "… (\(hint))"
    }

    private static func layoutClipText() -> String {
        L10n.isZh ? "…（内容过长，已截断显示）" : "… (content clipped for app stability)"
    }

    private static func isDurationText(_ text: String) -> Bool {
        let lower = text.lowercased()
        guard !lower.contains("token") else { return false }
        let units = ["s", "m", "h", "秒", "分钟", "小时"]
        return units.contains { lower.contains($0) }
            && lower.contains(where: { $0.isNumber })
    }

    private static func jsonObject(_ text: String) -> [String: Any]? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return obj
    }

    private static func firstString(in obj: [String: Any], keys: [String]) -> String? {
        for key in keys {
            if let value = obj[key] as? String {
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
            if let number = obj[key] as? NSNumber {
                return number.stringValue
            }
        }
        return nil
    }

    private static func nestedString(in obj: [String: Any], parent: String, keys: [String]) -> String? {
        guard let nested = obj[parent] as? [String: Any] else { return nil }
        return firstString(in: nested, keys: keys)
    }

    private static func looksLikeAutomation(toolName: String?, obj: [String: Any]) -> Bool {
        let lowerTool = (toolName ?? "").lowercased()
        if lowerTool.contains("automation")
            || lowerTool.contains("schedule")
            || lowerTool.contains("cron")
            || lowerTool.contains("reminder") {
            return true
        }
        let keys = Set(obj.keys.map { $0.lowercased() })
        return !keys.isDisjoint(with: [
            "automation", "automation_id", "automation_title", "frequency",
            "schedule", "interval", "cron", "rrule", "jobname", "job_name",
        ])
    }

    private static func localizedSchedule(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard L10n.isZh else { return trimmed }
        let lower = trimmed.lowercased()
            .replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: "_", with: " ")
        let parts = lower.split(whereSeparator: { $0.isWhitespace }).map(String.init)

        if parts.count >= 3, parts[0] == "every", let amount = Int(parts[1]) {
            let unit = parts[2]
            if unit.hasPrefix("minute") { return "每 \(amount) 分钟" }
            if unit.hasPrefix("hour") { return "每 \(amount) 小时" }
            if unit.hasPrefix("day") { return "每 \(amount) 天" }
            if unit.hasPrefix("week") { return "每 \(amount) 周" }
        }
        if parts.count >= 2, let amount = Int(parts[0]) {
            let unit = parts[1]
            if unit.hasPrefix("minute") { return "每 \(amount) 分钟" }
            if unit.hasPrefix("hour") { return "每 \(amount) 小时" }
            if unit.hasPrefix("day") { return "每 \(amount) 天" }
            if unit.hasPrefix("week") { return "每 \(amount) 周" }
        }
        return trimmed
    }

    private static func normalizedLinkTarget(_ raw: String) -> String {
        var out = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if out.hasPrefix("<"), out.hasSuffix(">"), out.count >= 2 {
            out.removeFirst()
            out.removeLast()
        }
        return out.removingPercentEncoding ?? out
    }

    private static func fileReference(label: String, target: String) -> CodexFileReferenceDisplay? {
        let cleanTarget = target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTarget.isEmpty else { return nil }
        let lower = cleanTarget.lowercased()
        // Remote URLs are tappable inline links, never local file-reference
        // cards — e.g. [中央气象台](http://…/weather.html) must stay a link, not
        // render as a "Document · HTML" card (which opens the read-only local
        // file preview and can't actually load a web page).
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") { return nil }
        guard lower.hasPrefix("/")
            || lower.hasPrefix("file://")
            || lower.contains("/docs/")
            || CodexFilePresentation.recognizedFileExtension(path: lower) != nil else {
            return nil
        }

        let displayTitle = titleForFileReference(label: label, target: cleanTarget)
        guard !displayTitle.isEmpty else { return nil }
        let ext = CodexFilePresentation.recognizedFileExtension(
            path: displayTitle.lowercased())
            ?? CodexFilePresentation.recognizedFileExtension(path: lower)
        let family = CodexFilePresentation.cardFamily(path: displayTitle)
            ?? CodexFilePresentation.cardFamily(path: lower)
        let kind = fileFamilyTitle(family)
        let isHTML = ext == "html" || ext == "htm"
        let subtitle = isHTML ? (L10n.isZh ? "HTML 交互式预览" : "Interactive HTML preview") : (ext.map { "\(kind) · \($0.uppercased())" } ?? kind)
        return CodexFileReferenceDisplay(
            title: displayTitle,
            subtitle: subtitle,
            target: cleanTarget,
            openTitle: isHTML ? (L10n.isZh ? "打开预览" : "Open preview") : (L10n.isZh ? "打开" : "Open")
        )
    }

    private static func fileFamilyTitle(
        _ family: CodexFilePresentation.CardFamily?
    ) -> String {
        if L10n.isZh {
            switch family {
            case .image: return "图片"
            case .audio: return "音频"
            case .video: return "视频"
            case .archive: return "压缩包"
            case .model: return "3D 模型"
            case .text: return "文本"
            case .document, nil: return "文档"
            }
        }
        switch family {
        case .image: return "Image"
        case .audio: return "Audio"
        case .video: return "Video"
        case .archive: return "Archive"
        case .model: return "3D Model"
        case .text: return "Text"
        case .document, nil: return "Document"
        }
    }

    private static func fileChangeVerb(
        changes: [CodexFileUpdateChange],
        isRunning: Bool
    ) -> String {
        if changes.count > 1 {
            if L10n.isZh {
                return isRunning ? "正在编辑 \(changes.count) 个文件" : "已编辑 \(changes.count) 个文件"
            }
            let noun = changes.count == 1 ? "file" : "files"
            return isRunning ? "Editing \(changes.count) \(noun)" : "Edited \(changes.count) \(noun)"
        }

        let kind = changes.first?.kindType
        if L10n.isZh {
            if isRunning {
                switch kind {
                case "add": return "正在新增"
                case "delete": return "正在删除"
                default: return "正在编辑"
                }
            }
            switch kind {
            case "add": return "已新增"
            case "delete": return "已删除"
            default: return "已编辑"
            }
        }

        if isRunning {
            switch kind {
            case "add": return "Adding"
            case "delete": return "Deleting"
            default: return "Editing"
            }
        }
        switch kind {
        case "add": return "Added"
        case "delete": return "Deleted"
        default: return "Edited"
        }
    }

    private static func displayFileChangePath(_ change: CodexFileUpdateChange) -> String {
        let original = displayFilePath(change.path)
        guard let moved = change.movePath?.nilIfBlank else { return original }
        return "\(original) → \(displayFilePath(moved))"
    }

    private static func fileChangeTarget(_ change: CodexFileUpdateChange) -> String {
        change.movePath?.nilIfBlank ?? change.path
    }

    private static func fileChangeFileDisplay(
        _ change: CodexFileUpdateChange
    ) -> CodexFileChangeFileDisplay {
        let counts = fileChangeLineCounts(change)
        let title = displayFileChangePath(change)
        let target = fileChangeTarget(change)
        let subtitle = L10n.isZh ? "文件变更" : "File change"
        return CodexFileChangeFileDisplay(
            title: title,
            target: target,
            addedText: counts.added > 0 ? "+\(counts.added)" : nil,
            removedText: counts.removed > 0 ? "-\(counts.removed)" : nil,
            reference: CodexFileReferenceDisplay(
                title: title,
                subtitle: subtitle,
                target: target,
                openTitle: L10n.isZh ? "打开" : "Open"
            )
        )
    }

    private static func displayFilePath(_ rawPath: String) -> String {
        let path = canonicalFileTarget(rawPath).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !path.isEmpty else { return rawPath }
        if rawPath.hasPrefix("/") {
            return path.split(separator: "/").last.map(String.init) ?? path
        }
        return path
    }

    private static func canonicalFileTarget(_ raw: String) -> String {
        var clean = normalizedLinkTarget(raw)
        if let hash = clean.firstIndex(of: "#") {
            clean = String(clean[..<hash])
        }
        clean = stripLineSuffix(clean)
        if let url = URL(string: clean), url.isFileURL {
            clean = url.path
        }
        return clean
    }

    private static func isExcludedFileTarget(_ target: String, excluded: [String]) -> Bool {
        guard !excluded.isEmpty else { return false }
        let canonical = canonicalFileTarget(target)
        for item in excluded {
            if canonical == item { return true }
            if canonical.hasSuffix("/\(item)") || item.hasSuffix("/\(canonical)") { return true }
        }
        return false
    }

    private static func fileChangeLineCounts(
        _ change: CodexFileUpdateChange
    ) -> (added: Int, removed: Int) {
        let lines = boundedLogicalLines(
            change.diff,
            maxLines: diffCountLineLimit,
            maxChars: diffCountCharLimit
        )
        switch change.kindType {
        case "add":
            return (lines.count, 0)
        case "delete":
            return (0, lines.count)
        default:
            var added = 0
            var removed = 0
            for line in lines {
                if line.hasPrefix("+++") || line.hasPrefix("---") || line.hasPrefix("@@") {
                    continue
                }
                if line.hasPrefix("+") {
                    added += 1
                } else if line.hasPrefix("-") {
                    removed += 1
                }
            }
            return (added, removed)
        }
    }

    private static func titleForFileReference(label: String, target: String) -> String {
        let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedLabel.isEmpty, !trimmedLabel.contains("/") {
            return trimmedLabel
        }

        let withoutFragment = target.split(separator: "#", maxSplits: 1).first.map(String.init) ?? target
        let withoutLine = stripLineSuffix(withoutFragment)
        if let url = URL(string: withoutLine), url.isFileURL || url.scheme != nil {
            let last = url.lastPathComponent
            if !last.isEmpty { return last }
        }
        let trimmed = withoutLine.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmedLabel
    }

    private static func stripLineSuffix(_ path: String) -> String {
        guard let colon = path.lastIndex(of: ":") else { return path }
        let suffix = path[path.index(after: colon)...]
        guard !suffix.isEmpty, suffix.allSatisfy(\.isNumber) else { return path }
        return String(path[..<colon])
    }

    private static func toolActivity(text: String, toolName: String?) -> (bucket: CodexToolActivityBucket, readFileCount: Int) {
        let tool = (toolName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let lowerTool = tool.lowercased()
        let command = commandValue(text)
        let lowerCommand = command?.lowercased() ?? ""

        if lowerTool.contains("apply_patch")
            || lowerTool.contains("edit")
            || lowerCommand.contains("apply_patch")
            || lowerCommand.hasPrefix("patch ")
            || lowerCommand.hasPrefix("git apply ") {
            return (.edited, 0)
        }

        if lowerTool.contains("grep")
            || lowerTool.contains("search")
            || lowerTool == "rg"
            || lowerCommand.hasPrefix("rg ")
            || lowerCommand.contains(" rg ")
            || lowerCommand.hasPrefix("grep ")
            || lowerCommand.hasPrefix("git grep ")
            || lowerCommand.hasPrefix("find ") {
            return (.searched, 0)
        }

        if lowerTool.contains("read")
            || lowerTool == "open"
            || looksLikeReadCommand(lowerCommand) {
            return (.read, readFileCount(command ?? ""))
        }

        if lowerCommand.hasPrefix("git status")
            || lowerCommand.hasPrefix("git diff")
            || lowerCommand.hasPrefix("git show")
            || lowerCommand.hasPrefix("git log") {
            return (.inspectedGit, 0)
        }

        if lowerCommand.hasPrefix("ls ") || lowerCommand == "ls" {
            return (.listed, 0)
        }

        if lowerTool.contains("web") || lowerCommand.hasPrefix("curl ") {
            return (.fetched, 0)
        }

        return (.ran, 0)
    }

    private static func normalizedCommandActionType(_ type: String) -> String {
        switch type {
        case "list_files", "list-files", "list":
            return "listFiles"
        default:
            return type
        }
    }

    private static func uniqueReadNames(from actions: [CodexCommandAction]) -> [String] {
        var seen = Set<String>()
        var names: [String] = []
        for action in actions where normalizedCommandActionType(action.type) == "read" {
            let name = action.name?.nilIfBlank ?? action.path?.nilIfBlank ?? action.command
            if seen.insert(name).inserted {
                names.append(name)
            }
        }
        return names.isEmpty ? ["file"] : names
    }

    private static func joinedToolActivityFragments(_ fragments: [String]) -> String {
        guard let first = fragments.first else { return "" }
        let rest = fragments.dropFirst().map(lowerFirstWord)
        if L10n.isZh {
            return ([first] + rest).joined(separator: "和")
        }
        return ([first] + rest).joined(separator: ", ")
    }

    private static func lowerFirstWord(_ text: String) -> String {
        guard let first = text.first else { return text }
        return first.lowercased() + String(text.dropFirst())
    }

    private static func commandValue(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return trimmed
        }
        for key in ["command", "cmd", "query", "pattern", "path", "file_path", "url", "description"] {
            if let value = obj[key] as? String, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return value.replacingOccurrences(of: "\n", with: " ")
            }
        }
        return nil
    }

    private static func looksLikeReadCommand(_ lowerCommand: String) -> Bool {
        let prefixes = [
            "cat ", "sed ", "sed -n ", "nl ", "head ", "tail ", "less ",
            "bat ", "wc ", "awk ", "python - <<", "node - <<",
        ]
        return prefixes.contains { lowerCommand.hasPrefix($0) }
    }

    private static func readFileCount(_ command: String) -> Int {
        let tokens = command
            .split(whereSeparator: { $0.isWhitespace })
            .map { token in
                token.trimmingCharacters(in: CharacterSet(charactersIn: "\"'`,;()[]{}"))
            }
        let skip = Set(["cat", "sed", "nl", "head", "tail", "less", "bat", "wc", "awk"])
        let candidates = tokens.filter { token in
            guard !token.isEmpty else { return false }
            guard !skip.contains(token.lowercased()) else { return false }
            guard !token.hasPrefix("-") else { return false }
            guard token != "|" && token != ">" && token != "<" && token != "&&" && token != "||" else { return false }
            if token.contains("/") { return true }
            if token.contains(".") && !token.allSatisfy({ $0.isNumber || $0 == "." }) { return true }
            return false
        }
        return max(1, min(candidates.count, 9))
    }

    // MARK: - Fenced plain text

    /// How many hard lines the in-bubble card keeps before the expand sheet
    /// shows the rest. Wide ASCII diagrams stay on one line and scroll
    /// sideways — this cap is height only.
    static let fenceCardMaxVisibleLines = 16

    static func markdownSegments(_ source: String) -> [CodexMarkdownSegment] {
        CodexMarkdownSegment.parse(source)
    }

    static func isPlainFenceLanguage(_ language: String?) -> Bool {
        let raw = language?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return raw.isEmpty || raw == "text" || raw == "txt" || raw == "plain" || raw == "plaintext"
    }

    static func fenceTitle(language: String?) -> String {
        if isPlainFenceLanguage(language) {
            return L10n.Codex.plainTextFence
        }
        return language?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? L10n.Codex.plainTextFence
    }

    /// Keep internal spaces (ASCII alignment). Only strip the fence's
    /// surrounding blank lines so the card doesn't grow a phantom row.
    static func fenceBody(_ code: String) -> String {
        var start = code.startIndex
        var end = code.endIndex
        while start < end, code[start] == "\n" { start = code.index(after: start) }
        while end > start, code[code.index(before: end)] == "\n" {
            end = code.index(before: end)
        }
        return String(code[start..<end])
    }

    static func fenceLineCount(_ code: String) -> Int {
        max(1, code.split(separator: "\n", omittingEmptySubsequences: false).count)
    }

    static func fenceCardPreview(_ code: String) -> String {
        let lines = code.split(separator: "\n", omittingEmptySubsequences: false)
        guard lines.count > fenceCardMaxVisibleLines else { return code }
        return lines.prefix(fenceCardMaxVisibleLines).joined(separator: "\n")
    }

}


private extension String {
    var nilIfBlank: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

/// The collection measures and paints the same block. Parse it once, before
/// prose clipping; don't duplicate a large document on every sizing pass.
private final class CodexTableSegments: NSObject {
    let value: [CodexMarkdownSegment]
    init(_ value: [CodexMarkdownSegment]) { self.value = value }
}

enum CodexTableSegmentCache {
    private static let cache: NSCache<NSString, CodexTableSegments> = {
        let cache = NSCache<NSString, CodexTableSegments>()
        cache.countLimit = 32
        cache.totalCostLimit = 8 * 1024 * 1024
        return cache
    }()
    static func segments(_ source: String) -> [CodexMarkdownSegment] {
        let key = source as NSString
        if let cached = cache.object(forKey: key) { return cached.value }
        let result = CodexTUIFormatting.markdownSegments(source)
        cache.setObject(CodexTableSegments(result), forKey: key, cost: source.utf8.count * 3)
        return result
    }
}
