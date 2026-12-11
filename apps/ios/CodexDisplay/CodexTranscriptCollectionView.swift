import UIKit
import os

/// Resolve the viewport's provisional sizes before UIKit publishes cell frames.
/// Published Codex history already has exact heights. This remains a safety net
/// for synthetic controls or explicit disclosure changes that invalidate one row.
final class CodexPaperFlowLayout: SafeChatFlowLayout {
    var prepareRows: (([IndexPath]) -> Bool)?
    var isRowPrepared: ((IndexPath) -> Bool)?
    var onPrepareBegin: (() -> Void)?
    var onPrepareHitch: ((Int, Int) -> Void)?
    private var preparingRows = false

    /// A sizing pass can invalidate this layout synchronously. Keep the
    /// frontier bounded so a bad estimate cannot turn into an invalidate /
    /// prepare recursion loop on the main thread.
    private static var maxPreparationPasses: Int {
        ChatTextScalePolicy.Relayout.maxPaperPreparationPasses
    }

    override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool { true }

    override func prepare() {
        // Check the re-entrancy guard before touching UICollectionViewFlowLayout.
        // `super.prepare()` can synchronously ask the delegate for sizes; doing
        // it before this guard lets a content-offset callback re-enter the
        // UIKit layout stack until it exhausts the thread stack.
        guard !preparingRows else { return }
        guard let cv = collectionView, cv.bounds.width > 1,
              cv.bounds.height > 1, let prepareRows else {
            super.prepare()
            return
        }
        preparingRows = true
        defer { preparingRows = false }
        super.prepare()
        onPrepareBegin?()
        let hitchStart = CACurrentMediaTime()
        var hitchPasses = 0
        // Every pass resolves previously unknown rows. Expanding one row can
        // move another into view; finish that small frontier before publication.
        for _ in 0..<Self.maxPreparationPasses {
            let viewport = cv.bounds
            let near = viewport.insetBy(dx: 0, dy: -viewport.height * 0.5)
            let attributes = (super.layoutAttributesForElements(in: near) ?? [])
                .filter {
                    guard $0.representedElementCategory == .cell else { return false }
                    let path = $0.indexPath
                    return path.section >= 0 && path.section < cv.numberOfSections
                        && path.item >= 0 && path.item < cv.numberOfItems(inSection: path.section)
                }
            let visible = attributes.filter { $0.frame.intersects(viewport) }
            // A newly arriving estimate must not become the anchor: expanding
            // its top would move the already painted paragraph below it.
            let settled = visible.filter { isRowPrepared?($0.indexPath) == true }
            let anchor = (settled.isEmpty ? visible : settled)
                .max { $0.frame.maxY < $1.frame.maxY }
            let path = anchor?.indexPath
            let oldTop = anchor?.frame.maxY
            guard prepareRows(attributes.map(\.indexPath)) else { break }
            hitchPasses += 1
            let context = UICollectionViewFlowLayoutInvalidationContext()
            context.invalidateFlowLayoutDelegateMetrics = true
            super.invalidateLayout(with: context)
            super.prepare()
            if cv.contentOffset.y + cv.contentInset.top > 24,
               let path, let oldTop,
               let newTop = super.layoutAttributesForItem(at: path)?.frame.maxY {
                let lower = -cv.contentInset.top
                let upper = max(lower, collectionViewContentSize.height - cv.bounds.height + cv.contentInset.bottom)
                let offset = min(max(cv.contentOffset.y + newTop - oldTop, lower), upper)
                if abs(offset - cv.contentOffset.y) > 0.5 {
                    cv.contentOffset.y = offset
                }
            }
        }
        onPrepareHitch?(
            Int((CACurrentMediaTime() - hitchStart) * 1000), hitchPasses)
    }

    /// UIKit can retain decoration/index paths across a data-source shrink.
    /// Returning nil before the superclass sees an invalid path prevents its
    /// internal objectAtIndex lookup from throwing during the next layout pass
    ///.
    override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        guard let cv = collectionView,
              indexPath.section >= 0, indexPath.section < cv.numberOfSections,
              indexPath.item >= 0,
              indexPath.item < cv.numberOfItems(inSection: indexPath.section)
        else { return nil }
        return super.layoutAttributesForItem(at: indexPath)
    }
}

/// Published blocks by paper ID. The block array is shared copy-on-write with
/// the prepared paper; only the ID → position map is rebuilt per publication.
/// A `[String: CodexBlock]` copied (and later destroyed) every block on each
/// stream tick, which dominated the main-thread apply on long sessions.
struct CodexPaperBlockIndex {
    private(set) var blocks: [CodexBlock] = []
    /// Last position per ID (the replaced dictionary kept the last block).
    private var positions: [String: Int] = [:]
    private(set) var hasDuplicateIDs = false

    init() {}
    init(_ blocks: [CodexBlock]) {
        self.blocks = blocks
        positions.reserveCapacity(blocks.count)
        for index in blocks.indices where positions.updateValue(index, forKey: blocks[index].id) != nil {
            hasDuplicateIDs = true
        }
    }

    subscript(id: String) -> CodexBlock? { positions[id].map { blocks[$0] } }
    /// Kind without copying the block.
    func kind(of id: String) -> CodexBlock.Kind? { positions[id].map { blocks[$0].kind } }
    func contains(_ id: String) -> Bool { positions[id] != nil }
    /// Position in the published order; equals `ids.firstIndex(of:)` when IDs are unique.
    func position(of id: String) -> Int? { hasDuplicateIDs ? blocks.firstIndex { $0.id == id } : positions[id] }
    var keys: Dictionary<String, Int>.Keys { positions.keys }
    var values: LazyMapSequence<Dictionary<String, Int>.Values, CodexBlock> {
        positions.values.lazy.map { blocks[$0] }
    }
}

/// Row operations between two rendered Codex papers, in the flipped list's
/// newest-first order. Rows enter or leave
/// at the newest end (streaming tiles, appends, local chrome) or at the
/// oldest end (older pages, window unloads); the rows kept between keep
/// their order. One pass over the keys instead of building sets of the
/// whole paper, and duplicate IDs no longer force a full reload. nil when a
/// change is not end-shaped; the caller then uses its general diff.
struct CodexPaperRowOps: Equatable {
    var removedNewest = 0
    var insertedNewest = 0
    var removedOldest = 0
    var insertedOldest = 0

    /// A newest-end replacement is found within this many rows per side.
    static let replaceScan = 24
    /// A newest-end insert/remove is found within this many rows.
    static let headScan = 4096
    /// More rows than this leaving and entering at the oldest end is a
    /// structural change, not a page: use the general diff.
    static let oldestLimit = 1024

    static func diff(old: [String], new: [String]) -> CodexPaperRowOps? {
        guard !old.isEmpty, !new.isEmpty else { return nil }
        var ops = CodexPaperRowOps()
        var i = 0
        var j = 0
        if old[0] != new[0] {
            if let h = position(of: old[0], in: new, from: 1, limit: headScan) {
                ops.insertedNewest = h
                j = h
            } else if let h = position(of: new[0], in: old, from: 1, limit: headScan) {
                ops.removedNewest = h
                i = h
            } else if let (a, b) = replacementAnchor(old: old, new: new) {
                ops.removedNewest = a
                ops.insertedNewest = b
                i = a
                j = b
            } else {
                return nil
            }
        }
        while i < old.count, j < new.count, old[i] == new[j] {
            i += 1
            j += 1
        }
        ops.removedOldest = old.count - i
        ops.insertedOldest = new.count - j
        guard ops.removedOldest + ops.insertedOldest <= oldestLimit
                || (ops.removedOldest == 0 || ops.insertedOldest == 0) else { return nil }
        return ops
    }

    func deletedPaths(oldCount: Int) -> [IndexPath] {
        (0..<removedNewest).map { IndexPath(item: $0, section: 0) }
            + ((oldCount - removedOldest)..<oldCount).map { IndexPath(item: $0, section: 0) }
    }

    func insertedPaths(newCount: Int) -> [IndexPath] {
        (0..<insertedNewest).map { IndexPath(item: $0, section: 0) }
            + ((newCount - insertedOldest)..<newCount).map { IndexPath(item: $0, section: 0) }
    }

    private static func position(of key: String, in rows: [String], from: Int, limit: Int) -> Int? {
        var index = from
        let end = min(rows.count, limit)
        while index < end {
            if rows[index] == key { return index }
            index += 1
        }
        return nil
    }

    /// The nearest pair of equal keys after the first rows of both papers
    /// changed (e.g. the working row became the first answer tile).
    private static func replacementAnchor(old: [String], new: [String]) -> (Int, Int)? {
        let limit = min(replaceScan, max(old.count, new.count))
        for sum in 1...(2 * limit) {
            for a in max(0, sum - limit)...min(sum, limit) {
                let b = sum - a
                guard a < old.count, b < new.count, a > 0 || b > 0 else { continue }
                if old[a] == new[b] { return (a, b) }
            }
        }
        return nil
    }
}

final class CodexTranscriptCollectionView: UIView, TranscriptQuoteReceiving {
    // Self-heal is local: the paper reloads and an os_log line records why.
    private static let diagnostics = Logger(subsystem: "org.agentcontrol.paper", category: "codex")
    private static func breadcrumb(_ message: String) {
        diagnostics.notice("\(message, privacy: .public)")
    }
    private var collectionView: UICollectionView!
    var onSubagent: ((CodexSubagentActivity) -> Void)?

    private var ids: [String] = []
    private var blocksById = CodexPaperBlockIndex()
    private var paperVisibleIDs: Set<String> = []
    private var paperContentRevisions: [String: Int] = [:]
    private var paperCopyTexts: [String: String] = [:]
    private var paperSegments: [String: CodexMarkdownSegment] = [:]
    private var paperIDsBySource: [String: String] = [:]
    private lazy var paperPreparation: CodexRenderPreparation<[CodexBlock], CodexPreparedPaper> = {
        let worker = CodexPaperPreparer()
        return CodexRenderPreparation(prepare: worker.prepare)
    }()
    private struct GeometryRequest {
        let paper: CodexPreparedPaper
        let width: CGFloat
        let scale: String
        let expanded: Set<String>
        let deliveryDetails: Set<String>
        /// Image rows that reserve their fitted picture (bytes decodable on the phone).
        let pictureFrames: Set<String>
    }
    private lazy var geometryPreparation: TranscriptGeometryPreparation<GeometryRequest, [String: CGFloat]> = {
        // A disconnected sizing owner never mutates the visible data source while yielding.
        let sizer = CodexTranscriptCollectionView(frame: .zero, sizingOnly: true)
        return TranscriptGeometryPreparation { request in
            guard request.width > 1 else { return nil }
            let sameLayout = sizer.cachedWidth == request.width && sizer.geometryScale == request.scale
            sizer.heightCache = sizer.heightCache.filter { id, _ in
                sameLayout && sizer.paperContentRevisions[id] == request.paper.revisions[id]
                    && request.paper.visibleIDs.contains(id)
                    && sizer.expanded.contains(id) == request.expanded.contains(id)
                    && sizer.deliveryDetailsExpandedIds.contains(id) == request.deliveryDetails.contains(id)
                    && sizer.pictureFrames.contains(id) == request.pictureFrames.contains(id)
            }
            sizer.cachedWidth = request.width
            sizer.geometryScale = request.scale
            sizer.ids = request.paper.blocks.map(\.id)
            sizer.blocksById = CodexPaperBlockIndex(request.paper.blocks)
            sizer.paperCopyTexts = request.paper.copyTexts
            sizer.paperSegments = request.paper.segments
            sizer.paperContentRevisions = request.paper.revisions
            sizer.expanded = request.expanded
            sizer.deliveryDetailsExpandedIds = request.deliveryDetails
            sizer.pictureFrames = request.pictureFrames
            var deadline = CACurrentMediaTime() + 0.004
            for block in request.paper.blocks where request.paper.visibleIDs.contains(block.id) {
                guard !Task.isCancelled, ChatTextScalePolicy.currentLevel().rawValue == request.scale else { return nil }
                if sizer.heightCache[block.id] == nil {
                    sizer.heightCache[block.id] = max(sizer.measuredHeight(forId: block.id, width: request.width),
                        sizer.minimumHeight(forId: block.id))
                }
                if CACurrentMediaTime() >= deadline {
                    try? await Task.sleep(nanoseconds: 1_000_000)
                    deadline = CACurrentMediaTime() + 0.004
                }
            }
            return sizer.heightCache
        }
    }()
    private var geometryScale = ""
    private var geometryRevision = 0
    private var requestedGeometry = ""
    private var completedGeometryHeights: [String: CGFloat]?
    private var latestPrepared: (paper: CodexPreparedPaper, working: Bool, prompt: CodexPrompt?, cursor: String)?
    private let sizingOnly: Bool
    private var working = false
    private var prompt: CodexPrompt?
    private var renderedHistoryStatus: AgentTranscriptStatus?
    private var expanded: Set<String> = []
    private var deliveryDetailsExpandedIds: Set<String> = []
    /// Image rows measured with their picture frame; the rest are status cards.
    private var pictureFrames: Set<String> = []

