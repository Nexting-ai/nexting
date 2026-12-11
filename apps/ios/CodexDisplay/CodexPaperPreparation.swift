import Foundation

struct CodexPreparedPaper {
    var blocks: [CodexBlock]
    var copyTexts: [String: String] = [:]
    var segments: [String: CodexMarkdownSegment]
    var sourceIDs: [String: String]
    var visibleIDs: Set<String>
    var revisions: [String: Int]
    static var empty: Self { Self(blocks: [], segments: [:], sourceIDs: [:], visibleIDs: [], revisions: [:]) }
}

/// Pure text preparation. The owner serializes calls off the main actor. No
/// UIKit objects, fonts or sizing cells cross into this worker.
final class CodexPaperPreparer {
    private var cache: [String: (
        text: String,
        streaming: Bool,
        stablePrefix: String,
        stableTiles: [CodexMarkdownSegment],
        tiles: [CodexMarkdownSegment]
    )] = [:]

    private struct Content {
        var block: CodexBlock
        var segment: CodexMarkdownSegment?
        var revision: Int
        var language: String
        var visible: Bool
    }
    private var contents: [String: Content] = [:]
    private var nextRevision = 0

    func prepare(_ source: [CodexBlock]) -> CodexPreparedPaper {
        var result = CodexPreparedPaper.empty
        var nextCache: [String: (
            text: String,
            streaming: Bool,
            stablePrefix: String,
            stableTiles: [CodexMarkdownSegment],
            tiles: [CodexMarkdownSegment]
        )] = [:]
        // Model IDs remain absolute rollout positions. The paper keeps the same
        // tool identity across live → canonical handoff so disclosure/cache state
        // does not disappear when source-call becomes e123.
        let toolIDs = source.compactMap(Self.toolPaperID)
        let toolCounts = Dictionary(toolIDs.map { ($0, 1) }, uniquingKeysWith: +)

        for block in source {
            guard block.kind == .assistant else {
                var row = block
                if let paperID = Self.toolPaperID(block), toolCounts[paperID] == 1 {
                    row.id = paperID
                    result.sourceIDs[block.id] = paperID
                }
                result.blocks.append(row)
                continue
            }
            let tiles: [CodexMarkdownSegment]
            if !block.isStreaming {
                if let cached = cache[block.id], cached.text == block.text, !cached.streaming {
                    tiles = cached.tiles
                    nextCache[block.id] = cached
                } else {
                    tiles = CodexPaperTextPages.tiles(CodexMarkdownSegment.parse(block.text))
                    nextCache[block.id] = (block.text, false, block.text, tiles, tiles)
                }
            } else {
                let projection = CodexStreamingMarkdownPolicy.project(block.text)
                let stableTiles: [CodexMarkdownSegment]
                if let cached = cache[block.id],
                   cached.streaming,
                   cached.stablePrefix == projection.stablePrefix {
                    stableTiles = cached.stableTiles
                } else {
                    stableTiles = CodexPaperTextPages.tiles(
                        CodexMarkdownSegment.parse(projection.stablePrefix))
                }
                let mutableTiles: [CodexMarkdownSegment]
                if projection.mutableSuffix.isEmpty {
                    mutableTiles = []
                } else if projection.mutableSuffixIsStructured {
                    // Keep an open fence/table/formula in one raw tail. Parsing
                    // a fragment here would let it change shape before its
                    // closing delimiter arrives.
                    mutableTiles = [.prose(projection.mutableSuffix)]
                } else {
                    mutableTiles = CodexPaperTextPages.tiles([.prose(projection.mutableSuffix)])
                }
                tiles = stableTiles + mutableTiles
                nextCache[block.id] = (
                    block.text,
                    true,
                    projection.stablePrefix,
                    stableTiles,
                    tiles)
            }
            // A canonical row replacing a live item keeps the same paper IDs.
            let paperID = block.sourceMessageId.map { "message-" + $0 } ?? block.id
            guard !tiles.isEmpty else {
                result.blocks.append(block)
                continue
            }
            result.sourceIDs[block.id] = paperID
            for (index, segment) in tiles.enumerated() {
                var tile = block
                tile.id = index == 0 ? paperID : "\(paperID)~p\(index)"
                switch segment {
                case .prose(let text): tile.text = text
                case .fence(_, let code): tile.text = code
                case .table(let table): tile.text = table.markdown
                }
                tile.isStreaming = block.isStreaming && index == tiles.count - 1
                tile.statsLine = index == tiles.count - 1 ? block.statsLine : nil
                tile.goalAchievedText = index == tiles.count - 1 ? block.goalAchievedText : nil
                result.copyTexts[tile.id] = block.text
                result.segments[tile.id] = segment
                result.blocks.append(tile)
            }
        }
        cache = nextCache
        var nextContents: [String: Content] = [:]
        let language = L10n.isZh ? "zh" : "en"
        for index in result.blocks.indices {
            var block = result.blocks[index]
            let segment = result.segments[block.id]
            let content: Content
            if let old = contents[block.id], old.language == language,
               !Self.presentationChanged(old.block, block), old.segment == segment {
                block.preparedToolPresentation = old.block.preparedToolPresentation
                content = old
            } else {
                if block.kind == .toolUse || block.kind == .toolResult {
                    block.preparedToolPresentation = CodexPreparedToolPresentation.make(block)
                }
                nextRevision &+= 1
                content = Content(block: block, segment: segment, revision: nextRevision, language: language,
                    visible: CodexTUIFormatting.shouldRenderTranscriptBlock(block))
            }
            result.blocks[index] = block
            nextContents[block.id] = content
            result.revisions[block.id] = content.revision
            if content.visible {
                result.visibleIDs.insert(block.id)
            }
        }
        contents = nextContents
        return result
    }

