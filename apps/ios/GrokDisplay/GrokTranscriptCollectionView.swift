import ImageIO
import UIKit

// Production Grok Build paper from the Nexting app, copied for the
// open-source app. Differences: links the phone cannot open
// (the computer's loopback address, a file on the computer) go to `onLink`
// instead of the production preview service; images load through the
// open-source loader (`CCMediaLoader`, the person's own server), never from a
// local file; the production read-receipt telemetry is gone.

/// Measured row geometry: the crash-proof bounded height, decided once
/// at measure time — never re-derived from a transient frame during
/// layout. Equatable so the settled-paper fixture can compare caches.
private struct GrokMeasuredHeight: Equatable {
    let height: CGFloat
    let truncated: Bool
}

/// A row's visible content with its hash taken once, so height-cache lookups
/// (`sizeForItemAt` runs for every row on each full layout pass) never rebuild
/// or rehash the row text. Equality still compares the text itself.
struct GrokRowSignature: Hashable {
    let text: String
    private let digest: Int

    init(_ text: String) {
        self.text = text
        digest = text.hashValue
    }

    func hash(into hasher: inout Hasher) { hasher.combine(digest) }

    static func == (lhs: GrokRowSignature, rhs: GrokRowSignature) -> Bool {
        lhs.digest == rhs.digest && lhs.text == rhs.text
    }
}

/// Measured-height identity: row, geometry inputs and what the row paints.
struct GrokHeightKey: Hashable {
    let id: String
    let width: CGFloat
    let level: ChatTextScalePolicy.Level
    let streaming: Bool
    let expanded: Bool
    let signature: GrokRowSignature
}

/// Paper rows derived from the model, reused while their source is unchanged.
/// The controller hands the paper every turn on each flush; without this each
/// streamed token re-folded, re-paged and re-signed the whole session (an
/// execute row's preview splits its entire output) several times per flush.
/// Results are identical to `GrokPaperPagePolicy.items(from:
/// GrokTUIFold.paintItems(turns:))` and `visibleSignature` computed afresh.
struct GrokPaperRowMemo {
    private struct TurnEntry {
        let turn: GrokTUITurn
        let expanded: [String]
        let items: [GrokPaintItem]
    }

    private struct SignatureEntry {
        let row: GrokTUIRow
        let pageIndex: Int
        let pageCount: Int
        let pageText: String?
        let expanded: Bool
        let signature: GrokRowSignature
    }

    private var turnEntries: [String: TurnEntry] = [:]
    private var signatureEntries: [String: SignatureEntry] = [:]

    mutating func reset() {
        turnEntries.removeAll()
        signatureEntries.removeAll()
    }

    /// `paintItems` and paging work turn by turn, so an unchanged turn keeps
    /// its items; only changed turns are folded again.
    mutating func items(from turns: [GrokTUITurn], expanded: Set<String>) -> [GrokPaintItem] {
        var next: [String: TurnEntry] = [:]
        next.reserveCapacity(turns.count)
        var out: [GrokPaintItem] = []
        out.reserveCapacity(turnEntries.isEmpty ? turns.count * 4 : signatureEntries.count + 8)
        for turn in turns {
            let open = expanded.isEmpty ? [] : turn.blocks.map(\.id).filter { expanded.contains($0) }
            if let hit = turnEntries[turn.id], next[turn.id] == nil, hit.expanded == open, hit.turn == turn {
                out.append(contentsOf: hit.items)
                next[turn.id] = hit
                continue
            }
            let items = GrokPaperPagePolicy.items(from: GrokTUIFold.paintItems(turns: [turn]), expanded: expanded)
            out.append(contentsOf: items)
            if next[turn.id] == nil { next[turn.id] = TurnEntry(turn: turn, expanded: open, items: items) }
        }
        turnEntries = next
        return out
    }

    mutating func signature(
        of item: GrokPaintItem, expanded: Bool, compute: (GrokPaintItem) -> String
    ) -> GrokRowSignature {
        if let hit = signatureEntries[item.id], hit.expanded == expanded, hit.pageIndex == item.pageIndex,
           hit.pageCount == item.pageCount, hit.pageText == item.pageText, hit.row == item.row {
            return hit.signature
        }
        let signature = GrokRowSignature(compute(item))
        signatureEntries[item.id] = SignatureEntry(
            row: item.row, pageIndex: item.pageIndex, pageCount: item.pageCount,
            pageText: item.pageText, expanded: expanded, signature: signature)
        return signature
    }

    /// Drop rows that are no longer on the paper.
    mutating func retain(_ items: [GrokPaintItem]) {
        guard signatureEntries.count > items.count else { return }
        let ids = Set(items.map(\.id))
        signatureEntries = signatureEntries.filter { ids.contains($0.key) }
    }
}

/// Exact-measure the viewport plus a nearby band before UIKit publishes
/// frames. Offscreen history stays on a cheap estimate so entering a long
/// Grok paper does not hitch on the whole cache.
final class GrokPaperFlowLayout: SafeChatFlowLayout {
    var prepareRows: (([IndexPath]) -> Bool)?
    var isRowPrepared: ((IndexPath) -> Bool)?
    var onPrepareBegin: (() -> Void)?
    var onPrepareHitch: ((Int, Int) -> Void)?
    /// Content height → the newest offset while a following full reload is
    /// laid out; nil otherwise. Without it the first pass prepared, measured
    /// and configured the rows at the stale (top) offset, then the reload
    /// jumped to the newest rows and built those cells again.
    var latestOffsetDuringPrepare: ((CGFloat) -> CGFloat?)?
    private var preparingRows = false

    override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool { true }

    override func prepare() {
        super.prepare()
        guard !preparingRows, let cv = collectionView, cv.bounds.width > 1,
              cv.bounds.height > 1, let prepareRows else { return }
        preparingRows = true
        defer { preparingRows = false }
        onPrepareBegin?()
        let hitchStart = CACurrentMediaTime()
        var hitchPasses = 0
        let pinsLatest = latestOffsetDuringPrepare?(collectionViewContentSize.height) != nil
        func pinLatest() {
            guard let y = latestOffsetDuringPrepare?(collectionViewContentSize.height),
                  abs(cv.contentOffset.y - y) > 0.5 else { return }
            cv.contentOffset.y = y
        }
        for _ in 0..<8 {
            if pinsLatest { pinLatest() }
            let viewport = cv.bounds
            let near = viewport.insetBy(dx: 0, dy: -viewport.height * 0.5)
            let attributes = (super.layoutAttributesForElements(in: near) ?? [])
                .filter { $0.representedElementCategory == .cell }
            let visible = attributes.filter { $0.frame.intersects(viewport) }
            let settled = visible.filter { isRowPrepared?($0.indexPath) == true }
            let anchor = (settled.isEmpty ? visible : settled)
                .min { $0.frame.minY < $1.frame.minY }
            let path = anchor?.indexPath
            let oldTop = anchor?.frame.minY
            guard prepareRows(attributes.map(\.indexPath)) else { break }
            hitchPasses += 1
            let context = UICollectionViewFlowLayoutInvalidationContext()
            context.invalidateFlowLayoutDelegateMetrics = true
            super.invalidateLayout(with: context)
            super.prepare()
            if !pinsLatest, cv.contentOffset.y > 24,
               let path, let oldTop,
               let newTop = super.layoutAttributesForItem(at: path)?.frame.minY {
                let lower = -cv.contentInset.top
                let upper = max(lower, collectionViewContentSize.height - cv.bounds.height + cv.contentInset.bottom)
                let offset = min(max(cv.contentOffset.y + newTop - oldTop, lower), upper)
                if abs(offset - cv.contentOffset.y) > 0.5 {
                    cv.contentOffset.y = offset
                }
            }
        }
        if pinsLatest { pinLatest() }
        onPrepareHitch?(
            Int((CACurrentMediaTime() - hitchStart) * 1000), hitchPasses)
    }
}

/// Grok-owned unflipped transcript. Oldest at the top, latest on the
/// composer; pulling up pages older history. The UIKit controller owns
/// this collection. Do not wrap it in a SwiftUI `UIViewRepresentable`.
final class GrokTranscriptCollectionView: UIView, UICollectionViewDataSource, UICollectionViewDelegateFlowLayout {
    var historyCursor = ""
    var fillInitialHistory = false
    var onHistoryPreparationChange: (() -> Void)?
    var hasVisibleHistory: Bool { !items.isEmpty }
    var historyPreparationPresentation: ChatHistoryFillPolicy.Presentation { historyPager.presentation }
    func retryHistoryPreparation() { historyPager.retry() }
    private var renderedHistoryCursor = ""
    private var historySessionKey = ""
    var onLoadHistoryPage: (() async -> TranscriptHistoryPager.Result)? {
        didSet { historyPager.load = onLoadHistoryPage }
    }
    private lazy var historyPager = TranscriptHistoryPager(
        scroll: collectionView, flipped: false,
        paper: { [weak self] in
            guard let self else { return .init(cursor: "", oldestID: nil, hasOlder: false) }
            return .init(cursor: self.renderedHistoryCursor, oldestID: self.items.first?.row.id, hasOlder: self.hasOlder)
        },
        measure: { [weak self] boundary, target in
            guard let self, let end = self.items.firstIndex(where: { $0.row.id == boundary }) else { return .nan }
            let width = self.preparedContentWidth()
            var height = 0.0
            for item in self.items.prefix(end).reversed() {
                height += Double(self.exactHeight(item: item, width: width).height + ChatPaperTypography.spacing(PaperSpacing.line))
                if height >= target { break }
            }
            return height
        }, onStateChange: { [weak self] in self?.updateHistoryStatus() })

    private func retryEarlierHistory() {
        if onLoadHistoryPage != nil { historyPager.retry() } else { onNeedOlder?() }
    }

    var onNeedOlder: (() -> Void)?
    var onRetry: ((String) -> Void)?
    var onDiscard: ((String) -> Void)?
    var onRetryAttachment: ((String) -> Void)?
    var onOpenMedia: ((GrokTranscriptMedia) -> Void)?
    /// A link that only means something on the computer: its loopback
    /// address or one of its files.
    var onLink: ((URL) -> Void)?
    var onReadingUser: ((String?) -> Void)?
    var onUserDrag: (() -> Void)?
    var olderPageFailed = false
    var onAtBottom: ((Bool) -> Void)?
    var onReadyForInset: (() -> Void)?
    var hasOlder = false
    private var followTail = true
    private var lastPinEpoch = 0

    private enum PaperSpacing {
        static let line: CGFloat = 10
        static let inset = UIEdgeInsets(top: 8, left: 12, bottom: 8, right: 12)
    }

