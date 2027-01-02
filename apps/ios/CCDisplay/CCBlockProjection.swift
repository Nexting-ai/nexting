import Foundation

/// One Claude Code transcript record as the session protocol carries it
/// (`CCBlock` v1 in apps/web/src/cc-transcript.ts). Field names follow the
/// computer bridge's `TranscriptEntry`.
struct CCWireBlock: Codable, Equatable, CCHistoryEntry {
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
        let active = CCBlockActivity.applyActivity(rows, active: working, localUserIds: localIds)
        let showRow = CCBlockActivity.shouldShowWorkingRow(
            blocks: active.blocks, isWorking: working, shapeWorking: working && active.shapeWorking)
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

    // MARK: - Committed history

    typealias BlockCarry = CCBlockPresentation.BlockCarry
    typealias BlockBackPatch = CCBlockPresentation.BlockBackPatch

    /// Converts records continuing from `carry`. Each record carries its own
    /// absolute index (`seq`), so pages and live appends need no start index.
    static func blocks(
        from entries: [CCWireBlock], carry: BlockCarry
    ) -> (rows: [CCBlock], carryOut: BlockCarry, backPatches: [BlockBackPatch]) {
        CCBlockPresentation.history(
            from: entries, carry: carry,
            location: { entry, _ in (entry.seq, entry.uuid ?? "history:\(entry.seq)") },
            parseTime: parseTS)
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
}
