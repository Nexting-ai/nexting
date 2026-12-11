import Foundation

/// One Claude Code transcript record as the session protocol carries it
/// (`CCBlock` v1 in apps/web/src/cc-transcript.ts). Field names follow the
/// computer bridge's `TranscriptEntry`.
struct CCWireBlock: Codable, Equatable {
    let seq: Int
    let kind: String
    var uuid: String? = nil
    var text: String? = nil
    var name: String? = nil
    var inputJson: String? = nil
    var toolUseId: String? = nil
    var isError: Bool? = nil
    var subtype: String? = nil
    var outputTokens: Int? = nil
    var timestamp: String? = nil
    var media: CCTranscriptMedia? = nil
    var hiddenOnOfficialWindow: Bool? = nil
    var truncatedChars: Int? = nil
    var isApiErrorMessage: Bool? = nil
}

/// Live state of the open conversation besides its records.
struct CCWireLive: Codable, Equatable {
    var verb: String? = nil
    var tip: String? = nil
    var error: String? = nil
    var elapsedSeconds: Int? = nil
    /// Phone clock (ms) when `elapsedSeconds` was observed.
    var observedAt: Double? = nil
    var outputTokens: Int? = nil
    var usageTokens: Int? = nil
    var agents: [CCSubagentRosterAgent] = []
    var working: Bool = false
}

/// A row of the open-source paper before projection: either a record from
/// the computer, or one of the person's own messages still on its way.
struct CCPaperLine: Equatable {
    enum Delivery: Equatable { case none, waiting, sending, received, unknown, refused, failed }
    let id: String
    let role: String
    let text: String
    var block: CCWireBlock?
    var delivery: Delivery = .none
    var sentAt: Date?
    var reason: String?
}

/// The open-source adapter in front of the production Claude Code cells:
/// transcript records → `CCBlock` rows, with the same rules as production's
/// `CCSessionModel.blocks(from:)`, `applyActivity` and working-row clock.
enum CCBlockProjection {
    struct Paper: Equatable {
        var blocks: [CCBlock]
        var isWorking: Bool
        var workingSince: Date?
        var workingTokens: Int?
        var activity: String?
        var todoList: CCTodoList?
    }

    /// Local bubbles use production's pending prefix so the paper treats them
    /// as the person's own sends (CCTranscriptCollectionView.isLocalSendId).
    static let localPrefix = "pending-"

    static func paper(lines: [CCPaperLine], live: CCWireLive?, now: Date = Date()) -> Paper {
        var rows: [CCBlock] = []
        var records: [CCWireBlock] = []
        var carry = BlockCarry()
        var localIds = Set<String>()
        var batch: [CCWireBlock] = []
        // Consecutive records convert together, like production's pages.
        func flush() {
            guard !batch.isEmpty else { return }
            let converted = blocks(from: batch, carry: carry)
            batch.removeAll()
            carry = converted.carryOut
            rows.append(contentsOf: converted.rows)
            for patch in converted.backPatches {
                if let index = rows.lastIndex(where: {
                    $0.sourceIndex == patch.askAbs && $0.kind == .toolUse && $0.toolName == "AskUserQuestion"
                }) {
                    rows[index].askAnswers = patch.answers
                }
            }
        }
        for line in lines {
            if let block = line.block {
                records.append(block)
                batch.append(block)
                continue
            }
            flush()
            if line.role == "user" || line.role == "user_text" {
                var bubble = CCBlock(id: localPrefix + line.id, kind: .user, text: line.text,
                                     toolName: nil, isError: false, streamKey: nil)
                bubble.sentAt = line.sentAt
                switch line.delivery {
                case .sending: bubble.sending = true
                case .waiting: bubble.waiting = true
                case .refused, .failed:
                    bubble.failed = true
                    bubble.failureReason = line.reason
                case .unknown:
                    bubble.failed = true
                    bubble.retryAllowed = true
                    bubble.failureDetail = line.reason
                case .received, .none:
                    bubble.handoffConfirmed = true
                }
                if line.delivery != .none { localIds.insert(bubble.id) }
                rows.append(bubble)
            } else if let fallback = legacyBlock(line) {
                // A bridge without structured records: text only.
                rows.append(fallback)
            }
        }
        flush()
        let working = live?.working == true
        let active = applyActivity(rows, active: working, localUserIds: localIds)
        let showRow = shouldShowWorkingRow(blocks: active.blocks, isWorking: working,
                                           shapeWorking: working && active.shapeWorking)
        return Paper(
            blocks: active.blocks,
            isWorking: showRow,
            workingSince: showRow ? workingSince(records: records, live: live, now: now) : nil,
            workingTokens: showRow ? workingTokens(records: records, live: live) : nil,
            activity: active.activity,
            todoList: CCTodoList.derive(from: records.map {
                CCTodoScanEntry(kind: $0.kind, name: $0.name, inputJson: $0.inputJson, isError: $0.isError,
                                timestamp: $0.timestamp, uuid: $0.uuid, toolUseId: $0.toolUseId, absoluteIndex: $0.seq)
            }))
    }