    private var collectionView: UICollectionView!
    private var turns: [GrokTUITurn] = []
    private var items: [GrokPaintItem] = []
    private var isLoadingOlder = false
    private var lastOlderPageFailed = false
    private var sending = false
    private var streamingId: String?
    private var gate = GrokOlderPageRequestGate()
    private var sessionKey = ""
    /// Preview-truncated thinking/execute rows expanded in place (official
    /// TUI `›` expands and collapses). Cleared on session switch.
    private var expandedRows = Set<String>()
    private var heightCache: [GrokHeightKey: GrokMeasuredHeight] = [:]
    /// Keys measured for history the pager still holds off the paper.
    private var heldHeightKeys = Set<GrokHeightKey>()
    /// A following full reload lays out at the newest rows (see
    /// `GrokPaperFlowLayout.latestOffsetDuringPrepare`).
    private var pinsLatestDuringLayout = false
    private var rowMemo = GrokPaperRowMemo()
    private var hitchExact = 0
    private var hitchFirstPaint = false
    private var preparationGeneration = 0
    private var preparationWork: DispatchWorkItem?
    private var needsTypographyReload = false
    private struct PaperRequest {
        let sessionId: String
        let turns: [GrokTUITurn]
        let isLoadingOlder: Bool
        let sending: Bool
        let streamingId: String?
        let pinEpoch: Int
    }
    private var latestRequest: PaperRequest?
    private var cachedWidth: CGFloat = 0
    private var laidOutWidth: CGFloat = 0
    private var sizingCell: GrokTurnCell?
    private var lastHasOlder = false
    private let reuseId = "GrokTurnCell"
    private var loadingHeight: CGFloat { ChatPaperTypography.spacing(44) }
    private var bottomInset: CGFloat = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        let layout = GrokPaperFlowLayout()
        layout.isRowPrepared = { [weak self] path in
            guard let self else { return false }
            if self.olderSlot == 1, path.item == 0 { return true }
            let index = path.item - self.olderSlot
            guard index >= 0, index < self.items.count else { return false }
            return self.heightCache[self.heightKey(item: self.items[index])] != nil
        }
        layout.onPrepareBegin = { [weak self] in
            guard let self else { return }
            self.hitchExact = 0
            self.hitchFirstPaint = self.heightCache.isEmpty
        }
        layout.onPrepareHitch = { [weak self] ms, passes in
            guard let self else { return }
            PaperHitchLog.shared.record(PaperHitchPolicy.Event(
                mode: "grok",
                ms: ms,
                cause: .layoutPrepare,
                session: self.sessionKey,
                items: self.items.count,
                exact: self.hitchExact,
                passes: passes,
                patch: "prepare",
                firstPaint: self.hitchFirstPaint,
                widthChanged: false,
                streaming: self.streamingId != nil))
        }
        layout.prepareRows = { [weak self] paths in
            guard let self, self.collectionView.bounds.width > 1 else { return false }
            let width = self.contentWidth(for: self.collectionView.collectionViewLayout)
            var n = 0
            for path in paths where path.section == 0 {
                if self.olderSlot == 1, path.item == 0 { continue }
                let index = path.item - self.olderSlot
                guard index >= 0, index < self.items.count else { continue }
                let item = self.items[index]
                let key = self.heightKey(item: item)
                guard self.heightCache[key] == nil else { continue }
                self.heightCache[key] = self.measuredHeight(item: item, width: width)
                n += 1
            }
            self.hitchExact += n
            return n > 0
        }
        layout.latestOffsetDuringPrepare = { [weak self] contentHeight in
            guard let self, self.pinsLatestDuringLayout,
                  !self.collectionView.transcriptUserControlsScroll else { return nil }
            return CGFloat(GrokTranscriptScrollPolicy.latestOffsetY(
                viewportHeight: Double(self.collectionView.bounds.height),
                bottomInset: Double(self.collectionView.adjustedContentInset.bottom),
                contentHeight: Double(contentHeight)))
        }
        layout.scrollDirection = .vertical
        // SELF-SIZING DISABLED ON PURPOSE (do not set estimatedItemSize back).
        // Same flipped-list rule as Codex/CC: explicit heights via sizeForItemAt.
        layout.estimatedItemSize = .zero
        ChatPaperTypography.applyFlowSpacing(
            layout,
            lineSpacing: PaperSpacing.line,
            sectionInset: PaperSpacing.inset
        )
        let paper = ReadingPositionCollectionView(frame: .zero, collectionViewLayout: layout)
        paper.transcriptFlipped = false
        paper.preservesTranscriptPosition = { [weak self] in
            guard let self else { return false }
            return self.collectionView.transcriptUserControlsScroll || !self.followTail
        }
        collectionView = paper
        backgroundColor = GrokTUITheme.uiBgBase
        collectionView.backgroundColor = GrokTUITheme.uiBgBase
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.keyboardDismissMode = .interactive
        collectionView.alwaysBounceVertical = true
        if AgentComposerCoverPolicy.transcriptIgnoresSafeAreaAdjustment {
            collectionView.contentInsetAdjustmentBehavior = .never
        }
        collectionView.register(GrokTurnCell.self, forCellWithReuseIdentifier: reuseId)
        collectionView.dataSource = self
        collectionView.delegate = self
        addSubview(collectionView)
        NSLayoutConstraint.activate([
            collectionView.topAnchor.constraint(equalTo: topAnchor),
            collectionView.leadingAnchor.constraint(equalTo: leadingAnchor),
            collectionView.trailingAnchor.constraint(equalTo: trailingAnchor),
            collectionView.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleTextScaleChange),
            name: ChatTextScalePolicy.didChangeNotification,
            object: nil
        )
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    @objc private func handleTextScaleChange() {
        needsTypographyReload = true
        guard window != nil else { return }
        GrokMarkdown.purgeCachedRenders()
        // MIRROR: CodexTranscriptCollectionView.handleTextScaleChange — capture
        // the character being read in the OLD geometry. Grok keeps the async
        // preparation pipeline (new ink replaces old only when ready), so the
        // anchor is stashed and consumed by reload's typography pass.
        if let anchor = isPinnedToLatest() ? nil : captureTextAnchor() {
            pendingTextAnchor = (anchor, collectionView.contentOffset.y)
        } else {
            pendingTextAnchor = nil
        }
        // Keep the current ink until the new geometry is ready. Never
        // center a different row or expose temporary estimated heights.
        let request = latestRequest ?? PaperRequest(
            sessionId: sessionKey, turns: turns, isLoadingOlder: isLoadingOlder,
            sending: sending, streamingId: streamingId, pinEpoch: lastPinEpoch)
        enqueueReload(sessionId: request.sessionId, turns: request.turns,
                      isLoadingOlder: request.isLoadingOlder, sending: request.sending,
                      streamingId: request.streamingId, pinEpoch: request.pinEpoch)
    }

    // MIRROR: Codex/CC/Chat TextAnchor — the character under the reading
    // line, never an indexPath. Only the assistant markdownView is
    // caret-addressable; label rows keep the row-level anchor (honest
    // fallback, no fake precision). Unflipped paper: capture/restore signs
    // differ from the flipped modes.
    private struct TextAnchor {
        let row: String
        let utf16Offset: Int
        let screenY: CGFloat
    }
    /// The offset travels with the anchor: the async preparation window
    /// yields to user scrolling, and a stale stash must never yank the
    /// viewport back when the typography pass lands.
    private var pendingTextAnchor: (anchor: TextAnchor, offsetY: CGFloat)?

    private func captureTextAnchor() -> TextAnchor? {
        let ids = displayIds
        let readingY = min(bounds.height * 0.35, max(0, bounds.height - collectionView.contentInset.bottom - 20))
        var candidates: [(distance: CGFloat, anchor: TextAnchor)] = []
        for path in collectionView.indexPathsForVisibleItems {
            guard path.section == 0, path.item < ids.count,
                  ids[path.item] != "grok-history-status",
                  let cell = collectionView.cellForItem(at: path) as? GrokTurnCell,
                  let text = cell.readingTextView,
                  !(text.text ?? "").isEmpty else { continue }
            let rect = convert(text.bounds, from: text)
            guard rect.maxY > collectionView.contentInset.top,
                  rect.minY < bounds.height - collectionView.contentInset.bottom else { continue }
            let y = min(max(readingY, rect.minY + 1), rect.maxY - 1)
            let point = text.convert(CGPoint(x: rect.minX + 8, y: y), from: self)
            guard let position = text.closestPosition(to: point) else { continue }
            let caret = convert(text.caretRect(for: position), from: text)
            candidates.append((abs(y - readingY), TextAnchor(row: ids[path.item],
                utf16Offset: text.offset(from: text.beginningOfDocument, to: position), screenY: caret.minY)))
        }
        return candidates.min { $0.distance < $1.distance }?.anchor
    }

    private func restoreTextAnchor(_ anchor: TextAnchor) {
        let ids = displayIds
        guard let index = ids.firstIndex(of: anchor.row),
              collectionView.numberOfSections > 0,
              index < collectionView.numberOfItems(inSection: 0),
              let cell = collectionView.cellForItem(at: IndexPath(item: index, section: 0)) as? GrokTurnCell,
              let text = cell.readingTextView else { return }
        text.layoutIfNeeded()
        guard let position = text.position(from: text.beginningOfDocument,
            offset: min(anchor.utf16Offset, (text.text as NSString?)?.length ?? 0)) else { return }
        let y = convert(text.caretRect(for: position), from: text).minY
        // Unflipped paper: increasing the offset moves ink upward.
        let minY = -collectionView.contentInset.top
        let maxY = max(minY, collectionView.contentSize.height - collectionView.bounds.height + collectionView.contentInset.bottom)
        let screenY = min(anchor.screenY, max(collectionView.contentInset.top + 20, bounds.height - collectionView.contentInset.bottom - 20))
        let target = min(maxY, max(minY, collectionView.contentOffset.y + y - screenY))
        collectionView.setContentOffset(CGPoint(x: 0, y: target), animated: false)
    }