    /// Active answerable `ask_user` request — rendered as a synthetic newest cell.
    /// `reload` snapshots it into `renderedAsk` for correct old/new diffs.
    var activeAsk: CodexAskRequest?
    var pendingAsyncAsks: [CodexAskRequest] = []
    private var renderedAsks: [CodexAskRequest] = []
    private var renderedAskPresentation: [String: String] = [:]

    private static let workingId = "working"
    private static let promptId = "prompt"
    private static func askId(_ requestId: String) -> String { "ask-user-" + requestId }
    private static let historyStatusId = "history-status"

    var workingTokens: Int? {
        didSet {
            guard working, oldValue != workingTokens else { return }
            reconfigureWorkingCell()
        }
    }

    var workingStartedAt: Date? {
        didSet {
            guard working, oldValue != workingStartedAt else { return }
            reconfigureWorkingCell()
        }
    }

    var workingActivityState: CodexActivityState? {
        didSet {
            guard working, oldValue != workingActivityState else { return }
            reconfigureWorkingCell()
        }
    }

    var workingSteps: [CodexActivityState] = [] {
        didSet {
            guard working, oldValue != workingSteps else { return }
            reconfigureWorkingCell()
            // The row's height depends ONLY on how many single-line step rows
            // are visible (capped) — steps arrive several times/sec on a busy
            // turn, so re-measure (offscreen sizing pass) only when that count
            // actually changes, mirroring `reloadAskCell`'s self-heal.
            let rows = { (steps: [CodexActivityState]) in
                min(max(steps.count - 1, 0), CodexWorkingCell.maxVisibleSteps)
            }
            guard rows(oldValue) != rows(workingSteps) else { return }
            heightCache.removeValue(forKey: Self.workingId)
            invalidateItems([Self.workingId])
        }
    }

    /// Long-pressed transcript text → controller stages it as composer quote.
    var onQuoteText: ((String) -> Void)?

    var spinnerVerbs: [String] = ["Working", "Thinking"]
    var historyStatus: AgentTranscriptStatus?
    var fillInitialHistory = false
    /// Emitted on every scroll. `atBottom` ≈ pinned-to-newest. Second arg = the
    /// user block owning the viewport CENTER (see `centeredUserId`).
    var onScroll: ((_ atBottom: Bool, _ centeredUserId: String?) -> Void)?
    var onUserDrag: (() -> Void)?
    var shouldPublishHistory: ((String) -> Bool)?
    var isReadingGestureActive: Bool {
        collectionView.isTracking || collectionView.isDragging || collectionView.isDecelerating
    }
    var onRetry: ((String) -> Void)?
    var onCheckDelivery: ((String) -> Void)?
    var onDiscardFailedUser: ((String) -> Void)?
    var onApprovalDetails: ((CodexApprovalSummary) -> Void)?
    var onPromptOption: ((CodexPrompt, CodexPromptOption) -> Void)?
    var onFilePreview: ((CodexFileReferenceDisplay) -> Void)?
    var onFileChangeAction: ((CodexFileChangeCardAction) -> Void)?
    /// Tap on an image cell — opens a full-screen, zoomable viewer over the
    /// locally-cached full-res image.
    var onImageRetry: ((String) -> Void)?
    var onImageTap: ((CCTranscriptMedia) -> Void)?
    var onQueuedSteer: ((String) -> Void)?
    var onQueuedDelete: ((String) -> Void)?
    var onQueuedEdit: ((String) -> Void)?
    var onQueueClose: (() -> Void)?
    var onAskSubmit: ((_ requestId: String, _ answers: [String: Any]) -> Void)?
    var onAskDismiss: ((_ requestId: String) -> Void)?
    /// Fired when the user reaches the oldest loaded Codex edge.
    var historyCursor = ""
    private var renderedHistoryCursor = ""
    /// Absolute source index of the oldest record on the painted paper. Pages
    /// the model already holds but the paper has not published are not it.
    var renderedHistoryStart: Int? {
        renderedHistoryCursor.split(separator: "|").last.flatMap { Int($0) }
    }
    var onLoadHistoryPage: (() async -> TranscriptHistoryPager.Result)? {
        didSet { historyPager.load = onLoadHistoryPage }
    }
    var onHistoryPreparationChange: (() -> Void)?
    var hasVisibleHistory: Bool { !visibleBlockIds().isEmpty }
    var historyPreparationPresentation: ChatHistoryFillPolicy.Presentation { historyPager.presentation }
    func retryHistoryPreparation() { historyPager.retry() }
    var historyPublicationScope = "" {
        didSet { if oldValue != historyPublicationScope { historyPager.cancel() } }
    }
    var onPrefetchHistoryPage: (() async -> Void)? {
        didSet { historyPager.prefetch = onPrefetchHistoryPage }
    }
    private lazy var historyPager = TranscriptHistoryPager(
        scroll: collectionView, flipped: true,
        paper: { [weak self] in
            guard let self else { return .init(cursor: "", oldestID: nil, hasOlder: false) }
            let boundary = self.blocksById.values.compactMap { $0.historyRange?.lowerBound }.min()
            return .init(cursor: self.renderedHistoryCursor,
                oldestID: boundary.map { "source:\($0)" } ?? self.visibleBlockIds().first, hasOlder: self.hasOlder)
        },
        measure: { [weak self] boundary, target in
            guard let self else { return .nan }
            let rows = self.visibleBlockIds()
            guard let flow = self.collectionView.collectionViewLayout as? UICollectionViewFlowLayout else { return .nan }
            let added: [String]
            if boundary.hasPrefix("source:"), let index = Int(boundary.dropFirst(7)) {
                // A prepended Read/Search run may absorb the former first row.
                // Measure source spans, not its now-disappeared display ID. A
                // group straddling the boundary is conservatively excluded so
                // previously visible ink cannot certify ten NEW screens.
                added = rows.filter { id in
                    self.blocksById[id]?.historyRange.map { $0.upperBound <= index } ?? false
                }
            } else if let end = rows.firstIndex(of: boundary) {
                added = Array(rows.prefix(end))
            } else { return .nan }
            let width = self.contentWidth(for: flow)
            var height = 0.0
            for id in added.reversed() {
                height += Double((self.heightCache[id] ?? self.measuredHeight(forId: id, width: width)) + flow.minimumLineSpacing)
                if height >= target { break }
            }
            return height
        }, onStateChange: { [weak self] in self?.updateHistoryFillStatus() },
        diagnostic: { Self.diagnostics.debug("history-fill \($0, privacy: .public)") })

    private func updateHistoryFillStatus() {
        onHistoryPreparationChange?()
        guard let status = renderedHistoryStatus else { return }
        heightCache.removeValue(forKey: Self.historyStatusId)
        collectionView.collectionViewLayout.invalidateLayout()
        for cell in collectionView.visibleCells.compactMap({ $0 as? CodexTranscriptStatusCell }) {
            cell.configure(status.duringHistoryFill(historyPager.presentation))
        }
    }

    private func retryEarlierHistory() {
        // With no paper the row is the open read's status, not an older page.
        if !hasVisibleHistory, let onRetryOpenStatus {
            onRetryOpenStatus()
            return
        }
        if onLoadHistoryPage != nil { historyPager.retry() } else { onNeedOlder?() }
    }

    var onRetryOpenStatus: (() -> Void)?

    var onNeedOlder: (() -> Void)?
    /// Mirror of `model.hasOlder`; the controller updates this alongside reloads.
    var hasOlder = false
    /// The paper asks its model to attach archived pages ahead of the reader
    /// and to unload the far end.
    var onWindowRequest: ((WindowRequest) -> Void)?
    /// Memory warning: keep only absolute records `[from, to)` around the reader.
    var onMemoryShrink: ((_ from: Int, _ to: Int) -> Void)?
    /// Set before each render: the paper stops before the newest records.
    var windowDetached = false
    /// Set before each render: the archive may hold records just before the paper.
    var canAttachOlderLocal = false
    /// Set before each render: bumped when the model replaced the paper.
    var paperReplaceRevision = 0
    private var renderedReplaceRevision = 0
    private var pendingReplaceCursor: String?
    /// Renders that changed rows (checks and window bookkeeping).
    private(set) var paperOperations = 0
    private var lastWindowRequest: (operation: Int, kind: Int, offset: Double)?
    /// History paging is a user navigation action. Collection-view reload/layout
    /// also calls `willDisplay`; without this gate a background sync can
    /// accidentally page old content into view without any upward scroll.
    private var olderPageRequestGate = CodexOlderPageRequestGate()

    private enum PaperSpacing {
        // Keep the paper open, but avoid a full text row of air between every tool fragment.
        static let line: CGFloat = 8
        static let inset = UIEdgeInsets(top: 22, left: 20, bottom: 22, right: 20)
    }

    private var heightCache: [String: CGFloat] = [:]
    private var hitchExact = 0
    private var hitchFirstPaint = false
    private var visibleMeasurementIds: Set<String> = []
    private var cachedWidth: CGFloat = 0
    /// Memoized `reversedIds(...)` — the data-source item order. It was recomputed
    /// per `numberOfItems`/`cellForItem`/`sizeForItem`/scroll, so a single layout
    /// pass ran the `visibleBlockIds().filter` O(N) times → O(N²), which showed up
    /// as `_ArrayProtocol.filter` in the Codex main-thread hang. The list only
    /// changes in `reload()` (working/prompt/ask/status/ids are set there only), so
    /// compute it once per reload and read the cache everywhere else.
    private var reversedCache: [String] = []
    /// User rows of the published paper, memoized with `ids` / `reversedCache`:
    /// the reading-question lookup runs on every scroll frame and used to walk
    /// every loaded row (two dictionary lookups each) per callback.
    private var userIdsOldestFirst: [String] = []
    private var userItemIndices: [Int] = []

    /// Offscreen cells used only to measure height in `sizeForItemAt` (one reusable
    /// instance per reuse-id). Self-sizing is disabled, so heights are computed
    /// explicitly here instead of via `_UIFlowLayoutInfo` self-sizing writeback.
    private var sizingCells: [String: CodexBaseCell] = [:]
    /// `sizeForItemAt` may be called from flow-layout preparation. A scale
    /// notification arriving in that window must wait until the dictionary
    /// access has ended; otherwise clearing the cache overlaps UIKit's read
    /// and trips Swift's dynamic exclusivity check.
    private var measurementDepth = 0
    private var pendingTextScaleChange = false

    private var lastBottomInset: CGFloat = -1
    /// Clearance for the composer overlay only; never includes viewport filler.
    private var composeInset: CGFloat = 0

    private var currentUIKitItemCount: Int {
        collectionView.numberOfSections > 0 ? collectionView.numberOfItems(inSection: 0) : 0
    }

    override convenience init(frame: CGRect) { self.init(frame: frame, sizingOnly: false) }

