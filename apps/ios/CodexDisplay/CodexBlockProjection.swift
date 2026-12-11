import Foundation

/// One Codex transcript record as the session protocol carries it
/// (`CodexBlock` v1 in apps/web/src/codex-transcript.ts). Field names follow the
/// computer bridge's `TranscriptEntry`.
struct CodexWireBlock: Codable, Equatable {
    let seq: Int
    let kind: String
    var uuid: String? = nil
    var text: String? = nil
    var name: String? = nil
    var inputJson: String? = nil
    var commandActions: [CodexCommandAction]? = nil
    var commandSource: String? = nil
    var fileChanges: [CodexFileUpdateChange]? = nil
    var fileChangeStatus: String? = nil
    var isError: Bool? = nil
    var toolUseId: String? = nil
    var subtype: String? = nil
    var outputTokens: Int? = nil
    var timestamp: String? = nil
    var media: CCTranscriptMedia? = nil
    var truncatedChars: Int? = nil
    var totalTokens: Int? = nil
    var contextWindow: Int? = nil
    var replacementHistoryItems: Int? = nil
    var questionReplies: [CodexQuestionReply]? = nil
    var codexSubagent: CodexSubagentActivity? = nil
}

/// The official activity line of a running Codex turn (`activity_status`).
struct CodexWireActivity: Codable, Equatable {
    var phase: String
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
    var startedAt: String? = nil

    var state: CodexActivityState {
        CodexActivityState(
            phase: CodexActivityPhase(rawBridgeValue: phase), active: active, summary: summary,
            count: count, stepCurrent: stepCurrent, stepTotal: stepTotal, filesChanged: filesChanged,
            added: added, removed: removed, actionSummary: actionSummary, sourceLocale: sourceLocale,
            startedAt: CodexBlockProjection.parseTS(startedAt))
    }
}

/// Live state of the open conversation besides its records.
struct CodexWireLive: Codable, Equatable {
    var activity: CodexWireActivity? = nil
    var steps: [CodexWireActivity] = []
    var turnStartedAt: String? = nil
    /// Codex's own heading for the running turn.
    var workTitle: String? = nil
    /// "approval" / "input": the running turn waits for the person.
    var waiting: String? = nil
    /// Codex's own observation says a turn is running.
    var working: Bool = false
}

/// A row of the open-source paper before projection: a committed record, a
/// live row still streaming, or one of the person's own messages on its way.
struct CodexPaperLine: Equatable {
    enum Delivery: Equatable { case none, waiting, sending, received, unknown, refused, failed }
    let id: String
    let role: String
    let text: String
    var block: CodexWireBlock?
    var delivery: Delivery = .none
    var sentAt: Date?
    var reason: String?
}

/// The open-source adapter in front of the production Codex cells:
/// transcript records → `CodexBlock` rows, with the same rules as the
/// production session model (`blocks(from:)`, `applyActivity`,
/// `compactToolActivity`, the working-row clock and token count).
enum CodexBlockProjection {
    struct Paper {
        var blocks: [CodexBlock]
        var isWorking: Bool
        var workingSince: Date?
        var workingTokens: Int?
        var activity: CodexActivityState?
        var steps: [CodexActivityState]
        /// The line above the composer while a turn runs (production
        /// `CodexObservationLifecycle.workStatus`).
        var workStatus: CodexTurnWorkStatus
    }

    /// The person's own messages; the paper offers retry/delete on these only.
    static let localPrefix = "pending-"