    /// Prepare incoming geometry in short main-run-loop slices while the
    /// previous paper stays usable. UIKit font measurement stays on main;
    /// scrolling never owns measurement or a chain of height corrections.
    func enqueueReload(
        sessionId: String, turns: [GrokTUITurn], isLoadingOlder: Bool,
        sending: Bool, streamingId: String?, pinEpoch: Int = 0
    ) {
        latestRequest = PaperRequest(sessionId: sessionId, turns: turns,
                                     isLoadingOlder: isLoadingOlder, sending: sending,
                                     streamingId: streamingId, pinEpoch: pinEpoch)
        preparationGeneration += 1
        preparationWork?.cancel()
        preparationWork = nil
        if !sessionKey.isEmpty, sessionKey != sessionId {
            // Never show the previous conversation below the new header
            // while preparing the selected session's first frame.
            sessionKey = sessionId
            self.turns = []
            items = []
            lastHasOlder = false
            self.isLoadingOlder = false
            followTail = true
            gate.cancelUserScroll()
            expandedRows.removeAll()
            heightCache.removeAll()
            heldHeightKeys.removeAll()
            rowMemo.reset()
            collectionView.reloadData()
        }
        let proposed = paperItems(from: turns)
        let width = preparedContentWidth()
        if !collectionView.isDragging && !collectionView.isDecelerating, width > 1 {
            let prefetch = Array(proposed.suffix(AgentTranscriptPaintPolicy.newestExactPrefetch))
            for item in prefetch {
                _ = exactHeight(item: item, width: width, sending: sending, streamingId: streamingId)
            }
        }
        reload(sessionId: sessionId, turns: turns, isLoadingOlder: isLoadingOlder,
               sending: sending, streamingId: streamingId, pinEpoch: pinEpoch)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            onReadyForInset?()
        } else {
            preparationGeneration += 1
            preparationWork?.cancel()
            preparationWork = nil
        }
    }

    func setBottomInset(_ inset: CGFloat) {
        let next = max(0, inset)
        let pinned = isPinnedToLatest()
        let insetChanged = abs(bottomInset - next) > 0.5
        if insetChanged {
            bottomInset = next
            collectionView.contentInset.bottom = next
            collectionView.verticalScrollIndicatorInsets.bottom = next
        }
        if GrokTranscriptScrollPolicy.shouldPinAfterCoverInset(
            followTail: followTail,
            wasPinned: pinned,
            insetChanged: insetChanged,
            isPinnedNow: isPinnedToLatest()),
           !collectionView.transcriptUserControlsScroll {
            followTail = true
            // Natural layout owns pinning after content geometry is final.
            // A setter must not synchronously drain the ancestor constraint tree.
            setNeedsLayout()
        }
    }

    override func layoutSubviews() {
        // MIRROR: Codex/CC/Chat layoutSubviews — a width change reflows
        // through the same character anchor as a type-scale change. Capture
        // in the OLD geometry against self.bounds (already the new width;
        // the pinned collectionView only resizes inside super). Height
        // caches embed the width in their key, so invalidating the layout
        // re-measures lazily.
        let widthChanged = laidOutWidth > 1 && abs(laidOutWidth - bounds.width) > 1
        let pinned = isPinnedToLatest()
        let text = widthChanged && !pinned ? captureTextAnchor() : nil
        let row = widthChanged && !pinned ? TranscriptViewportAnchor.capture(
            in: collectionView, ids: displayIds, flipped: false,
            excluding: ["grok-history-status"],
            survivingIds: text.map { Set([$0.row]) }) : nil
        laidOutWidth = bounds.width
        super.layoutSubviews()
        historyPager.layoutDidChange()
        let width = collectionView.bounds.width
        if width > 0, abs(width - cachedWidth) > 1 {
            cachedWidth = width
            collectionView.collectionViewLayout.invalidateLayout()
        }
        if widthChanged {
            collectionView.layoutIfNeeded()
            if pinned {
                pinToLatestIfNeeded()
            } else {
                row?.restore(in: collectionView, ids: displayIds, flipped: false)
                collectionView.layoutIfNeeded()
                if let text { restoreTextAnchor(text) }
            }
        }
        if GrokTranscriptScrollPolicy.shouldPinAfterLayout(
            followTail: followTail,
            viewportHeight: Double(collectionView.bounds.height)),
           !isPinnedToLatest()
        {
            pinToLatestIfNeeded()
        }
    }

    func reload(
        sessionId: String,
        turns: [GrokTUITurn],
        isLoadingOlder: Bool,
        sending: Bool,
        streamingId: String?,
        pinEpoch: Int = 0
    ) {
        let cursor = historyCursor
        if historySessionKey != sessionId {
            historyPager.cancel()
            historySessionKey = sessionId
        }
        let candidateItems = historyPager.isHoldingPaper || fillInitialHistory ? paperItems(from: turns) : []
        if historyPager.stage(
            paper: .init(cursor: cursor, oldestID: candidateItems.first?.row.id, hasOlder: hasOlder),
            initial: fillInitialHistory && items.isEmpty && !candidateItems.isEmpty,
            measure: { [weak self] boundary, target in
                guard let self else { return .nan }
                let end = boundary == TranscriptHistoryInitialBoundary ? candidateItems.count : candidateItems.firstIndex(where: { $0.row.id == boundary })
                guard let end else { return .nan }
                var height = 0.0
                let width = self.preparedContentWidth()
                for item in candidateItems.prefix(end).reversed() {
                    height += Double(self.exactHeight(item: item, width: width,
                        sending: sending, streamingId: streamingId).height + ChatPaperTypography.spacing(PaperSpacing.line))
                    if height >= target { break }
                }
                return height
            },
            publishVisible: { [weak self] in
                guard let self, !self.turns.isEmpty else { return }
                var visible = ChatHistoryVisibleSuffix.rows(previous: self.turns, candidate: turns, id: { $0.id })
                if let first = self.turns.first, let current = turns.first(where: { $0.id == first.id }) {
                    let blocks = ChatHistoryVisibleSuffix.rows(previous: first.blocks, candidate: current.blocks, id: { $0.id })
                    visible[0] = GrokTUITurn(id: first.id, title: current.title, blocks: blocks, isLatest: current.isLatest)
                }
                self.reload(sessionId: sessionId, turns: visible, isLoadingOlder: isLoadingOlder,
                    sending: sending, streamingId: streamingId, pinEpoch: pinEpoch)
            },
            publish: { [weak self] in
                guard let self else { return }
                self.fillInitialHistory = false
                self.historyCursor = cursor
                self.reload(sessionId: sessionId, turns: turns, isLoadingOlder: isLoadingOlder,
                    sending: sending, streamingId: streamingId, pinEpoch: pinEpoch)
            }) { return }
        renderedHistoryCursor = historyCursor
        defer { historyPager.didRender() }
        windowRequestPending = false
        renderingPaper = true
        defer {
            renderingPaper = false
        }
        let sessionReset = GrokTranscriptScrollPolicy.shouldResetForSession(
            previousId: sessionKey, nextId: sessionId)
        let pinRequested = pinEpoch != lastPinEpoch
        lastPinEpoch = pinEpoch
        if sessionReset {
            sessionKey = sessionId
            followTail = true
            gate.cancelUserScroll()
            expandedRows.removeAll()
        }
        let typographyChanged = needsTypographyReload
        needsTypographyReload = false
        let newTurns = turns
        let newItems = paperItems(from: newTurns)
        let oldOlderSlot = (lastHasOlder || self.isLoadingOlder) ? 1 : 0
        let newOlderSlot = (hasOlder || isLoadingOlder) ? 1 : 0
        let loaderChanged = self.isLoadingOlder != isLoadingOlder || lastOlderPageFailed != olderPageFailed
        if !sessionReset, !typographyChanged,
           newItems.map(\.id) == items.map(\.id),
           visibleSignatures(newItems) == visibleSignatures(items),
           self.sending == sending,
           self.streamingId == streamingId,
           lastHasOlder == hasOlder,
           lastOlderPageFailed == olderPageFailed,
           oldOlderSlot == newOlderSlot
        {
            self.turns = newTurns
            items = newItems
            let loadingChanged = self.isLoadingOlder != isLoadingOlder
                || lastOlderPageFailed != olderPageFailed
            self.isLoadingOlder = isLoadingOlder
            lastOlderPageFailed = olderPageFailed
            if loadingChanged, newOlderSlot == 1 { updateHistoryStatus() }
            return
        }
        // A history receipt with identical visible content must not re-arm
        // follow-tail after the user has scrolled away to read cached paper.
        if pinRequested, GrokTranscriptScrollPolicy.shouldFollowAfterMacHistory {
            followTail = true
        }
        let oldIds = items.map(\.id)
        let newIds = newItems.map(\.id)
        let lastGrew: Bool = {
            guard let oldLast = items.last, let newLast = newItems.last,
                  oldLast.id == newLast.id else { return false }
            return GrokLivePaintPolicy.visibleSignature(newLast.row)
                != GrokLivePaintPolicy.visibleSignature(oldLast.row)
        }()
        let hitchStart = CACurrentMediaTime()
        let hitchFirst = sessionReset || items.isEmpty
        let hitchWidth = typographyChanged
        let hitchStreaming = streamingId != nil
        let hitchSession = sessionId
        let hitchItemCount = newItems.count
        var patch = GrokTranscriptPatch.classify(
            oldIds: oldIds,
            newIds: newIds,
            lastTextGrew: lastGrew,
            oldOlderSlot: oldOlderSlot,
            newOlderSlot: newOlderSlot,
            sessionReset: sessionReset || typographyChanged)
        // Rows kept across a head edit sit `shift` places later (earlier) in
        // the new paper.
        let shift: Int
        switch patch {
        case .insertHead(let count): shift = count
        case .removeHead(let count): shift = -count
        default: shift = 0
        }
        let changedRows = newItems.indices.compactMap { index -> Int? in
            let old = index - shift
            guard old >= 0, old < items.count, items[old].id == newItems[index].id else { return nil }
            return heightKey(item: items[old]) != heightKey(
                item: newItems[index], sending: sending, streamingId: streamingId) ? index : nil
        }
        // A head edit batches only when the kept rows are unchanged.
        if shift != 0, !changedRows.isEmpty { patch = .full }
        defer {
            let patchName: String
            switch patch {
            case .none: patchName = "none"
            case .updateLast: patchName = "updateLast"
            case .insertSuffix: patchName = "suffix"
            case .replaceTail: patchName = "tail"
            case .insertHead: patchName = "head+"
            case .removeHead: patchName = "head-"
            case .full: patchName = "full"
            }
            PaperHitchLog.shared.record(PaperHitchPolicy.Event(
                mode: "grok",
                ms: Int((CACurrentMediaTime() - hitchStart) * 1000),
                cause: .reload,
                session: hitchSession,
                items: hitchItemCount,
                exact: 0,
                passes: 0,
                patch: patchName,
                firstPaint: hitchFirst,
                widthChanged: hitchWidth,
                streaming: hitchStreaming))
        }
        let pinned = isPinnedToLatest()
        // The bottom of a window that did not reach the newest rows is not the
        // latest: rows joining below it never pull the reader down.
        let wasDetached = renderedDetached
        renderedDetached = windowDetached
        let follow = !wasDetached && GrokTranscriptScrollPolicy.shouldFollowReload(
            followTail: followTail, isPinned: pinned)
        let offset = collectionView.contentOffset
        let previousHeight = collectionView.contentSize.height
        let preserveTopGrowth = GrokTranscriptScrollPolicy.shouldPreserveTopGrowth(
            follow: follow,
            oldIds: oldIds,
            newIds: newIds,
            oldOlderSlot: oldOlderSlot,
            newOlderSlot: newOlderSlot)
        let oldDisplayIds = (oldOlderSlot == 1 ? ["grok-history-status"] : []) + oldIds
        // A stashed character anchor is honored only while the viewport is
        // untouched — the async window yields to user scrolling, and a fresh
        // stash restricts the coarse anchor to the SAME row (Codex
        // survivingIds parity); a stale one falls back to a full capture at
        // the position the user scrolled to.
        let stashFresh = typographyChanged && !sessionReset
            && (pendingTextAnchor.map { abs(collectionView.contentOffset.y - $0.offsetY) <= 1 } ?? false)
        let readingAnchor = follow ? nil : TranscriptViewportAnchor.capture(
            in: collectionView, ids: oldDisplayIds, flipped: false,
            excluding: ["grok-history-status"],
            survivingIds: (stashFresh ? pendingTextAnchor.map { Set([$0.anchor.row]) } : nil) ?? Set(newIds))
        lastHasOlder = hasOlder
        lastOlderPageFailed = olderPageFailed
        self.turns = newTurns
        items = newItems
        self.isLoadingOlder = isLoadingOlder
        self.sending = sending
        self.streamingId = streamingId
        if typographyChanged {
            ChatPaperTypography.applyFlowSpacing(
                collectionView.collectionViewLayout as? UICollectionViewFlowLayout,
                lineSpacing: PaperSpacing.line, sectionInset: PaperSpacing.inset)
        }
        UIView.performWithoutAnimation {
            apply(
                patch: patch,
                changedRows: changedRows,
                follow: follow,
                offset: offset,
                previousHeight: previousHeight,
                preserveTopGrowth: preserveTopGrowth)
            if !follow {
                readingAnchor?.restore(in: collectionView, ids: displayIds, flipped: false)
                // The scale-change character anchor lands after the coarse
                // row restore — fine correction, same as the other modes,
                // and only while the viewport stayed put during preparation.
                if stashFresh, let stashed = pendingTextAnchor {
                    restoreTextAnchor(stashed.anchor)
                }
            }
        }
        // A session switch or a consumed typography pass retires the stash;
        // a non-typography reload leaves it valid (geometry unchanged).
        if typographyChanged || sessionReset { pendingTextAnchor = nil }
        if loaderChanged, oldOlderSlot == 1, newOlderSlot == 1 { updateHistoryStatus() }
        // One geometry entry per currently painted row; streaming revisions
        // and previous font sizes do not accumulate indefinitely.
        // Rows a held history fill already measured stay cached until that
        // paper publishes or the fill is dropped.
        if !historyPager.isHoldingPaper { heldHeightKeys.removeAll() }
        let currentKeys = Set(items.map { heightKey(item: $0) }).union(heldHeightKeys)
        heightCache = heightCache.filter { currentKeys.contains($0.key) }
        rowMemo.retain(items)
        reportAtBottom()
        reportReadingUser()
        renderingPaper = false
        evaluateWindow()
    }

    private func apply(
        patch: GrokTranscriptPatch,
        changedRows: [Int],
        follow: Bool,
        offset: CGPoint,
        previousHeight: CGFloat,
        preserveTopGrowth: Bool
    ) {
        switch patch {
        case .none, .updateLast:
            var changed = changedRows
            if patch == .updateLast, !items.isEmpty, !changed.contains(items.count - 1) {
                changed.append(items.count - 1)
            }
            if !changed.isEmpty {
                applyOrReload {
                    collectionView.reloadItems(at: changed.map { IndexPath(item: $0 + olderSlot, section: 0) })
                }
            }
            settleTail(follow: follow)
        case .insertSuffix(let count):
            let start = items.count - count + olderSlot
            let paths = (0..<count).map { IndexPath(item: start + $0, section: 0) }
            applyOrReload {
                collectionView.insertItems(at: paths)
                collectionView.reloadItems(at: changedRows.map { IndexPath(item: $0 + olderSlot, section: 0) })
            }
            settleTail(follow: follow)
        case .replaceTail(let start, let oldCount):
            let slot = olderSlot
            let newCount = items.count
            let deletes = (start..<oldCount).map { IndexPath(item: $0 + slot, section: 0) }
            let inserts = (start..<newCount).map { IndexPath(item: $0 + slot, section: 0) }
            applyOrReload {
                if !deletes.isEmpty { collectionView.deleteItems(at: deletes) }
                if !inserts.isEmpty { collectionView.insertItems(at: inserts) }
            }
            settleTail(follow: follow)
        case .insertHead(let count):
            let slot = olderSlot
            let paths = (0..<count).map { IndexPath(item: $0 + slot, section: 0) }
            applyOrReload { collectionView.insertItems(at: paths) }
            settleTail(follow: follow)
        case .removeHead(let count):
            let slot = olderSlot
            let paths = (0..<count).map { IndexPath(item: $0 + slot, section: 0) }
            applyOrReload { collectionView.deleteItems(at: paths) }
            settleTail(follow: follow)
        case .full:
            collectionView.reloadData()
            pinsLatestDuringLayout = follow
            collectionView.layoutIfNeeded()
            pinsLatestDuringLayout = false
            let y = GrokTranscriptScrollPolicy.contentOffsetY(
                previousOffsetY: Double(offset.y),
                previousContentHeight: Double(previousHeight),
                newContentHeight: Double(collectionView.contentSize.height),
                viewportHeight: Double(collectionView.bounds.height),
                bottomInset: Double(collectionView.adjustedContentInset.bottom),
                pinToLatest: follow,
                preserveTopGrowth: preserveTopGrowth)
            if !follow || !collectionView.transcriptUserControlsScroll { collectionView.contentOffset.y = CGFloat(y) }
            if follow { followTail = true }
        }
    }

    /// Unflipped list: contentSize is stale until layout. Pin against the
    /// pre-insert height leaves the new Mac row in the composer overlay.
    /// Re-pin only while follow-tail is still on and the user is not dragging.
    private func settleTail(follow: Bool) {
        collectionView.layoutIfNeeded()
        guard GrokTranscriptScrollPolicy.shouldPinAfterTailGrowth(followTail: follow) else { return }
        pinToLatestIfNeeded()
    }

    /// UIKit aborts the process on invalid batch updates. Catch that and
    /// rebuild — the same net Codex uses. Do not let a suffix insert during
    /// SwiftUI layoutSubviews take down Grok.
    private func applyOrReload(_ body: () -> Void) {
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                self.collectionView.performBatchUpdates(body, completion: nil)
            }
        }
        if raised != nil {
            collectionView.reloadData()
        }
    }

    private func updateHistoryStatus() {
        onHistoryPreparationChange?()
        guard olderSlot == 1,
              let cell = collectionView.cellForItem(at: IndexPath(item: 0, section: 0)) as? GrokTurnCell else { return }
        cell.configureLoading(loading: historyPager.presentation == .loading || isLoadingOlder, failed: historyPager.presentation == .failed || olderPageFailed) { [weak self] in self?.retryEarlierHistory() }
    }

    private var olderSlot: Int { lastHasOlder || isLoadingOlder ? 1 : 0 }
    private var displayIds: [String] {
        (olderSlot == 1 ? ["grok-history-status"] : []) + items.map(\.id)
    }

    var isAtLatest: Bool { isPinnedToLatest() }

    private func isPinnedToLatest() -> Bool {
        GrokTranscriptScrollPolicy.isPinnedToLatest(
            offsetY: Double(collectionView.contentOffset.y),
            viewportHeight: Double(collectionView.bounds.height),
            bottomInset: Double(collectionView.adjustedContentInset.bottom),
            contentHeight: Double(collectionView.contentSize.height))
    }

    private func pinToLatestIfNeeded() {
        guard !collectionView.transcriptUserControlsScroll else { return }
        let y = GrokTranscriptScrollPolicy.latestOffsetY(
            viewportHeight: Double(collectionView.bounds.height),
            bottomInset: Double(collectionView.adjustedContentInset.bottom),
            contentHeight: Double(collectionView.contentSize.height))
        collectionView.contentOffset.y = CGFloat(y)
        followTail = true
    }

    func scrollToLatest(animated: Bool) {
        historyPager.suspend()
        gate.cancelUserScroll()
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        followTail = true
        if collectionView.contentSize.height <= 1 {
            collectionView.layoutIfNeeded()
        }
        let y = GrokTranscriptScrollPolicy.latestOffsetY(
            viewportHeight: Double(collectionView.bounds.height),
            bottomInset: Double(collectionView.adjustedContentInset.bottom),
            contentHeight: Double(collectionView.contentSize.height))
        collectionView.setContentOffset(CGPoint(x: 0, y: y), animated: animated)
        reportAtBottom()
    }

    func readingUserIfLoaded() -> String? { readingUserId() }

    func containsUser(id: String) -> Bool {
        items.contains { item in
            if case .user(let block) = item.row { return block.id == id || item.turnId == id }
            return false
        }
    }

    @discardableResult
    func scrollToTurn(id: String) -> Bool {
        historyPager.suspend()
        guard let index = items.firstIndex(where: { item in
            if case .user(let block) = item.row { return block.id == id || item.turnId == id }
            return false
        }) else { return false }
        let path = IndexPath(item: index + olderSlot, section: 0)
        collectionView.layoutIfNeeded()
        guard let attrs = collectionView.layoutAttributesForItem(at: path) else { return false }
        followTail = false
        let y = CGFloat(GrokLocatePolicy.contentOffsetY(
            userRowMinY: Double(attrs.frame.minY),
            userRowHeight: Double(attrs.frame.height),
            viewportHeight: Double(collectionView.bounds.height),
            topInset: Double(collectionView.contentInset.top),
            contentHeight: Double(collectionView.contentSize.height),
            bottomInset: Double(collectionView.contentInset.bottom)))
        collectionView.setContentOffset(CGPoint(x: 0, y: y), animated: true)
        reportReadingUser()
        return true
    }

    func scrollToOldest(animated: Bool) {
        followTail = false
        let y = -collectionView.contentInset.top
        collectionView.setContentOffset(CGPoint(x: 0, y: max(y, 0)), animated: animated)
    }

    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
        items.count + olderSlot
    }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        let cell = collectionView.dequeueReusableCell(withReuseIdentifier: reuseId, for: indexPath) as! GrokTurnCell
        if olderSlot == 1, indexPath.item == 0 {
            cell.configureLoading(
                loading: historyPager.presentation == .loading || isLoadingOlder,
                failed: historyPager.presentation == .failed || olderPageFailed
            ) { [weak self] in
                self?.retryEarlierHistory()
            }
            return cell
        }
        let item = items[indexPath.item - olderSlot]
        cell.bounds.size.width = contentWidth(for: collectionView.collectionViewLayout)
        cell.onToggleExpand = { [weak self] id in self?.toggleExpand(id) }
        cell.configure(
            item: item,
            expanded: expandedRows.contains(item.row.id),
            sending: sending,
            streamingId: streamingId,
            onRetry: { [weak self] id in self?.onRetry?(id) },
            onDiscard: { [weak self] id in self?.onDiscard?(id) },
            onRetryAttachment: { [weak self] ref in self?.onRetryAttachment?(ref) },
            onOpenMedia: { [weak self] media in self?.onOpenMedia?(media) },
            onLink: { [weak self] url in self?.onLink?(url) })
        return cell
    }

    func collectionView(
        _ collectionView: UICollectionView,
        layout collectionViewLayout: UICollectionViewLayout,
        sizeForItemAt indexPath: IndexPath
    ) -> CGSize {
        guard collectionView.bounds.width > 1 else { return CGSize(width: 1, height: 44) }
        let width = contentWidth(for: collectionViewLayout)
        if olderSlot == 1, indexPath.item == 0 {
            return CGSize(width: width, height: loadingHeight)
        }
        let item = items[indexPath.item - olderSlot]
        let key = heightKey(item: item)
        if let cached = heightCache[key] {
            return CGSize(width: width, height: cached.height)
        }
        return CGSize(width: width, height: estimatedHeight(item: item, width: width))
    }

    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        requestOlderIfNeeded(visibleItem: indexPath.item)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        followTail = !windowDetached && GrokTranscriptScrollPolicy.shouldKeepFollowTail(
            current: followTail,
            viewportHeight: Double(collectionView.bounds.height),
            isPinned: isPinnedToLatest(),
            userScrolling: collectionView.transcriptUserControlsScroll)
        if let oldest = collectionView.indexPathsForVisibleItems.map(\.item).min() {
            requestOlderIfNeeded(visibleItem: oldest)
        }
        reportAtBottom()
        reportReadingUser()
        evaluateWindow()
    }

    // MARK: - Bounded window

    /// What the paper asks of its model as the reader moves: attach the
    /// archive's next page before the reader reaches an end, or unload the end
    /// far from the reader. Ids are the first kept / first removed row's block.
    enum WindowRequest: Equatable {
        case attachOlder
        case attachNewer
        case unloadHead(before: String)
        case unloadTail(from: String)
    }
    var onWindowRequest: ((WindowRequest) -> Void)?
    /// Set before each render: the paper ends before the newest rows.
    var windowDetached = false
    /// Set before each render: the archive holds rows just above the paper.
    var canAttachOlderLocal = false
    /// The last render showed a window that did not reach the newest rows.
    private var renderedDetached = false
    /// One request until the model answers with the next render (or, when
    /// its answer changed nothing on paper, for a short while).
    private var windowRequestPending = false
    private var windowRequestedAt: CFTimeInterval = 0
    /// Inside `reload`: offsets move while rows are replaced; the window is
    /// judged once the render has settled.
    private var renderingPaper = false

    private var windowGeometry: GrokPaperWindowPolicy.Geometry? {
        guard !items.isEmpty, collectionView.bounds.width > 1, collectionView.bounds.height > 1 else { return nil }
        let inset = collectionView.adjustedContentInset
        let viewport = max(1, collectionView.bounds.height - inset.top - inset.bottom)
        let offset = collectionView.contentOffset.y
        let content = collectionView.collectionViewLayout.collectionViewContentSize.height
        return GrokPaperWindowPolicy.Geometry(
            above: Double(max(0, offset + inset.top)),
            below: Double(max(0, content - (offset + collectionView.bounds.height - inset.bottom))),
            viewport: Double(viewport),
            rows: items.count,
            following: !windowDetached && followTail && !collectionView.transcriptUserControlsScroll)
    }

    /// Decide after a scroll step or a render, from laid-out heights only
    /// (estimates count offscreen; the decision never measures rows).
    private func evaluateWindow() {
        if windowRequestPending, CACurrentMediaTime() - windowRequestedAt > 1 { windowRequestPending = false }
        guard let onWindowRequest, !windowRequestPending, !renderingPaper, historyPager.presentation == .idle,
              !isLoadingOlder, let geometry = windowGeometry else { return }
        let request: WindowRequest?
        switch GrokPaperWindowPolicy.decide(geometry, canAttachOlder: canAttachOlderLocal, detached: windowDetached) {
        case .none: request = nil
        case .attachOlder: request = .attachOlder
        case .attachNewer: request = .attachNewer
        case .unloadHead(let height, let rows): request = headBoundary(height: height, rows: rows).map { .unloadHead(before: $0) }
        case .unloadTail(let height, let rows): request = tailBoundary(height: height, rows: rows).map { .unloadTail(from: $0) }
        }
        guard let request else { return }
        windowRequestPending = true
        windowRequestedAt = CACurrentMediaTime()
        // Never re-enter the model from inside a scroll or layout callback:
        // its change comes back through the next render.
        DispatchQueue.main.async { onWindowRequest(request) }
    }

    /// System memory warning: keep the reader's ±10 screens.
    func shrinkForMemoryWarning() {
        guard let onWindowRequest, let geometry = windowGeometry else { return }
        let shrink = GrokPaperWindowPolicy.memoryShrink(geometry)
        let head = shrink.head > 1 ? headBoundary(height: shrink.head, rows: .max) : nil
        let tail = shrink.tail > 1 ? tailBoundary(height: shrink.tail, rows: .max) : nil
        rowMemo.reset()
        if let head { onWindowRequest(.unloadHead(before: head)) }
        if let tail { onWindowRequest(.unloadTail(from: tail)) }
    }

    private func itemHeight(_ item: GrokPaintItem, width: CGFloat) -> Double {
        let height = heightCache[heightKey(item: item)]?.height ?? estimatedHeight(item: item, width: width)
        return Double(height + ChatPaperTypography.spacing(PaperSpacing.line))
    }

    /// The block that becomes the paper's first row after about `height`
    /// points or `rows` rows leave the top.
    private func headBoundary(height: Double, rows: Int) -> String? {
        let width = contentWidth(for: collectionView.collectionViewLayout)
        var removed = 0.0
        var index = 0
        while index < items.count - 1, removed < height, index < rows {
            removed += itemHeight(items[index], width: width)
            index += 1
        }
        guard index > 0 else { return nil }
        let boundary = items[index].row.id
        // All pages of one block stay or leave together.
        return boundary == items[0].row.id ? nil : boundary
    }

    /// The first block to leave when about `height` points or `rows` rows
    /// leave the bottom.
    private func tailBoundary(height: Double, rows: Int) -> String? {
        let width = contentWidth(for: collectionView.collectionViewLayout)
        var removed = 0.0
        var count = 0
        var index = items.count - 1
        while index > 0, removed < height, count < rows {
            removed += itemHeight(items[index], width: width)
            count += 1
            index -= 1
        }
        guard count > 0 else { return nil }
        let boundary = items[index + 1].row.id
        return boundary == items[0].row.id ? nil : boundary
    }

    private func reportAtBottom() {
        onAtBottom?(isPinnedToLatest())
    }

    private func reportReadingUser() {
        onReadingUser?(readingUserId())
    }

    private func readingUserId() -> String? {
        var passed = Set<String>()
        var userIds: [String] = []
        for (index, item) in items.enumerated() {
            guard case .user(let block) = item.row, !item.isContinuation else { continue }
            userIds.append(block.id)
            let path = IndexPath(item: index + olderSlot, section: 0)
            guard let attrs = collectionView.layoutAttributesForItem(at: path) else { continue }
            if AgentStickyLocatePolicy.isAtOrAboveMidpoint(
                visualTopY: Double(attrs.frame.minY),
                contentOffsetY: Double(collectionView.contentOffset.y),
                viewportHeight: Double(collectionView.bounds.height),
                bottomInset: Double(collectionView.adjustedContentInset.bottom),
                flipped: false)
            {
                passed.insert(block.id)
            }
        }
        return AgentStickyLocatePolicy.readingUserId(
            userIdsOldestFirst: userIds,
            passedMidpoint: passed,
            hasOlder: hasOlder)
    }

    private func estimatedHeight(item: GrokPaintItem, width: CGFloat) -> CGFloat {
        let kind: AgentTranscriptPaintPolicy.RowKind
        switch item.row {
        case .user:
            kind = .user
        case .thinking:
            kind = .thinking
        case .tool(let block), .execute(let block), .edit(let block):
            kind = block.kind == "tool_call" || GrokTUIEditPolicy.isEdit(block.text) ? .toolUse : .toolResult
        case .toolGroup:
            kind = .toolUse
        case .assistant:
            kind = .assistant
        case .unavailable:
            kind = .system
        }
        let sample = String(item.paintedText.prefix(1024))
        let scale = ChatTextScalePolicy.multiplier(for: ChatTextScalePolicy.currentLevel())
        let height: Double
        if kind == .assistant {
            height = AgentTranscriptPaintPolicy.estimatedTextHeight(
                sample, width: Double(max(1, width)) / scale) * scale
        } else {
            height = AgentTranscriptPaintPolicy.estimatedHeight(
                kind: kind,
                lineCount: AgentTranscriptPaintPolicy.lineCount(sample),
                charCount: sample.count,
                expanded: expandedRows.contains(item.row.id)) * scale
        }
        return CGFloat(height)
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        historyPager.userBeganDragging()
        followTail = false
        gate.beginDragging()
        onUserDrag?()
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        gate.endDragging(willDecelerate: decelerate)
        if !decelerate { followTail = isPinnedToLatest() }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        gate.endDecelerating()
        followTail = isPinnedToLatest()
    }

    private func requestOlderIfNeeded(visibleItem: Int) {
        if onLoadHistoryPage != nil { historyPager.scrolled(); return }
        let visibleHeight = Double(
            collectionView.bounds.height
                - collectionView.adjustedContentInset.top
                - collectionView.adjustedContentInset.bottom)
        let fits = visibleHeight > 1
            && Double(collectionView.contentSize.height) <= visibleHeight + 1
        guard !isLoadingOlder else { return }
        guard GrokTranscriptScrollPolicy.shouldRequestOlder(
            followTail: followTail,
            hasOlder: hasOlder,
            visibleItem: visibleItem,
            contentFitsViewport: fits)
        else { return }
        guard gate.shouldRequest(hasOlder: true, visibleItem: 0, total: 1) else { return }
        onNeedOlder?()
    }

    private func preparedContentWidth() -> CGFloat {
        let inset = ChatPaperTypography.spacing(PaperSpacing.inset.left)
            + ChatPaperTypography.spacing(PaperSpacing.inset.right)
        return max(1, (collectionView.bounds.width > 1 ? collectionView.bounds.width : UIScreen.main.bounds.width) - inset)
    }

    private func contentWidth(for layout: UICollectionViewLayout) -> CGFloat {
        let inset = (layout as? UICollectionViewFlowLayout).map {
            $0.sectionInset.left + $0.sectionInset.right
        } ?? 24
        let width = collectionView.bounds.width - inset
        return width > 0 ? width : max(UIScreen.main.bounds.width - inset, 1)
    }

    private func heightKey(
        item: GrokPaintItem, width: CGFloat? = nil,
        sending: Bool? = nil, streamingId: String? = nil
    ) -> GrokHeightKey {
        let streaming: Bool
        if case .assistant(let block) = item.row {
            streaming = (sending ?? self.sending) && block.id == (streamingId ?? self.streamingId)
        } else { streaming = false }
        let width = width ?? contentWidth(for: collectionView.collectionViewLayout)
        return GrokHeightKey(
            id: item.id, width: width, level: ChatTextScalePolicy.currentLevel(),
            streaming: streaming, expanded: expandedRows.contains(item.row.id),
            signature: rowSignature(item))
    }

    private func rowSignature(_ item: GrokPaintItem) -> GrokRowSignature {
        let expanded = expandedRows.contains(item.row.id)
        return rowMemo.signature(of: item, expanded: expanded) { self.visibleSignature($0) }
    }

    private func paperItems(from turns: [GrokTUITurn]) -> [GrokPaintItem] {
        rowMemo.items(from: turns, expanded: expandedRows)
    }

    /// Official TUI `›` expands and collapses thinking/execute in place.
    /// Expanding a long thought adds paper pages, so toggle rebuilds items
    /// instead of reloading one cell.
    private func toggleExpand(_ id: String) {
        let anchor = TranscriptViewportAnchor.capture(in: collectionView, ids: displayIds, flipped: false,
            excluding: ["grok-history-status"])
        defer { anchor?.restore(in: collectionView, ids: displayIds, flipped: false) }
        if expandedRows.contains(id) {
            expandedRows.remove(id)
        } else {
            expandedRows.insert(id)
        }
        reload(sessionId: sessionKey, turns: turns,
               isLoadingOlder: isLoadingOlder, sending: sending,
               streamingId: streamingId, pinEpoch: lastPinEpoch)
    }

    /// Closed paper pages freeze their slice in the height key. Expanded
    /// thinking/execute without pages still track the full streaming source.
    private func visibleSignature(_ item: GrokPaintItem) -> String {
        if let pageText = item.pageText {
            if case .user(let block) = item.row {
                return "page:\(item.pageIndex):\(item.pageCount):\(block.delivery ?? ""):\(block.sentAt?.timeIntervalSince1970 ?? 0):\(pageText)"
            }
            return "page:\(item.pageIndex):\(item.pageCount):\(pageText)"
        }
        if expandedRows.contains(item.row.id) {
            switch item.row {
            case .thinking(let block), .execute(let block), .tool(let block):
                return "expanded:\(block.text)"
            default:
                break
            }
        }
        return GrokLivePaintPolicy.visibleSignature(item.row)
    }

    private func visibleSignatures(_ rows: [GrokPaintItem]) -> [GrokRowSignature] {
        rows.map { rowSignature($0) }
    }

    /// History preparation and layout share one exact height per row
    /// revision. The pager re-measures its whole ten-screen target on every
    /// page receipt and render; without the cache each pass re-laid every
    /// row on the main thread and the publish frame measured them again.
    private func exactHeight(
        item: GrokPaintItem, width: CGFloat, sending: Bool? = nil, streamingId: String? = nil
    ) -> GrokMeasuredHeight {
        let key = heightKey(item: item, width: width, sending: sending, streamingId: streamingId)
        if let cached = heightCache[key] { return cached }
        let height = measuredHeight(item: item, width: width, sending: sending, streamingId: streamingId)
        heightCache[key] = height
        if historyPager.isHoldingPaper { heldHeightKeys.insert(key) }
        return height
    }

    private func measuredHeight(
        item: GrokPaintItem, width: CGFloat, sending: Bool? = nil, streamingId: String? = nil
    ) -> GrokMeasuredHeight {
        let cell: GrokTurnCell
        if let sizingCell {
            cell = sizingCell
        } else {
            // Off-hierarchy only. Adding this cell to the paper lets
            // layoutIfNeeded walk a UITextView through Auto Layout fitting
            // and recurse until the stack guard fires (build 61 crash).
            cell = GrokTurnCell(frame: CGRect(x: 0, y: 0, width: width, height: 1))
            cell.isHidden = true
            cell.isUserInteractionEnabled = false
            sizingCell = cell
        }
        cell.bounds = CGRect(x: 0, y: 0, width: width, height: 1)
        cell.configure(
            item: item,
            expanded: expandedRows.contains(item.row.id),
            sending: sending ?? self.sending,
            streamingId: streamingId ?? self.streamingId,
            onRetry: { _ in },
            onDiscard: { _ in },
            onRetryAttachment: { _ in })
        return cell.measureRow(width: width)
    }
}