    private init(frame: CGRect, sizingOnly: Bool) {
        self.sizingOnly = sizingOnly
        super.init(frame: frame)
        guard !sizingOnly else { return }
        setupCollectionView()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleTextScaleChange),
            name: ChatTextScalePolicy.didChangeNotification,
            object: nil
        )
    }
    required init?(coder: NSCoder) { fatalError() }

    private var reflowing = false
    private var laidOutWidth: CGFloat = 0
    private var reflowAnchor: (pinned: Bool, text: TextAnchor?, row: ScrollAnchor?, offset: CGFloat)?

    @objc private func handleTextScaleChange() {
        if measurementDepth > 0,
           ChatTextScalePolicy.Relayout.deferScaleChangeDuringMeasurement {
            pendingTextScaleChange = true
            return
        }
        // Capture a character in the old layout, not an item index. A single
        // long reply may span dozens of screens at the largest text size.
        let pinned = !collectionView.transcriptUserControlsScroll && AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y, bottomInset: collectionView.contentInset.top)
        let textAnchor = pinned ? nil : captureTextAnchor()
        let rowAnchor = pinned ? nil : captureScrollAnchor(oldReversed: reversedCache,
            survivors: textAnchor.map { Set([$0.row]) } ?? Set(reversedCache))
        reflowPaper(pinned: pinned, textAnchor: textAnchor, rowAnchor: rowAnchor)
    }

    private func reflowPaper(pinned: Bool, textAnchor: TextAnchor?, rowAnchor: ScrollAnchor?) {
        guard !reflowing else { return }
        reflowing = true
        defer { reflowing = false }
        reflowAnchor = (pinned, textAnchor, rowAnchor, collectionView.contentOffset.y)
        CodexPaperMetrics.purgeMarkdownCaches()
        prepareStableGeometry()
    }

    private struct TextAnchor {
        let row: String
        let textView: Int
        let utf16Offset: Int
        let screenY: CGFloat
    }

    private func textViews(in view: UIView) -> [UITextView] {
        // Walk iteratively. Transcript cells are normally shallow, but an
        // unexpected nested container must not turn anchor capture into a
        // recursive call-chain / stack overflow.
        var result: [UITextView] = []
        var pending: [UIView] = [view]
        while let current = pending.popLast() {
            if let text = current as? UITextView, !text.isHidden {
                result.append(text)
                continue
            }
            pending.append(contentsOf: current.subviews.reversed().filter { !$0.isHidden })
        }
        return result
    }

    private func captureTextAnchor() -> TextAnchor? {
        let readingY = min(bounds.height * 0.35, max(0, bounds.height - composeInset - 20))
        var candidates: [(distance: CGFloat, anchor: TextAnchor)] = []
        for cell in collectionView.visibleCells {
            guard let row = (cell as? CodexBaseCell)?.cacheId else { continue }
            for (ordinal, text) in textViews(in: cell.contentView).enumerated() {
                let rect = convert(text.bounds, from: text)
                guard rect.maxY > 0, rect.minY < bounds.height - composeInset,
                      !(text.text ?? "").isEmpty else { continue }
                let y = min(max(readingY, rect.minY + 1), rect.maxY - 1)
                let point = text.convert(CGPoint(x: rect.minX + 8, y: y), from: self)
                guard let position = text.closestPosition(to: point) else { continue }
                let caret = convert(text.caretRect(for: position), from: text)
                candidates.append((abs(y - readingY), TextAnchor(row: row, textView: ordinal,
                    utf16Offset: text.offset(from: text.beginningOfDocument, to: position),
                    screenY: window.map { self.convert(CGPoint(x: 0, y: caret.minY), to: $0).y } ?? caret.minY)))
            }
        }
        return candidates.min { $0.distance < $1.distance }?.anchor
    }

    private func restoreTextAnchor(_ anchor: TextAnchor) {
        guard let index = reversedCache.firstIndex(of: anchor.row),
              let cell = collectionView.cellForItem(at: IndexPath(item: index, section: 0)) else { return }
        let texts = textViews(in: cell.contentView)
        guard anchor.textView < texts.count else { return }
        let text = texts[anchor.textView]
        text.layoutIfNeeded()
        guard let position = text.position(from: text.beginningOfDocument,
            offset: min(anchor.utf16Offset, (text.text as NSString?)?.length ?? 0)) else { return }
        let y = convert(text.caretRect(for: position), from: text).minY
        // The paper is inverted: increasing its offset moves ink downward.
        let minY = -collectionView.contentInset.top
        let maxY = max(minY, collectionView.contentSize.height - collectionView.bounds.height + collectionView.contentInset.bottom)
        let localY = window.map { self.convert(CGPoint(x: 0, y: anchor.screenY), from: $0).y } ?? anchor.screenY
        let screenY = min(localY, max(20, bounds.height - composeInset - 20))
        let target = min(maxY, max(minY, collectionView.contentOffset.y + screenY - y))
        collectionView.setContentOffset(CGPoint(x: 0, y: target), animated: false)
    }

    private func setupCollectionView() {
        let layout = CodexPaperFlowLayout()
        layout.isRowPrepared = { [weak self] path in
            guard let self, path.section == 0, path.item < self.reversedCache.count else { return false }
            return self.heightCache[self.reversedCache[path.item]] != nil
        }
        layout.onPrepareBegin = { [weak self] in
            guard let self else { return }
            self.hitchExact = 0
            self.hitchFirstPaint = self.heightCache.isEmpty
        }
        layout.onPrepareHitch = { [weak self] ms, passes in
            guard let self else { return }
            PaperHitchLog.shared.record(PaperHitchPolicy.Event(
                mode: "codex",
                ms: ms,
                cause: .layoutPrepare,
                session: "",
                items: self.reversedCache.count,
                exact: self.hitchExact,
                passes: passes,
                patch: "prepare",
                firstPaint: self.hitchFirstPaint,
                widthChanged: false,
                streaming: self.working))
        }
        layout.prepareRows = { [weak self] paths in
            guard let self, let flow = self.collectionView?.collectionViewLayout as? UICollectionViewFlowLayout,
                  self.collectionView.bounds.width > 1 else { return false }
            let width = self.contentWidth(for: flow)
            var n = 0
            for path in paths where path.section == 0 && path.item < self.reversedCache.count {
                let id = self.reversedCache[path.item]
                guard self.heightCache[id] == nil else { continue }
                // Evaluate measurement before mutating the dictionary. Keeping
                // the cache setter as a separate operation avoids overlapping
                // access if a sizing cell synchronously causes layout work.
                let measured = self.measuredHeight(forId: id, width: width)
                let minimum = self.minimumHeight(forId: id)
                self.heightCache.updateValue(max(measured, minimum), forKey: id)
                n += 1
            }
            self.hitchExact += n
            return n > 0
        }
        layout.scrollDirection = .vertical
        // SELF-SIZING DISABLED ON PURPOSE (do not set estimatedItemSize back).
        // Self-sizing (`estimatedItemSize`) drives UIKit's `_UIFlowLayoutInfo
        // setSizes:forItemsAtIndexPaths:` size-writeback pass. On this flipped list,
        // an in-flight self-sizing pass during a streaming agent reply can land on
        // layout info a concurrent reloadData() just cleared → NSRangeException
        // "index 0 beyond bounds for empty array", thrown in the NEXT CA::Transaction
        // commit where the synchronous ObjCExceptionCatcher can't reach it (same
        // crash class fixed for the main chat in ChatCollectionView;
        // the canBatchDiff + UIKit-ledger guards only cover the insert/delete batch
        // path, not this size-writeback path). We provide exact heights via
        // `sizeForItemAt` (heightCache + an offscreen sizing cell) instead, so that
        // writeback pass is never invoked.
        layout.estimatedItemSize = .zero
        ChatPaperTypography.applyFlowSpacing(
            layout,
            lineSpacing: PaperSpacing.line,
            sectionInset: PaperSpacing.inset
        )

        let paper = ReadingPositionCollectionView(frame: .zero, collectionViewLayout: layout)
        paper.transcriptFlipped = true
        paper.preservesTranscriptPosition = { [weak self] in
            guard let self else { return false }
            return self.collectionView.transcriptUserControlsScroll || !AgentTranscriptScrollPosition.isPinnedToBottom(offsetY: self.collectionView.contentOffset.y, bottomInset: self.collectionView.contentInset.top)
        }
        collectionView = paper
        collectionView.backgroundColor = CodexTUITheme.bg
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.keyboardDismissMode = .interactive
        collectionView.alwaysBounceVertical = true
        // The thumb describes the loaded paper, not the whole remote session.
        collectionView.showsVerticalScrollIndicator = true
        if AgentComposerCoverPolicy.transcriptIgnoresSafeAreaAdjustment {
            collectionView.contentInsetAdjustmentBehavior = .never
        }
        collectionView.transform = CGAffineTransform(scaleX: 1, y: -1)

        collectionView.register(CodexUserCell.self, forCellWithReuseIdentifier: CodexUserCell.reuseId)
        collectionView.register(CodexQueuedUserCell.self, forCellWithReuseIdentifier: CodexQueuedUserCell.reuseId)
        collectionView.register(CodexAssistantCell.self, forCellWithReuseIdentifier: CodexAssistantCell.reuseId)
        collectionView.register(CodexThinkingCell.self, forCellWithReuseIdentifier: CodexThinkingCell.reuseId)
        collectionView.register(CodexReasoningSummaryCell.self, forCellWithReuseIdentifier: CodexReasoningSummaryCell.reuseId)
        collectionView.register(CodexToolUseCell.self, forCellWithReuseIdentifier: CodexToolUseCell.reuseId)
        collectionView.register(CodexFileChangeCell.self, forCellWithReuseIdentifier: CodexFileChangeCell.reuseId)
        collectionView.register(CodexToolResultCell.self, forCellWithReuseIdentifier: CodexToolResultCell.reuseId)
        collectionView.register(CodexImageCell.self, forCellWithReuseIdentifier: CodexImageCell.reuseId)
        collectionView.register(CodexErrorCell.self, forCellWithReuseIdentifier: CodexErrorCell.reuseId)
        collectionView.register(CodexSystemCell.self, forCellWithReuseIdentifier: CodexSystemCell.reuseId)
        collectionView.register(CodexVoicePendingCell.self, forCellWithReuseIdentifier: CodexVoicePendingCell.reuseId)
        collectionView.register(CodexWorkingCell.self, forCellWithReuseIdentifier: CodexWorkingCell.reuseId)
        collectionView.register(CodexApprovalCell.self, forCellWithReuseIdentifier: CodexApprovalCell.reuseId)
        collectionView.register(CodexPromptCell.self, forCellWithReuseIdentifier: CodexPromptCell.reuseId)
        collectionView.register(CodexAskQuestionCell.self, forCellWithReuseIdentifier: CodexAskQuestionCell.reuseId)
        collectionView.register(CodexTranscriptStatusCell.self, forCellWithReuseIdentifier: CodexTranscriptStatusCell.reuseId)

        collectionView.dataSource = self
        collectionView.delegate = self

        addSubview(collectionView)
        NSLayoutConstraint.activate([
            collectionView.topAnchor.constraint(equalTo: topAnchor),
            collectionView.leadingAnchor.constraint(equalTo: leadingAnchor),
            collectionView.trailingAnchor.constraint(equalTo: trailingAnchor),
            collectionView.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    private func visibleBlockIds() -> [String] {
        ids.filter { paperVisibleIDs.contains($0) }
    }

    private func reversedIds(status: AgentTranscriptStatus?, asks: [CodexAskRequest]) -> [String] {
        var r = Array(visibleBlockIds().reversed())
        if working, CodexWorkingStatusPlacement.shouldPaintInTranscriptBody() {
            r.insert(Self.workingId, at: 0)
        }
        if prompt != nil { r.insert(Self.promptId, at: 0) }
        r.insert(contentsOf: asks.reversed().map { Self.askId($0.id) }, at: 0)
        if status != nil { r.append(Self.historyStatusId) }
        return r
    }

    static func canBatchDiff(old: [String], new: [String]) -> Bool {
        if Set(old).count != old.count { return false }
        if Set(new).count != new.count { return false }
        let oldSet = Set(old), newSet = Set(new)
        let oldCommon = old.filter { newSet.contains($0) }
        let newCommon = new.filter { oldSet.contains($0) }
        return oldCommon == newCommon
    }

    func reload(blocks: [CodexBlock], isWorking: Bool, prompt: CodexPrompt?) {
        let cursor = historyCursor
        if paperReplaceRevision != renderedReplaceRevision {
            // The paper was replaced, not edited at its ends (back to bottom
            // or a send while far up, a located question): reload it once.
            renderedReplaceRevision = paperReplaceRevision
            pendingReplaceCursor = cursor
        }
        let accountGeneration = CodexInterruptStore.generation
        if blocks.isEmpty {
            paperPreparation.invalidate()
            geometryPreparation.invalidate()
            latestPrepared = nil
            requestedGeometry = ""
            completedGeometryHeights = nil
            applyPreparedPaper(.empty, isWorking: isWorking, prompt: prompt, historyCursor: cursor)
        }
        paperPreparation.submit(blocks) { [weak self] prepared in
            guard let self, accountGeneration == CodexInterruptStore.generation else { return }
            self.geometryRevision &+= 1
            self.latestPrepared = (prepared, isWorking, prompt, cursor)
            self.prepareStableGeometry()
        }
    }

    private func prepareStableGeometry(restageForLocate: Bool = false) {
        guard let latest = latestPrepared, collectionView.bounds.width > 1 else { return }
        let width = targetContentWidth
        let scale = ChatTextScalePolicy.currentLevel().rawValue
        let frames = Self.pictureFrames(in: latest.paper)
        let key = "\(geometryRevision)|\(width)|\(scale)|\(expanded.sorted())|\(deliveryDetailsExpandedIds.sorted())|\(frames.sorted())"
        if requestedGeometry == key {
            if restageForLocate, let completedGeometryHeights {
                applyPreparedPaper(latest.paper, isWorking: latest.working, prompt: latest.prompt,
                    historyCursor: latest.cursor, preparedHeights: completedGeometryHeights)
            }
            return
        }
        requestedGeometry = key
        completedGeometryHeights = nil
        let generation = CodexInterruptStore.generation
        let request = GeometryRequest(paper: latest.paper, width: width, scale: scale,
            expanded: expanded, deliveryDetails: deliveryDetailsExpandedIds, pictureFrames: frames)
        geometryPreparation.submit(request) { [weak self] heights in
            guard let self, generation == CodexInterruptStore.generation,
                  abs(self.targetContentWidth - width) < 0.5,
                  ChatTextScalePolicy.currentLevel().rawValue == scale else { return }
            guard self.expanded == request.expanded,
                  self.deliveryDetailsExpandedIds == request.deliveryDetails,
                  Self.pictureFrames(in: latest.paper) == request.pictureFrames else {
                self.prepareStableGeometry()
                return
            }
            self.completedGeometryHeights = heights
            self.applyPreparedPaper(latest.paper, isWorking: latest.working, prompt: latest.prompt,
                historyCursor: latest.cursor, preparedHeights: heights)
        }
    }

    private func applyPreparedPaper(_ prepared: CodexPreparedPaper, isWorking: Bool, prompt: CodexPrompt?, historyCursor: String, preparedHeights: [String: CGFloat] = [:]) {
        let oldest = prepared.blocks.compactMap { $0.historyRange?.lowerBound }.min()
        let preparedWidth = targetContentWidth
        let preparedScale = ChatTextScalePolicy.currentLevel().rawValue
        let layoutIsCurrent = { [weak self] in
            guard let self else { return false }
            return abs(self.targetContentWidth - preparedWidth) < 0.5
                && ChatTextScalePolicy.currentLevel().rawValue == preparedScale
        }
        if historyPager.stage(
            paper: .init(cursor: historyCursor,
                         oldestID: oldest.map { "source:\($0)" } ?? prepared.blocks.first?.id,
                         hasOlder: hasOlder),
            initial: fillInitialHistory && ids.isEmpty && !prepared.blocks.isEmpty,
            layoutIsCurrent: layoutIsCurrent,
            measure: { [weak self] boundary, target in
                guard let self, layoutIsCurrent() else { return .nan }
                let added: [CodexBlock]
                if boundary == TranscriptHistoryInitialBoundary { added = prepared.blocks }
                else if boundary.hasPrefix("source:"), let index = Int(boundary.dropFirst(7)) {
                    added = prepared.blocks.filter { $0.historyRange.map { $0.upperBound <= index } ?? false }
                } else if let end = prepared.blocks.firstIndex(where: { $0.id == boundary }) {
                    added = Array(prepared.blocks.prefix(end))
                } else { return .nan }
                let spacing = (self.collectionView.collectionViewLayout as? UICollectionViewFlowLayout)?.minimumLineSpacing ?? 0
                var height = 0.0
                for block in added.reversed() where prepared.visibleIDs.contains(block.id) {
                    guard let measured = preparedHeights[block.id] else { return .nan }
                    height += Double(measured + spacing)
                    if height >= target { break }
                }
                return height
            },
            publishVisible: { [weak self] in
                guard let self, !self.ids.isEmpty else { return }
                let previous = self.ids.compactMap { self.blocksById[$0] }
                var visible = prepared
                var preserved: [CodexBlock] = []
                if let boundary = previous.compactMap({ $0.historyRange?.lowerBound }).min() {
                    let mergedEnd = prepared.blocks.compactMap { block -> Int? in
                        guard let range = block.historyRange, range.lowerBound < boundary,
                              range.upperBound > boundary else { return nil }
                        return range.upperBound
                    }.max() ?? boundary
                    preserved = previous.filter {
                        $0.historyRange.map { $0.lowerBound >= boundary && $0.upperBound <= mergedEnd } ?? false
                    }
                    visible.blocks = preserved + prepared.blocks.filter {
                        $0.historyRange.map { $0.lowerBound >= mergedEnd } ?? true
                    }
                } else {
                    visible.blocks = ChatHistoryVisibleSuffix.rows(previous: previous, candidate: prepared.blocks, id: { $0.id })
                    let candidateIDs = Set(prepared.blocks.map(\.id))
                    preserved = visible.blocks.filter { !candidateIDs.contains($0.id) }
                }
                var heights = preparedHeights
                for block in preserved {
                    visible.copyTexts[block.id] = self.paperCopyTexts[block.id]
                    visible.segments[block.id] = self.paperSegments[block.id]
                    visible.revisions[block.id] = self.paperContentRevisions[block.id]
                    if self.paperVisibleIDs.contains(block.id) { visible.visibleIDs.insert(block.id) }
                    heights[block.id] = self.heightCache[block.id]
                }
                self.applyPreparedPaper(visible, isWorking: isWorking, prompt: prompt,
                    historyCursor: self.renderedHistoryCursor, preparedHeights: heights)
            },
            publish: { [weak self] in
                guard let self else { return }
                self.fillInitialHistory = false
                self.applyPreparedPaper(prepared, isWorking: isWorking, prompt: prompt,
                    historyCursor: historyCursor, preparedHeights: preparedHeights)
            }) { return }
        guard shouldPublishHistory?(historyCursor) ?? true else { return }
        let performance = ContentPerformance.begin(.codexApply)
        defer { ContentPerformance.end(performance) }
        renderedHistoryCursor = historyCursor
        // Cached short papers remain readable while missing history fills.
        // Cold opening is gated above using real body IDs, never status rows.
        defer { historyPager.didRender() }
        let reloadStart = CACurrentMediaTime()
        paperCopyTexts = prepared.copyTexts
        // Stable earlier tiles need the newest full source even when only the
        // streaming tail changed and their geometry/paint was reused.
        defer {
            for case let cell as CodexBaseCell in collectionView.visibleCells {
                guard let id = cell.cacheId, let block = blocksById[id] else { continue }
                TranscriptCopyInteraction.configure(on: cell.contentView, text: paperCopyTexts[id] ?? block.text)
            }
        }
        paperSegments = prepared.segments
        paperIDsBySource = prepared.sourceIDs
        let blocks = prepared.blocks
        // A programmatic reload/anchor restore can cancel deceleration without
        // UIKit delivering didEndDecelerating. Once the finger is up, revoke the
        // paging gesture so later willDisplay callbacks cannot fetch history.
        if !collectionView.isDragging && !collectionView.isDecelerating {
            olderPageRequestGate.cancelUserScroll()
        }
        // Lag attribution: a slow reload (diff + layout + offscreen sizing) is the
        // usual jank source — leave a trail hang reports can be matched against.
        let hitchFirst = reversedCache.isEmpty
        var hitchWidth = false
        defer {
            let ms = Int((CACurrentMediaTime() - reloadStart) * 1000)
            PaperHitchLog.shared.record(PaperHitchPolicy.Event(
                mode: "codex",
                ms: ms,
                cause: .reload,
                session: "",
                items: reversedCache.count,
                exact: 0,
                passes: 0,
                patch: hitchWidth ? "width" : "reload",
                firstPaint: hitchFirst,
                widthChanged: hitchWidth,
                streaming: isWorking))
        }
        // Preserve the pre-reflow character only while the user has stayed put.
        // A gesture during asynchronous sizing owns the newer reading position.
        let preserved = reflowAnchor.flatMap {
            abs($0.offset - collectionView.contentOffset.y) < 0.5 ? $0 : nil
        }
        reflowAnchor = nil
        let newIds = blocks.map(\.id)
        let newBlocksById = CodexPaperBlockIndex(blocks)

        var changedIds: Set<String> = []
        let currentWidth = collectionView.bounds.width
        let widthChanged = abs(currentWidth - cachedWidth) > 1
            || geometryScale != ChatTextScalePolicy.currentLevel().rawValue
        hitchWidth = widthChanged
        if widthChanged {
            heightCache.removeAll()
            cachedWidth = currentWidth
            geometryScale = ChatTextScalePolicy.currentLevel().rawValue
        } else {
            for id in newBlocksById.keys {
                if blocksById.contains(id),
                   paperContentRevisions[id] != prepared.revisions[id] {
                    changedIds.insert(id)
                    heightCache.removeValue(forKey: id)
                }
            }
            let newSet = Set(newIds)
            for id in Set(blocksById.keys).subtracting(newSet) {
                heightCache.removeValue(forKey: id)
            }
        }

        let wasPinnedToBottom = !collectionView.transcriptUserControlsScroll && (preserved?.pinned ?? AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y,
            bottomInset: collectionView.contentInset.top
        ))
        let oldReversed = reversedIds(status: renderedHistoryStatus, asks: renderedAsks)

        paperVisibleIDs = prepared.visibleIDs
        paperContentRevisions = prepared.revisions
        ids = newIds
        blocksById = newBlocksById
        userIdsOldestFirst = newIds.filter { newBlocksById.kind(of: $0) == .user }
        if working != isWorking {
            changedIds.insert(Self.workingId)
            heightCache.removeValue(forKey: Self.workingId)
        }
        if self.prompt?.id != prompt?.id || self.prompt?.options.map(\.label) != prompt?.options.map(\.label)
            || self.prompt?.title != prompt?.title || self.prompt?.detail != prompt?.detail || self.prompt?.approval != prompt?.approval {
            changedIds.insert(Self.promptId)
            heightCache.removeValue(forKey: Self.promptId)
        }
        let nextAsks = [activeAsk].compactMap { $0 } + pendingAsyncAsks
        var nextPresentation: [String: String] = [:]
        for ask in nextAsks {
            let id = Self.askId(ask.id)
            let key = "\(ask.draftState?.submitting ?? false)|\(ask.draftState?.unconfirmed ?? false)|\(ask.draftState?.available ?? true)|\(ask.draftState?.error ?? "")"
            nextPresentation[id] = key
            if renderedAskPresentation[id] != key {
                changedIds.insert(id)
                heightCache.removeValue(forKey: id)
            }
        }
        for id in Set(renderedAskPresentation.keys).subtracting(nextPresentation.keys) {
            heightCache.removeValue(forKey: id)
        }
        renderedAskPresentation = nextPresentation
        if renderedHistoryStatus != historyStatus {
            changedIds.insert(Self.historyStatusId)
            heightCache.removeValue(forKey: Self.historyStatusId)
        }
        working = isWorking
        self.prompt = prompt
        renderedAsks = nextAsks
        renderedHistoryStatus = historyStatus

        let newReversed = reversedIds(status: renderedHistoryStatus, asks: renderedAsks)
        // An unchanged history/status receipt is not a paint operation. Avoid
        // anchor restoration, scroll writes and forced layout on each heartbeat.
        if !widthChanged && oldReversed == newReversed && changedIds.isEmpty {
            return
        }
        visibleMeasurementIds = Set(collectionView.indexPathsForVisibleItems.compactMap {
            $0.item < oldReversed.count ? oldReversed[$0.item] : nil
        })
        // Scrolled-up branch only: pin a surviving visible row's position BEFORE the
        // layout mutates (capture maps visible index paths through the still-current
        // oldReversed), restored at the end so a newer-cell size change doesn't jump
        // the older content under the viewport.
        let scrollAnchor: ScrollAnchor? = wasPinnedToBottom
            ? nil
            : preserved?.row ?? captureScrollAnchor(oldReversed: oldReversed, survivors: Set(newReversed))
        let readingText = wasPinnedToBottom ? nil : preserved?.text ?? captureTextAnchor()
        reversedCache = newReversed
        userItemIndices = newReversed.indices.filter { newBlocksById.kind(of: newReversed[$0]) == .user }
        heightCache.merge(preparedHeights, uniquingKeysWith: { _, exact in exact })
        ChatPaperTypography.applyFlowSpacing(
            collectionView.collectionViewLayout as? UICollectionViewFlowLayout,
            lineSpacing: PaperSpacing.line, sectionInset: PaperSpacing.inset)
        // End-shaped changes (streaming, appends, older pages, window
        // unloads) batch from one pass over the keys; anything else keeps
        // the general set diff.
        let replacing = pendingReplaceCursor != nil && pendingReplaceCursor == historyCursor
        if replacing { pendingReplaceCursor = nil }
        paperOperations &+= 1
        let rowOps = widthChanged || oldReversed.isEmpty || replacing ? nil
            : CodexPaperRowOps.diff(old: oldReversed, new: newReversed)
        let canDiff = !replacing && (rowOps != nil || (!widthChanged && !oldReversed.isEmpty
            && Self.canBatchDiff(old: oldReversed, new: newReversed)))

        if canDiff {
            var deletes: [IndexPath] = []
            var inserts: [IndexPath] = []
            if let rowOps {
                deletes = rowOps.deletedPaths(oldCount: oldReversed.count)
                inserts = rowOps.insertedPaths(newCount: newReversed.count)
            } else {
                let oldSet = NSOrderedSet(array: oldReversed)
                let newSet = NSOrderedSet(array: newReversed)
                for (i, id) in oldReversed.enumerated() where !newSet.contains(id) {
                    deletes.append(IndexPath(item: i, section: 0))
                }
                for (i, id) in newReversed.enumerated() where !oldSet.contains(id) {
                    inserts.append(IndexPath(item: i, section: 0))
                }
            }

            let uikitTotal = collectionView.numberOfSections > 0
                ? collectionView.numberOfItems(inSection: 0)
                : -1
            let consistent = oldReversed.count - deletes.count + inserts.count == newReversed.count
                && uikitTotal == oldReversed.count
            if !consistent {
                Self.diagnostics.notice("batch diff inconsistent old=\(oldReversed.count) new=\(newReversed.count) uikit=\(uikitTotal); reloading")
                dropTailHeightCache(newReversed)
                collectionView.reloadData()
            } else if !deletes.isEmpty || !inserts.isEmpty {
                let raised = ObjCExceptionCatcher.catchException {
                    UIView.performWithoutAnimation {
                        collectionView.performBatchUpdates({
                            if !deletes.isEmpty { collectionView.deleteItems(at: deletes) }
                            if !inserts.isEmpty { collectionView.insertItems(at: inserts) }
                        }, completion: nil)
                    }
                }
                if let raised {
                    Self.diagnostics.error("batch update threw \(raised.name.rawValue, privacy: .public); reloading")
                    dropTailHeightCache(newReversed)
                    collectionView.reloadData()
                } else {
                    // Repair changed rows and any cell whose identity moved;
                    // completed, correctly-bound cells keep their existing ink.
                    reconfigureVisible(changedIds)
                    invalidateItems(changedIds)
                }
            } else {
                reconfigureVisible(changedIds)
                invalidateItems(changedIds)
            }
        } else {
            if !widthChanged && !oldReversed.isEmpty && !replacing {
                Self.breadcrumb("reload fallback (reorder/dup) old=\(oldReversed.count) new=\(newReversed.count)")
            }
            dropTailHeightCache(newReversed)
            collectionView.reloadData()
        }

        if wasPinnedToBottom {
            scrollToBottom(animated: false)
        } else if let scrollAnchor {
            restoreScrollAnchor(scrollAnchor)
        }
        collectionView.layoutIfNeeded()
        if let readingText { restoreTextAnchor(readingText) }
        let atBottom = AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y,
            bottomInset: collectionView.contentInset.top
        )
        onScroll?(atBottom, centeredUserId())
        evaluateWindow()
    }

    private func reconfigureWorkingCell() {
        guard currentUIKitItemCount > 0 else { return }
        let ip = IndexPath(item: 0, section: 0)
        if let cell = collectionView.cellForItem(at: ip) as? CodexWorkingCell {
            cell.configure(
                verbs: spinnerVerbs,
                tokens: workingTokens,
                startedAt: workingStartedAt,
                activityState: workingActivityState,
                steps: workingSteps)
        }
    }

    private func invalidateItems(_ changedIds: Set<String>) {
        guard !changedIds.isEmpty else { return }
        let reversed = reversedCache
        var paths: [IndexPath] = []
        for (i, id) in reversed.enumerated() where changedIds.contains(id) {
            paths.append(IndexPath(item: i, section: 0))
        }
        guard !paths.isEmpty else { return }
        let itemCount = currentUIKitItemCount
        guard paths.allSatisfy({ $0.section == 0 && $0.item < itemCount }) else {
            Self.breadcrumb("invalidate fallback itemCount=\(itemCount) paths=\(paths.count)")
            collectionView.reloadData()
            return
        }
        // A growing row changes every following row's origin. Invalidating
        // only its item path leaves neighboring visible cells at their old
        // frames. Rebuild flow attributes from the already prepared heights;
        // this does not reload cells or remeasure unchanged content.
        collectionView.collectionViewLayout.invalidateLayout()
    }

    private func reconfigureVisible(_ changedIds: Set<String>) {
        var replacements: [IndexPath] = []
        for ip in collectionView.indexPathsForVisibleItems {
            guard ip.section == 0, ip.item < reversedCache.count,
                  let cell = collectionView.cellForItem(at: ip) as? CodexBaseCell else { continue }
            let id = reversedCache[ip.item]
            guard changedIds.contains(id) || cell.cacheId != id else { continue }
            if cell.reuseIdentifier != reuseId(forId: id) {
                replacements.append(ip)
            } else {
                configure(cell, forId: id)
            }
        }
        guard !replacements.isEmpty else { return }
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation { self.collectionView.reloadItems(at: replacements) }
        }
        if raised != nil {
            Self.diagnostics.notice("reloadItems threw; reloading")
            collectionView.reloadData()
        }
    }

    // Codex-only scroll-anchor (CC deliberately does NOT mirror this — CC shows no
    // jitter and the working CC list is left untouched; CC has the same
    // latent structure, re-apply there only if it ever exhibits the jump). In this
    // inverted list a size change on a NEWER (low-index) cell — streaming growth,
    // working-row insert/delete, reloadData self-heal — shifts EVERY older cell by the
    // same Δ; reload() only re-anchors the pinned-to-bottom branch. When scrolled up we
    // instead pin a surviving visible row: capture its on-screen offset with the OLD
    // layout/mapping before the mutation, restore it after, so the old content the user
    // is reading stays put (kills the scroll jump and the two-frame ghosting it makes).
    // Both the collection and its cells are flipped. The beginning of a
    // message is at frame.maxY in collection coordinates. Pinning minY keeps
    // its ending fixed and moves the paragraph being read by every height delta.
    private struct ScrollAnchor { let id: String; let visualTopDistance: CGFloat; let windowY: CGFloat? }

    private func captureScrollAnchor(oldReversed: [String], survivors: Set<String>) -> ScrollAnchor? {
        // Preserve an older visible row only when there is scrollable history.
        // Short content follows the same composer boundary as the newest row.
        let contentH = collectionView.collectionViewLayout.collectionViewContentSize.height
        guard contentH > collectionView.bounds.height - composeInset + 1 else { return nil }
        let offsetY = collectionView.contentOffset.y
        var ranked: [(id: String, maxY: CGFloat)] = []
        for ip in collectionView.indexPathsForVisibleItems {
            guard ip.section == 0, ip.item < oldReversed.count else { continue }
            let id = oldReversed[ip.item]
            guard survivors.contains(id) else { continue }
            guard let attrs = collectionView.layoutAttributesForItem(at: ip) else { continue }
            ranked.append((id, attrs.frame.maxY))
        }
        ranked.sort { $0.maxY > $1.maxY }
        let fallback = oldReversed.last {
            !AgentTranscriptScrollPosition.isTranscriptChrome($0) && survivors.contains($0)
        }
        guard let id = AgentTranscriptScrollPosition.preferredViewportAnchorId(
            visibleIdsFromVisualTop: ranked.map(\.id),
            fallbackOldestContentId: fallback)
        else { return nil }
        if let match = ranked.first(where: { $0.id == id }) {
            return ScrollAnchor(id: id, visualTopDistance: match.maxY - offsetY,
                windowY: collectionView.window.map { collectionView.convert(CGPoint(x: 0, y: match.maxY), to: $0).y })
        }
        guard let idx = oldReversed.firstIndex(of: id),
              let attrs = collectionView.layoutAttributesForItem(
                at: IndexPath(item: idx, section: 0))
        else { return nil }
        return ScrollAnchor(id: id, visualTopDistance: attrs.frame.maxY - offsetY,
            windowY: collectionView.window.map { collectionView.convert(CGPoint(x: 0, y: attrs.frame.maxY), to: $0).y })
    }

    private func restoreScrollAnchor(_ anchor: ScrollAnchor) {
        collectionView.layoutIfNeeded()
        guard let idx = reversedCache.firstIndex(of: anchor.id),
              idx < currentUIKitItemCount,
              let attrs = collectionView.layoutAttributesForItem(at: IndexPath(item: idx, section: 0))
        else { return }
        let target: CGFloat
        if let windowY = anchor.windowY, let window = collectionView.window {
            let currentY = collectionView.convert(CGPoint(x: 0, y: attrs.frame.maxY), to: window).y
            target = collectionView.contentOffset.y + windowY - currentY
        } else { target = attrs.frame.maxY - anchor.visualTopDistance }
        let minOffset = -collectionView.contentInset.top
        let maxOffset = max(minOffset,
            collectionView.contentSize.height - collectionView.bounds.height + collectionView.contentInset.bottom)
        let clamped = min(max(target, minOffset), maxOffset)
        if abs(clamped - collectionView.contentOffset.y) > 0.5 {
            collectionView.setContentOffset(CGPoint(x: 0, y: clamped), animated: false)
        }
    }

    // MIRROR: CCTranscriptCollectionView.dropTailHeightCache — before a self-heal
    // reloadData, drop the id-keyed height for the newest N rows. Otherwise a tall
    // assistant reply's height, cached against a shifted user/working row during
    // rapid streaming mutation, survives reloadData and re-renders as a giant
    // over-tall / blank cell until a full session teardown.
    private func dropTailHeightCache(_ reversed: [String], count: Int = 16) {
        for id in reversed.prefix(count) { heightCache.removeValue(forKey: id) }
    }

    func setBottomInset(_ inset: CGFloat) {
        composeInset = inset
        applyInsets()
    }

    override func layoutSubviews() {
        guard !sizingOnly else { super.layoutSubviews(); return }
        let widthChanged = laidOutWidth > 1 && abs(laidOutWidth - bounds.width) > 1 && !reflowing
        let pinned = !collectionView.transcriptUserControlsScroll && AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y, bottomInset: collectionView.contentInset.top)
        let text = widthChanged && !pinned ? captureTextAnchor() : nil
        let row = widthChanged && !pinned ? captureScrollAnchor(oldReversed: reversedCache,
            survivors: text.map { Set([$0.row]) } ?? Set(reversedCache)) : nil
        laidOutWidth = bounds.width
        super.layoutSubviews()
        historyPager.layoutDidChange()
        if reversedCache.isEmpty && latestPrepared != nil { prepareStableGeometry() }
        applyInsets()
        if widthChanged { reflowPaper(pinned: pinned, textAnchor: text, rowAnchor: row) }
    }

    /// The flipped list's top inset is visually below the newest message.
    /// Reserve only the composer overlay. Filling the remaining viewport here
    /// creates scrollable blank space after short replies and ties scroll
    /// position to transient content measurements during reloads.
    private func applyInsets() {
        let target = composeInset
        guard abs(lastBottomInset - target) > 0.5 else { return }
        let oldInset = lastBottomInset
        lastBottomInset = target
        let wasPinned = !collectionView.transcriptUserControlsScroll && (oldInset < 0 || collectionView.contentOffset.y <= -oldInset + 1)
        collectionView.contentInset.top = target
        // The scrollbar and messages clear the same composer overlay.
        collectionView.verticalScrollIndicatorInsets.top = composeInset
        if wasPinned {
            collectionView.setContentOffset(CGPoint(x: 0, y: -target), animated: false)
        }
    }

    func scrollToBottom(animated: Bool) {
        // Automatic following never takes ownership from a gesture.
        guard !collectionView.transcriptUserControlsScroll else { return }
        collectionView.setContentOffset(CGPoint(x: 0, y: -collectionView.contentInset.top), animated: animated)
    }

    func jumpToLatest() {
        historyPager.suspend()
        // An explicit tap owns the scroll even during momentum. Stop the old
        // gesture's pagination before settling layout, then snap without an
        // animation that streaming height changes could interrupt.
        olderPageRequestGate.cancelUserScroll()
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        collectionView.layoutIfNeeded()
        collectionView.setContentOffset(CGPoint(x: 0, y: -collectionView.contentInset.top), animated: false)
        collectionView.layoutIfNeeded()
        onScroll?(AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y,
            bottomInset: collectionView.contentInset.top), centeredUserId())
    }

    func scrollTo(blockId: String, animated: Bool) {
        historyPager.suspend()
        let blockId = paperIDsBySource[blockId] ?? blockId
        let reversed = reversedCache
        guard let idx = reversed.firstIndex(of: blockId) else { return }
        guard idx < currentUIKitItemCount else {
            Self.breadcrumb("scroll fallback item=\(idx) itemCount=\(currentUIKitItemCount)")
            collectionView.reloadData()
            return
        }
        // Settle the old gesture before moving, and expose the destination cells
        // to any live update that captures a reading anchor after this tap.
        olderPageRequestGate.cancelUserScroll()
        reflowAnchor = nil
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        collectionView.layoutIfNeeded()
        let ip = IndexPath(item: idx, section: 0)
        let raised = ObjCExceptionCatcher.catchException {
            collectionView.scrollToItem(at: ip, at: .bottom, animated: animated)
            if !animated { collectionView.layoutIfNeeded() }
        }
        if raised != nil {
            Self.breadcrumb("scrollToItem threw; fallback reloadData")
            collectionView.reloadData()
        }
    }

    /// Explicit locate owns the scroll, including while momentum is active.
    func jumpToOldest() {
        historyPager.suspend()
        olderPageRequestGate.cancelUserScroll()
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        collectionView.layoutIfNeeded()
        let y = max(-collectionView.adjustedContentInset.top,
            collectionView.contentSize.height - collectionView.bounds.height + collectionView.adjustedContentInset.bottom)
        collectionView.setContentOffset(CGPoint(x: 0, y: y), animated: false)
    }

    /// Source IO, model publication and native geometry are three different
    /// completions. Locate must wait for the last one before consuming a jump.
    func waitForHistory(cursor: String) async -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while !Task.isCancelled, ContinuousClock.now < deadline {
            if renderedHistoryCursor == cursor {
                collectionView.layoutIfNeeded()
                return true
            }
            do { try await Task.sleep(nanoseconds: 16_000_000) } catch { return false }
        }
        return false
    }

    func beginHistoryLocate() {
        historyPager.beginExternalPreparation()
        // The same history cursor can have new font metrics or streaming rows.
        // Only the sizing pass for that paper can authorize the jump.
        prepareStableGeometry(restageForLocate: true)
    }

    func waitForPreparedHistory(cursor: String) async -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while !Task.isCancelled, ContinuousClock.now < deadline {
            if historyPager.preparedCursor == cursor { return true }
            do { try await Task.sleep(nanoseconds: 16_000_000) } catch { return false }
        }
        return false
    }

    func commitHistoryLocate(cursor: String) -> Bool {
        historyPager.commitExternalPreparation(cursor: cursor)
    }

    func cancelHistoryLocate() {
        historyPager.suspendExternalPreparation()
    }

    private func toggleExpanded(_ id: String) {
        let readingAnchor = captureScrollAnchor(oldReversed: reversedCache, survivors: Set(reversedCache))
        defer { if let readingAnchor { restoreScrollAnchor(readingAnchor) } }
        if let block = blocksById[id],
           (block.kind == .user && CodexTUIFormatting.inputPreview(block.text, expanded: true).isTruncated)
            || (block.kind == .toolResult && !expanded.contains(id)
                && CodexTUIFormatting.expandedOutputLines(block.text).isTruncated) {
            var responder: UIResponder? = self
            while let current = responder {
                if let host = current as? UIViewController {
                    guard host.presentedViewController == nil else { return }
                    let reader = CodexPlainTextPreviewController(
                        title: L10n.isZh ? "完整消息" : "Full message", body: block.text)
                    host.present(UINavigationController(rootViewController: reader), animated: true)
                    return
                }
                responder = current.next
            }
            return
        }
        if expanded.contains(id) {
            expanded.remove(id)
        } else {
            expanded.insert(id)
        }
        prepareStableGeometry()
        heightCache.removeValue(forKey: id)
        let reversed = reversedCache
        guard let idx = reversed.firstIndex(of: id) else {
            collectionView.reloadData()
            return
        }
        guard idx < currentUIKitItemCount else {
            Self.breadcrumb("toggle fallback item=\(idx) itemCount=\(currentUIKitItemCount)")
            collectionView.reloadData()
            return
        }
        let ip = IndexPath(item: idx, section: 0)
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                collectionView.reloadItems(at: [ip])
            }
        }
        if raised != nil {
            Self.breadcrumb("toggle reloadItems threw; fallback reloadData")
            collectionView.reloadData()
        }
    }

    private static func pictureFrames(in paper: CodexPreparedPaper) -> Set<String> {
        Set(paper.blocks.lazy
            .filter { $0.kind == .image && paper.visibleIDs.contains($0.id) && CodexImageCell.frame(for: $0) == .picture }
            .map(\.id))
    }

    /// Image bytes decoded (or proved undecodable) after this row was measured:
    /// re-measure only that row. Following the newest keeps following; reading
    /// older content keeps the text being read in place (chat-reading-history).
    func reloadImageFrame(_ id: String) {
        guard !sizingOnly, blocksById.kind(of: id) == .image else { return }
        let pinned = !collectionView.transcriptUserControlsScroll && AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y,
            bottomInset: collectionView.contentInset.top)
        let rowAnchor = pinned ? nil : captureScrollAnchor(oldReversed: reversedCache, survivors: Set(reversedCache))
        let textAnchor = pinned ? nil : captureTextAnchor()
        heightCache.removeValue(forKey: id)
        let reversed = reversedCache
        if let idx = reversed.firstIndex(of: id), idx < currentUIKitItemCount {
            let raised = ObjCExceptionCatcher.catchException {
                UIView.performWithoutAnimation {
                    collectionView.reloadItems(at: [IndexPath(item: idx, section: 0)])
                }
            }
            if raised != nil {
                Self.breadcrumb("image frame reloadItems threw; fallback reloadData")
                collectionView.reloadData()
            }
        }
        if pinned {
            scrollToBottom(animated: false)
        } else if let rowAnchor {
            restoreScrollAnchor(rowAnchor)
        }
        collectionView.layoutIfNeeded()
        if let textAnchor { restoreTextAnchor(textAnchor) }
        // Later prepared geometry must carry the same footprint.
        prepareStableGeometry()
    }

    /// The answerable ask cell changed its own intrinsic height — drop its cached
    /// height and re-measure that one item. Mirrors `toggleExpanded`'s self-heal.
    func reloadAskCell(requestId: String) {
        let readingAnchor = captureScrollAnchor(oldReversed: reversedCache, survivors: Set(reversedCache))
        defer { if let readingAnchor { restoreScrollAnchor(readingAnchor) } }
        let id = Self.askId(requestId)
        heightCache.removeValue(forKey: id)
        let reversed = reversedCache
        guard let idx = reversed.firstIndex(of: id), idx < currentUIKitItemCount else {
            collectionView.reloadData()
            return
        }
        let ip = IndexPath(item: idx, section: 0)
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                collectionView.reloadItems(at: [ip])
            }
        }
        if raised != nil {
            Self.breadcrumb("ask reloadItems threw; fallback reloadData")
            collectionView.reloadData()
        }
    }
}