    private static func legacyBlock(_ line: CCPaperLine) -> CCBlock? {
        let kind: CCBlock.Kind
        switch line.role {
        case "assistant", "assistant_text": kind = .assistant
        case "thinking", "thought": kind = .thinking
        case "tool", "tool_use": kind = .toolResult
        default: return nil
        }
        guard !line.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return CCBlock(id: line.id, kind: kind, text: line.text, toolName: nil, isError: false, streamKey: nil)
    }

    /// The official terminal's clock wins; otherwise the turn's user record.
    static func workingSince(records: [CCWireBlock], live: CCWireLive?, now: Date) -> Date {
        if let elapsed = live?.elapsedSeconds, let observed = live?.observedAt {
            let seen = Date(timeIntervalSince1970: observed / 1000)
            return seen.addingTimeInterval(-TimeInterval(max(0, elapsed)))
        }
        if let ts = records.last(where: { $0.kind == "user_text" }).flatMap({ parseTS($0.timestamp) }),
           ts <= now, now.timeIntervalSince(ts) < 3600 {
            return ts
        }
        return now
    }

    /// Committed output tokens since the turn's user record plus the
    /// streaming count; the official terminal's own count wins.
    static func workingTokens(records: [CCWireBlock], live: CCWireLive?) -> Int? {
        var sum = 0
        for record in records.reversed() {
            if record.kind == "user_text" { break }
            if record.kind == "assistant_text", let n = record.outputTokens { sum += n }
        }
        let total = sum + (live?.usageTokens ?? 0)
        return CCOfficialWindowChrome.workingTokens(official: live?.outputTokens, jsonl: total > 0 ? total : nil)
    }

    // MARK: - Production conversion (CCSessionModel.blocks(from:startIndex:carry:))

    struct BlockCarry: Equatable {
        var turnStart: Date?
        var hideFollowing = false
        var openAsk: OpenAsk?

        struct OpenAsk: Equatable {
            /// Absolute index of the ask's record (back-patch key across calls).
            var abs: Int
            /// Position of the ask's record in the call that converted it;
            /// nil once carried into a later call.
            var offset: Int?
            var row: Int
            var questions: [String]
        }
    }

    struct BlockBackPatch: Equatable {
        var askAbs: Int
        var row: Int
        var answers: [String: String]
    }