    static func paper(lines: [CodexPaperLine], live: CodexWireLive?, now: Date = Date()) -> Paper {
        var rows: [CodexBlock] = []
        var records: [CodexWireBlock] = []
        var batch: [CodexWireBlock] = []
        var turnStart: Date?
        let active = live?.working == true
        func flush() {
            guard !batch.isEmpty else { return }
            let converted = blocks(from: batch, turnStartedAt: turnStart)
            turnStart = converted.turnStart
            rows.append(contentsOf: converted.rows)
            batch.removeAll()
        }
        for line in lines {
            if let block = line.block {
                records.append(block)
                batch.append(block)
                continue
            }
            flush()
            if let row = looseBlock(line, streaming: active) { rows.append(row) }
        }
        flush()

        uniqueIds(&rows)
        let raw = CodexGeneratedImagePolicy.placeAtTurnEnd(CodexConfirmingPolicy.compact(rows))
        let applied = applyActivity(raw, active: active)
        var painted = applied.blocks
        let liveRows = CodexLivePaperPolicy.apply(
            rows: painted.map { CodexLivePaperRow(kind: livePaperKind($0.kind), isStreaming: $0.isStreaming) },
            activityActive: active)
        let currentUser = painted.lastIndex(where: { $0.kind == .user }) ?? -1
        for index in painted.indices {
            painted[index].isTurnInProgress = active && index > currentUser && painted[index].kind != .queuedUser
            painted[index].isStreaming = active && liveRows[index].isStreaming
            if !active { painted[index].isRunning = false }
        }
        let activity = live?.activity.map(\.state)
        let shapeWorking = active && (activity?.isActive == true ? false : applied.shapeWorking)
        let showRow = CodexWorkingRowPolicy.shouldShow(
            activityActive: active && activity?.isActive == true, phoneTurnInFlight: active,
            shapeWorking: shapeWorking, lastIsVoicePending: false)
        return Paper(
            blocks: compactToolActivity(painted),
            isWorking: showRow,
            workingSince: showRow ? workingSince(records: records, live: live, now: now) : nil,
            workingTokens: showRow ? workingTokens(records: records) : nil,
            activity: showRow ? activity : nil,
            steps: showRow ? (live?.steps ?? []).map(\.state) : [],
            workStatus: workStatus(live: live, activity: activity))
    }

    static func workStatus(live: CodexWireLive?, activity: CodexActivityState?) -> CodexTurnWorkStatus {
        guard let live, live.working else { return .init(visible: false, animating: false, title: "") }
        let title: String
        switch live.waiting {
        case "approval": title = L10n.isZh ? "等待批准" : "Waiting for approval"
        case "input": title = L10n.isZh ? "等待回答" : "Waiting for input"
        default:
            title = [live.workTitle, CodexTUIFormatting.activityStatusText(activity, elapsedSeconds: 0)]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first(where: { !$0.isEmpty }) ?? (L10n.isZh ? "正在工作" : "Working")
        }
        return .init(visible: true, animating: live.waiting == nil, title: String(title.prefix(512)))
    }

    /// Row identity is `e<index>`; a rewritten transcript can repeat an
    /// index, so a repeat takes its position on the paper as well (the
    /// collection view needs unique IDs). `historyRange` keeps the index.
    static func uniqueIds(_ rows: inout [CodexBlock]) {
        var seen = Set<String>()
        for index in rows.indices where !seen.insert(rows[index].id).inserted {
            rows[index].id += "@\(index)"
            seen.insert(rows[index].id)
        }
    }

    /// A row without a record: the person's own message, or a live row the
    /// computer has not committed yet (an older bridge sends only these).
    private static func looseBlock(_ line: CodexPaperLine, streaming: Bool) -> CodexBlock? {
        let text = line.text
        switch line.role {
        case "user", "user_text":
            let visible = NextingSendMarker.strip(text)
            guard !visible.isEmpty else { return nil }
            let local = line.delivery != .none
            var bubble = CodexBlock(id: local ? localPrefix + line.id : line.id, kind: .user, text: visible,
                                    toolName: nil, isError: false, streamKey: nil)
            bubble.sentAt = line.sentAt
            switch line.delivery {
            case .sending: bubble.deliveryStatus = .confirming
            case .waiting: bubble.deliveryStatus = .waitingForConnection(since: line.sentAt ?? Date())
            case .unknown: bubble.deliveryStatus = .unconfirmed(checkAgainAvailable: false)
            case .refused, .failed: bubble.deliveryStatus = .failedRetryable(reason: line.reason)
            case .received: bubble.deliveryStatus = .delivered; bubble.handoffConfirmed = true
            case .none: bubble.handoffConfirmed = true
            }
            if line.delivery == .refused || line.delivery == .failed { bubble.failureDetail = line.reason }
            return bubble
        case "assistant", "assistant_text":
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return CodexBlock(id: line.id, kind: .assistant, text: text, toolName: nil,
                              isError: false, streamKey: line.id, isStreaming: streaming)
        case "thought", "thinking", "reasoning_summary":
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return CodexBlock(id: line.id, kind: .reasoningSummary, text: text, toolName: nil,
                              isError: false, streamKey: line.id)
        case "tool", "tool_use", "tool_result":
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return CodexBlock(id: line.id, kind: .toolResult, text: text, toolName: nil,
                              isError: false, streamKey: nil)
        default:
            return nil
        }
    }