// MARK: - Bounded window

extension CodexTranscriptCollectionView {
    /// What the paper asks of its model as the reader moves: attach the
    /// archive's next page before the reader reaches an end, or unload the
    /// end far from the reader. Indices are absolute source positions.
    enum WindowRequest: Equatable {
        case attachOlder
        case attachNewer
        case unloadHead(before: Int)
        case unloadTail(from: Int)
    }

    /// Decide after a scroll step or a render, from the published exact
    /// heights only (the decision never measures a row).
    func evaluateWindow() {
        guard !sizingOnly, let onWindowRequest, !reflowing, !ids.isEmpty,
              historyPager.presentation == .idle,
              collectionView.bounds.width > 1, collectionView.bounds.height > 1 else { return }
        let viewport = max(1, collectionView.bounds.height - composeInset)
        let offset = collectionView.contentOffset.y
        let inset = collectionView.contentInset.top
        let content = collectionView.collectionViewLayout.collectionViewContentSize.height
        let geometry = CodexPaperWindowPolicy.Geometry(
            above: Double(max(0, content - (offset + collectionView.bounds.height))),
            below: Double(max(0, offset + inset)),
            viewport: Double(viewport),
            rows: ids.count,
            following: !collectionView.transcriptUserControlsScroll
                && AgentTranscriptScrollPosition.isPinnedToBottom(offsetY: offset, bottomInset: inset))
        let decision = CodexPaperWindowPolicy.decide(geometry, canAttachOlder: canAttachOlderLocal,
                                                     detached: windowDetached)
        guard decision != .none else { return }
        // One request of a kind per rendered paper; the model answers with a
        // new paper (or declines, and the next render may ask again).
        let kind: Int
        switch decision {
        case .none: return
        case .attachOlder: kind = 1
        case .attachNewer: kind = 2
        case .unloadHead: kind = 3
        case .unloadTail: kind = 4
        }
        // The same request again only after the reader moved a screen (the
        // model may have declined while another window read was in flight).
        if let last = lastWindowRequest, last.operation == paperOperations, last.kind == kind,
           abs(Double(offset) - last.offset) < Double(viewport) { return }
        lastWindowRequest = (paperOperations, kind, Double(offset))
        let request: WindowRequest?
        switch decision {
        case .none: request = nil
        case .attachOlder: request = .attachOlder
        case .attachNewer: request = .attachNewer
        case .unloadHead(let height, let rows): request = headBoundary(height: height, rows: rows).map { .unloadHead(before: $0) }
        case .unloadTail(let height, let rows): request = tailBoundary(height: height, rows: rows).map { .unloadTail(from: $0) }
        }
        guard let request else { return }
        // Never re-enter the model from inside a scroll or layout callback:
        // its change comes back through the next render.
        DispatchQueue.main.async { onWindowRequest(request) }
    }