    /// Converts records continuing from `carry`. Each record carries its own
    /// absolute index (`seq`), so pages and live appends need no start index.
    static func blocks(
        from entries: [CCWireBlock], carry: BlockCarry
    ) -> (rows: [CCBlock], carryOut: BlockCarry, backPatches: [BlockBackPatch]) {
        var out: [CCBlock] = []
        var turnStart = carry.turnStart
        var hideFollowing = carry.hideFollowing
        var openAsk = carry.openAsk
        openAsk?.offset = nil
        var backPatches: [BlockBackPatch] = []
        // First output row of each record of this call, by position in the
        // call (sequence numbers can repeat after a rewritten transcript).
        var entryStart: [Int] = []
        for (offset, e) in entries.enumerated() {
            let abs = e.seq
            let entryId = e.uuid ?? "history:\(abs)"
            entryStart.append(out.count)
            if e.kind == "user_text" { turnStart = parseTS(e.timestamp) }
            let kind: CCBlock.Kind?
            switch e.kind {
            case "user_text": kind = .user
            case "assistant_text": kind = .assistant
            // The CLI never persists thinking content; committed thinking is
            // empty and would paint a second spinner-like row.
            case "thinking":
                let body = (e.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                kind = body.isEmpty ? nil : .thinking
            case "tool_use": kind = .toolUse
            case "tool_result": kind = .toolResult
            case "image": kind = .image
            // A terminal-side mid-turn interrupt (Esc) is a subtle dim row.
            case "system": kind = e.subtype == "turn_aborted" ? .system : nil
            default: kind = nil
            }
            guard let k = kind else { continue }
            let text: String
            switch e.kind {
            case "tool_use": text = e.inputJson ?? ""
            case "image": text = e.media?.filename ?? "[image]"
            case "system": text = L10n.CC.interrupted
            default: text = e.text ?? ""
            }
            // The production app appends a send marker to what it sends; it is
            // never part of what the person wrote.
            var visible = k == .user ? NextingSendMarker.strip(text) : text
            if k == .user && visible.isEmpty && e.media == nil {
                hideFollowing = e.hiddenOnOfficialWindow == true
                continue
            }
            let attachments = k == .user ? (e.media?.attachments ?? []) : []
            if !attachments.isEmpty {
                visible = userBubbleText(
                    text: e.media?.attachmentsOnly == true ? "" : visible,
                    attachments: attachments)
            }
            var block = CCBlock(id: entryId, kind: k, text: visible,
                                toolName: e.name, media: attachments.isEmpty ? e.media : nil,
                                isError: e.isError ?? false,
                                streamKey: nil)
            block.toolUseId = e.kind == "tool_use" ? e.uuid : e.toolUseId
            if k == .user {
                hideFollowing = e.hiddenOnOfficialWindow == true
                block.hiddenOnOfficialWindow = hideFollowing
                if !block.isSyntheticUserInjection {
                    block.sentAt = turnStart
                    block.handoffConfirmed = true
                }
            } else if hideFollowing {
                block.hiddenOnOfficialWindow = true
            }
            if e.kind == "assistant_text" {
                block.statsLine = statsLine(tokens: e.outputTokens,
                                            started: turnStart,
                                            finished: parseTS(e.timestamp))
            }
            if k == .toolResult, !(e.isError ?? false), let ask = openAsk,
               let answers = parseAskAnswers(block.text, questions: ask.questions) {
                if let askOffset = ask.offset, askOffset < entryStart.count,
                   case let index = entryStart[askOffset] + ask.row, out.indices.contains(index),
                   out[index].kind == .toolUse {
                    out[index].askAnswers = answers
                } else {
                    backPatches.append(BlockBackPatch(askAbs: ask.abs, row: ask.row, answers: answers))
                }
                block.text = askAnsweredSummary(questions: ask.questions, answers: answers)
                openAsk = nil
            }
            block.sourceKey = "\(abs).0"
            block.sourceIndex = abs
            out.append(block)
            var row = 1
            for (offset, attachment) in attachments.enumerated() where attachment.isImageAttachment {
                var image = CCBlock(
                    id: attachmentBlockId(entryId: entryId, offset: offset),
                    kind: .image, text: attachment.filename ?? "[image]",
                    toolName: nil, media: attachment, isError: false, streamKey: nil)
                image.isUserImage = true
                image.sourceKey = "\(abs).\(row)"
                image.sourceIndex = abs
                row += 1
                out.append(image)
            }
            if k == .toolUse, e.name == "AskUserQuestion" {
                let questions = askQuestionTexts(block.text)
                openAsk = questions.isEmpty ? nil
                    : BlockCarry.OpenAsk(abs: abs, offset: offset, row: out.count - 1 - entryStart[offset], questions: questions)
            }
        }
        openAsk?.offset = nil
        return (out, BlockCarry(turnStart: turnStart, hideFollowing: hideFollowing, openAsk: openAsk), backPatches)
    }

    static func attachmentBlockId(entryId: String, offset: Int) -> String {
        "\(entryId)#att\(offset)"
    }

    static func attachmentOwnerId(_ blockId: String) -> String? {
        guard let range = blockId.range(of: "#att", options: .backwards),
              Int(blockId[range.upperBound...]) != nil else { return nil }
        return String(blockId[..<range.lowerBound])
    }

    /// Bubble text: what the person wrote, then each file attachment by name.
    static func userBubbleText(text: String, attachments: [CCTranscriptMedia]) -> String {
        var parts: [String] = []
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty { parts.append(typed) }
        let files = attachments.filter { !$0.isImageAttachment }
            .map { "📎 " + ($0.filename ?? "file") }
        if !files.isEmpty { parts.append(files.joined(separator: "\n")) }
        return parts.isEmpty ? L10n.CC.attachmentOnlyPlaceholder : parts.joined(separator: "\n\n")
    }

    // MARK: - AskUserQuestion answer back-fill

    /// The `questions[].question` texts of an AskUserQuestion tool_use input —
    /// the canonical answer keys, verbatim (contract grounded in
    /// the bridge's AskUserQuestion answer encoding).
    static func askQuestionTexts(_ inputJson: String) -> [String] {
        guard let data = inputJson.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let qs = obj["questions"] as? [[String: Any]]
        else { return [] }
        return qs.compactMap { q in
            guard let t = q["question"] as? String, !t.isEmpty else { return nil }
            return t
        }
    }

    /// Parse the CLI's AskUserQuestion answer tool_result:
    ///   `Your questions have been answered: "Q"="A", "Q2"="A2". You can now
    ///    continue with these answers in mind.`
    /// Answers may CONTAIN quotes and commas (multiSelect joins labels with
    /// ", "), an unanswered question is `"Q"=(no option selected)` (unquoted),
    /// and `selected preview:` / `notes:` segments can trail a pair — a blind
    /// regex mis-splits all of these, so parsing is anchored on the ask block's
    /// own question texts, strictly in order. Any anchor miss → nil.
    static func parseAskAnswers(_ text: String, questions: [String]) -> [String: String]? {
        let prefix = "Your questions have been answered: "
        let suffix = ". You can now continue with these answers in mind."
        guard !questions.isEmpty, text.hasPrefix(prefix), text.hasSuffix(suffix) else { return nil }
        let body = String(text.dropFirst(prefix.count).dropLast(suffix.count))
        var markers: [(start: String.Index, valueStart: String.Index)] = []
        var searchFrom = body.startIndex
        for q in questions {
            guard let r = body.range(of: "\"\(q)\"=", range: searchFrom..<body.endIndex) else { return nil }
            markers.append((r.lowerBound, r.upperBound))
            searchFrom = r.upperBound
        }
        var answers: [String: String] = [:]
        for (i, q) in questions.enumerated() {
            let end = i + 1 < markers.count ? markers[i + 1].start : body.endIndex
            var value = String(body[markers[i].valueStart..<end])
            // Drop the `, ` that joins the NEXT pair.
            if i + 1 < markers.count, value.hasSuffix(", ") { value = String(value.dropLast(2)) }
            // Quoted answer: cut at the closing quote, shedding trailing
            // `selected preview:` / `notes:` riders. Unquoted stays verbatim
            // (`(no option selected)`).
            if value.hasPrefix("\"") {
                value = String(value.dropFirst())
                if let cut = value.range(of: "\" selected preview:") ?? value.range(of: "\" notes:") {
                    value = String(value[..<cut.lowerBound])
                } else if value.hasSuffix("\"") {
                    value = String(value.dropLast())
                }
            }
            answers[q] = value
        }
        return answers
    }

    /// Compact answered summary for the tool_result row — mirrors the CLI's own
    /// rendering ("User answered Claude's questions: · Q → A") instead of the
    /// raw injected blob. Copy follows the compact form too, by design.
    static func askAnsweredSummary(questions: [String], answers: [String: String]) -> String {
        var lines = [L10n.CC.askAnsweredHeader]
        for q in questions {
            guard let a = answers[q] else { continue }
            let display = a == "(no option selected)" ? L10n.CC.askNoOptionSelected : a
            lines.append("· \(q) → \(display)")
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - Activity (CCSessionModel.applyActivity / shouldShowWorkingRow)

    static func shapeTail(_ blocks: [CCBlock]) -> CCBlock? {
        blocks.last(where: { attachmentOwnerId($0.id) == nil }) ?? blocks.last
    }

    /// tool_use rows after the last tool_result are still executing while the
    /// turn is live; inert history never animates.
    static func applyActivity(_ blocks: [CCBlock], active: Bool, localUserIds: Set<String>) -> (blocks: [CCBlock], shapeWorking: Bool, activity: String?) {
        guard active, let last = shapeTail(blocks) else { return (blocks, false, nil) }
        if last.kind == .user,
           CCWorkingRowPolicy.trailingUserBubbleIsLocal(
               failed: last.failed, isLocalPending: localUserIds.contains(last.id)) {
            return (blocks, false, nil)
        }
        var out = blocks
        var activity: String?
        let lastResultIdx = out.lastIndex(where: { $0.kind == .toolResult })
        for i in out.indices where out[i].kind == .toolUse {
            if lastResultIdx == nil || i > lastResultIdx! {
                out[i].isRunning = true
                activity = out[i].toolName
            }
        }
        let shapeWorking = last.kind != .assistant && last.kind != .system && last.kind != .voicePending
        return (out, shapeWorking, activity)
    }

    static func shouldShowWorkingRow(blocks: [CCBlock], isWorking: Bool, shapeWorking: Bool) -> Bool {
        guard isWorking || shapeWorking else { return false }
        guard let last = shapeTail(blocks) else { return true }
        if last.kind == .user && last.failed { return false }
        switch last.kind {
        case .assistant: return !last.isStreaming
        case .thinking, .voicePending: return false
        case .toolUse: return !last.isRunning
        default: return true
        }
    }

    private static let tsParser: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let tsParserWhole = ISO8601DateFormatter()
    static func parseTS(_ s: String?) -> Date? {
        guard let s else { return nil }
        return tsParser.date(from: s) ?? tsParserWhole.date(from: s)
    }

    /// "↓ 1.2k tokens · 19s" — real numbers from the transcript.
    static func statsLine(tokens: Int?, started: Date?, finished: Date?) -> String? {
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
}