    /// The running turn's start: Codex's own observation, else its user record.
    static func workingSince(records: [CodexWireBlock], live: CodexWireLive?, now: Date) -> Date {
        if let started = parseTS(live?.turnStartedAt), started <= now { return started }
        if let ts = records.last(where: { $0.kind == "user_text" }).flatMap({ parseTS($0.timestamp) }),
           ts <= now, now.timeIntervalSince(ts) < 3600 {
            return ts
        }
        return now
    }

    /// Output tokens committed since the turn's user record.
    static func workingTokens(records: [CodexWireBlock]) -> Int? {
        var sum = 0
        for record in records.reversed() {
            if record.kind == "user_text" { break }
            if record.kind == "assistant_text", let n = record.outputTokens { sum += n }
        }
        return sum > 0 ? sum : nil
    }

    // MARK: - Production conversion (CodexSessionModel.blocks(from:))

    nonisolated(unsafe) private static let tsParser: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let tsLock = NSLock()
    static func parseTS(_ s: String?) -> Date? {
        guard let s else { return nil }
        tsLock.lock()
        defer { tsLock.unlock() }
        return tsParser.date(from: s) ?? ISO8601DateFormatter().date(from: s)
    }

    /// "↓ 1.2k tokens · 19s" — real numbers from the rollout.
    private static func statsLine(tokens: Int?, started: Date?, finished: Date?) -> String? {
        var parts: [String] = []
        if let n = tokens {
            parts.append(n >= 1000 ? String(format: "↓ %.1fk tokens", Double(n) / 1000) : "↓ \(n) tokens")
        }
        if let a = started, let b = finished {
            let secs = Int(b.timeIntervalSince(a).rounded())
            if secs > 0 { parts.append("\(secs)s") }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func contextCompactedText(_ e: CodexWireBlock) -> String {
        var parts: [String] = []
        if let tokens = e.totalTokens { parts.append(CodexTUIFormatting.tokenText(tokens)) }
        if let items = e.replacementHistoryItems {
            parts.append(L10n.isZh ? "\(items) 条上下文" : "\(items) history items")
        }
        let base = L10n.isZh ? "Codex 已压缩上下文" : "Codex compacted context"
        return parts.isEmpty ? base : "\(base) · \(parts.joined(separator: " · "))"
    }

    static func subagentLabel(_ activity: CodexSubagentActivity) -> String {
        let state: String
        switch activity.kind {
        case "started": state = L10n.isZh ? "已启动" : "Started"
        case "interacted": state = L10n.isZh ? "已交互" : "Interacted"
        case "completed": state = L10n.Codex.stopFinished
        case "interrupted": state = L10n.Codex.interrupted
        default: state = activity.kind
        }
        // Read-only here: the subagent's own transcript stays on the computer.
        return "↳ " + L10n.Codex.subagent + " · " + String(activity.displayName.prefix(120)) + " · " + state
    }

    /// Converts consecutive records. Block IDs are `e<absolute index>`:
    /// unique by construction and stable across appends and older pages.
    static func blocks(from entries: [CodexWireBlock], turnStartedAt: Date? = nil) -> (rows: [CodexBlock], turnStart: Date?) {
        var out: [CodexBlock] = []
        var turnStart = turnStartedAt
        for e in entries {
            if e.kind == "user_text" { turnStart = parseTS(e.timestamp) }
            var kind: CodexBlock.Kind?
            switch e.kind {
            case "user_text": kind = .user
            case "assistant_text": kind = .assistant
            case "thinking":
                kind = (e.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : .thinking
            case "reasoning_summary":
                kind = (e.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : .reasoningSummary
            case "tool_use": kind = .toolUse
            case "tool_result": kind = .toolResult
            case "file_change": kind = .fileChange
            case "image": kind = .image
            case "system":
                kind = (e.subtype == "turn_aborted" || e.subtype == "context_compacted" || e.subtype == "codex_subagent_activity")
                    ? .system : nil
            default: kind = nil
            }
            if e.codexSubagent != nil { kind = .system }
            guard let k = kind else { continue }
            let text: String
            switch e.kind {
            case "tool_use": text = e.inputJson ?? ""
            case "file_change": text = ""
            case "image": text = e.media?.filename ?? "[image]"
            case "system": text = e.subtype == "context_compacted" ? contextCompactedText(e) : L10n.Codex.interrupted
            default: text = e.text ?? ""
            }
            let visible = k == .user ? NextingSendMarker.strip(text) : text
            // Image-only sends can have a marker-only text record beside media.
            if k == .user && visible.isEmpty && e.questionReplies == nil { continue }
            var block = CodexBlock(id: "e\(e.seq)", kind: k, text: visible, toolName: e.name, media: e.media,
                                   commandActions: e.commandActions, commandSource: e.commandSource,
                                   fileChanges: e.fileChanges, fileChangeStatus: e.fileChangeStatus,
                                   fileChangeItemId: e.uuid,
                                   // Undo/reapply is a write on the computer; this paper is read-only.
                                   fileChangeActionState: .unavailable(nil),
                                   isError: e.isError ?? false, streamKey: nil)
            block.historyRange = e.seq..<(e.seq + 1)
            if e.codexSubagent != nil || e.subtype == "codex_subagent_activity" {
                block.subagentActivity = e.codexSubagent
                block.text = e.codexSubagent.map(subagentLabel) ?? L10n.Codex.subagent
            }
            if e.kind == "file_change" { block.isRunning = e.fileChangeStatus == "inProgress" }
            if e.kind == "image" { block.subtype = e.subtype }
            if e.kind == "user_text" {
                block.questionReplies = e.questionReplies
                block.sentAt = turnStart
                block.handoffConfirmed = true
            }
            if e.kind == "tool_use" || e.kind == "tool_result" { block.sourceMessageId = e.uuid }
            if e.kind == "tool_use", let source = CodexSourceItemMetadata(text) {
                block.sourceTurnId = source.turnId
                block.sourceItemIndex = source.itemIndex
                block.isRunning = false // historical content never proves execution
            }
            if e.kind == "reasoning_summary" { block.streamKey = e.uuid }
            if e.kind == "assistant_text" {
                block.sourceMessageId = e.uuid
                block.statsLine = statsLine(tokens: e.outputTokens, started: turnStart, finished: parseTS(e.timestamp))
            }
            out.append(block)
        }
        return (coalescingFileChanges(out), turnStart)
    }

    static func coalescingFileChanges(_ blocks: [CodexBlock]) -> [CodexBlock] {
        var out: [CodexBlock] = []
        for block in blocks {
            if block.kind == .fileChange, let previous = out.indices.last,
               out[previous].kind == .fileChange,
               let left = out[previous].fileChangeItemId, let right = block.fileChangeItemId, left == right {
                var merged = out[previous]
                // Records of one patch item: hunks of the same path join
                // (as production concatenates them); a record that repeats
                // a diff already shown (patch begin, then end) adds nothing.
                var files = merged.fileChanges ?? []
                for change in block.fileChanges ?? [] {
                    guard let at = files.firstIndex(where: { $0.path == change.path }) else {
                        files.append(change)
                        continue
                    }
                    let shown = files[at].diff
                    if change.diff.isEmpty || shown.contains(change.diff) { continue }
                    let diff = change.diff.contains(shown) ? change.diff
                        : shown + (shown.hasSuffix("\n") ? "" : "\n") + change.diff
                    files[at] = CodexFileUpdateChange(path: change.path, kindType: change.kindType,
                                                      movePath: change.movePath ?? files[at].movePath, diff: diff)
                }
                merged.fileChanges = files
                merged.fileChangeStatus = block.fileChangeStatus ?? merged.fileChangeStatus
                merged.isRunning = block.isRunning
                merged.isError = block.isError
                // Sequence numbers can repeat or run backwards after a rewrite.
                let bounds = [merged.historyRange, block.historyRange].compactMap { $0 }
                if let lower = bounds.map(\.lowerBound).min(), let upper = bounds.map(\.upperBound).max(), lower <= upper {
                    merged.historyRange = lower..<upper
                }
                out[previous] = merged
            } else {
                out.append(block)
            }
        }
        return out
    }

    // MARK: - Production shape rules (CodexSessionModel)

    private static func livePaperKind(_ kind: CodexBlock.Kind) -> CodexLivePaperKind {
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

    /// Smallest source span covering `rows`; nil when none has one.
    private static func spanning<Rows: Sequence>(_ rows: Rows) -> Range<Int>? where Rows.Element == CodexBlock {
        let ranges = rows.compactMap(\.historyRange)
        guard let lower = ranges.map(\.lowerBound).min(), let upper = ranges.map(\.upperBound).max() else { return nil }
        return lower..<upper
    }

    /// Consecutive Read/List/Search calls are one "Explored" row and
    /// consecutive image views one "Viewed images" row, like Codex Desktop.
    static func compactToolActivity(_ blocks: [CodexBlock]) -> [CodexBlock] {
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