    /// System memory warning: ask the model to keep about ten
    /// screens on each side of the reader (absolute records `[from, to)`,
    /// `to` = Int.max when the reader reaches the newest row) and drop the
    /// sizing cells the paper can rebuild.
    func handleMemoryWarning() {
        guard !sizingOnly else { return }
        sizingCells.removeAll()
        guard let onMemoryShrink, !ids.isEmpty, collectionView.bounds.height > 1,
              let flow = collectionView.collectionViewLayout as? UICollectionViewFlowLayout else { return }
        let visibleIDs = visibleBlockIds()
        let displayed = Set(collectionView.indexPathsForVisibleItems.compactMap {
            $0.item < reversedCache.count ? reversedCache[$0.item] : nil
        })
        let shownPositions = visibleIDs.indices.filter { displayed.contains(visibleIDs[$0]) }
        guard let oldestShown = shownPositions.min(), let newestShown = shownPositions.max() else { return }
        let keep = Double(collectionView.bounds.height) * CodexPaperWindowPolicy.memoryWarningKeepScreens
        let spacing = flow.minimumLineSpacing
        var first = oldestShown
        var above = 0.0
        while first > 0, above < keep { first -= 1; above += rowHeight(visibleIDs[first], spacing: spacing) }
        var last = newestShown
        var below = 0.0
        while last < visibleIDs.count - 1, below < keep { last += 1; below += rowHeight(visibleIDs[last], spacing: spacing) }
        let from = visibleIDs[first...].lazy.compactMap { self.blocksById[$0]?.historyRange?.lowerBound }.first
        let through = visibleIDs[...last].reversed().lazy.compactMap { self.blocksById[$0]?.historyRange?.upperBound }.first
        guard let from, let through else { return }
        let reachesNewest = last == visibleIDs.count - 1
        DispatchQueue.main.async { onMemoryShrink(from, reachesNewest ? Int.max : through) }
    }