    private static func toolPaperID(_ block: CodexBlock) -> String? {
        guard let sourceID = block.sourceMessageId, !sourceID.isEmpty else { return nil }
        switch block.kind {
        case .toolUse: return "tool-use-" + sourceID
        case .toolResult: return "tool-result-" + sourceID
        default: return nil
        }
    }

    /// Large patch/command payload equality is also background work. UIKit gets
    /// a small revision number, rather than comparing every historical body.
    private static func presentationChanged(_ old: CodexBlock, _ newBlock: CodexBlock) -> Bool {
        old.text != newBlock.text
            || old.kind != newBlock.kind
            || old.isError != newBlock.isError
            || old.toolName != newBlock.toolName
            || old.media != newBlock.media
            || old.subtype != newBlock.subtype
            || old.commandActions != newBlock.commandActions
            || old.commandSource != newBlock.commandSource
            || old.displayTitle != newBlock.displayTitle
            || old.failureText != newBlock.failureText
            || old.failureDetail != newBlock.failureDetail
            || old.failed != newBlock.failed
            || old.attachmentUploadPending != newBlock.attachmentUploadPending
            || old.hasAttachmentOutbox != newBlock.hasAttachmentOutbox
            || old.deliveryStatus != newBlock.deliveryStatus
            || old.sentAt != newBlock.sentAt
            || old.handoffConfirmed != newBlock.handoffConfirmed
            || old.queuedCreatedAt != newBlock.queuedCreatedAt
            || old.pendingImage != newBlock.pendingImage
            || old.mediaUnavailable != newBlock.mediaUnavailable
            || old.deliveryCheckInProgress != newBlock.deliveryCheckInProgress
            || old.isRunning != newBlock.isRunning
            || old.isStreaming != newBlock.isStreaming
            || (old.isTurnInProgress != newBlock.isTurnInProgress && newBlock.statsLine != nil)
            // statsLine settles late (jsonl truth replaces the live-appended
            // entry on reconcile) and adds the "Processed Ns" header to the
            // assistant cell; omitting it = stale height → overlapping rows.
            || old.statsLine != newBlock.statsLine
            || old.goalAchievedText != newBlock.goalAchievedText
            || old.fileChangeStatus != newBlock.fileChangeStatus
            || old.fileChanges != newBlock.fileChanges
            || old.patchFingerprint != newBlock.patchFingerprint
            || old.fileChangeActionState != newBlock.fileChangeActionState
            || old.subagentActivity != newBlock.subagentActivity
            || old.queueItemId != newBlock.queueItemId
            || old.questionReplies != newBlock.questionReplies
            || old.queuedPosition != newBlock.queuedPosition
            || old.canSteerQueuedItem != newBlock.canSteerQueuedItem
    }
}


/// Tool JSON is decoded before a sizing/visible cell is configured. Nil inside
/// this value means a completed negative lookup, not "parse it again on scroll".
struct CodexPreparedToolPresentation {
    var title: String
    var automation: CodexAutomationCardDisplay?
    var details: [CodexAutomationDetailRow]?