/// UIKit TUI row. Shared visible geometry keeps measured height and ink
/// aligned, without hosting SwiftUI or recursively fitting Auto Layout.
private final class GrokTurnCell: UICollectionViewCell, UIGestureRecognizerDelegate, UITextViewDelegate {
    private let accent = UIView()
    private let prefixLabel = UILabel()
    private let headerLabel = UILabel()
    private let chevronLabel = UILabel()
    private let bodyLabel = UILabel()
    private let markdownView = TranscriptCopyTextView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let retryButton = UIButton(type: .system)
    private let discardButton = UIButton(type: .system)
    private let actionStack = UIStackView()
    private let editStack = UIStackView()
    private let mediaStrip = GrokMediaStripView()
    private var mediaLoads = false
    private var onToggle: (() -> Void)?
    private var onRetry: (() -> Void)?
    private var onDiscard: (() -> Void)?
    private var onLink: ((URL) -> Void)?
    private var linkGeneration = 0
    private var retryBlockId = ""
    /// The only caret-addressable text in a row (assistant markdown). Label
    /// rows return nil and keep the row-level reading anchor.
    var readingTextView: UITextView? { markdownView.isHidden ? nil : markdownView }
    /// Preview-truncated thinking/execute rows expand/collapse in place.
    var onToggleExpand: ((String) -> Void)?
    private var currentItem: GrokPaintItem?
    private var currentRow: GrokTUIRow?
    private var previewTruncated = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        contentView.backgroundColor = .clear
        clipsToBounds = true
        contentView.clipsToBounds = true
        headerLabel.numberOfLines = 1
        bodyLabel.numberOfLines = 0
        bodyLabel.lineBreakMode = .byWordWrapping
        chevronLabel.text = GrokTUIChrome.expandableIndicator
        chevronLabel.textColor = GrokTUITheme.uiGrayDim
        chevronLabel.font = ChatPaperTypography.system(12, weight: .semibold)
        markdownView.isScrollEnabled = false
        markdownView.isEditable = false
        markdownView.isSelectable = true
        markdownView.backgroundColor = .clear
        markdownView.textContainerInset = .zero
        markdownView.textContainer.lineFragmentPadding = 0
        markdownView.dataDetectorTypes = []
        markdownView.delegate = self
        markdownView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        spinner.hidesWhenStopped = true
        spinner.color = GrokTUITheme.uiAccentUser
        retryButton.setTitle(L10n.Codex.deliveryRetry, for: .normal)
        discardButton.setTitle(L10n.Codex.deliveryDelete, for: .normal)
        retryButton.titleLabel?.font = ChatPaperTypography.system(12, weight: .semibold)
        discardButton.titleLabel?.font = ChatPaperTypography.system(12, weight: .semibold)
        retryButton.setTitleColor(.systemRed, for: .normal)
        discardButton.setTitleColor(.systemRed, for: .normal)
        retryButton.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)
        discardButton.addTarget(self, action: #selector(discardTapped), for: .touchUpInside)
        actionStack.axis = .horizontal
        actionStack.spacing = 10
        actionStack.addArrangedSubview(retryButton)
        actionStack.addArrangedSubview(discardButton)
        editStack.axis = .vertical
        editStack.spacing = 0
        contentView.addSubview(accent)
        contentView.addSubview(prefixLabel)
        contentView.addSubview(headerLabel)
        contentView.addSubview(chevronLabel)
        contentView.addSubview(spinner)
        contentView.addSubview(bodyLabel)
        contentView.addSubview(markdownView)
        contentView.addSubview(actionStack)
        contentView.addSubview(editStack)
        contentView.addSubview(mediaStrip)
        // Rows have explicit collection heights. Their visible views use the
        // same geometry for measuring and drawing; hidden controls must not
        // keep Auto Layout constraints that compress the visible text.
        let tap = UITapGestureRecognizer(target: self, action: #selector(toggleTapped))
        tap.delegate = self
        contentView.addGestureRecognizer(tap)
        contentView.isUserInteractionEnabled = true
    }

    /// A tap on a rendered link inside an assistant row must open the link,
    /// and taps on retry/discard belong to those controls — none should
    /// also fire the row tap.
    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldReceive touch: UITouch
    ) -> Bool {
        if let target = touch.view,
           target.isDescendant(of: actionStack) || target.isDescendant(of: mediaStrip) {
            return false
        }
        guard !markdownView.isHidden else { return true }
        let location = touch.location(in: markdownView)
        guard markdownView.bounds.contains(location) else { return true }
        // Glyph-accurate link hit-testing (same approach as the Codex
        // cell): caret-based closestPosition snaps trailing whitespace onto
        // the last character and would read a link the user did not touch.
        markdownView.layoutManager.ensureLayout(for: markdownView.textContainer)
        let point = CGPoint(
            x: location.x - markdownView.textContainerInset.left,
            y: location.y - markdownView.textContainerInset.top)
        let glyphIndex = markdownView.layoutManager.glyphIndex(
            for: point, in: markdownView.textContainer,
            fractionOfDistanceThroughGlyph: nil)
        guard glyphIndex < markdownView.layoutManager.numberOfGlyphs else { return true }
        let glyphRect = markdownView.layoutManager.boundingRect(
            forGlyphRange: NSRange(location: glyphIndex, length: 1),
            in: markdownView.textContainer)
        guard glyphRect.insetBy(dx: -8, dy: -8).contains(point) else { return true }
        let charIndex = markdownView.layoutManager.characterIndexForGlyph(at: glyphIndex)
        guard charIndex < markdownView.textStorage.length else { return true }
        return markdownView.textStorage.attribute(.link, at: charIndex, effectiveRange: nil) == nil
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content else { return defaultAction }
        let localhost = CodexLinkPolicy.isLoopbackLink(url)
        guard localhost || AgentFilePreviewTarget.localPath(from: url) != nil else { return defaultAction }
        let generation = linkGeneration
        return UIAction(title: defaultAction.title, image: defaultAction.image) { [weak self] _ in
            guard let self, self.linkGeneration == generation, self.markdownView.window != nil else { return }
            self.onLink?(url)
        }
    }

    func textView(
        _ textView: UITextView, menuConfigurationFor textItem: UITextItem, defaultMenu: UIMenu
    ) -> UITextItem.MenuConfiguration? {
        if case .link(let url) = textItem.content, CodexLinkPolicy.isLoopbackLink(url) { return nil }
        return .init(menu: defaultMenu)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func configureLoading(loading: Bool, failed: Bool = false, onTap: @escaping () -> Void) {
        resetForReuse()
        onToggle = onTap
        accent.isHidden = true
        prefixLabel.isHidden = true
        headerLabel.isHidden = true
        chevronLabel.isHidden = true
        markdownView.isHidden = true
        actionStack.isHidden = true
        editStack.isHidden = true
        bodyLabel.isHidden = false
        bodyLabel.textAlignment = .center
        bodyLabel.font = ChatPaperTypography.system(12)
        bodyLabel.textColor = GrokTUITheme.uiMuted
        bodyLabel.text = failed
            ? GrokHistoryUserCopy.olderPageFailed(isZh: L10n.isZh)
            : (loading ? L10n.Codex.transcriptLoadingOlder : "")
        if loading {
            spinner.startAnimating()
        } else {
            spinner.stopAnimating()
        }
        contentView.backgroundColor = .clear
    }

    func configure(
        item: GrokPaintItem,
        expanded: Bool,
        sending: Bool,
        streamingId: String?,
        onRetry: @escaping (String) -> Void,
        onDiscard: @escaping (String) -> Void,
        onRetryAttachment: @escaping (String) -> Void = { _ in },
        onOpenMedia: ((GrokTranscriptMedia) -> Void)? = nil,
        onLink: ((URL) -> Void)? = nil
    ) {
        resetForReuse()
        self.onLink = onLink
        // The off-hierarchy sizing cell only measures; it never downloads.
        mediaLoads = onOpenMedia != nil
        mediaStrip.onRetry = onRetryAttachment
        mediaStrip.onOpen = onOpenMedia
        self.onToggle = nil
        self.currentItem = item
        self.currentRow = item.row
        let sourceText: String
        switch item.row {
        case .user(let block), .thinking(let block), .tool(let block), .execute(let block),
             .edit(let block), .assistant(let block), .unavailable(let block):
            sourceText = block.text
        case .toolGroup(let blocks, _):
            sourceText = blocks.map(\.text).joined(separator: "\n\n")
        }
        TranscriptCopyInteraction.configure(on: contentView, text: sourceText)
        self.onRetry = { onRetry(item.row.id) }
        self.onDiscard = { onDiscard(item.row.id) }
        retryBlockId = item.row.id
        switch item.row {
        case .user(let block):
            paintUser(block)
        case .thinking(let block):
            paintThinking(block, expanded: expanded)
        case .tool(let block):
            paintTool(block.text, expanded: expanded)
        case .toolGroup(_, let title):
            paintTool(title, expanded: expanded)
        case .execute(let block):
            paintExecute(block, expanded: expanded)
        case .edit(let block):
            paintEdit(block)
        case .assistant(let block):
            paintAssistant(block, streaming: sending && block.id == streamingId && item.isLastPage)
        case .unavailable(let block):
            paintUnavailable(block)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        _ = layoutRow(width: contentView.bounds.width, placeViews: true)
        accent.frame = CGRect(x: 0, y: 0, width: 3, height: contentView.bounds.height)
    }

    /// Measure-time bound: the raw laid-out height against the crash-proof
    /// cap. Long rows are split into paper pages before they get here;
    /// this remains a floor so a single cell cannot become a watchdog.
    func measureRow(width: CGFloat) -> GrokMeasuredHeight {
        let raw = CGFloat(max(36, layoutRow(width: width, placeViews: false)))
        let bounded = CGFloat(ChatCrashProofPolicy.boundedHeight(Double(raw)))
        return GrokMeasuredHeight(height: bounded, truncated: raw > bounded + 0.5)
    }

    func preferredHeight(width: CGFloat) -> CGFloat {
        measureRow(width: width).height
    }

    /// Pure size queries on the visible UIKit views, shared by off-hierarchy
    /// measurement and on-screen layout. Never Auto Layout-fit this cell:
    /// that re-enters UITextView content-size constraints (build 61 crash).
    private func layoutRow(width: CGFloat, placeViews: Bool) -> CGFloat {
        let pad = ChatPaperTypography.spacing(currentRow.map { if case .tool = $0 { return 4 }; return 8 } ?? 8)
        let leading: CGFloat = 11
        let textWidth = max(1, width - leading)
        var y = pad

        func size(_ view: UIView, width: CGFloat) -> CGSize {
            guard !view.isHidden else { return .zero }
            if let label = view as? UILabel, (label.text ?? "").isEmpty { return .zero }
            let fit = view.sizeThatFits(CGSize(width: max(1, width), height: .greatestFiniteMagnitude))
            return CGSize(width: min(max(1, width), ceil(fit.width)), height: ceil(fit.height))
        }
        func place(_ view: UIView, x: CGFloat = leading, y: CGFloat, size: CGSize) {
            guard placeViews else { return }
            let frame = CGRect(x: x, y: y, width: size.width, height: size.height)
            if view.frame != frame { view.frame = frame }
        }
        if placeViews {
            for view in [prefixLabel, headerLabel, chevronLabel, bodyLabel,
                         markdownView, spinner, actionStack, editStack, mediaStrip] where view.isHidden {
                view.frame = .zero
            }
        }

        if case .tool(let block) = currentRow {
            let continuation = currentItem?.isContinuation == true
            let titleWidth = (GrokTUIFold.toolHeader(block.text) as NSString).size(
                withAttributes: [.font: headerLabel.font as Any]).width
            let prefixWidth = size(prefixLabel, width: textWidth).width
            previewTruncated = block.text.contains("\n") || titleWidth > textWidth - prefixWidth - 6
            chevronLabel.isHidden = continuation || !previewTruncated
        }
        let chevronSize = size(chevronLabel, width: textWidth)
        let spinnerSize = spinner.isAnimating ? CGSize(width: 14, height: 14) : .zero
        let right = width - (chevronSize.width > 0 ? chevronSize.width + 6 : 0)
        let prefixSize = size(prefixLabel, width: right - leading - spinnerSize.width)
        let prefixEnd = leading + prefixSize.width
        let spinnerEnd = prefixEnd + (spinnerSize.width > 0 ? spinnerSize.width + 6 : 0)
        let headerX = spinnerEnd + (spinnerEnd > leading ? 6 : 0)
        let headerSize = size(headerLabel, width: right - headerX)
        let headerHeight = max(prefixSize.height, headerSize.height, spinnerSize.height, chevronSize.height)
        place(prefixLabel, y: y + (headerHeight - prefixSize.height) / 2, size: prefixSize)
        place(headerLabel, x: headerX, y: y, size: headerSize)
        place(spinner, x: prefixEnd + 6, y: y + (headerHeight - spinnerSize.height) / 2, size: spinnerSize)
        place(chevronLabel, x: width - chevronSize.width,
              y: y + (headerHeight - chevronSize.height) / 2, size: chevronSize)
        y += headerHeight

        let bodySize = size(bodyLabel, width: textWidth)
        let markdownSize = size(markdownView, width: textWidth)
        let editSizes = editStack.isHidden ? [] : editStack.arrangedSubviews.map { size($0, width: textWidth) }
        if headerHeight > 0, bodySize.height > 0 || markdownSize.height > 0 || !editSizes.isEmpty {
            y += 4
        }
        if bodySize.height > 0 {
            place(bodyLabel, y: y, size: CGSize(width: textWidth, height: bodySize.height))
            y += bodySize.height
        }
        if markdownSize.height > 0 {
            place(markdownView, y: y, size: CGSize(width: textWidth, height: markdownSize.height))
            y += markdownSize.height
        }
        if !mediaStrip.isHidden {
            let stripHeight = GrokMediaStripView.height(
                itemCount: mediaStrip.itemCount, width: textWidth)
            if y > pad { y += 6 }
            place(mediaStrip, y: y, size: CGSize(width: textWidth, height: stripHeight))
            y += stripHeight
        }
        if !editSizes.isEmpty {
            let editHeight = editSizes.reduce(0) { $0 + $1.height }
                + editStack.spacing * CGFloat(editSizes.count - 1)
            place(editStack, y: y, size: CGSize(width: textWidth, height: editHeight))
            y += editHeight
        }
        if !actionStack.isHidden {
            let retrySize = size(retryButton, width: textWidth)
            let discardSize = size(discardButton, width: textWidth)
            let actionHeight = max(retrySize.height, discardSize.height)
            y += 6
            place(actionStack, y: y, size: CGSize(
                width: min(textWidth, retrySize.width + actionStack.spacing + discardSize.width),
                height: actionHeight))
            y += actionHeight
        }
        return y + pad
    }

    private func resetForReuse() {
        linkGeneration &+= 1
        onLink = nil
        TranscriptCopyInteraction.clear(on: contentView)
        accent.isHidden = false
        prefixLabel.isHidden = false
        headerLabel.isHidden = false
        chevronLabel.isHidden = true
        bodyLabel.isHidden = false
        markdownView.isHidden = true
        actionStack.isHidden = true
        editStack.isHidden = true
        editStack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        mediaStrip.isHidden = true
        mediaStrip.prepareForReuse()
        spinner.stopAnimating()
        contentView.backgroundColor = .clear
        bodyLabel.textAlignment = .natural
        bodyLabel.numberOfLines = 0
        headerLabel.numberOfLines = 1
        currentItem = nil
        currentRow = nil
        previewTruncated = false
        chevronLabel.text = GrokTUIChrome.expandableIndicator
        headerLabel.lineBreakMode = .byWordWrapping
        prefixLabel.text = nil
        headerLabel.text = nil
        bodyLabel.text = nil
        messageReceipt.update(nil)
        markdownView.attributedText = nil
        chevronLabel.font = ChatPaperTypography.system(12, weight: .semibold)
        retryButton.titleLabel?.font = ChatPaperTypography.system(12, weight: .semibold)
        discardButton.titleLabel?.font = ChatPaperTypography.system(12, weight: .semibold)
        setNeedsLayout()
    }

    private let messageReceipt = OutgoingMessageReceiptView()

    private func paintUser(_ block: GrokTUIBlock) {
        contentView.backgroundColor = GrokTUITheme.uiHighlight
        accent.backgroundColor = GrokTUITheme.uiAccentUser
        let continuation = currentItem?.isContinuation == true
        prefixLabel.isHidden = continuation
        prefixLabel.text = GrokTUIChrome.promptPrefix
        prefixLabel.font = ChatPaperTypography.mono(14, weight: .semibold)
        prefixLabel.textColor = GrokTUITheme.uiAccentUser
        headerLabel.isHidden = true
        chevronLabel.isHidden = true
        bodyLabel.font = ChatPaperTypography.system(15)
        bodyLabel.textColor = GrokTUITheme.uiText
        bodyLabel.text = GrokTUIImageThumbs.visibleCaption(
            currentItem?.paintedText ?? block.text, media: block.media)
        let delivery = GrokSendDeliveryPolicy.paint(block.delivery)
        let receipt = OutgoingMessageReceipt(sentAt: block.sentAt, confirmed: block.delivery == nil || delivery == .delivered)
        messageReceipt.update(currentItem?.isLastPage == false ? nil : receipt, in: bodyLabel)
        if !continuation, GrokSendDeliveryPolicy.showsSendingSpinner(delivery) {
            spinner.startAnimating()
        } else if !continuation, GrokSendDeliveryPolicy.showsQueuedCaption(delivery) {
            headerLabel.isHidden = false
            headerLabel.text = L10n.Grok.queued
            headerLabel.font = ChatPaperTypography.system(11, weight: .medium)
            headerLabel.textColor = GrokTUITheme.uiGrayDim
        } else if !continuation, GrokSendDeliveryPolicy.showsWaitingCaption(delivery) {
            // The phone is offline; it goes out by itself once online.
            headerLabel.isHidden = false
            headerLabel.text = L10n.Grok.waitingForConnection
            headerLabel.font = ChatPaperTypography.system(11, weight: .medium)
            headerLabel.textColor = GrokTUITheme.uiGrayDim
        } else if !continuation, delivery == .failed, let reason = Self.reasonCopy(block.deliveryReason) {
            // 未送达 says why, in the same header slot as 已排队.
            headerLabel.isHidden = false
            headerLabel.text = reason
            headerLabel.font = ChatPaperTypography.system(11, weight: .medium)
            headerLabel.textColor = .systemRed
        }
        actionStack.isHidden = !GrokSendDeliveryPolicy.canDiscard(
            delivery: delivery, handOffUnknown: block.handOffUnknown)
            || currentItem?.isLastPage == false
        // A retry that would fail the same way is not offered: too large,
        // unsupported or missing attachments keep only 删除; a signed-out
        // upload offers 登录 instead of 重试.
        let signIn = GrokSendDeliveryPolicy.needsSignIn(reasonCode: block.deliveryReason)
        retryButton.setTitle(signIn ? L10n.Grok.signIn : L10n.Codex.deliveryRetry, for: .normal)
        retryButton.isHidden = !signIn && !GrokSendDeliveryPolicy.canRetry(reasonCode: block.deliveryReason)
        // Open-source: a waiting row goes out by itself; it can only be removed.
        if delivery == .waiting { retryButton.isHidden = true }
        paintMedia(block)
    }

    private static func reasonCopy(_ code: String?) -> String? {
        switch code {
        case "too_large": return L10n.Grok.attachmentTooLarge
        case "unsupported": return L10n.Grok.attachmentUnsupported
        case "auth": return L10n.Grok.attachmentSignIn
        case "attachment_missing": return L10n.Grok.attachmentMissing
        case "upload_failed": return L10n.Grok.attachmentUploadFailed
        case GrokSendReason.computerOffline: return L10n.Grok.computerOffline
        case GrokSendReason.imageUnavailable: return L10n.Grok.imageUnavailable
        case GrokSendReason.mediaKeyUnavailable: return L10n.Grok.mediaKeyUnavailable
        case GrokSendReason.tooManyImages:
            return L10n.Grok.attachmentLimit(GrokSendDeliveryPolicy.maxAttachments)
        case GrokSendReason.notConnected: return L10n.Grok.notConnected
        case GrokSendReason.unconfirmed: return L10n.Grok.unconfirmed
        default:
            // Open-source: the session explains a refusal in words.
            guard let code, !code.isEmpty, code.range(of: #"^[a-z_]+$"#, options: .regularExpression) == nil else { return nil }
            return code
        }
    }

    /// Images sit after the row's text, on its last paper page.
    private func paintMedia(_ block: GrokTUIBlock) {
        let media = GrokTUIImageThumbs.resolved(block.media, markdown: block.text)
        guard !media.isEmpty, currentItem?.isLastPage != false else { return }
        mediaStrip.isHidden = false
        mediaStrip.configure(media, loads: mediaLoads)
    }

    private func paintThinking(_ block: GrokTUIBlock, expanded: Bool) {
        let preview = GrokTUIMarkdown.thinkingPreview(block.text)
        previewTruncated = preview.truncated
        let continuation = currentItem?.isContinuation == true
        accent.backgroundColor = GrokTUITheme.uiAccentThinking
        prefixLabel.isHidden = continuation
        prefixLabel.text = GrokTUIChrome.thinkingHeader
        prefixLabel.font = ChatPaperTypography.system(12, weight: .medium)
        prefixLabel.textColor = GrokTUITheme.uiMuted
        headerLabel.isHidden = true
        chevronLabel.isHidden = continuation || !preview.truncated
        bodyLabel.font = ChatPaperTypography.italic(13)
        bodyLabel.textColor = GrokTUITheme.uiMuted
        bodyLabel.text = expanded || continuation
            ? (currentItem?.paintedText ?? block.text)
            : preview.shown
        bodyLabel.numberOfLines = (expanded || continuation) ? 0 : GrokTUIChrome.thinkingTruncatedLines
    }

    private func paintTool(_ text: String, expanded: Bool) {
        previewTruncated = text.contains("\n")
        let continuation = currentItem?.isContinuation == true
        let painted = currentItem?.paintedText ?? text
        let parts = painted.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        accent.isHidden = true
        prefixLabel.isHidden = continuation
        prefixLabel.text = GrokTUIChrome.toolBullet
        prefixLabel.font = ChatPaperTypography.system(11)
        prefixLabel.textColor = GrokTUITheme.uiAccentTool.withAlphaComponent(expanded ? 1 : 0.55)
        headerLabel.isHidden = continuation
        headerLabel.font = ChatPaperTypography.mono(12)
        headerLabel.textColor = GrokTUITheme.uiMuted
        headerLabel.text = expanded ? String(parts.first ?? "") : GrokTUIFold.toolHeader(text)
        headerLabel.numberOfLines = expanded ? 0 : 1
        headerLabel.lineBreakMode = expanded ? .byWordWrapping : .byTruncatingTail
        chevronLabel.isHidden = continuation || !previewTruncated
        chevronLabel.text = expanded ? "⌄" : GrokTUIChrome.expandableIndicator
        bodyLabel.isHidden = !expanded || (!continuation && parts.count < 2)
        bodyLabel.font = ChatPaperTypography.mono(12)
        bodyLabel.textColor = GrokTUITheme.uiMuted
        bodyLabel.text = continuation ? painted : (parts.count > 1 ? String(parts[1]) : nil)
        bodyLabel.numberOfLines = 0
    }

    private func paintExecute(_ block: GrokTUIBlock, expanded: Bool) {
        let preview = GrokTUIFold.executePreview(block.text)
        previewTruncated = preview.truncated
        let continuation = currentItem?.isContinuation == true
        accent.backgroundColor = GrokTUITheme.uiAccentTool
        prefixLabel.isHidden = continuation
        prefixLabel.text = "Run"
        prefixLabel.font = ChatPaperTypography.system(12, weight: .medium)
        prefixLabel.textColor = GrokTUITheme.uiMuted
        headerLabel.isHidden = true
        chevronLabel.isHidden = continuation || !preview.truncated
        bodyLabel.font = ChatPaperTypography.mono(12)
        bodyLabel.textColor = GrokTUITheme.uiMuted
        bodyLabel.text = expanded || continuation
            ? (currentItem?.paintedText ?? block.text)
            : preview.shown
    }

    private func paintEdit(_ block: GrokTUIBlock) {
        let parsed = GrokTUIEditPolicy.parse(currentItem?.paintedText ?? block.text)
        accent.isHidden = true
        let continuation = currentItem?.isContinuation == true
        prefixLabel.isHidden = continuation
        prefixLabel.text = GrokTUIChrome.toolBullet
        prefixLabel.font = ChatPaperTypography.system(11)
        prefixLabel.textColor = GrokTUITheme.uiAccentTool
        headerLabel.isHidden = continuation
        headerLabel.text = parsed.header
        headerLabel.font = ChatPaperTypography.mono(12)
        headerLabel.textColor = GrokTUITheme.uiText
        headerLabel.numberOfLines = 0
        chevronLabel.isHidden = true
        bodyLabel.isHidden = true
        editStack.isHidden = parsed.lines.isEmpty
        for line in parsed.lines {
            let label = UILabel()
            label.numberOfLines = 0
            label.font = ChatPaperTypography.mono(11)
            label.text = line.kind == .gap ? GrokTUIChrome.hunkSeparator : line.text
            switch line.kind {
            case .del:
                label.textColor = GrokTUITheme.uiDiffDeleteFg
                label.backgroundColor = GrokTUITheme.uiDiffDeleteBg
            case .ins:
                label.textColor = GrokTUITheme.uiDiffInsertFg
                label.backgroundColor = GrokTUITheme.uiDiffInsertBg
            case .eq:
                label.textColor = GrokTUITheme.uiMuted
            case .gap:
                label.textColor = GrokTUITheme.uiGrayDim
            }
            editStack.addArrangedSubview(label)
        }
    }

    private func paintAssistant(_ block: GrokTUIBlock, streaming: Bool) {
        accent.backgroundColor = GrokTUITheme.uiAccentAssistant
        prefixLabel.isHidden = true
        headerLabel.isHidden = true
        chevronLabel.isHidden = true
        bodyLabel.isHidden = true
        markdownView.isHidden = false
        let caption = GrokTUIImageThumbs.visibleCaption(
            currentItem?.paintedText ?? block.text, media: block.media)
        let textWidth = max(1, bounds.width - 3 - 8)
        markdownView.attributedText = GrokMarkdown.render(
            caption,
            isStreaming: streaming,
            columns: GrokMarkdown.tableColumns(for: textWidth))
        paintMedia(block)
    }

    private func paintUnavailable(_ block: GrokTUIBlock) {
        accent.backgroundColor = GrokTUITheme.uiGrayDim
        prefixLabel.isHidden = true
        headerLabel.isHidden = true
        chevronLabel.isHidden = true
        bodyLabel.font = ChatPaperTypography.system(13)
        bodyLabel.textColor = GrokTUITheme.uiMuted
        let text = currentItem?.paintedText ?? block.text
        bodyLabel.text = text.isEmpty
            ? GrokHistoryUserCopy.recordUnavailable(isZh: L10n.isZh)
            : text
    }

    @objc private func toggleTapped() {
        if let onToggle { onToggle(); return }
        guard let row = currentRow else { return }
        // Thinking/execute previews toggle in place (official TUI `›`).
        // Long expanded rows continue as extra paper pages — not a reader.
        if previewTruncated {
            onToggleExpand?(row.id)
        }
    }

    @objc private func retryTapped() { onRetry?() }
    @objc private func discardTapped() { onDiscard?() }
}

/// Fixed-size image slots on a Grok paper row. Placeholder,
/// loading, failure and the image share one 120x80 box, so a state change
/// never changes the row height; decode and downsampling run off the main
/// thread. Failure copy and 重试图片 live inside the box. Slots wrap into
/// rows of the same fixed size, so every image of the row is on screen
/// (no slot past the edge, no "first 4").
final class GrokMediaStripView: UIView {
    static let slotSize = CGSize(width: 120, height: 80)
    static let spacing: CGFloat = 8

    var onRetry: ((String) -> Void)?
    var onOpen: ((GrokTranscriptMedia) -> Void)?

    private var slots: [GrokMediaSlotView] = []
    private var items: [GrokTranscriptMedia] = []
    private(set) var itemCount = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    /// Slots per row for a strip `width` wide (at least one).
    static func columns(width: CGFloat) -> Int {
        let slot = ChatPaperTypography.spacing(slotSize.width)
        guard width.isFinite, width > slot else { return 1 }
        return max(1, Int((width + spacing) / (slot + spacing)))
    }

    /// Pure geometry: fixed slots wrapped into rows. The height depends only
    /// on the image count and the width, never on load state.
    static func height(itemCount: Int, width: CGFloat) -> CGFloat {
        guard itemCount > 0 else { return 0 }
        let rows = (itemCount + columns(width: width) - 1) / columns(width: width)
        let slot = ChatPaperTypography.spacing(slotSize.height)
        return CGFloat(rows) * slot + CGFloat(rows - 1) * spacing
    }

    func configure(_ media: [GrokTranscriptMedia], loads: Bool) {
        items = media
        itemCount = media.count
        while slots.count < items.count {
            let slot = GrokMediaSlotView()
            slots.append(slot)
            addSubview(slot)
        }
        for (index, slot) in slots.enumerated() {
            guard index < items.count else {
                slot.isHidden = true
                slot.prepareForReuse()
                continue
            }
            let item = items[index]
            slot.isHidden = false
            slot.onRetry = { [weak self] in
                if let ref = item.ref, !ref.isEmpty { self?.onRetry?(ref) }
            }
            slot.onOpen = { [weak self] in self?.onOpen?(item) }
            slot.configure(item, loads: loads)
        }
        setNeedsLayout()
    }

    func prepareForReuse() {
        onRetry = nil
        onOpen = nil
        itemCount = 0
        for slot in slots { slot.prepareForReuse() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let size = CGSize(
            width: ChatPaperTypography.spacing(Self.slotSize.width),
            height: ChatPaperTypography.spacing(Self.slotSize.height))
        let columns = Self.columns(width: bounds.width)
        var index = 0
        for slot in slots where !slot.isHidden {
            let column = index % columns
            let row = index / columns
            slot.frame = CGRect(
                origin: CGPoint(
                    x: CGFloat(column) * (size.width + Self.spacing),
                    y: CGFloat(row) * (size.height + Self.spacing)),
                size: size)
            index += 1
        }
    }
}

/// Bounds the thumbnail download + decode chains running at once across all
/// Grok rows: scrolling a long image session never starts dozens
/// of parallel downloads. Waiters resume in order; a cancelled waiter gives
/// its turn back.
actor GrokMediaLoadGate {
    static let shared = GrokMediaLoadGate(limit: 3)

    private let limit: Int
    private var running = 0
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []

    init(limit: Int) { self.limit = max(1, limit) }

    /// Runs `work` once a lane is free; nil when cancelled while waiting.
    func run<T: Sendable>(_ work: @Sendable () async -> T?) async -> T? {
        guard await acquire() else { return nil }
        defer { release() }
        return await work()
    }

    private func acquire() async -> Bool {
        if running < limit {
            running += 1
            return true
        }
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if Task.isCancelled {
                    continuation.resume(returning: false)
                } else {
                    waiters.append((id, continuation))
                }
            }
        } onCancel: {
            Task { await self.cancelWaiter(id) }
        }
    }

    private func cancelWaiter(_ id: UUID) {
        guard let index = waiters.firstIndex(where: { $0.id == id }) else { return }
        waiters.remove(at: index).continuation.resume(returning: false)
    }

    private func release() {
        if waiters.isEmpty {
            running -= 1
        } else {
            // The lane passes straight to the next waiter.
            waiters.removeFirst().continuation.resume(returning: true)
        }
    }

    /// Lanes in use (tests / diagnostics).
    var inUse: Int { running }
}

private final class GrokMediaSlotView: UIView {
    /// Decoded thumbnails survive cell reuse so a reconfigure (state or URL
    /// change for the same image) never flashes back to a placeholder.
    private static let thumbs = NSCache<NSString, UIImage>()
    /// Expired signed links refresh once automatically; a second
    /// miss shows 重试图片.
    private static var autoRefreshed = Set<String>()
    private static var downloadFailed = Set<String>()

    var onRetry: (() -> Void)?
    var onOpen: (() -> Void)?

    private let imageView = UIImageView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let glyph = UIImageView(image: UIImage(lucide: "photo"))
    private let caption = UILabel()
    private let retryButton = UIButton(type: .system)
    private var item: GrokTranscriptMedia?
    private var key = ""
    private var loadTask: Task<Void, Never>?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = GrokTUITheme.uiHighlight
        layer.cornerRadius = 8
        clipsToBounds = true
        imageView.contentMode = .scaleAspectFill
        imageView.clipsToBounds = true
        spinner.hidesWhenStopped = true
        glyph.tintColor = GrokTUITheme.uiGrayDim
        glyph.contentMode = .center
        caption.font = ChatPaperTypography.system(11)
        caption.textColor = GrokTUITheme.uiMuted
        caption.numberOfLines = 2
        caption.textAlignment = .center
        retryButton.setTitle(GrokHistoryUserCopy.retryImage(isZh: L10n.isZh), for: .normal)
        retryButton.titleLabel?.font = ChatPaperTypography.system(11, weight: .semibold)
        retryButton.setTitleColor(GrokTUITheme.uiAccentUser, for: .normal)
        retryButton.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)
        for view in [imageView, glyph, spinner, caption, retryButton] as [UIView] { addSubview(view) }
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(openTapped)))
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    static func cacheKey(_ item: GrokTranscriptMedia) -> String {
        item.mediaId ?? item.ref ?? item.thumbUrl ?? item.thumbnailUrl ?? item.url ?? ""
    }

    func prepareForReuse() {
        loadTask?.cancel()
        loadTask = nil
        item = nil
        key = ""
        imageView.image = nil
        onRetry = nil
        onOpen = nil
    }

    func configure(_ item: GrokTranscriptMedia, loads: Bool) {
        let nextKey = Self.cacheKey(item)
        if item.state == "pending" || item.state == "loading" {
            // A new fetch is underway; its result decides, not the old miss.
            Self.downloadFailed.remove(nextKey)
        }
        if nextKey != key {
            loadTask?.cancel()
            loadTask = nil
            imageView.image = nil
        }
        self.item = item
        key = nextKey
        if let cached = Self.thumbs.object(forKey: nextKey as NSString) {
            imageView.image = cached
        }
        paint()
        guard loads, Self.isImage(item), imageView.image == nil, loadTask == nil,
              !Self.downloadFailed.contains(nextKey),
              GrokCachePolicy.isDisplayable(item)
        else { return }
        let pixels = max(Self.slotPixels.width, Self.slotPixels.height)
        loadTask = Task { [weak self] in
            let image = await GrokMediaLoadGate.shared.run {
                await Self.loadThumb(item, maxPixels: pixels)
            }
            guard let self, !Task.isCancelled, self.key == nextKey else { return }
            self.loadTask = nil
            if let image {
                Self.thumbs.setObject(image, forKey: nextKey as NSString)
                self.imageView.image = image
            } else {
                Self.downloadFailed.insert(nextKey)
                if let ref = item.ref, !ref.isEmpty, !Self.autoRefreshed.contains(nextKey) {
                    Self.autoRefreshed.insert(nextKey)
                    self.onRetry?()
                }
            }
            self.paint()
        }
    }

    private static var slotPixels: CGSize {
        let scale = UIScreen.main.scale
        return CGSize(
            width: ChatPaperTypography.spacing(GrokMediaStripView.slotSize.width) * scale,
            height: ChatPaperTypography.spacing(GrokMediaStripView.slotSize.height) * scale)
    }

    static func isImage(_ item: GrokTranscriptMedia) -> Bool {
        (item.mimeType ?? "image/").hasPrefix("image/")
    }

    private func paint() {
        guard let item else { return }
        guard Self.isImage(item) else {
            // A file attachment is its name in the same box.
            imageView.isHidden = true
            spinner.stopAnimating()
            glyph.image = UIImage(lucide: "doc")
            glyph.isHidden = false
            caption.isHidden = false
            caption.text = item.filename ?? (L10n.isZh ? "[附件]" : "[Attachment]")
            retryButton.isHidden = true
            setNeedsLayout()
            return
        }
        glyph.image = UIImage(lucide: "photo")
        let failed = Self.downloadFailed.contains(key)
        let display = GrokHistoryRecoveryPolicy.clientMediaState(
            serverState: item.state ?? (GrokCachePolicy.isDisplayable(item) ? "ready" : "pending"),
            imageLoaded: imageView.image != nil,
            downloadFailed: failed && imageView.image == nil)
        imageView.isHidden = display != .ready
        let waiting = display == .loading || display == .pending
        if waiting { spinner.startAnimating() } else { spinner.stopAnimating() }
        let unavailable = display == .unavailable
        glyph.isHidden = !unavailable
        caption.isHidden = !unavailable
        caption.text = unavailable
            ? GrokHistoryUserCopy.attachmentCopy(
                reason: failed ? "decode_failed" : item.reason, isZh: L10n.isZh)
            : nil
        // A failed image always offers 重试图片: a 5xx, a dropped
        // connection or an expired link can all succeed on the next ask.
        retryButton.isHidden = !unavailable
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        imageView.frame = bounds
        spinner.center = CGPoint(x: bounds.midX, y: bounds.midY)
        let showsActions = !caption.isHidden
        glyph.frame = CGRect(x: 0, y: 6, width: bounds.width, height: showsActions ? 18 : bounds.height - 12)
        let captionTop: CGFloat = 24
        let buttonHeight: CGFloat = retryButton.isHidden ? 0 : 22
        caption.frame = CGRect(
            x: 6, y: captionTop, width: bounds.width - 12,
            height: max(0, bounds.height - captionTop - buttonHeight - 4))
        retryButton.frame = CGRect(
            x: 0, y: bounds.height - buttonHeight - 2, width: bounds.width, height: buttonHeight)
    }

    @objc private func retryTapped() {
        guard let item else { return }
        Self.downloadFailed.remove(key)
        Self.autoRefreshed.remove(key)
        // A Mac image asks the Mac again for this one ref (fresh link); a
        // direct link (phone upload, markdown) only needs a new download.
        if let ref = item.ref, !ref.isEmpty { onRetry?() }
        configure(item, loads: true)
    }

    @objc private func openTapped() {
        guard imageView.image != nil else {
            // A tap on a failed image retries it; a loading one keeps loading.
            if !caption.isHidden { retryTapped() }
            return
        }
        onOpen?()
    }

    /// Download from the person's server, then decode a downsampled
    /// thumbnail with ImageIO off the main thread.
    private static func loadThumb(
        _ item: GrokTranscriptMedia,
        maxPixels: CGFloat
    ) async -> UIImage? {
        let source = item.thumbUrl ?? item.thumbnailUrl ?? item.url ?? ""
        // Only the person's server: a local path or file URL is never read.
        let lower = source.lowercased()
        guard lower.hasPrefix("https://") || lower.hasPrefix("http://") else { return nil }
        let key = item.thumbMediaId ?? item.thumbnailMediaId ?? item.mediaId ?? item.ref ?? source
        let path = await CCMediaLoader.shared.localPathOrDownload(
            mediaId: item.encrypted == true ? "grok-\(key)-e2e-v1" : "grok-\(key)",
            url: source, media: item.transcriptMedia)
        guard let path, !Task.isCancelled else { return nil }
        return await Task.detached(priority: .userInitiated) {
            let url = URL(fileURLWithPath: path) as CFURL
            guard let source = CGImageSourceCreateWithURL(url, nil) else { return nil }
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixels,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
            else { return nil }
            return UIImage(cgImage: image)
        }.value
    }
}