    /// Ask again from the current geometry (the model's window state
    /// changed without a new paper).
    func reevaluateWindow() {
        lastWindowRequest = nil
        evaluateWindow()
    }

    private func rowHeight(_ id: String, spacing: CGFloat) -> Double {
        Double((heightCache[id] ?? 0) + spacing)
    }

    /// First source record to keep after unloading about `height` points or
    /// `rows` rows from the oldest end. A record's tiles leave together.
    private func headBoundary(height: Double, rows: Int) -> Int? {
        let spacing = (collectionView.collectionViewLayout as? UICollectionViewFlowLayout)?.minimumLineSpacing ?? 0
        let visible = visibleBlockIds()
        var removed = 0.0
        var index = 0
        var cut: Int?
        while index < visible.count - 1, removed < height, index < rows {
            removed += rowHeight(visible[index], spacing: spacing)
            if let range = blocksById[visible[index]]?.historyRange { cut = range.upperBound }
            index += 1
        }
        // Rows of a record that straddles the cut stay with it.
        while index < visible.count, let cutAt = cut,
              let range = blocksById[visible[index]]?.historyRange, range.lowerBound < cutAt {
            index += 1
        }
        guard index < visible.count else { return nil }
        return blocksById[visible[index]]?.historyRange?.lowerBound
    }