    static func make(_ block: CodexBlock) -> Self {
        if let title = block.displayTitle {
            return Self(title: title, automation: nil, details: nil)
        }
        let card = CodexTUIFormatting.computeAutomationCardDisplay(block.text, toolName: block.toolName)
        let title = block.isRunning
            ? CodexTUIFormatting.toolStatusTitle(block.text, toolName: block.toolName, isRunning: true)
            : (card != nil ? "Loaded a tool"
                : (block.kind == .toolResult ? "" : CodexTUIFormatting.toolStatusTitle(
                    block.text, toolName: block.toolName, isRunning: false)))
        if let files = CodexTUIFormatting.imageViewGroupFiles(block.text, toolName: block.toolName) {
            // Folded image views: collapsed by default, expansion lists names.
            return Self(title: title, automation: nil,
                        details: CodexTUIFormatting.imageViewGroupDetails(files))
        }
        if block.toolName == "codex_activity", let source = CodexSourceItemMetadata(block.text) {
            return Self(title: title, automation: nil, details: [CodexAutomationDetailRow(
                label: L10n.isZh ? "内容" : "Content",
                value: source.text.isEmpty
                    ? (L10n.isZh ? "此活动的详细内容尚未适配" : "Details for this activity are not supported yet")
                    : source.text)])
        }
        if let card { return Self(title: title, automation: card, details: nil) }
        if block.kind == .toolUse, (CodexSourceItemMetadata(block.text) != nil || block.toolName == "mcp_tool"),
           let data = block.text.data(using: .utf8),
           var fields = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            fields.removeValue(forKey: "__codex")
            let data = try? JSONSerialization.data(withJSONObject: fields, options: [.prettyPrinted, .sortedKeys])
            let detail = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            return Self(title: title, automation: nil, details: [CodexAutomationDetailRow(
                label: L10n.isZh ? "输入" : "Input", value: detail)])
        }
        return Self(title: title, automation: nil, details: nil)
    }
}

// MARK: - Bounded paper window (Codex)

/// The Codex paper holds a contiguous window of source records, not the
/// whole session. Codex keeps its own product
/// logic (latest-first reads, the 40-record tail swap while following, the
/// fixed 192 KiB older page with its 24 KiB fallback); this policy only
/// bounds what memory and the list hold. One screen is the readable
/// viewport height. Values are internal;
/// nothing here is shown to users.
enum CodexPaperWindowPolicy {
    /// Records shown by a cached open: the newest part of the warm tail.
    /// iOS publishes a Codex paper only after measuring every row of it, so
    /// the open window stays small enough to paint within the 500 ms
    /// latest-first target; older archived rows attach right after.
    static let openEntries = 120
    /// Start attaching the archive's previous page this close to the top.
    static let localAttachTriggerScreens = 3.0
    /// Records per local attach. Each attach is measured before it
    /// publishes, so a smaller page lands sooner.
    static let attachPageEntries = 120
    /// Unload the far end past this much paper beyond the viewport, down to
    /// `keepScreens` (hysteresis), never so close that the reader's side
    /// would attach again at once.
    static let unloadAboveScreens = 40.0
    static let keepScreens = 30.0
    static let unloadMarginScreens = 6.0
    /// Row cap for very short rows, trimmed to `trimRowsTo`.
    static let hardRowCap = 2000
    static let trimRowsTo = 1500
    /// Records the model keeps while following the newest row when no paper
    /// reports its geometry (offscreen tab, long live turn).
    static let followingRecordCap = 2400
    static let followingRecordTrim = 1800
    /// Newest records kept in memory while the reader is far up and the
    /// paper does not reach them.
    static let detachedTailEntries = 512
    /// Records on each side of a located question when the paper moves to it.
    static let locateRadiusEntries = 120
    /// A memory warning keeps this many screens on each side of the reader.
    static let memoryWarningKeepScreens = 10.0

    struct Geometry: Equatable {
        /// Laid-out paper above (older than) the viewport, in points.
        var above: Double
        /// Laid-out paper below (newer than) the viewport, in points.
        var below: Double
        var viewport: Double
        var rows: Int
        /// The reader follows the newest row.
        var following: Bool
    }

    enum Decision: Equatable {
        case none
        case attachOlder
        case attachNewer
        /// Unload about this much height (points) or this many rows from the
        /// oldest end, whichever comes first.
        case unloadHead(height: Double, rows: Int)
        /// The same from the newest end (only while reading far up).
        case unloadTail(height: Double, rows: Int)
    }

    static func decide(_ g: Geometry, canAttachOlder: Bool, detached: Bool) -> Decision {
        let screen = max(g.viewport, 1)
        if canAttachOlder, g.above < localAttachTriggerScreens * screen { return .attachOlder }
        if detached, g.below < localAttachTriggerScreens * screen { return .attachNewer }
        let margin = unloadMarginScreens * screen
        if g.rows > hardRowCap {
            let excess = g.rows - trimRowsTo
            if g.above >= g.below, g.above > margin { return .unloadHead(height: .infinity, rows: excess) }
            if !g.following, g.below > margin { return .unloadTail(height: .infinity, rows: excess) }
        }
        guard g.above + g.below > unloadAboveScreens * screen else { return .none }
        let excess = g.above + g.below - keepScreens * screen
        if g.above >= g.below {
            let height = min(excess, g.above - margin)
            return height > screen ? .unloadHead(height: height, rows: .max) : .none
        }
        guard !g.following else { return .none }
        let height = min(excess, g.below - margin)
        return height > screen ? .unloadTail(height: height, rows: .max) : .none
    }
}