    /// First source record to unload when about `height` points or `rows`
    /// rows leave the newest end.
    private func tailBoundary(height: Double, rows: Int) -> Int? {
        let spacing = (collectionView.collectionViewLayout as? UICollectionViewFlowLayout)?.minimumLineSpacing ?? 0
        let visible = visibleBlockIds()
        var removed = 0.0
        var count = 0
        var index = visible.count - 1
        var cut: Int?
        while index > 0, removed < height, count < rows {
            removed += rowHeight(visible[index], spacing: spacing)
            if let range = blocksById[visible[index]]?.historyRange { cut = range.lowerBound }
            count += 1
            index -= 1
        }
        return cut
    }
}

extension CodexTranscriptCollectionView: CodexHeightCaching {
    func codexCachedHeight(for id: String) -> CGFloat? { heightCache[id] }
    func codexSetCachedHeight(_ h: CGFloat, for id: String) { heightCache[id] = h }
}

extension CodexTranscriptCollectionView {
    /// Drop the cached height for an id so the next layout pass re-measures it.
    /// Mirror of `ChatCollectionView.invalidateHeight`; under explicit sizing the
    /// layout won't pick up a content-growth change unless the stale entry is
    /// cleared first.
    func invalidateHeight(forId id: String) {
        heightCache.removeValue(forKey: id)
    }

    /// Reuse identifier for a reversed-id — shared by `cellForItemAt` and the
    /// sizing pass so the two never drift. Synthetic rows + `blocksById` kind.
    private func reuseId(forId id: String) -> String {
        if id == Self.workingId { return CodexWorkingCell.reuseId }
        if id == Self.promptId { return prompt?.approval == nil ? CodexPromptCell.reuseId : CodexApprovalCell.reuseId }
        if renderedAsks.contains(where: { Self.askId($0.id) == id }) { return CodexAskQuestionCell.reuseId }
        if id == Self.historyStatusId { return CodexTranscriptStatusCell.reuseId }
        guard let block = blocksById[id] else { return CodexSystemCell.reuseId }
        if block.toolName == "codex_error" { return CodexErrorCell.reuseId }
        switch block.kind {
        case .user: return CodexUserCell.reuseId
        case .queuedUser: return CodexQueuedUserCell.reuseId
        case .assistant: return CodexAssistantCell.reuseId
        case .thinking: return CodexThinkingCell.reuseId
        case .reasoningSummary: return CodexReasoningSummaryCell.reuseId
        case .toolUse: return CodexToolUseCell.reuseId
        case .fileChange: return CodexFileChangeCell.reuseId
        case .toolResult:
            return block.preparedToolPresentation?.automation != nil
                ? CodexToolUseCell.reuseId
                : CodexToolResultCell.reuseId
        case .image: return CodexImageCell.reuseId
        case .system: return CodexSystemCell.reuseId
        case .voicePending: return CodexVoicePendingCell.reuseId
        }
    }

    /// Configure a cell for a reversed-id. Single source of truth for both the
    /// displayed cell (`cellForItemAt`) and the offscreen sizing cell
    /// (`sizeForItemAt`) so the measured height always matches what is rendered.
    /// Uses `as?` (not `as!`) so a reuse-id/type mismatch degrades gracefully
    /// instead of crashing.
    private func configure(_ cell: UICollectionViewCell, forId id: String) {
        TranscriptCopyInteraction.configure(on: cell.contentView, text: "")
        (cell as? CodexBaseCell)?.cacheId = id

        if id == Self.workingId {
            (cell as? CodexWorkingCell)?.configure(
                verbs: spinnerVerbs,
                tokens: workingTokens,
                startedAt: workingStartedAt,
                activityState: workingActivityState,
                steps: workingSteps)
            return
        }
        if id == Self.promptId, let prompt {
            if let summary = prompt.approval, let approval = cell as? CodexApprovalCell {
                approval.configure(summary, options: prompt.options, details: { [weak self] in
                    self?.onApprovalDetails?(summary)
                }, decide: { [weak self] option in self?.onPromptOption?(prompt, option) })
                return
            }
            (cell as? CodexPromptCell)?.configure(prompt) { [weak self] option in
                self?.onPromptOption?(prompt, option)
            }
            return
        }
        if let ask = renderedAsks.first(where: { Self.askId($0.id) == id }) {
            (cell as? CodexAskQuestionCell)?.configureAnswerable(
                ask,
                onSubmit: { [weak self] answers in self?.onAskSubmit?(ask.id, answers) },
                onDismiss: { [weak self] in self?.onAskDismiss?(ask.id) },
                onHeightChanged: { [weak self] in self?.reloadAskCell(requestId: ask.id) }
            )
            return
        }
        if id == Self.historyStatusId, let status = renderedHistoryStatus {
            (cell as? CodexTranscriptStatusCell)?.configure(status.duringHistoryFill(historyPager.presentation))
            (cell as? CodexTranscriptStatusCell)?.onTap = { [weak self] in
                self?.retryEarlierHistory()
            }
            return
        }

        guard let block = blocksById[id] else { return }
        TranscriptCopyInteraction.configure(on: cell.contentView, text: paperCopyTexts[id] ?? block.text)

        if block.toolName == "codex_error" {
            (cell as? CodexErrorCell)?.configure(block)
            return
        }
        switch block.kind {
        case .user:
            let blockId = block.id
            (cell as? CodexUserCell)?.configure(
                block,
                expanded: expanded.contains(id),
                deliveryDetailsExpanded: deliveryDetailsExpandedIds.contains(id),
                onToggle: { [weak self] in
                    self?.toggleExpanded(id)
                },
                onRetry: block.deliveryStatus?.allowsRetry == true && !block.attachmentDeliveryUncertain ? { [weak self] in
                    self?.onRetry?(blockId)
                } : nil,
                onDiscard: (block.discardable || block.attachmentUploadPending) && !block.attachmentDeliveryUncertain ? { [weak self] in
                    self?.onDiscardFailedUser?(blockId)
                } : nil,
                onCheckDelivery: block.attachmentDeliveryUncertain &&
                    block.deliveryStatus?.state == .unconfirmed &&
                    block.deliveryStatus?.checkAgainAvailable == true ? { [weak self] in
                    self?.onCheckDelivery?(blockId)
                } : nil,
                onToggleDeliveryDetails: nil
            )
        case .queuedUser:
            (cell as? CodexQueuedUserCell)?.configure(
                block,
                onSteer: { [weak self] itemId in self?.onQueuedSteer?(itemId) },
                onDelete: { [weak self] itemId in self?.onQueuedDelete?(itemId) },
                onEdit: { [weak self] itemId in self?.onQueuedEdit?(itemId) },
                onClose: { [weak self] in self?.onQueueClose?() }
            )
        case .assistant:
            (cell as? CodexAssistantCell)?.configure(
                block,
                excludingFileTargets: structuredFileChangeTargets(forAssistantId: id),
                tableWidth: (collectionView?.collectionViewLayout as? UICollectionViewFlowLayout).map { contentWidth(for: $0) } ?? cachedWidth,
                segments: paperSegments[id].map { [$0] },
                onFilePreview: onFilePreview
            )
        case .thinking:
            (cell as? CodexThinkingCell)?.configure(block, expanded: expanded.contains(id)) { [weak self] in
                self?.toggleExpanded(id)
            }
        case .reasoningSummary:
            (cell as? CodexReasoningSummaryCell)?.configure(block)
        case .toolUse:
            (cell as? CodexToolUseCell)?.configure(block, expanded: expanded.contains(id)) { [weak self] in
                self?.toggleExpanded(id)
            }
        case .fileChange:
            let blockId = block.id
            (cell as? CodexFileChangeCell)?.configure(
                block,
                expanded: expanded.contains(id),
                onToggle: { [weak self] in self?.toggleExpanded(blockId) },
                onAction: onFileChangeAction,
                onFilePreview: onFilePreview
            )
        case .toolResult:
            if block.preparedToolPresentation?.automation != nil {
                (cell as? CodexToolUseCell)?.configure(block, expanded: expanded.contains(id)) { [weak self] in
                    self?.toggleExpanded(id)
                }
            } else {
                (cell as? CodexToolResultCell)?.configure(
                    block,
                    expanded: expanded.contains(id),
                    width: (collectionView?.collectionViewLayout as? UICollectionViewFlowLayout).map { contentWidth(for: $0) } ?? cachedWidth
                ) { [weak self] in
                    self?.toggleExpanded(id)
                }
            }
        case .image:
            (cell as? CodexImageCell)?.configure(block)
            (cell as? CodexImageCell)?.onTap = { [weak self] media in self?.onImageTap?(media) }
            (cell as? CodexImageCell)?.onRetry = { [weak self] in self?.onImageRetry?(block.id) }
            (cell as? CodexImageCell)?.onFrameChange = { [weak self] in self?.reloadImageFrame(block.id) }
        case .system:
            (cell as? CodexSystemCell)?.configure(block)
            (cell as? CodexSystemCell)?.onTap = block.subagentActivity.map { activity in
                { [weak self] in self?.onSubagent?(activity) }
            }
        case .voicePending:
            (cell as? CodexVoicePendingCell)?.configure()
        }
    }

    private func structuredFileChangeTargets(forAssistantId assistantId: String) -> [String] {
        // Per assistant row during geometry preparation: a linear search here
        // made full-paper preparation quadratic in the number of rows.
        let indexed = blocksById.position(of: assistantId).flatMap { $0 < ids.count && ids[$0] == assistantId ? $0 : nil }
        guard let assistantIndex = indexed ?? ids.firstIndex(of: assistantId) else { return [] }
        var lowerBound = ids.startIndex
        if assistantIndex > ids.startIndex {
            for index in stride(from: ids.index(before: assistantIndex), through: ids.startIndex, by: -1) {
                if blocksById.kind(of: ids[index]) == .user {
                    lowerBound = ids.index(after: index)
                    break
                }
            }
        }
        guard lowerBound <= assistantIndex else { return [] }
        return ids[lowerBound...assistantIndex].flatMap { id in
            (blocksById[id]?.fileChanges ?? []).map { change in
                let moved = change.movePath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return moved.isEmpty ? change.path : moved
            }
        }
    }

    /// New typography changes horizontal padding too. The visible flow may still
    /// describe the old snapshot while its replacement is being measured.
    private var targetContentWidth: CGFloat {
        let insets = ChatPaperTypography.insets(PaperSpacing.inset)
        return max(1, collectionView.bounds.width - insets.left - insets.right)
    }

    /// Usable content width for a cell (collection width minus horizontal section insets).
    private func contentWidth(for layout: UICollectionViewFlowLayout) -> CGFloat {
        let w = collectionView.bounds.width - layout.sectionInset.left - layout.sectionInset.right
        return w > 0 ? w : max(collectionView.bounds.width, 1)
    }

    /// Measure an item's height with an offscreen sizing cell, mirroring the exact
    /// `contentView.systemLayoutSizeFitting` call self-sizing used to perform — so
    /// heights are identical to the old self-sizing path, just computed without the
    /// crash-prone `_UIFlowLayoutInfo` writeback.
    private func measuredHeight(forId id: String, width: CGFloat) -> CGFloat {
        measurementDepth += 1
        defer {
            measurementDepth -= 1
            if measurementDepth == 0, pendingTextScaleChange {
                pendingTextScaleChange = false
                DispatchQueue.main.async { [weak self] in self?.handleTextScaleChange() }
            }
        }
        let rid = reuseId(forId: id)
        let cell: CodexBaseCell
        if let existing = sizingCells[rid] {
            cell = existing
            cell.prepareForReuse()
        } else {
            cell = makeSizingCell(reuseId: rid)
            sizingCells[rid] = cell
        }
        prepareSizingCell(cell, width: width)
        configure(cell, forId: id)
        var fitting = CGSize(width: width, height: 1)
        _ = ObjCExceptionCatcher.catchException {
            cell.contentView.setNeedsLayout()
            cell.contentView.layoutIfNeeded()
            fitting = cell.contentView.systemLayoutSizeFitting(
                CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
                withHorizontalFittingPriority: .required,
                verticalFittingPriority: .fittingSizeLevel
            )
        }
        // Same teardown the collection view runs when it recycles a real cell —
        // stops any spinner timer or download the offscreen configure started.
        cell.prepareForReuse()
        return CGFloat(ChatCrashProofPolicy.boundedHeight(Double(max(fitting.height, 1))))
    }

    /// Flipped `contentView` must be sized via `bounds`. Setting only `frame`
    /// leaves width ≈ 1, wraps markdown into a viewport of blank, and the
    /// height cache then watchdog-kills on the next enter.
    private func prepareSizingCell(_ cell: CodexBaseCell, width: CGFloat) {
        let size = CGSize(width: max(width, 1), height: 1)
        let box = CGRect(origin: .zero, size: size)
        cell.bounds = box
        cell.contentView.bounds = box
        cell.contentView.frame = box
    }

    /// File-change cards have a fixed structural skeleton: 88pt header, one or
    /// more 36pt rows, and an optional disclosure button. This collection uses
    /// explicit cached sizing, so accepting a transient Auto Layout conflict can
    /// clip the populated card until the session is rebuilt.
    private func minimumHeight(forId id: String) -> CGFloat {
        // Every row's size query reaches here; copy only file-change blocks.
        guard blocksById.kind(of: id) == .fileChange, let block = blocksById[id],
              let changeCount = block.fileChanges?.count
        else { return 1 }
        return CodexTranscriptPresentationPolicy.fileChangeCardMinimumHeight(
            changeCount: changeCount,
            expanded: expanded.contains(id)
        )
    }

    /// Create the concrete cell type for a reuse-id (offscreen sizing only).
    private func makeSizingCell(reuseId: String) -> CodexBaseCell {
        switch reuseId {
        case CodexUserCell.reuseId:            return CodexUserCell(frame: .zero)
        case CodexQueuedUserCell.reuseId:      return CodexQueuedUserCell(frame: .zero)
        case CodexAssistantCell.reuseId:       return CodexAssistantCell(frame: .zero)
        case CodexThinkingCell.reuseId:        return CodexThinkingCell(frame: .zero)
        case CodexReasoningSummaryCell.reuseId: return CodexReasoningSummaryCell(frame: .zero)
        case CodexToolUseCell.reuseId:         return CodexToolUseCell(frame: .zero)
        case CodexFileChangeCell.reuseId:      return CodexFileChangeCell(frame: .zero)
        case CodexToolResultCell.reuseId:      return CodexToolResultCell(frame: .zero)
        case CodexImageCell.reuseId:
            let c = CodexImageCell(frame: .zero); c.isSizingTemplate = true; return c
        case CodexErrorCell.reuseId:           return CodexErrorCell(frame: .zero)
        case CodexSystemCell.reuseId:          return CodexSystemCell(frame: .zero)
        case CodexVoicePendingCell.reuseId:    return CodexVoicePendingCell(frame: .zero)
        case CodexWorkingCell.reuseId:         return CodexWorkingCell(frame: .zero)
        case CodexApprovalCell.reuseId:        return CodexApprovalCell(frame: .zero)
        case CodexPromptCell.reuseId:          return CodexPromptCell(frame: .zero)
        case CodexAskQuestionCell.reuseId:     return CodexAskQuestionCell(frame: .zero)
        case CodexTranscriptStatusCell.reuseId: return CodexTranscriptStatusCell(frame: .zero)
        default:                               return CodexSystemCell(frame: .zero)
        }
    }

    private func toggleDeliveryDetails(_ id: String) {
        let readingAnchor = captureScrollAnchor(oldReversed: reversedCache, survivors: Set(reversedCache))
        defer { if let readingAnchor { restoreScrollAnchor(readingAnchor) } }
        if deliveryDetailsExpandedIds.contains(id) {
            deliveryDetailsExpandedIds.remove(id)
        } else {
            deliveryDetailsExpandedIds.insert(id)
        }
        prepareStableGeometry()
        heightCache.removeValue(forKey: id)
        guard let index = reversedCache.firstIndex(of: id),
              index < currentUIKitItemCount else {
            collectionView.reloadData()
            return
        }
        let indexPath = IndexPath(item: index, section: 0)
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                collectionView.reloadItems(at: [indexPath])
            }
        }
        if raised != nil {
            collectionView.reloadData()
            return
        }
        invalidateItems([id])
    }
}

extension CodexTranscriptCollectionView: UICollectionViewDataSource {
    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
        reversedCache.count
    }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        let reversed = reversedCache
        guard indexPath.item < reversed.count else {
            return collectionView.dequeueReusableCell(withReuseIdentifier: CodexSystemCell.reuseId, for: indexPath)
        }
        let id = reversed[indexPath.item]
        let cell = collectionView.dequeueReusableCell(withReuseIdentifier: reuseId(forId: id), for: indexPath)
        configure(cell, forId: id)
        return cell
    }
}

extension CodexTranscriptCollectionView: UICollectionViewDelegateFlowLayout {
    func collectionView(_ collectionView: UICollectionView, layout collectionViewLayout: UICollectionViewLayout, sizeForItemAt indexPath: IndexPath) -> CGSize {
        let flow = collectionViewLayout as? UICollectionViewFlowLayout
        let rawWidth = collectionView.bounds.width
        // Width not established yet (UIKit queries sizes before this collection
        // view is laid out inside its SwiftUI host, so bounds.width is ~0 and
        // `contentWidth` floors to 1). Measuring text at width≈1 wraps it to a
        // screen-tall height; caching THAT poisons the row into a viewport-filling
        // blank cell that shoves every other row off-screen, leaving only the
        // newest cell visible with a huge blank — exactly the "resumed short
        // session shows one reply + big blank, flickers" report. Return a
        // provisional height WITHOUT touching the cache so the first real layout
        // re-measures (a width change invalidates the flow layout → re-queries).
        guard rawWidth > 1 else { return CGSize(width: 1, height: 44) }
        // Keep the published geometry until the replacement width/font snapshot
        // is ready. A bounds callback must not synchronously resize the archive.
        let width = flow.map { contentWidth(for: $0) } ?? rawWidth
        let reversed = reversedCache
        guard indexPath.item < reversed.count else { return CGSize(width: width, height: 1) }
        let id = reversed[indexPath.item]
        let minimumHeight = minimumHeight(forId: id)
        if let cached = heightCache[id], cached >= minimumHeight {
            return CGSize(
                width: width,
                height: CGFloat(ChatCrashProofPolicy.boundedHeight(Double(cached)))
            )
        }
        // Full-history geometry is prepared before publication. Explicit expansion,
        // live controls and width/font invalidation may still need an exact refresh.
        // Never let scrolling replace a published row estimate with its real height.
        let height = max(measuredHeight(forId: id, width: width), minimumHeight)
        heightCache[id] = height
        return CGSize(width: width, height: height)
    }
}

extension CodexTranscriptCollectionView: UICollectionViewDelegate {
    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        requestOlderIfNeeded(visibleItem: indexPath.item)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        historyPager.scrolled()
        if let oldestVisibleItem = collectionView.indexPathsForVisibleItems.map(\.item).max() {
            requestOlderIfNeeded(visibleItem: oldestVisibleItem)
        }
        let atBottom = AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: scrollView.contentOffset.y,
            bottomInset: scrollView.contentInset.top
        )
        onScroll?(atBottom, centeredUserId())
        evaluateWindow()
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        historyPager.userBeganDragging()
        olderPageRequestGate.beginUserScroll()
        onUserDrag?()
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        olderPageRequestGate.endDragging(willDecelerate: decelerate)
        if !decelerate { scrollViewDidScroll(scrollView) }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        olderPageRequestGate.endDecelerating()
        scrollViewDidScroll(scrollView)
    }

    private func requestOlderIfNeeded(visibleItem: Int) {
        if onLoadHistoryPage != nil { historyPager.scrolled(); return }
        let total = collectionView.numberOfItems(inSection: 0)
        guard olderPageRequestGate.shouldRequest(
            hasOlder: hasOlder,
            visibleItem: visibleItem,
            total: total)
        else { return }
        onNeedOlder?()
    }

    /// Midline pin: a user bubble below mid-screen is not current. The bar
    /// then shows the previous user turn (tap jumps up). Same policy as CC.
    private func centeredUserId() -> String? {
        let itemCount = currentUIKitItemCount
        var passedMidpoint = Set<String>()
        // Query all loaded user boundaries, not just visible bubbles. A long
        // answer can occupy the whole viewport without its user being visible.
        for index in userItemIndices where index < itemCount && index < reversedCache.count {
            let id = reversedCache[index]
            guard let attrs = collectionView.layoutAttributesForItem(at: IndexPath(item: index, section: 0)) else { continue }
            if AgentStickyLocatePolicy.isAtOrAboveMidpoint(
                visualTopY: Double(attrs.frame.maxY),
                contentOffsetY: Double(collectionView.contentOffset.y),
                viewportHeight: Double(collectionView.bounds.height),
                bottomInset: Double(collectionView.contentInset.top)) { passedMidpoint.insert(id) }
        }
        // nil with hasOlder means the owner lies outside this page. Never use
        // a newer question below the midpoint as a substitute.
        return AgentStickyLocatePolicy.readingUserId(
            userIdsOldestFirst: userIdsOldestFirst,
            passedMidpoint: passedMidpoint, hasOlder: hasOlder)
    }
}

final class CodexErrorCell: CodexBaseCell {
    static let reuseId = "CodexErrorCell"
    private let label = UILabel()
    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.layer.cornerRadius = 16
        contentView.layer.borderWidth = 1
        contentView.nextingBorderColor(.separator)
        label.numberOfLines = 0
        label.font = ChatPaperTypography.mono(12)
        label.textColor = CodexTUITheme.fg
        label.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(label)
        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 12),
            label.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 14),
            label.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -14),
            label.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -12),
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    func configure(_ block: CodexBlock) {
        let data = block.text.data(using: .utf8)
        let fields = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let message = fields?["message"] as? String ?? block.text
        label.text = message
        accessibilityLabel = message
        TranscriptCopyInteraction.configure(on: contentView, text: message)
    }
}

final class CodexSystemCell: CodexBaseCell {
    static let reuseId = "CodexSystemCell"
    var onTap: (() -> Void)?
    @objc private func tapped() { onTap?() }

    private let label = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped)))
        label.font = ChatPaperTypography.mono(10)
        label.textColor = CodexTUITheme.dim
        label.textAlignment = .center
        label.numberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(label)
        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: contentView.topAnchor),
            label.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            label.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            label.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ block: CodexBlock) {
        label.text = block.text
        label.textColor = block.subagentActivity == nil ? CodexTUITheme.dim : CodexTUITheme.fg
        label.textAlignment = block.subagentActivity == nil ? .center : .left
        label.font = ChatPaperTypography.mono(block.subagentActivity == nil ? 10 : 12)
        accessibilityTraits = block.subagentActivity == nil ? .staticText : .button
        accessibilityLabel = block.text
    }
}
