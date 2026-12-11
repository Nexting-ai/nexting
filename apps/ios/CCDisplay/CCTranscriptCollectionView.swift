import UIKit
import os

/// A content-only update lays out the collection without laying out its owner.
/// Run after UIKit settles row sizes/visibility, not during sizeForItemAt.
private final class CCInsetReconciledCollectionView: ReadingPositionCollectionView {
    var onContentLayout: (() -> Void)?

    override func layoutSubviews() {
        super.layoutSubviews()
        onContentLayout?()
    }
}

/// Flipped, self-sizing UICollectionView rendering CC transcript blocks.
/// Mirrors `ChatCollectionView` (flipped flow layout + height cache + safe diff).
/// Newest block is at index 0 of the data source (visually at the bottom).
final class CCTranscriptCollectionView: UIView {

    private enum PaperSpacing {
        static let line: CGFloat = 9
        static let inset = UIEdgeInsets(
            top: NextingTheme.spacingMD,
            left: NextingTheme.spacingMD,
            bottom: NextingTheme.spacingMD,
            right: NextingTheme.spacingMD
        )
    }

    // MARK: - Collection view

    private var collectionView: UICollectionView!

    // MARK: - Data model (display order: oldest → newest)

    private var ids: [String] = []
    /// `makeReversedIds()` for the rendered fields; reassigned only in `reload`.
    private var reversedCache: [String] = []
    /// The rendered rows were proven duplicate-free (batch diff precondition).
    private var renderedRowsUnique = true
    private var blocksById: [String: CCBlock] = [:]
    private var working = false
    private var prompt: CCPrompt?
    private var renderedHistoryStatus: AgentTranscriptStatus?
    private var expanded: Set<String> = []

    /// Active answerable `ask_user` request — rendered as a synthetic newest cell
    /// (above the working/prompt rows). Set by the controller before `reload`.
    /// `reload` snapshots it into `renderedAsk` so old/new diffs stay correct (the
    /// `historyStatus` pattern).
    var activeAsk: CCAskRequest?
    private var renderedAsk: CCAskRequest?
    private var renderedAskQuestions: [CCAskQuestion] = []
    private var renderedHiddenAskBlockId: String?

    /// Synthetic id for the working (spinner) item — placed as the NEWEST item.
    private static let workingId = "working"
    private static let promptId = "prompt"
    private static let askId = "ask-user"
    private static let historyStatusId = "history-status"

    /// Live token count of the in-flight turn (set by the controller before/with
    /// `reload`) — the "↓ 585 tokens" segment of the terminal-parity spinner line.
    var workingTokens: Int? {
        didSet {
            guard working, oldValue != workingTokens else { return }
            reconfigureWorkingCell()
        }
    }

    /// When the current working phase began — drives the "(12s)" elapsed suffix.
    var workingStartedAt: Date? {
        didSet {
            guard working, oldValue != workingStartedAt else { return }
            reconfigureWorkingCell()
        }
    }

    /// Current activity description (e.g. the in-flight tool name) — the
    /// freshness segment of the working line: "✻ Verb… · Read".
    var officialTuiVerb: String? {
        didSet {
            guard working, oldValue != officialTuiVerb else { return }
            reconfigureWorkingCell()
        }
    }
    var officialTuiTip: String? {
        didSet {
            guard working, oldValue != officialTuiTip else { return }
            reconfigureWorkingCell()
        }
    }
    var workingActivity: String? {
        didSet {
            guard working, oldValue != workingActivity else { return }
            reconfigureWorkingCell()
        }
    }

    /// The engine's spinner vocabulary (`CCSessionModel.spinnerVerbs` hook) —
    /// the controller injects it once at setup; defaults to Claude's list.
    var spinnerVerbs: [String] = CCSpinnerVerbs.claude
    var historyStatus: AgentTranscriptStatus?

    /// Reconfigure the visible working cell (newest item = reversed index 0).
    private func reconfigureWorkingCell() {
        let ip = IndexPath(item: 0, section: 0)
        if let cell = collectionView.cellForItem(at: ip) as? CCWorkingCell {
            cell.configure(verbs: spinnerVerbs, tokens: workingTokens, startedAt: workingStartedAt, activity: workingActivity, officialVerb: officialTuiVerb, officialTip: officialTuiTip)
        }
    }

    // MARK: - Height cache (CCHeightCaching)

    private var heightCache: [String: CGFloat] = [:]
    private var cachedWidth: CGFloat = 0
    private var lastPaper: AgentTranscriptPaintPolicy.PaperFingerprint?
    private var visibleMeasurementIds = Set<String>()

    /// Offscreen cells used only to measure height in `sizeForItemAt` (one reusable
    /// instance per reuse-id). Self-sizing is disabled, so heights are computed
    /// explicitly here instead of via `_UIFlowLayoutInfo` self-sizing writeback.
    private var sizingCells: [String: CCBaseCell] = [:]
    /// Chrome around the text of an assistant text row, per width, stats line
    /// and text size: the template's fitted height minus its text's height.
    fileprivate var textRowChrome: [String: CGFloat] = [:]
    /// Height per one-line row key (`oneLineKey`).
    fileprivate var oneLineHeights: [String: CGFloat] = [:]

    /// Last applied bottom inset — skip redundant updates during keyboard frames.
    private var lastBottomInset: CGFloat = -1
    /// The compose-bar clearance passed to `setBottomInset` (without the
    /// short-content top-align padding `applyInsets` may add on top of it).
    private var composeInset: CGFloat = 0

    // MARK: - Callbacks

    /// Emitted on every scroll. `atBottom` ≈ pinned-to-newest (flipped offset ~= -contentInset.top).
    /// Second arg = the user block owning the viewport CENTER (see `centeredUserId`).
    var onScroll: ((_ atBottom: Bool, _ centeredUserId: String?) -> Void)?
    var onUserDrag: (() -> Void)?

    /// Tap on a failed user bubble's retry row — payload is the block id.
    var onRetry: ((String) -> Void)?
    var onDiscardFailedUser: ((String) -> Void)?
    var onPromptOption: ((CCPrompt, CCPromptOption) -> Void)?

    /// Answerable `ask_user`: submit selections (`requestId`, answers map) / dismiss.
    var onAskSubmit: ((_ requestId: String, _ answers: [String: Any]) -> Void)?
    var onAskDismiss: ((_ requestId: String) -> Void)?

    /// Tap on an image cell — payload is the block's media so the controller can
    /// open a full-screen, zoomable viewer over the locally-cached full-res image.
    var onImageRetry: ((String) -> Void)?
    var onImageTap: ((CCTranscriptMedia) -> Void)?
    /// Open a closed tool-read image row (block id): fetches that row only.
    var onToolImageOpen: ((String) -> Void)?

    var onSubagentToggle: ((String, Bool) -> Void)?
    var onSubagentAction: ((String, CCSubagentInlineAction) -> Void)?
    private var subagentDetails: [String: CCSubagentInlineContent] = [:]

    func subagentBlock(forId id: String) -> CCBlock? { blocksById[id] }
    func isExpanded(_ id: String) -> Bool { expanded.contains(id) }
    var expandedRowKeys: Set<String> { expanded }

    func setSubagentDetail(_ detail: CCSubagentInlineContent, forId id: String) {
        guard subagentDetails[id] != detail else { return }
        subagentDetails[id] = detail
        guard expanded.contains(id) else { return }
        reloadInlineRow(id)
    }

    func clearSubagentDetails() {
        let readingIds = reversedCache
        let anchor = TranscriptViewportAnchor.capture(in: collectionView, ids: readingIds, flipped: true,
            excluding: AgentTranscriptScrollPosition.transcriptChromeIds)
        defer { anchor?.restore(in: collectionView, ids: readingIds, flipped: true) }
        for id in subagentDetails.keys { heightCache.removeValue(forKey: id) }
        subagentDetails.removeAll()
        lastPaper = nil
        for id in ids where blocksById[id]?.subagent != nil {
            blocksById[id]?.subagent = nil
            heightCache.removeValue(forKey: id)
        }
        collectionView.reloadData()
        collectionView.layoutIfNeeded()
    }

    private func reloadInlineRow(_ id: String) {
        let readingIds = reversedCache
        let anchor = TranscriptViewportAnchor.capture(in: collectionView, ids: readingIds, flipped: true,
            excluding: AgentTranscriptScrollPosition.transcriptChromeIds)
        defer { anchor?.restore(in: collectionView, ids: readingIds, flipped: true) }
        heightCache.removeValue(forKey: id)
        guard let index = readingIds.firstIndex(of: id) else { return }
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                collectionView.reloadItems(at: [IndexPath(item: index, section: 0)])
                collectionView.layoutIfNeeded()
            }
        }
        if raised != nil { collectionView.reloadData() }
    }

    /// Select Text from a cell's text view — payload is the view's full string
    /// (uncapped; the cell cap only clips what is painted). The controller opens
    /// the shared full-text reader sheet with it.
    var onSelectText: ((String) -> Void)?

    /// Fired when the user scrolls near the OLDEST end of the flipped list (top of
    /// the flipped view = highest data-source index) and older committed history
    /// can still be paged in. The controller forwards this to `model.loadEarlier()`.
    var historyCursor = ""
    var fillInitialHistory = false
    /// Which controller inputs queued the current reload (paper-hitch.log only).
    var reloadTrigger = ""
    var onHistoryPreparationChange: (() -> Void)?
    var hasVisibleHistory: Bool { !ids.isEmpty }
    /// Visible computer-source rows; the user's own pending sends are not history.
    var hasVisibleSourceRows: Bool { ids.contains { !Self.isLocalSendId($0) } }
    var historyPreparationPresentation: ChatHistoryFillPolicy.Presentation { historyPager.presentation }
    func retryHistoryPreparation() { historyPager.retry() }
    private var renderedHistoryCursor = ""
    var onLoadHistoryPage: (() async -> TranscriptHistoryPager.Result)? {
        didSet { historyPager.load = onLoadHistoryPage }
    }
    private lazy var historyPager = TranscriptHistoryPager(
        scroll: collectionView, flipped: true,
        readableHeight: { [weak self] in
            guard let self else { return 0 }
            return self.collectionView.bounds.height - self.composeInset
        },
        paper: { [weak self] in
            guard let self else { return .init(cursor: "", oldestID: nil, hasOlder: false) }
            return .init(cursor: self.renderedHistoryCursor, oldestID: self.ids.first, hasOlder: self.hasOlder)
        },
        measure: { [weak self] boundary, target in
            guard let self else { return .nan }
            let rows = self.ids
            guard let end = rows.firstIndex(of: boundary),
                  let flow = self.collectionView.collectionViewLayout as? UICollectionViewFlowLayout else { return .nan }
            let width = self.contentWidth(for: flow)
            var height = 0.0
            for id in rows.prefix(end).reversed() {
                height += Double(self.measuredHeight(forId: id, width: width) + flow.minimumLineSpacing)
                if height >= target { break }
            }
            return height
        }, onStateChange: { [weak self] in self?.updateHistoryFillStatus() })

    private func updateHistoryFillStatus() {
        onHistoryPreparationChange?()
        guard let status = renderedHistoryStatus else { return }
        heightCache.removeValue(forKey: Self.historyStatusId)
        collectionView.collectionViewLayout.invalidateLayout()
        for cell in collectionView.visibleCells.compactMap({ $0 as? CCTranscriptStatusCell }) {
            cell.configure(status.duringHistoryFill(historyPager.presentation, engine: .cc))
        }
    }

    /// Empty paper: the status row is the first-read loading/failure entry, so
    /// its tap re-reads the newest source window instead of older history.
    var onRetryRead: (() -> Void)?

    private func retryEarlierHistory() {
        if !hasVisibleSourceRows, let onRetryRead { onRetryRead(); return }
        if onLoadHistoryPage != nil { historyPager.retry() } else { onNeedOlder?() }
    }

    var onNeedOlder: (() -> Void)?
    /// Mirror of `model.hasOlder` — gates `onNeedOlder` so the trigger is inert once
    /// the whole transcript is loaded. Set by the controller alongside `reload`.
    var hasOlder = false
    /// Owner of the reading position from the last report (`onScroll`):
    /// a question row, or the question before the window's first record
    /// when no question row of the window is at or above the midline.
    fileprivate(set) var readingOwner: CCReadingOwner = .noQuestion

    // MARK: - Init

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupCollectionView()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleTextScaleChange),
            name: ChatTextScalePolicy.didChangeNotification,
            object: nil
        )
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func handleTextScaleChange() {
        // Capture a character in the old layout, not an item index. A single
        // long reply may span dozens of screens at the largest text size.
        // MIRROR: CodexTranscriptCollectionView.handleTextScaleChange.
        let pinned = !collectionView.transcriptUserControlsScroll && AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y, bottomInset: collectionView.contentInset.top)
        let textAnchor = pinned ? nil : captureTextAnchor()
        let rowAnchor = pinned ? nil : TranscriptViewportAnchor.capture(
            in: collectionView, ids: reversedCache,
            flipped: true, excluding: AgentTranscriptScrollPosition.transcriptChromeIds,
            survivingIds: textAnchor.map { Set([$0.row]) })
        CCMarkdownNSRenderer.purgeCachedRenders()
        reflowPaper(pinned: pinned, textAnchor: textAnchor, rowAnchor: rowAnchor)
    }

    // MIRROR: CodexTranscriptCollectionView.reflowPaper — one synchronous
    // reflow serves both the scale-change notification and the layoutSubviews
    // width change, restoring the row first (coarse) and the character (fine).
    private var reflowing = false
    private var laidOutWidth: CGFloat = 0

    private func reflowPaper(pinned: Bool, textAnchor: TextAnchor?, rowAnchor: TranscriptViewportAnchor?) {
        guard !reflowing else { return }
        reflowing = true
        defer { reflowing = false }
        if ChatTextScalePolicy.Relayout.dropHeightCache {
            heightCache.removeAll(keepingCapacity: true)
            lastPaper = nil
        }
        sizingCells.removeAll()
        visibleMeasurementIds = Set(collectionView.visibleCells.compactMap { ($0 as? CCBaseCell)?.cacheId })
        ChatPaperTypography.applyFlowSpacing(
            collectionView.collectionViewLayout as? UICollectionViewFlowLayout,
            lineSpacing: PaperSpacing.line,
            sectionInset: PaperSpacing.inset
        )
        // One id array serves the whole reflow — never recompute it per call.
        let reversed = reversedCache
        UIView.performWithoutAnimation {
            reconfigureVisible(Set(reversed), reversed: reversed)
            let context = UICollectionViewFlowLayoutInvalidationContext()
            context.invalidateFlowLayoutDelegateMetrics = true
            collectionView.collectionViewLayout.invalidateLayout(with: context)
            collectionView.layoutIfNeeded()
            if pinned {
                scrollToBottom(animated: false)
            } else {
                rowAnchor?.restore(in: collectionView, ids: reversed, flipped: true)
                collectionView.layoutIfNeeded()
                if let textAnchor { restoreTextAnchor(textAnchor, reversed: reversed) }
            }
        }
    }

    // MIRROR: CodexTranscriptCollectionView TextAnchor capture/restore. The row
    // id comes from the cell's configured cacheId (never the indexPath), so a
    // stale-indexPath window cannot anchor onto the wrong block.
    private struct TextAnchor {
        let row: String
        let textView: Int
        let utf16Offset: Int
        let screenY: CGFloat
    }

    private func textViews(in view: UIView) -> [UITextView] {
        if let text = view as? UITextView, !text.isHidden { return [text] }
        return view.subviews.filter { !$0.isHidden }.flatMap { textViews(in: $0) }
    }

    private func captureTextAnchor() -> TextAnchor? {
        let readingY = min(bounds.height * 0.35, max(0, bounds.height - composeInset - 20))
        var candidates: [(distance: CGFloat, anchor: TextAnchor)] = []
        for cell in collectionView.visibleCells {
            guard let row = (cell as? CCBaseCell)?.cacheId else { continue }
            for (ordinal, text) in textViews(in: cell.contentView).enumerated() {
                let rect = convert(text.bounds, from: text)
                guard rect.maxY > 0, rect.minY < bounds.height - composeInset,
                      !(text.text ?? "").isEmpty else { continue }
                let y = min(max(readingY, rect.minY + 1), rect.maxY - 1)
                let point = text.convert(CGPoint(x: rect.minX + 8, y: y), from: self)
                guard let position = text.closestPosition(to: point) else { continue }
                let caret = convert(text.caretRect(for: position), from: text)
                candidates.append((abs(y - readingY), TextAnchor(row: row, textView: ordinal,
                    utf16Offset: text.offset(from: text.beginningOfDocument, to: position), screenY: window.map { self.convert(CGPoint(x: 0, y: caret.minY), to: $0).y } ?? caret.minY)))
            }
        }
        return candidates.min { $0.distance < $1.distance }?.anchor
    }

    private func restoreTextAnchor(_ anchor: TextAnchor, reversed: [String]) {
        guard let index = reversed.firstIndex(of: anchor.row),
              collectionView.numberOfSections > 0,
              index < collectionView.numberOfItems(inSection: 0),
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
        let layout = CCTranscriptFlowLayout()
        layout.prepareRows = { [weak self, weak layout] paths in
            guard let self, let layout else { return [] }
            let reversed = self.reversedCache
            let width = self.contentWidth(for: layout)
            var measured: [IndexPath] = []
            for path in paths where path.section == 0 && reversed.indices.contains(path.item) {
                let id = reversed[path.item]
                guard self.heightCache[id] == nil else { continue }
                self.heightCache[id] = self.measuredHeight(forId: id, width: width)
                measured.append(path)
            }
            return measured
        }
        layout.isRowPrepared = { [weak self] path in
            guard let self else { return false }
            let reversed = self.reversedCache
            return reversed.indices.contains(path.item) && self.heightCache[reversed[path.item]] != nil
        }
        layout.scrollDirection = .vertical
        // SELF-SIZING DISABLED ON PURPOSE (do not set estimatedItemSize back).
        // Self-sizing (`estimatedItemSize`) drives UIKit's `_UIFlowLayoutInfo
        // setSizes:forItemsAtIndexPaths:` size-writeback pass. On this flipped list,
        // an in-flight self-sizing pass during a streaming agent reply can land on
        // layout info a concurrent reloadData() just cleared → NSRangeException
        // "index 0 beyond bounds for empty array", thrown in the NEXT CA::Transaction
        // commit where the synchronous ObjCExceptionCatcher can't reach it (same
        // crash class already fixed for the Nexting app's main chat view;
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

        let paper = CCInsetReconciledCollectionView(frame: .zero, collectionViewLayout: layout)
        paper.transcriptFlipped = true
        paper.preservesTranscriptPosition = { [weak self] in
            guard let self else { return false }
            return self.collectionView.transcriptUserControlsScroll || !AgentTranscriptScrollPosition.isPinnedToBottom(
                offsetY: self.collectionView.contentOffset.y, bottomInset: self.collectionView.contentInset.top)
        }
        paper.onContentLayout = { [weak self] in self?.applyInsets() }
        collectionView = paper
        collectionView.backgroundColor = CCTermUI.bg
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.keyboardDismissMode = .interactive
        collectionView.alwaysBounceVertical = true
        if AgentComposerCoverPolicy.transcriptIgnoresSafeAreaAdjustment {
            collectionView.contentInsetAdjustmentBehavior = .never
        }

        // Flip — newest items at index 0 appear at the bottom.
        collectionView.transform = CGAffineTransform(scaleX: 1, y: -1)

        collectionView.register(CCUserCell.self, forCellWithReuseIdentifier: CCUserCell.reuseId)
        collectionView.register(CCSubagentCell.self, forCellWithReuseIdentifier: CCSubagentCell.reuseId)
        collectionView.register(CCAssistantCell.self, forCellWithReuseIdentifier: CCAssistantCell.reuseId)
        collectionView.register(CCThinkingCell.self, forCellWithReuseIdentifier: CCThinkingCell.reuseId)
        collectionView.register(CCToolUseCell.self, forCellWithReuseIdentifier: CCToolUseCell.reuseId)
        collectionView.register(CCAskQuestionCell.self, forCellWithReuseIdentifier: CCAskQuestionCell.reuseId)
        collectionView.register(CCToolResultCell.self, forCellWithReuseIdentifier: CCToolResultCell.reuseId)
        collectionView.register(CCImageCell.self, forCellWithReuseIdentifier: CCImageCell.reuseId)
        collectionView.register(CCToolImageClosedCell.self, forCellWithReuseIdentifier: CCToolImageClosedCell.reuseId)
        collectionView.register(CCSystemCell.self, forCellWithReuseIdentifier: CCSystemCell.reuseId)
        collectionView.register(CCVoicePendingCell.self, forCellWithReuseIdentifier: CCVoicePendingCell.reuseId)
        collectionView.register(CCWorkingCell.self, forCellWithReuseIdentifier: CCWorkingCell.reuseId)
        collectionView.register(CCPromptCell.self, forCellWithReuseIdentifier: CCPromptCell.reuseId)
        collectionView.register(CCTranscriptStatusCell.self, forCellWithReuseIdentifier: CCTranscriptStatusCell.reuseId)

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

    // MARK: - Reversed id helper

    /// Display ids reversed (index 0 = newest), with the synthetic working item
    /// appended as the newest entry when `working`. Built once per reload from
    /// the rendered fields (MIRROR: CodexTranscriptCollectionView.reversedCache).
    /// Layout asks for every row through sizeForItemAt; rebuilding this array per
    /// row made each full layout O(n²) — 4326 rows hung the phone 1.2–6.9 s.
    private func makeReversedIds() -> [String] {
        var r = Array(ids.reversed())
        if working { r.insert(Self.workingId, at: 0) }
        if prompt != nil { r.insert(Self.promptId, at: 0) }
        if renderedAsk != nil { r.insert(Self.askId, at: 0) }
        if renderedHistoryStatus != nil { r.append(Self.historyStatusId) }
        return r
    }

    // MARK: - Reload

    /// Port of `ChatCollectionView.canBatchDiff`. Batch insert/delete is only
    /// consistent when items common to both lists keep the same relative order and
    /// there are no duplicate ids; otherwise the self-sizing flow layout desyncs
    /// and crashes (NSRangeException). Caller falls back to reloadData() on false.
    static func canBatchDiff(old: [String], new: [String]) -> Bool {
        batchDiffRuns &+= 1
        // One set per side and a two-pointer order walk: the old version built
        // each set twice plus two filtered copies (4 s at ~4k rows).
        let oldSet = Set(old)
        if oldSet.count != old.count { return false }      // duplicate ids in old
        let newSet = Set(new)
        if newSet.count != new.count { return false }      // duplicate ids in new
        var i = 0, j = 0
        while true {
            while i < old.count, !newSet.contains(old[i]) { i += 1 }
            while j < new.count, !oldSet.contains(new[j]) { j += 1 }
            if i == old.count || j == new.count { return i == old.count && j == new.count }
            if old[i] != new[j] { return false }            // a move is present
            i += 1; j += 1
        }
    }

    /// Whole-paper diffs run (performance checks assert the row-operation
    /// path never reaches `canBatchDiff`).
    private(set) static var batchDiffRuns = 0
    /// Row size queries from the flow layout (one layout pass asks every row;
    /// performance checks count passes per operation).
    fileprivate(set) static var sizeQueries = 0

    static func isUnique(_ ids: [String]) -> Bool { Set(ids).count == ids.count }

    /// Optimistic local bubbles (`CCSessionModel` pending / voice-pending ids).
    static func isLocalSendId(_ id: String) -> Bool {
        id.hasPrefix("pending-") || id.hasPrefix("voice-pending-")
    }

    /// The local part of a candidate paper, in its current state.
    static func localSendRows(_ blocks: [CCBlock]) -> [CCBlock] {
        blocks.filter { isLocalSendId($0.id) }
    }

    /// Whole-paper update (no revision chain): stages through the history
    /// pager, then batch-diffs or reloads. Mirrors `ChatCollectionView.reloadData()`.
    func reload(blocks: [CCBlock], isWorking: Bool, prompt: CCPrompt?) {
        if stageHistory(blocks, isWorking: isWorking, prompt: prompt, paper: nil) { return }
        reloadAll(blocks: blocks, isWorking: isWorking, prompt: prompt)
    }

    // MARK: - Paper operations

    /// The model paper this view shows (identity and revision); nil after a
    /// render that was not a model revision (visible-suffix or `reload`).
    private var renderedPaper: (identity: CCPaperIdentity, revision: Int)?
    /// Session and owner of the last model paper rendered.
    private var paperOwner: String?
    /// Rows that left the paper with the content their cached height was
    /// measured for. A row that returns unchanged keeps its height.
    private var retiredRows: [String: CCBlock] = [:]
    private static let retiredRowLimit = 8000
    /// Per row of `ids`: real (non-injected) user turn, paints the inject rail.
    private var rowFlags: [UInt8] = []
    private static let flagUser: UInt8 = 1
    private static let flagRail: UInt8 = 2
    /// Chronological indexes of real user turns (cached per paper change).
    private var userRowsCache: [Int]?
    /// Offscreen estimates by row key (see `estimatedHeight(forId:)`).
    private var estimateCache: [String: (kind: AgentTranscriptPaintPolicy.RowKind, expanded: Bool, length: Int, height: CGFloat)] = [:]

    private static func flags(_ block: CCBlock) -> UInt8 {
        var flags: UInt8 = 0
        if block.kind == .user && !block.isSyntheticUserInjection { flags |= flagUser }
        if CCOfficialWindowChrome.paintsInjectRail(kindIsUser: block.kind == .user,
                                                   hiddenOnOfficialWindow: block.hiddenOnOfficialWindow) {
            flags |= flagRail
        }
        return flags
    }

    /// Apply the model's paper changes since the last render. `changes` are
    /// the revisions published meanwhile, oldest first; `paper` is the model
    /// paper at `revision`. A contiguous chain of the same identity is applied
    /// as one batch of head/tail inserts, deletes and in-place row updates;
    /// a missing revision, another identity or a reload falls back to the
    /// whole-paper path once. No change and no chrome change touches nothing.
    func render(changes: [CCPaperChange], paper: [CCBlock], identity: CCPaperIdentity, revision: Int,
                isWorking: Bool, prompt: CCPrompt?) {
        if stageHistory(paper, isWorking: isWorking, prompt: prompt, paper: (identity, revision)) { return }
        // Model operations count source rows. While one transcript question is
        // projected into the live card, those indices no longer match the UI.
        // Reconcile that projection through the keyed diff; normal papers retain
        // their incremental path. Also reconcile once when the hidden row returns.
        let presentation = CCAskPresentationPolicy.resolve(blocks: paper, ask: activeAsk)
        if presentation.hiddenBlockId != nil || renderedHiddenAskBlockId != nil {
            return reloadAll(blocks: paper, isWorking: isWorking, prompt: prompt, paper: (identity, revision))
        }
        guard let rendered = renderedPaper, rendered.identity == identity, !collectionView.bounds.isEmpty,
              abs(collectionView.bounds.width - cachedWidth) <= 1 else {
            return reloadAll(blocks: paper, isWorking: isWorking, prompt: prompt, paper: (identity, revision))
        }
        var chain: [[CCPaperOp]] = []
        var expected = rendered.revision + 1
        for change in changes where change.revision > rendered.revision {
            guard change.revision == expected, change.identity == identity else {
                return reloadAll(blocks: paper, isWorking: isWorking, prompt: prompt, paper: (identity, revision))
            }
            chain.append(change.ops)
            expected += 1
        }
        guard expected == revision + 1,
              let batch = chain.isEmpty
                ? CCPaperBatch(keptFrom: 0, keptTo: ids.count)
                : CCPaperBatch.compose(renderedCount: ids.count, changes: chain),
              apply(batch, paper: paper, isWorking: isWorking, prompt: prompt) else {
            return reloadAll(blocks: paper, isWorking: isWorking, prompt: prompt, paper: (identity, revision))
        }
        renderedPaper = (identity, revision)
        evaluateWindow()
        schedulePrefetch()
    }

    /// The cold ten-screen preparation and upward history pages publish
    /// through the pager; true when it took (or holds) this paper.
    private func stageHistory(_ blocks: [CCBlock], isWorking: Bool, prompt: CCPrompt?,
                              paper: (identity: CCPaperIdentity, revision: Int)?) -> Bool {
        let cursor = historyCursor
        return historyPager.stage(
            paper: .init(cursor: cursor, oldestID: blocks.first?.rowKey, hasOlder: hasOlder),
            // Only computer-source rows start (and consume) the cold ten-screen
            // preparation; the user's own sends render at once without it.
            initial: fillInitialHistory && !hasVisibleSourceRows
                && blocks.contains { !Self.isLocalSendId($0.id) },
            measure: { [weak self] boundary, target in
                guard let self, let flow = self.collectionView.collectionViewLayout as? UICollectionViewFlowLayout else { return .nan }
                let end = boundary == TranscriptHistoryInitialBoundary ? blocks.count : blocks.firstIndex(where: { $0.rowKey == boundary })
                guard let end else { return .nan }
                var height = 0.0
                for block in blocks.prefix(end).reversed() {
                    height += Double(self.measuredHeight(forId: block.rowKey,
                        width: self.contentWidth(for: flow), block: block) + flow.minimumLineSpacing)
                    if height >= target { break }
                }
                return height
            },
            publishVisible: { [weak self] in
                guard let self else { return }
                guard self.hasVisibleSourceRows else {
                    // The user's own sends never wait for the cold history fill and
                    // always show their CURRENT send state (sending / failed); a
                    // bubble already settled into the private history leaves with it.
                    let local = Self.localSendRows(blocks)
                    if !local.isEmpty || !self.ids.isEmpty {
                        self.reloadAll(blocks: local, isWorking: isWorking, prompt: prompt)
                    }
                    return
                }
                let visible = ChatHistoryVisibleSuffix.rows(previous: self.ids.compactMap { self.blocksById[$0] },
                    candidate: blocks, id: { $0.rowKey })
                self.reloadAll(blocks: visible, isWorking: isWorking, prompt: prompt)
            },
            publish: { [weak self] in
                guard let self else { return }
                self.fillInitialHistory = false
                self.historyCursor = cursor
                self.reloadAll(blocks: blocks, isWorking: isWorking, prompt: prompt, paper: paper)
            })
    }

    /// One batch for a composed chain of paper operations. Returns false
    /// (before touching anything) when the batch does not fit the rendered
    /// rows; the caller then reloads.
    private func apply(_ batch: CCPaperBatch, paper: [CCBlock], isWorking: Bool, prompt: CCPrompt?) -> Bool {
        let presentation = CCAskPresentationPolicy.resolve(blocks: paper, ask: activeAsk)
        let visibleAsk = presentation.resolved ? nil : activeAsk
        let oldCount = ids.count
        let headEnd = batch.insertedHead
        let keptEnd = batch.insertedHead + batch.kept
        guard batch.keptFrom >= 0, batch.keptTo <= oldCount, batch.kept > 0,
              paper.count == keptEnd + batch.insertedTail,
              paper[headEnd].rowKey == ids[batch.keptFrom],
              paper[keptEnd - 1].rowKey == ids[batch.keptTo - 1] else { return false }
        // Inserted keys must be new to the paper (never a duplicate row).
        var removed = Set(ids[0..<batch.keptFrom])
        removed.formUnion(ids[batch.keptTo..<oldCount])
        let inserted = Array(paper[0..<headEnd]) + Array(paper[keptEnd..<paper.count])
        var insertedKeys = Set<String>()
        for row in inserted {
            let key = row.rowKey
            guard insertedKeys.insert(key).inserted,
                  blocksById[key] == nil || removed.contains(key) else { return false }
        }

        renderedHistoryCursor = historyCursor
        defer { historyPager.didRender() }
        let performance = ContentPerformance.begin(.ccApply)
        defer { ContentPerformance.end(performance) }
        let applyStart = CACurrentMediaTime()
        defer { recordHitch(since: applyStart, items: paper.count, patch: "op", streaming: isWorking) }

        let wasPinnedToBottom = !collectionView.transcriptUserControlsScroll && AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y, bottomInset: collectionView.contentInset.top)
        let oldReversed = reversedCache
        let readingAnchor = wasPinnedToBottom ? nil : TranscriptViewportAnchor.capture(
            in: collectionView, ids: oldReversed, flipped: true,
            excluding: AgentTranscriptScrollPosition.transcriptChromeIds.union(removed))

        // Synthetic rows, newest first: ask, prompt, working; status oldest.
        let oldAsk = renderedAsk != nil, oldPrompt = self.prompt != nil, oldWorking = working
        let oldStatus = renderedHistoryStatus != nil
        let newAsk = visibleAsk != nil, newPrompt = prompt != nil, newWorking = isWorking
        let newStatus = historyStatus != nil
        let oldHead = (oldAsk ? 1 : 0) + (oldPrompt ? 1 : 0) + (oldWorking ? 1 : 0)
        let newHead = (newAsk ? 1 : 0) + (newPrompt ? 1 : 0) + (newWorking ? 1 : 0)
        var deletes: [IndexPath] = []
        var inserts: [IndexPath] = []
        var changed: Set<String> = []
        func synthetic(_ old: Bool, _ new: Bool, oldIndex: Int, newIndex: Int) {
            if old && !new { deletes.append(IndexPath(item: oldIndex, section: 0)) }
            if new && !old { inserts.append(IndexPath(item: newIndex, section: 0)) }
        }
        synthetic(oldAsk, newAsk, oldIndex: 0, newIndex: 0)
        synthetic(oldPrompt, newPrompt, oldIndex: oldAsk ? 1 : 0, newIndex: newAsk ? 1 : 0)
        synthetic(oldWorking, newWorking, oldIndex: (oldAsk ? 1 : 0) + (oldPrompt ? 1 : 0),
                  newIndex: (newAsk ? 1 : 0) + (newPrompt ? 1 : 0))
        if oldAsk && newAsk && (renderedAsk?.id != visibleAsk?.id
                                || renderedAsk?.submissionRevision != visibleAsk?.submissionRevision
                                || renderedAskQuestions != presentation.questions) {
            changed.insert(Self.askId)
        }
        if oldPrompt && newPrompt && (self.prompt?.id != prompt?.id
                                      || self.prompt?.options.map(\.label) != prompt?.options.map(\.label)) {
            changed.insert(Self.promptId)
        }
        if oldStatus && newStatus && renderedHistoryStatus != historyStatus { changed.insert(Self.historyStatusId) }
        for i in 0..<batch.keptFrom { deletes.append(IndexPath(item: oldHead + oldCount - 1 - i, section: 0)) }
        for i in batch.keptTo..<oldCount { deletes.append(IndexPath(item: oldHead + oldCount - 1 - i, section: 0)) }
        if oldStatus && !newStatus { deletes.append(IndexPath(item: oldHead + oldCount, section: 0)) }
        let newCount = paper.count
        for i in 0..<headEnd { inserts.append(IndexPath(item: newHead + newCount - 1 - i, section: 0)) }
        for i in keptEnd..<newCount { inserts.append(IndexPath(item: newHead + newCount - 1 - i, section: 0)) }
        if newStatus && !oldStatus { inserts.append(IndexPath(item: newHead + newCount, section: 0)) }

        // Rows leaving or entering the newest end move everything above them
        // on a flipped paper. Shift the offset by their height before the
        // batch lays out, so the layout pass sees the reader's rows instead of
        // measuring a screen of rows the anchor restore then scrolls away from.
        let spacing = (collectionView.collectionViewLayout as? UICollectionViewFlowLayout)?.minimumLineSpacing ?? 0
        var tailShift: CGFloat = 0
        if !wasPinnedToBottom {
            for i in batch.keptTo..<oldCount { tailShift -= rowHeight(ids[i], spacing: spacing) }
        }
        // Commit the new rows BEFORE the collection view reads them.
        for key in removed {
            if let block = blocksById.removeValue(forKey: key) { retiredRows[key] = block }
        }
        let tailInserted = paper[keptEnd..<newCount]
        ids.removeSubrange(batch.keptTo..<oldCount)
        ids.removeSubrange(0..<batch.keptFrom)
        rowFlags.removeSubrange(batch.keptTo..<oldCount)
        rowFlags.removeSubrange(0..<batch.keptFrom)
        ids.insert(contentsOf: paper[0..<headEnd].map(\.rowKey), at: 0)
        rowFlags.insert(contentsOf: paper[0..<headEnd].map(Self.flags), at: 0)
        ids.append(contentsOf: tailInserted.map(\.rowKey))
        rowFlags.append(contentsOf: tailInserted.map(Self.flags))
        var warm: [String] = []
        for row in inserted {
            let key = row.rowKey
            if let retired = retiredRows.removeValue(forKey: key), retired != row {
                heightCache.removeValue(forKey: key)
            }
            blocksById[key] = row
            if row.kind == .assistant { warm.append(row.text.isEmpty ? " " : row.text) }
        }
        // In-place changes: the composed keys may include rows that left or
        // were inserted later in the chain; only kept rows reconfigure.
        for key in Set(batch.updated) where !insertedKeys.contains(key) {
            guard let old = blocksById[key],
                  let index = Self.lastIndex(of: key, in: paper, from: keptEnd, to: headEnd) else { continue }
            let row = paper[index]
            guard row != old else { continue }
            blocksById[key] = row
            rowFlags[index] = Self.flags(row)
            heightCache.removeValue(forKey: key)
            changed.insert(key)
            if row.kind == .assistant { warm.append(row.text.isEmpty ? " " : row.text) }
        }
        if !warm.isEmpty { CCMarkdownNSRenderer.prewarm(warm) }
        if retiredRows.count > Self.retiredRowLimit { pruneRetiredRows() }

        if working != isWorking { heightCache.removeValue(forKey: Self.workingId) }
        if changed.contains(Self.promptId) || oldPrompt != newPrompt { heightCache.removeValue(forKey: Self.promptId) }
        if changed.contains(Self.askId) || oldAsk != newAsk { heightCache.removeValue(forKey: Self.askId) }
        if changed.contains(Self.historyStatusId) || oldStatus != newStatus {
            heightCache.removeValue(forKey: Self.historyStatusId)
        }
        working = isWorking
        self.prompt = prompt
        renderedAsk = visibleAsk
        renderedAskQuestions = presentation.questions
        renderedHistoryStatus = historyStatus
        reversedCache = makeReversedIds()
        renderedRowsUnique = true
        lastPaper = nil
        userRowsCache = nil
        let newReversed = reversedCache
        visibleMeasurementIds = Set(collectionView.indexPathsForVisibleItems.compactMap {
            $0.item < oldReversed.count ? oldReversed[$0.item] : nil
        })

        if !deletes.isEmpty || !inserts.isEmpty {
            clearInjectRails()
            // Rows entering the newest screen would be measured inside the
            // layout pass and re-query every row's size a second time.
            if wasPinnedToBottom { premeasureNewest() }
            if !wasPinnedToBottom {
                for i in keptEnd..<newCount { tailShift += rowHeight(ids[i], spacing: spacing) }
                if abs(tailShift) > 0.5 { collectionView.contentOffset.y += tailShift }
            }
            let uikitTotal = collectionView.numberOfSections > 0 ? collectionView.numberOfItems(inSection: 0) : -1
            if uikitTotal != oldReversed.count || oldReversed.count - deletes.count + inserts.count != newReversed.count {
                reportBatchInconsistency(old: oldReversed.count, new: newReversed.count, uikit: uikitTotal,
                                         deletes: deletes.count, inserts: inserts.count)
                dropTailHeightCache(newReversed)
                collectionView.reloadData()
            } else if let raised = ObjCExceptionCatcher.catchException({
                UIView.performWithoutAnimation {
                    self.collectionView.performBatchUpdates({
                        if !deletes.isEmpty { self.collectionView.deleteItems(at: deletes) }
                        if !inserts.isEmpty { self.collectionView.insertItems(at: inserts) }
                    }, completion: nil)
                }
            }) {
                reportBatchException(raised, deletes: deletes.count, inserts: inserts.count)
                dropTailHeightCache(newReversed)
                collectionView.reloadData()
            } else {
                // A structural batch can leave a recycled cell showing the row
                // that used to sit at its index path: re-assert only those.
                reconfigureMisplacedVisible()
            }
        }
        refreshChanged(changed)
        refreshInjectRails()
        if wasPinnedToBottom {
            scrollToBottom(animated: false)
        } else {
            readingAnchor?.restore(in: collectionView, ids: newReversed, flipped: true)
        }
        collectionView.layoutIfNeeded()
        let atBottom = AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y, bottomInset: collectionView.contentInset.top)
        onScroll?(atBottom, centeredUserId())
        return true
    }

    private static func lastIndex(of key: String, in paper: [CCBlock], from end: Int, to start: Int) -> Int? {
        var index = end - 1
        while index >= start {
            if paper[index].rowKey == key { return index }
            index -= 1
        }
        return nil
    }

    /// Keep heights of rows still on the paper; forget retired content.
    private func pruneRetiredRows() {
        for key in retiredRows.keys { heightCache.removeValue(forKey: key) }
        retiredRows.removeAll(keepingCapacity: true)
    }

    private func recordHitch(since start: CFTimeInterval, items: Int, patch: String, streaming: Bool,
                             first: Bool = false, widthChanged: Bool = false) {
        let ms = Int((CACurrentMediaTime() - start) * 1000)
        PaperHitchLog.shared.record(PaperHitchPolicy.Event(
            mode: "cc",
            ms: ms,
            cause: .reload,
            session: "",
            items: items,
            exact: 0,
            passes: 0,
            patch: patch,
            firstPaint: first,
            widthChanged: widthChanged,
            streaming: streaming,
            trigger: reloadTrigger))
    }

    // Self-heal is local: the paper reloads and an os_log line records why.
    private static let diagnostics = Logger(subsystem: "org.agentcontrol.paper", category: "cc")

    private func reportBatchInconsistency(old: Int, new: Int, uikit: Int, deletes: Int, inserts: Int) {
        Self.diagnostics.notice("batch diff inconsistent old=\(old) new=\(new) uikit=\(uikit) deletes=\(deletes) inserts=\(inserts); reloading")
    }

    private func reportBatchException(_ raised: NSException, deletes: Int, inserts: Int) {
        Self.diagnostics.error("batch update raised \(raised.name.rawValue, privacy: .public); reloading deletes=\(deletes) inserts=\(inserts)")
    }

    /// Whole-paper path: the first paper, another identity, a reload op, a
    /// missing revision, a width change or a pager publication.
    private func reloadAll(blocks: [CCBlock], isWorking: Bool, prompt: CCPrompt?,
                           paper: (identity: CCPaperIdentity, revision: Int)? = nil) {
        let presentation = CCAskPresentationPolicy.resolve(blocks: blocks, ask: activeAsk)
        let visibleAsk = presentation.resolved ? nil : activeAsk
        renderedHiddenAskBlockId = presentation.hiddenBlockId
        let blocks = blocks.filter { $0.rowKey != presentation.hiddenBlockId }
        renderedHistoryCursor = historyCursor
        defer { historyPager.didRender() }
        if let paper {
            let owner = paper.identity.session + "\u{0}" + paper.identity.owner
            if let paperOwner, paperOwner != owner {
                // Another session: nothing carries over (heights, expansion,
                // child-work detail, retired rows).
                heightCache.removeAll()
                retiredRows.removeAll()
                expanded.removeAll()
                subagentDetails.removeAll()
            }
            paperOwner = owner
        }
        renderedPaper = paper
        userRowsCache = nil
        let performance = ContentPerformance.begin(.ccApply)
        defer { ContentPerformance.end(performance) }
        // Lag attribution: a slow reload (diff + layout + offscreen sizing) is the
        // usual jank source — leave a trail hang reports can be matched against.
        let hitchFirst = ids.isEmpty
        var hitchWidth = false
        let reloadStart = CACurrentMediaTime()
        defer {
            recordHitch(since: reloadStart, items: blocks.count, patch: hitchWidth ? "width" : "reload",
                        streaming: isWorking, first: hitchFirst, widthChanged: hitchWidth)
        }
        let newIds = blocks.map(\.rowKey)
        var newBlocksById: [String: CCBlock] = [:]
        for b in blocks { newBlocksById[b.rowKey] = b }

        // Width-change invalidation (clear all), else per-block content-change
        // invalidation (text growth or an animation-state flip both re-measure
        // AND need the visible cell reconfigure — same id, new content).
        var changedIds: Set<String> = []
        let currentWidth = collectionView.bounds.width
        let widthChanged = abs(currentWidth - cachedWidth) > 1
        hitchWidth = widthChanged
        let nextPaper = paperFingerprint(
            blocks: blocks, isWorking: isWorking, prompt: prompt)
        if !widthChanged, lastPaper == nextPaper,
           renderedAsk?.id == visibleAsk?.id,
           renderedAsk?.submissionRevision == visibleAsk?.submissionRevision,
           renderedAskQuestions == presentation.questions {
            return
        }
        lastPaper = nextPaper
        if widthChanged {
            heightCache.removeAll()
            retiredRows.removeAll()
            cachedWidth = currentWidth
        } else {
            for (id, newBlock) in newBlocksById {
                if let old = blocksById[id] ?? retiredRows[id], old != newBlock {
                    changedIds.insert(id)
                    heightCache.removeValue(forKey: id)
                }
                retiredRows.removeValue(forKey: id)
            }
            // Rows that leave keep their measured height (they can return
            // unchanged); their content decides on return.
            for (id, block) in blocksById where newBlocksById[id] == nil {
                retiredRows[id] = block
            }
            if retiredRows.count > Self.retiredRowLimit { pruneRetiredRows() }
        }

        // Pre-warm assistant markdown off-main — only rows this paper adds or
        // changes; unchanged history was warmed by an earlier reload.
        let assistantTexts = blocks.filter {
            $0.kind == .assistant && (widthChanged || blocksById[$0.rowKey] == nil || changedIds.contains($0.rowKey))
        }.map { $0.text.isEmpty ? " " : $0.text }
        if !assistantTexts.isEmpty {
            CCMarkdownNSRenderer.prewarm(assistantTexts)
        }

        // Capture pinned-to-bottom BEFORE mutating.
        let wasPinnedToBottom = !collectionView.transcriptUserControlsScroll && AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y,
            bottomInset: collectionView.contentInset.top
        )

        // Diff on reversed (display index 0 = newest) old vs new.
        let oldReversed = reversedCache
        visibleMeasurementIds = Set(collectionView.indexPathsForVisibleItems.compactMap {
            $0.item < oldReversed.count ? oldReversed[$0.item] : nil
        })
        let readingAnchor = wasPinnedToBottom ? nil : TranscriptViewportAnchor.capture(
            in: collectionView, ids: oldReversed, flipped: true,
            excluding: AgentTranscriptScrollPosition.transcriptChromeIds, survivingIds: Set(newIds))

        // Commit the new model BEFORE the collection view reads it.
        ids = newIds
        rowFlags = blocks.map(Self.flags)
        blocksById = newBlocksById
        // The working row's height entry has no content-change invalidation path —
        // drop it on every show/hide flip so it can never go stale.
        if working != isWorking { heightCache.removeValue(forKey: Self.workingId) }
        if self.prompt?.id != prompt?.id || self.prompt?.options.map(\.label) != prompt?.options.map(\.label) {
            heightCache.removeValue(forKey: Self.promptId)
        }
        if renderedAsk?.id != visibleAsk?.id || renderedAsk?.submissionRevision != visibleAsk?.submissionRevision
            || renderedAskQuestions != presentation.questions {
            heightCache.removeValue(forKey: Self.askId)
            changedIds.insert(Self.askId)
        }
        if renderedHistoryStatus != historyStatus {
            changedIds.insert(Self.historyStatusId)
            heightCache.removeValue(forKey: Self.historyStatusId)
        }
        working = isWorking
        self.prompt = prompt
        renderedAsk = visibleAsk
        renderedAskQuestions = presentation.questions
        renderedHistoryStatus = historyStatus
        reversedCache = makeReversedIds()
        // Drop stale inject-rail item paths before UIKit sees the new count.
        // A leftover 212 on a 40-row paper throws in the next layoutSubviews.
        clearInjectRails()

        let newReversed = reversedCache
        // Same rows in the same order (streaming growth, media or answer swaps)
        // need no set work over the whole paper — only the content path below.
        // Revision gaps and whole-paper changes land here; the operation path
        // (`render`) never runs this diff.
        let sameRows = renderedRowsUnique && oldReversed == newReversed
        let canDiff = !widthChanged && !oldReversed.isEmpty
            && (sameRows || Self.canBatchDiff(old: oldReversed, new: newReversed))
        renderedRowsUnique = canDiff || Self.isUnique(newReversed)
        if canDiff {
            var deletes: [IndexPath] = []
            var inserts: [IndexPath] = []
            if !sameRows {
                let oldSet = Set(oldReversed)
                let newSet = Set(newReversed)
                for (i, id) in oldReversed.enumerated() where !newSet.contains(id) {
                    deletes.append(IndexPath(item: i, section: 0))
                }
                for (i, id) in newReversed.enumerated() where !oldSet.contains(id) {
                    inserts.append(IndexPath(item: i, section: 0))
                }
            }

            // Defensive terminal check: UIKit requires old - deletes + inserts == new.
            // ALSO reconcile against UIKit's own ledger (mirrors ChatCollectionView,
            // a real crash): a coalesced pending reload makes UIKit's
            // last-known count already match the new array, so our old-array index
            // math no longer applies and the batch throws AFTER returning, outside
            // the ObjC catcher. Mismatch → full reload is the only safe move.
            let uikitTotal = collectionView.numberOfSections > 0
                ? collectionView.numberOfItems(inSection: 0) : -1
            let consistent = oldReversed.count - deletes.count + inserts.count == newReversed.count
                && uikitTotal == oldReversed.count
            if !consistent {
                reportBatchInconsistency(old: oldReversed.count, new: newReversed.count, uikit: uikitTotal,
                                         deletes: deletes.count, inserts: inserts.count)
                // A model↔UIKit desync means an earlier cell was measured under a
                // STALE indexPath→id mapping — a tall assistant reply's height can
                // have landed in the newest user/pending row's cache entry (the
                // giant blank ">" box). `reloadData()` alone re-reads that poisoned
                // height (heights are keyed by id and survive a reload), so the box
                // persisted until a full model teardown (switch away/back). Drop the
                // TAIL height cache so the reload re-measures the live turn cleanly.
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
                    reportBatchException(raised, deletes: deletes.count, inserts: inserts.count)
                    // Same reasoning as the inconsistency path: a thrown batch
                    // update leaves UIKit mid-transition, so a poisoned tail height
                    // may already be cached. Drop the tail so the reload re-measures.
                    dropTailHeightCache(newReversed)
                    collectionView.reloadData()
                } else {
                    // Re-assert content for EVERY visible cell once. Root cause of the
                    // new-session "two identical user bubbles + no reply" (model was
                    // always correct — on-device logging showed uikitItems + ids
                    // correct, but cells stale): a structural insert/delete shifts
                    // positions, and the data source maps index→id via a LIVE
                    // `reversedIds()` recompute. During a new turn the model mutates in
                    // rapid succession (the working row toggles, the optimistic id
                    // swaps to the committed id, the reply inserts), so UIKit's
                    // cellForItemAt for a freshly-inserted row can run AFTER the model
                    // already dropped the working row — the inserted reply cell then
                    // reads the shifted index and renders the USER text. Counts stay
                    // consistent, so the ledger guards don't fire; only a full
                    // teardown (switch away/back → reloadData) fixed it. Re-asserting
                    // all visible cells against the settled mapping makes the live
                    // render match the model without that teardown.
                    reconfigureAllVisible()
                    invalidateItems(changedIds)
                }
            }
            // Same ids, content-only change → re-measure via the invalidated cache
            // AND reconfigure the visible changed cells (streaming growth keeps the
            // id, so without this the on-screen cell would show stale text).
            // TARGETED invalidation only (mirrors ChatCollectionView's streaming
            // path): a full invalidateLayout() here forced every visible cell back
            // through preferred-attrs sizing on every streaming tick.
            else {
                reconfigureVisible(changedIds)
                invalidateItems(changedIds)
            }
        } else {
            if !widthChanged && !oldReversed.isEmpty {
                Self.diagnostics.debug("reload fallback (reorder/dup) old=\(oldReversed.count) new=\(newReversed.count)")
            }
            // Same poisoned-tail hazard as the two self-heal reloads above — the
            // dropTailHeightCache fix first covered only those two, MISSING this
            // one. This reorder/dup fallback is exactly the path the streaming→committed
            // transition takes when the newest turn's pending id is swapped for its real
            // entry id (canBatchDiff sees a move/duplicate → false). By then a tall
            // assistant reply's height can already sit in the newest user row's cache
            // under a stale indexPath→id mapping; heights survive reloadData, so without
            // this drop the newest user bubble renders as a giant over-tall/blank ">" box
            // until a full session teardown (switch away/back) — the reported symptom.
            dropTailHeightCache(newReversed)
            collectionView.reloadData()
        }

        refreshInjectRails()
        if wasPinnedToBottom {
            scrollToBottom(animated: false)
        }
        if !wasPinnedToBottom {
            readingAnchor?.restore(in: collectionView, ids: newReversed, flipped: true)
        }
        collectionView.layoutIfNeeded()
        let atBottom = AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y,
            bottomInset: collectionView.contentInset.top
        )
        onScroll?(atBottom, centeredUserId())
        evaluateWindow()
        schedulePrefetch()
    }

    // MARK: - Bounded window

    /// What the paper asks of its model as the reader moves: attach the
    /// archive's next page before the reader reaches an end, or unload the
    /// end far from the reader. Indices are absolute source positions.
    enum WindowRequest: Equatable {
        case attachOlder
        case attachNewer
        case unloadHead(before: Int)
        case unloadTail(from: Int)
    }
    var onWindowRequest: ((WindowRequest) -> Void)?
    /// Memory warning: keep only source records `[from, to)` around the reader.
    var onMemoryShrink: ((_ from: Int, _ to: Int) -> Void)?

    /// System memory warning: ask the model to keep about ten
    /// screens on each side of the reader and drop caches the paper can
    /// rebuild (estimates, retired rows' heights, sizing cells).
    func handleMemoryWarning() {
        estimateCache.removeAll()
        pruneRetiredRows()
        sizingCells.removeAll()
        guard let onMemoryShrink, !ids.isEmpty, collectionView.bounds.height > 1,
              let flow = collectionView.collectionViewLayout as? UICollectionViewFlowLayout else { return }
        let head = (renderedAsk != nil ? 1 : 0) + (prompt != nil ? 1 : 0) + (working ? 1 : 0)
        let visible = collectionView.indexPathsForVisibleItems.map(\.item)
            .filter { $0 >= head && $0 < head + ids.count }
        guard let newestShown = visible.min(), let oldestShown = visible.max() else { return }
        let keep = collectionView.bounds.height * CGFloat(CCPaperWindowPolicy.memoryWarningKeepScreens)
        let spacing = flow.minimumLineSpacing
        // Display index → chronological index: head + n - 1 - chrono.
        var chrono = head + ids.count - 1 - oldestShown
        var above: CGFloat = 0
        while chrono > 0, above < keep { chrono -= 1; above += rowHeight(ids[chrono], spacing: spacing) }
        let first = chrono
        chrono = head + ids.count - 1 - newestShown
        var below: CGFloat = 0
        while chrono < ids.count - 1, below < keep { chrono += 1; below += rowHeight(ids[chrono], spacing: spacing) }
        let last = chrono
        let from = ids[first...].lazy.compactMap { self.blocksById[$0]?.sourceIndex }.first
        let through = ids[...last].reversed().lazy.compactMap { self.blocksById[$0]?.sourceIndex }.first
        guard let from, let through else { return }
        let reachesNewest = last == ids.count - 1
        DispatchQueue.main.async { onMemoryShrink(from, reachesNewest ? Int.max : through + 1) }
    }
    /// Set before each render: the window ends before the newest records.
    var windowDetached = false
    /// Set before each render: the archive may hold records just before the window.
    var canAttachOlderLocal = false
    /// One request per rendered revision; the model answers with a change.
    private var windowRequestRevision: Int?

    /// Decide after a scroll step or a render, from laid-out heights only
    /// (estimates count offscreen; the decision never measures rows).
    private func evaluateWindow() {
        guard let onWindowRequest, !reflowing, !ids.isEmpty,
              historyPager.presentation == .idle,
              collectionView.bounds.width > 1, collectionView.bounds.height > 1 else { return }
        let revision = renderedPaper?.revision ?? -1
        guard windowRequestRevision != revision else { return }
        let viewport = max(1, collectionView.bounds.height - composeInset)
        let offset = collectionView.contentOffset.y
        let inset = collectionView.contentInset.top
        let content = collectionView.collectionViewLayout.collectionViewContentSize.height
        let geometry = CCPaperWindowPolicy.Geometry(
            above: Double(max(0, content - (offset + collectionView.bounds.height))),
            below: Double(max(0, offset + inset)),
            viewport: Double(viewport),
            rows: ids.count,
            following: !collectionView.transcriptUserControlsScroll
                && AgentTranscriptScrollPosition.isPinnedToBottom(offsetY: offset, bottomInset: inset))
        let request: WindowRequest?
        switch CCPaperWindowPolicy.decide(geometry, canAttachOlder: canAttachOlderLocal, detached: windowDetached) {
        case .none: request = nil
        case .attachOlder: request = .attachOlder
        case .attachNewer: request = .attachNewer
        case .unloadHead(let height, let rows): request = headBoundary(height: height, rows: rows).map { .unloadHead(before: $0) }
        case .unloadTail(let height, let rows): request = tailBoundary(height: height, rows: rows).map { .unloadTail(from: $0) }
        }
        guard let request else { return }
        windowRequestRevision = revision
        // Never re-enter the model from inside a scroll or layout callback:
        // its change comes back through the next render.
        DispatchQueue.main.async { onWindowRequest(request) }
    }

    private func rowHeight(_ key: String, spacing: CGFloat) -> CGFloat {
        (heightCache[key] ?? estimatedHeight(forId: key)) + spacing
    }

    /// First source record to keep after unloading about `height` points or
    /// `rows` rows from the oldest end.
    private func headBoundary(height: Double, rows: Int) -> Int? {
        let spacing = (collectionView.collectionViewLayout as? UICollectionViewFlowLayout)?.minimumLineSpacing ?? 0
        var removed = 0.0
        var index = 0
        while index < ids.count - 1, removed < height, index < rows {
            removed += Double(rowHeight(ids[index], spacing: spacing))
            index += 1
        }
        while index < ids.count {
            if let source = blocksById[ids[index]]?.sourceIndex { return source }
            index += 1
        }
        return nil
    }

    /// First source record to unload when about `height` points or `rows`
    /// rows leave the newest end. Local rows there leave with the window end.
    private func tailBoundary(height: Double, rows: Int) -> Int? {
        let spacing = (collectionView.collectionViewLayout as? UICollectionViewFlowLayout)?.minimumLineSpacing ?? 0
        var removed = 0.0
        var count = 0
        var index = ids.count - 1
        var cut: Int?
        while index > 0, removed < height, count < rows {
            removed += Double(rowHeight(ids[index], spacing: spacing))
            if let source = blocksById[ids[index]]?.sourceIndex { cut = source }
            count += 1
            index -= 1
        }
        return cut
    }

    /// Drop the height cache for ONLY the newest `count` rows (the live-turn tail),
    /// used by the self-heal `reloadData()` paths. A model↔UIKit desync poisons the
    /// newest user/pending row's cached height (a tall assistant reply's height), and
    /// heights survive `reloadData`; re-measuring the tail clears the poison. Clearing
    /// the WHOLE cache would re-run `systemLayoutSizeFitting` for every committed block
    /// on a long transcript — a main-thread hang (App-Hanging class) on a path that
    /// fires on nearly every streaming turn.
    private func dropTailHeightCache(_ reversed: [String], count: Int = 16) {
        for id in reversed.prefix(count) { heightCache.removeValue(forKey: id) }
    }

    /// Targeted layout invalidation for the items whose content changed —
    /// off-screen frames update without a whole-layout re-size pass.
    private func invalidateItems(_ changedIds: Set<String>) {
        guard !changedIds.isEmpty else { return }
        invalidateItems(changedIds.compactMap { reversedIndex(of: $0) }.map { IndexPath(item: $0, section: 0) })
    }

    private func invalidateItems(_ paths: [IndexPath]) {
        guard !paths.isEmpty else { return }
        let ctx = UICollectionViewFlowLayoutInvalidationContext()
        ctx.invalidateItems(at: paths)
        if let layout = collectionView.collectionViewLayout as? CCTranscriptFlowLayout {
            let railPaths = layout.railDecorationIndexPaths
            if !railPaths.isEmpty {
                ctx.invalidateDecorationElements(
                    ofKind: CCTranscriptFlowLayout.railKind, at: railPaths)
            }
        }
        collectionView.collectionViewLayout.invalidateLayout(with: ctx)
    }

    /// In-place row changes cost one layout pass. A flow layout re-queries
    /// every row's size on any item invalidation, reload or measurement
    /// (measured: n calls per pass), so: measure the changed rows
    /// the layout would measure anyway (on or near screen), reconfigure their
    /// visible cells without a reload, then invalidate only those items.
    private func refreshChanged(_ changed: Set<String>) {
        guard !changed.isEmpty else { return }
        let reversed = reversedCache
        let paths = changed.compactMap { reversedIndex(of: $0) }.map { IndexPath(item: $0, section: 0) }
        guard !paths.isEmpty else { return }
        let visible = Set(collectionView.indexPathsForVisibleItems.map(\.item))
        let shown = paths.filter { visible.contains($0.item) }
        var configured = Set<Int>()
        if !shown.isEmpty {
            let raised = ObjCExceptionCatcher.catchException {
                UIView.performWithoutAnimation { configured = self.refreshCells(at: shown) }
            }
            if raised != nil { collectionView.reloadData() }
        }
        if let flow = collectionView.collectionViewLayout as? UICollectionViewFlowLayout,
           collectionView.bounds.width > 1 {
            let width = contentWidth(for: flow)
            for path in paths where path.item < reversed.count
                && (visible.contains(path.item) || visible.contains(path.item - 1) || visible.contains(path.item + 1)) {
                let key = reversed[path.item]
                guard heightCache[key] == nil else { continue }
                // A visible text cell already configured with the new content
                // (a streaming reply or thought) is measured as it is: its text
                // is typeset once, not again in a template.
                if configured.contains(path.item), let cell = collectionView.cellForItem(at: path) as? CCBaseCell,
                   cell is CCAssistantCell || cell is CCThinkingCell,
                   cell.cacheId == key, let height = measuredHeight(ofDisplayed: cell, width: width) {
                    heightCache[key] = height
                } else {
                    heightCache[key] = measuredHeight(forId: key, width: width)
                }
            }
        }
        invalidateItems(paths)
    }

    /// Re-run `configure` on visible cells in place. Only a cell of the same
    /// reuse identifier is reconfigured; a row whose kind changed (e.g. a tool
    /// result that became an image row at the same index) reloads. Returns the
    /// items configured in place.
    @discardableResult
    private func refreshCells(at paths: [IndexPath]) -> Set<Int> {
        let reversed = reversedCache
        var same: [(IndexPath, UICollectionViewCell)] = []
        var other: [IndexPath] = []
        for path in paths where path.item < reversed.count {
            let cell = collectionView.cellForItem(at: path)
            if cell?.reuseIdentifier == reuseId(forId: reversed[path.item]), let cell {
                same.append((path, cell))
            } else {
                other.append(path)
            }
        }
        for (path, cell) in same { configure(cell, forId: reversed[path.item]) }
        if !other.isEmpty { collectionView.reloadItems(at: other) }
        return Set(same.map { $0.0.item })
    }

    /// Height of a displayed cell configured with its current content, by the
    /// same fitting the templates use (`preferredLayoutAttributesFitting`).
    /// nil when the cell's width is not the paper's (then a template measures).
    private func measuredHeight(ofDisplayed cell: CCBaseCell, width: CGFloat) -> CGFloat? {
        guard abs(cell.contentView.bounds.width - width) < 0.5 else { return nil }
        let performance = ContentPerformance.begin(.ccLayout)
        defer { ContentPerformance.end(performance) }
        let attrs = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: 0, section: 0))
        attrs.frame = CGRect(x: 0, y: 0, width: width, height: 1)
        var height: CGFloat?
        _ = ObjCExceptionCatcher.catchException {
            height = cell.preferredLayoutAttributesFitting(attrs).frame.height
        }
        return height.map { CGFloat(ChatCrashProofPolicy.boundedHeight(Double(max($0, 1)))) }
    }

    // MARK: Geometry ahead of the reader

    private var prefetchScheduled = false
    /// Screens above the viewport kept exactly measured.
    private static let prefetchScreens: CGFloat = 6
    /// Main-thread budget per step; steps yield to the run loop between them.
    private static let prefetchStepBudget: CFTimeInterval = 0.004

    /// Measure rows above the viewport before the reader reaches them, a few
    /// milliseconds per run-loop turn. Rows above a flipped paper's viewport
    /// change height without moving what is on screen; measuring them in the
    /// scroll frame that reveals them was the per-screen cost of reading up.
    private func schedulePrefetch() {
        guard !prefetchScheduled else { return }
        prefetchScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.001) { [weak self] in self?.prefetchStep() }
    }

    private func prefetchStep() {
        prefetchScheduled = false
        guard !reflowing, !ids.isEmpty, collectionView.window != nil,
              let flow = collectionView.collectionViewLayout as? UICollectionViewFlowLayout,
              collectionView.bounds.width > 1, collectionView.bounds.height > 1,
              let top = collectionView.indexPathsForVisibleItems.map(\.item).max() else { return }
        let started = CACurrentMediaTime()
        let width = contentWidth(for: flow)
        let reversed = reversedCache
        let limit = collectionView.bounds.height * Self.prefetchScreens
        var ahead: CGFloat = 0
        var measured: [IndexPath] = []
        var index = top + 1
        while index < reversed.count, ahead < limit {
            let key = reversed[index]
            if let height = heightCache[key] {
                ahead += height
            } else {
                guard CACurrentMediaTime() - started < Self.prefetchStepBudget else { break }
                let height = measuredHeight(forId: key, width: width)
                heightCache[key] = height
                measured.append(IndexPath(item: index, section: 0))
                ahead += height
            }
            index += 1
        }
        if !measured.isEmpty { invalidateItems(measured) }
        if index < reversed.count, ahead < limit { schedulePrefetch() }
    }

    /// Exact heights for the newest rows a pinned paper is about to show
    /// (viewport plus the half screen `CCTranscriptFlowLayout` prepares).
    private func premeasureNewest() {
        guard let flow = collectionView.collectionViewLayout as? UICollectionViewFlowLayout,
              collectionView.bounds.width > 1, collectionView.bounds.height > 1 else { return }
        let width = contentWidth(for: flow)
        let reversed = reversedCache
        let target = collectionView.bounds.height * 1.6
        var height: CGFloat = 0
        for key in reversed {
            let measured = heightCache[key] ?? measuredHeight(forId: key, width: width)
            heightCache[key] = measured
            height += measured + flow.minimumLineSpacing
            if height >= target { break }
        }
    }

    /// Display index of a row key without walking the whole paper: chrome
    /// rows sit at fixed slots; source rows are searched from the newest end,
    /// where changes usually are.
    private func reversedIndex(of key: String) -> Int? {
        let ask = renderedAsk != nil ? 1 : 0, prompt = self.prompt != nil ? 1 : 0, work = working ? 1 : 0
        switch key {
        case Self.askId: return ask == 1 ? 0 : nil
        case Self.promptId: return prompt == 1 ? ask : nil
        case Self.workingId: return work == 1 ? ask + prompt : nil
        case Self.historyStatusId: return renderedHistoryStatus != nil ? ask + prompt + work + ids.count : nil
        default:
            guard let chrono = ids.lastIndex(of: key) else { return nil }
            return ask + prompt + work + ids.count - 1 - chrono
        }
    }

    /// After a structural batch, a visible cell may still show the row that
    /// used to sit at its index path. Re-assert only those cells.
    private func reconfigureMisplacedVisible() {
        let reversed = reversedCache
        let paths = collectionView.indexPathsForVisibleItems.filter { path in
            guard path.item < reversed.count else { return false }
            return (collectionView.cellForItem(at: path) as? CCBaseCell)?.cacheId != reversed[path.item]
        }
        guard !paths.isEmpty else { return }
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                self.refreshCells(at: paths)
            }
        }
        if raised != nil { collectionView.reloadData() }
    }

    /// Empty rails before the item count can shrink. Stale item 212 on a
    /// 40-row window crashed.
    private func clearInjectRails() {
        guard let layout = collectionView.collectionViewLayout as? CCTranscriptFlowLayout else { return }
        let old = layout.railDecorationIndexPaths
        layout.railIndexGroups = []
        guard !old.isEmpty else { return }
        let ctx = UICollectionViewFlowLayoutInvalidationContext()
        ctx.invalidateDecorationElements(
            ofKind: CCTranscriptFlowLayout.railKind, at: old)
        _ = ObjCExceptionCatcher.catchException {
            self.collectionView.collectionViewLayout.invalidateLayout(with: ctx)
        }
    }

    /// `CCOfficialWindowChrome.reversedIndexGroups` over the row flags: runs
    /// of rail-painting rows, the working row joining a trailing run, mapped
    /// to display indexes. One pass over flags, no id lookups.
    private func railReversedGroups() -> [[Int]] {
        let head = (renderedAsk != nil ? 1 : 0) + (prompt != nil ? 1 : 0) + (working ? 1 : 0)
        let n = rowFlags.count
        var groups: [[Int]] = []
        var current: [Int] = []
        for i in 0..<n {
            if rowFlags[i] & Self.flagRail != 0 {
                current.append(head + n - 1 - i)
            } else if !current.isEmpty {
                groups.append(current)
                current = []
            }
        }
        if !current.isEmpty {
            // The trailing run reaches the newest row: the spinner joins it.
            if working { current.append(head - 1) }
            groups.append(current)
        }
        return groups
    }

    /// One dark rail per file-inject AI group (thinking → tools → reply → stats).
    private func refreshInjectRails() {
        guard let layout = collectionView.collectionViewLayout as? CCTranscriptFlowLayout else { return }
        let groups = CCOfficialWindowChrome.itemIndexGroups(
            railReversedGroups(),
            itemCount: collectionView.numberOfSections > 0
                ? collectionView.numberOfItems(inSection: 0) : reversedCache.count)
        let newGroups = groups.map { ints in ints.map { IndexPath(item: $0, section: 0) } }
        let oldCount = layout.railIndexGroups.count
        layout.railIndexGroups = newGroups
        let maxCount = max(oldCount, newGroups.count)
        guard maxCount > 0 else { return }
        // Flow layout throws if this is a bare UICollectionViewLayoutInvalidationContext
        // ("does not inherit from UICollectionViewFlowLayoutInvalidationContext").
        // Restore-on-launch reload hits this path and aborted the process.
        let ctx = UICollectionViewFlowLayoutInvalidationContext()
        ctx.invalidateDecorationElements(
            ofKind: CCTranscriptFlowLayout.railKind,
            at: (0..<maxCount).map { IndexPath(item: $0, section: 0) })
        let raised = ObjCExceptionCatcher.catchException {
            self.collectionView.collectionViewLayout.invalidateLayout(with: ctx)
        }
        if raised != nil {
            collectionView.collectionViewLayout.invalidateLayout()
        }
    }

    /// Reload the VISIBLE items whose block content changed under a stable id.
    /// Wrapped in the same ObjC-exception self-heal as every other batch mutation.
    /// Re-assert content for ALL currently-visible cells against the settled
    /// index→id mapping. Used after a structural batch update, where a
    /// position shift can leave a reused/inserted cell rendering another row's
    /// content (see the new-session duplicate-bubble root cause at the call site).
    /// Content-only (no relayout); heights are keyed by id and unaffected.
    private func reconfigureAllVisible() {
        let reversed = reversedCache
        let paths = collectionView.indexPathsForVisibleItems.filter { $0.item < reversed.count }
        guard !paths.isEmpty else { return }
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                self.collectionView.reloadItems(at: paths)
            }
        }
        if raised != nil { collectionView.reloadData() }
    }

    private func reconfigureVisible(_ changedIds: Set<String>, reversed: [String]? = nil) {
        guard !changedIds.isEmpty else { return }
        let reversed = reversed ?? reversedCache
        var paths: [IndexPath] = []
        for ip in collectionView.indexPathsForVisibleItems {
            guard ip.item < reversed.count else { continue }
            if changedIds.contains(reversed[ip.item]) { paths.append(ip) }
        }
        guard !paths.isEmpty else { return }
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                self.collectionView.reloadItems(at: paths)
            }
        }
        if raised != nil {
            collectionView.reloadData()
        }
    }

    // MARK: - Public API

    /// Bottom inset (flipped: bottom = contentInset.top). Skips sub-0.5pt updates.
    /// If the view was pinned to the newest message under the OLD inset, re-anchor
    /// the offset to the NEW inset — inset changes alone never move contentOffset,
    /// so a keyboard dismissal would otherwise leave the content floating a
    /// keyboard-height above the compose bar until the next reload.
    func setBottomInset(_ inset: CGFloat) {
        composeInset = inset
        applyInsets()
    }

    override func layoutSubviews() {
        // MIRROR: CodexTranscriptCollectionView.layoutSubviews — a width change
        // (rotation, split view) reflows through the same character anchor as a
        // text-scale change. Capture in the OLD geometry, reflow after super.
        let widthChanged = laidOutWidth > 1 && abs(laidOutWidth - bounds.width) > 1 && !reflowing
        let pinned = !collectionView.transcriptUserControlsScroll && AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y, bottomInset: collectionView.contentInset.top)
        let text = widthChanged && !pinned ? captureTextAnchor() : nil
        let row = widthChanged && !pinned ? TranscriptViewportAnchor.capture(
            in: collectionView, ids: reversedCache,
            flipped: true, excluding: AgentTranscriptScrollPosition.transcriptChromeIds,
            survivingIds: text.map { Set([$0.row]) }) : nil
        laidOutWidth = bounds.width
        super.layoutSubviews()
        historyPager.layoutDidChange()
        applyInsets()
        if widthChanged { reflowPaper(pinned: pinned, textAnchor: text, rowAnchor: row) }
    }

    /// Flipped CV: `contentInset.top` is the visual-BOTTOM (compose) gap. When the
    /// whole conversation is shorter than the viewport, pad that inset by the
    /// leftover space so a short/new session rests just under the header (visual
    /// top) instead of floating at the bottom beneath a big blank. Tall content →
    /// `gap == 0`, identical to the old behavior. The `> 0.5` guard makes this a
    /// no-op once stable. Reconcile after the INNER collection's layout as well:
    /// streaming, folds and refined row heights don't resize the outer UIView,
    /// so its layoutSubviews alone leaves the old short-paper gap in long history.
    private func applyInsets() {
        let viewportH = collectionView.bounds.height
        guard viewportH > 0 else { return }
        let itemCount = collectionView.numberOfSections > 0
            ? collectionView.numberOfItems(inSection: 0) : 0
        let contentH = collectionView.collectionViewLayout.collectionViewContentSize.height
        // Top-align ONLY when every item is already on screen. That is exactly the
        // short conversation we want lifted to the top, AND it guarantees the
        // content height is REAL (all self-sizing cells have been measured) — so
        // we never inflate the inset from a too-small `estimatedItemSize` guess
        // and shove the whole flipped transcript off-screen (the intermittent
        // white screen a manual refresh "fixed", worst for tall tool-result
        // cells). Any other state → gap 0 → plain bottom-anchored scrolling,
        // content always visible. Self-heals: if content was pushed off, no cell
        // is visible → gap 0 → it snaps back and re-measures.
        let allOnScreen = itemCount > 0
            && contentH > 1
            && contentH <= viewportH - composeInset
            && collectionView.indexPathsForVisibleItems.count >= itemCount
        let gap = allOnScreen ? max(0, viewportH - composeInset - contentH) : 0
        let target = composeInset + gap
        guard abs(lastBottomInset - target) > 0.5 else { return }
        let oldInset = lastBottomInset
        lastBottomInset = target
        let wasPinned = !collectionView.transcriptUserControlsScroll && (oldInset < 0 || collectionView.contentOffset.y <= -oldInset + 1)
        collectionView.contentInset.top = target
        // Scrollbar should only clear the compose bar, not the top-align padding.
        collectionView.verticalScrollIndicatorInsets.top = composeInset
        if wasPinned {
            collectionView.setContentOffset(CGPoint(x: 0, y: -target), animated: false)
        }
    }

    func jumpToLatest() {
        historyPager.suspend()
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        collectionView.layoutIfNeeded()
        collectionView.setContentOffset(CGPoint(x: 0, y: -collectionView.contentInset.top), animated: false)
        collectionView.layoutIfNeeded()
        onScroll?(AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: collectionView.contentOffset.y, bottomInset: collectionView.contentInset.top), centeredUserId())
    }

    /// Scroll to the newest item. Flipped: top of flipped space = newest.
    func scrollToBottom(animated: Bool) {
        guard !collectionView.transcriptUserControlsScroll else { return }
        let target = -collectionView.contentInset.top
        collectionView.setContentOffset(CGPoint(x: 0, y: target), animated: animated)
    }

    /// Scroll so the given block's VISUAL top sits at the visual top of the viewport
    /// (mirrors the old SwiftUI `proxy.scrollTo(id, anchor: .top)`).
    ///
    /// The CV is flipped (`scaleY:-1`), so UIKit's scroll-position constants are in
    /// flipped space: flipped `.bottom` == the visual top. We use `.bottom`, then
    /// nudge the offset down by `contentInset.top` (the compose-bar inset, which in
    /// flipped space lives at the visual TOP) so the row isn't tucked under the
    /// sticky header / kept fully visible.
    // Protocol witness (AgentTranscriptView) — anchors the row's visual top.
    func scrollTo(blockId: String, animated: Bool) {
        historyPager.suspend()
        scrollTo(blockId: blockId, animated: animated, center: false)
    }

    func scrollTo(blockId: String, animated: Bool, center: Bool) {
        let reversed = reversedCache
        guard let idx = reversed.firstIndex(of: blockId) else { return }
        let ip = IndexPath(item: idx, section: 0)
        // Centering is symmetric, so the flip doesn't matter and the inset nudge
        // below isn't needed — the row lands mid-viewport.
        if center {
            collectionView.scrollToItem(at: ip, at: .centeredVertically, animated: animated)
            return
        }
        collectionView.scrollToItem(at: ip, at: .bottom, animated: animated)

        // `scrollToItem(.bottom)` ignores contentInset, landing the row flush with
        // the flipped viewport bottom (== visual top), which sits under the sticky
        // bar's inset. Pull the offset toward the visual top so the row clears it.
        // (Flipped space: the inset region is at the top of the content offset range.)
        let inset = collectionView.contentInset.top
        if inset > 0 {
            // Defer one runloop so the scrollToItem layout pass has applied.
            let work = { [weak self] in
                guard let self else { return }
                var off = self.collectionView.contentOffset
                off.y -= inset
                let maxY = max(-inset, self.collectionView.contentSize.height
                    + self.collectionView.contentInset.bottom
                    - self.collectionView.bounds.height)
                off.y = min(max(off.y, -inset), maxY)
                self.collectionView.setContentOffset(off, animated: animated)
            }
            if animated {
                DispatchQueue.main.async(execute: work)
            } else {
                work()
            }
        }
    }

    // MARK: - Expansion

    private func toggleExpanded(_ id: String) {
        let readingIds = reversedCache
        let readingAnchor = TranscriptViewportAnchor.capture(in: collectionView, ids: readingIds, flipped: true,
            excluding: AgentTranscriptScrollPosition.transcriptChromeIds)
        defer { readingAnchor?.restore(in: collectionView, ids: readingIds, flipped: true) }
        if expanded.contains(id) { expanded.remove(id) } else { expanded.insert(id) }
        if let block = blocksById[id], block.toolName == "Agent" || block.subagent != nil {
            onSubagentToggle?(id, expanded.contains(id))
        }
        heightCache.removeValue(forKey: id)

        // Reload just the affected item.
        let reversed = reversedCache
        guard let idx = reversed.firstIndex(of: id) else {
            collectionView.reloadData(); return
        }
        let ip = IndexPath(item: idx, section: 0)
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                collectionView.reloadItems(at: [ip])
            }
        }
        if raised != nil {
            collectionView.reloadData()
        }
    }

    /// The answerable ask cell changed its own intrinsic height (an "Other" field
    /// expanded, or it switched to the submitted state) — drop its cached height
    /// and re-measure that one item. Mirrors `toggleExpanded`'s self-heal.
    func reloadAskCell() {
        let readingIds = reversedCache
        let readingAnchor = TranscriptViewportAnchor.capture(in: collectionView, ids: readingIds, flipped: true,
            excluding: AgentTranscriptScrollPosition.transcriptChromeIds)
        defer { readingAnchor?.restore(in: collectionView, ids: readingIds, flipped: true) }
        heightCache.removeValue(forKey: Self.askId)
        let reversed = reversedCache
        guard let idx = reversed.firstIndex(of: Self.askId) else {
            collectionView.reloadData(); return
        }
        let ip = IndexPath(item: idx, section: 0)
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                collectionView.reloadItems(at: [ip])
            }
        }
        if raised != nil { collectionView.reloadData() }
    }
}

// MARK: - CCHeightCaching

extension CCTranscriptCollectionView: CCHeightCaching {
    func ccCachedHeight(for id: String) -> CGFloat? { heightCache[id] }
    func ccSetCachedHeight(_ h: CGFloat, for id: String) { heightCache[id] = h }
}

// MARK: - Shared reuse-id / configure / sizing

extension CCTranscriptCollectionView {
    /// Drop the cached height for an id so the next layout pass re-measures it.
    /// Mirror of `ChatCollectionView.invalidateHeight`; under explicit sizing the
    /// layout won't pick up a content-growth change unless the stale entry is
    /// cleared first.
    func invalidateHeight(forId id: String) {
        heightCache.removeValue(forKey: id)
    }

    /// Reuse identifier for a reversed-id — shared by `cellForItemAt` and the
    /// sizing pass so the two never drift. Synthetic rows + `blocksById` kind.
    /// AskUserQuestion tool_use is rendered as the read-only ask card.
    private func reuseId(forId id: String, block override: CCBlock? = nil) -> String {
        if id == Self.workingId { return CCWorkingCell.reuseId }
        if id == Self.promptId { return CCPromptCell.reuseId }
        if id == Self.askId { return CCAskQuestionCell.reuseId }
        if id == Self.historyStatusId { return CCTranscriptStatusCell.reuseId }
        guard let block = override ?? blocksById[id] else { return CCSystemCell.reuseId }
        if block.subagent != nil || (block.kind == .toolUse && block.toolName == "Agent") { return CCSubagentCell.reuseId }
        switch block.kind {
        case .user: return CCUserCell.reuseId
        case .assistant: return CCAssistantCell.reuseId
        case .thinking: return CCThinkingCell.reuseId
        case .toolUse:
            return block.toolName == "AskUserQuestion" ? CCAskQuestionCell.reuseId : CCToolUseCell.reuseId
        case .toolResult: return CCToolResultCell.reuseId
        case .image: return block.toolImageCollapsed ? CCToolImageClosedCell.reuseId : CCImageCell.reuseId
        case .system: return CCSystemCell.reuseId
        case .voicePending: return CCVoicePendingCell.reuseId
        }
    }

    /// Configure a cell for a reversed-id. Single source of truth for both the
    /// displayed cell (`cellForItemAt`) and the offscreen sizing cell
    /// (`sizeForItemAt`) so the measured height always matches what is rendered.
    /// Uses `as?` (not `as!`) so a reuse-id/type mismatch degrades gracefully
    /// instead of crashing.
    private func configure(_ cell: UICollectionViewCell, forId id: String, block override: CCBlock? = nil) {
        TranscriptCopyInteraction.configure(on: cell.contentView, text: "")
        (cell as? CCBaseCell)?.cacheId = id
        (cell as? CCBaseCell)?.onSelectText = { [weak self] text in self?.onSelectText?(text) }

        if id == Self.workingId {
            (cell as? CCWorkingCell)?.configure(verbs: spinnerVerbs, tokens: workingTokens, startedAt: workingStartedAt, activity: workingActivity, officialVerb: officialTuiVerb, officialTip: officialTuiTip)
            return
        }
        if id == Self.promptId, let prompt {
            (cell as? CCPromptCell)?.configure(prompt) { [weak self] option in
                self?.onPromptOption?(prompt, option)
            }
            return
        }
        if id == Self.askId, let ask = renderedAsk {
            (cell as? CCAskQuestionCell)?.configureAnswerable(
                ask, presentationQuestions: renderedAskQuestions,
                onSubmit: { [weak self] answers in self?.onAskSubmit?(ask.id, answers) },
                onDismiss: { [weak self] in self?.onAskDismiss?(ask.id) },
                onHeightChanged: { [weak self] in self?.reloadAskCell() }
            )
            return
        }
        if id == Self.historyStatusId, let status = renderedHistoryStatus {
            (cell as? CCTranscriptStatusCell)?.configure(status.duringHistoryFill(historyPager.presentation, engine: .cc))
            (cell as? CCTranscriptStatusCell)?.onTap = { [weak self] in
                self?.retryEarlierHistory()
            }
            return
        }

        guard let block = override ?? blocksById[id] else { return }
        TranscriptCopyInteraction.configure(on: cell.contentView, text: block.text)

        if block.subagent != nil || (block.kind == .toolUse && block.toolName == "Agent") {
            let title = block.toolName == "Agent" ? CCToolUseCell.argSummary(block.text) : CCSubagentCopy.task
            (cell as? CCSubagentCell)?.configure(card: block.subagent, title: title,
                invoking: block.isRunning, observing: block.subagentObservationLive,
                expanded: expanded.contains(id), detail: subagentDetails[id] ?? CCSubagentInlineContent(),
                toggle: { [weak self] in self?.toggleExpanded(id) },
                action: { [weak self] action in self?.onSubagentAction?(id, action) })
            return
        }
        switch block.kind {
        case .user:
            let blockId = block.id
            (cell as? CCUserCell)?.configure(block, expanded: expanded.contains(id), onToggle: { [weak self] in
                self?.toggleExpanded(id)
            }, onRetry: block.failed && block.retryAllowed && block.failureText == nil ? { [weak self] in
                self?.onRetry?(blockId)
            } : nil, onDiscard: block.failed || block.waiting ? { [weak self] in
                self?.onDiscardFailedUser?(blockId)
            } : nil)
        case .assistant:
            (cell as? CCAssistantCell)?.configure(block)
        case .thinking:
            (cell as? CCThinkingCell)?.configure(block, expanded: expanded.contains(id)) { [weak self] in
                self?.toggleExpanded(id)
            }
        case .toolUse:
            // Historical record only. A matching live request owns the single
            // answerable card; transcript content alone cannot authorize input.
            if block.toolName == "AskUserQuestion" {
                (cell as? CCAskQuestionCell)?.configure(block, expanded: expanded.contains(id)) { [weak self] in
                    self?.toggleExpanded(id)
                }
            } else {
                (cell as? CCToolUseCell)?.configure(block, expanded: expanded.contains(id)) { [weak self] in
                    self?.toggleExpanded(id)
                }
            }
        case .toolResult:
            (cell as? CCToolResultCell)?.configure(block, expanded: expanded.contains(id)) { [weak self] in
                self?.toggleExpanded(id)
            }
        case .image where block.toolImageCollapsed:
            let blockId = block.id
            (cell as? CCToolImageClosedCell)?.configure(block) { [weak self] in
                self?.onToolImageOpen?(blockId)
            }
        case .image:
            (cell as? CCImageCell)?.configure(block)
            (cell as? CCImageCell)?.onTap = { [weak self] media in self?.onImageTap?(media) }
            (cell as? CCImageCell)?.onRetry = { [weak self] in self?.onImageRetry?(block.id) }
        case .system:
            (cell as? CCSystemCell)?.configure(block)
        case .voicePending:
            (cell as? CCVoicePendingCell)?.configure()
        }
    }

    /// Usable content width for a cell (collection width minus horizontal section insets).
    private func contentWidth(for layout: UICollectionViewFlowLayout) -> CGFloat {
        let w = collectionView.bounds.width - layout.sectionInset.left - layout.sectionInset.right
        return w > 0 ? w : max(collectionView.bounds.width, 1)
    }

    /// Measure an item's height with an offscreen sizing cell. Routes through the
    /// cell's OWN `preferredLayoutAttributesFitting` (not `contentView`
    /// `systemLayoutSizeFitting` directly) so the assistant cell's table-width
    /// reflow override runs exactly as it does on display — heights stay identical
    /// to the old self-sizing path, just computed without the crash-prone
    /// `_UIFlowLayoutInfo` writeback. The offscreen cell has no host in its
    /// superview chain, so the base cell's `cacheId` lookup falls through to a fresh
    /// measure (we own the cache here).
    private func measuredHeight(forId id: String, width: CGFloat, block: CCBlock? = nil) -> CGFloat {
        if let height = textRowHeight(forId: id, width: width, block: block) { return height }
        let lineKey = oneLineKey(forId: id, width: width, block: block)
        if let lineKey, let height = oneLineHeights[lineKey] { return height }
        let height = templateHeight(forId: id, width: width, block: block)
        if let lineKey { oneLineHeights[lineKey] = height }
        return height
    }

    // MARK: Text rows without a laid-out cell

    /// Text of a row whose height is its text plus fixed chrome: a committed
    /// single-text assistant reply (`CCAssistantCell.textRow`).
    private func textRow(forId id: String, block override: CCBlock? = nil) -> CCAssistantCell.TextRow? {
        guard let block = override ?? blocksById[id], reuseId(forId: id, block: block) == CCAssistantCell.reuseId
        else { return nil }
        return CCAssistantCell.textRow(block)
    }

    private func chrome(for row: CCAssistantCell.TextRow, width: CGFloat) -> CGFloat {
        let level = ChatTextScalePolicy.currentLevel()
        let key = "\(width)|\(row.statsLine != nil)|\(level)|\(textScale)"
        if let cached = textRowChrome[key] { return cached }
        var probe = CCBlock(id: Self.chromeProbeId, kind: .assistant, text: "x", isError: false, streamKey: nil)
        probe.statsLine = row.statsLine
        let cell = templateHeight(forId: Self.chromeProbeId, width: width, block: probe)
        let text = CCTextMeasure.height(CCMarkdownNSRenderer.render("x"), width: width - CCAssistantCell.textInset,
                                        scale: textScale)
        let value = cell - text
        textRowChrome[key] = value
        return value
    }

    private static let chromeProbeId = "cc.chrome-probe"

    /// Rows drawn as one line of fixed fonts with only ASCII text (collapsed
    /// tool calls and results): their height cannot depend on the text, so
    /// one template measurement serves every row with the same key.
    private func oneLineKey(forId id: String, width: CGFloat, block override: CCBlock? = nil) -> String? {
        guard let block = override ?? blocksById[id] else { return nil }
        let rid = reuseId(forId: id, block: block)
        let variant: String?
        switch rid {
        case CCToolResultCell.reuseId:
            variant = CCToolResultCell.oneLineVariant(block, expanded: expanded.contains(id))
        case CCToolUseCell.reuseId:
            variant = CCToolUseCell.oneLineVariant(block, expanded: expanded.contains(id))
        default:
            variant = nil
        }
        guard let variant else { return nil }
        return "\(rid)|\(variant)|\(width)|\(ChatTextScalePolicy.currentLevel())|\(textScale)"
    }

    /// Pixel grid text views snap their fitted height to.
    private var textScale: CGFloat {
        let scale = window?.screen.scale ?? traitCollection.displayScale
        return scale > 0 ? scale : UIScreen.main.scale
    }

    /// Exact height of a text row from its text alone (chat-page
    /// performance): no cell configuration, no Auto Layout pass. nil for every
    /// other row, which measures through its template cell.
    private func textRowHeight(forId id: String, width: CGFloat, block: CCBlock? = nil) -> CGFloat? {
        guard let row = textRow(forId: id, block: block) else { return nil }
        let performance = ContentPerformance.begin(.ccLayout)
        defer { ContentPerformance.end(performance) }
        let text = CCTextMeasure.height(CCMarkdownNSRenderer.render(row.markdown),
                                        width: width - CCAssistantCell.textInset, scale: textScale)
        return CGFloat(ChatCrashProofPolicy.boundedHeight(Double(max(chrome(for: row, width: width) + text, 1))))
    }

    /// Checks only (chat-page performance harness): every cached row height,
    /// however it was measured (text alone, one-line key, the displayed cell
    /// or a template), against a fresh template measurement. Any difference
    /// would make the paper look different.
    func cachedHeightMismatches() -> (checked: Int, mismatched: Int) {
        guard let flow = collectionView.collectionViewLayout as? UICollectionViewFlowLayout,
              collectionView.bounds.width > 1 else { return (0, 0) }
        let width = contentWidth(for: flow)
        var checked = 0, mismatched = 0
        for key in reversedCache {
            guard let cached = heightCache[key] else { continue }
            checked += 1
            if abs(cached - templateHeight(forId: key, width: width)) > 0.01 { mismatched += 1 }
        }
        return (checked, mismatched)
    }

    private func templateHeight(forId id: String, width: CGFloat, block: CCBlock? = nil) -> CGFloat {
        let performance = ContentPerformance.begin(.ccLayout)
        defer { ContentPerformance.end(performance) }
        let rid = reuseId(forId: id, block: block)
        // The streaming row is re-measured on every delta: its own template
        // keeps the previous text laid out, so only the changed tail is typeset.
        let streaming = (block ?? blocksById[id])?.isStreaming == true
        let templateKey = streaming ? rid + ".streaming" : rid
        let cell: CCBaseCell
        if let existing = sizingCells[templateKey] {
            cell = existing
            cell.prepareForReuse()
        } else {
            cell = makeSizingCell(reuseId: rid)
            sizingCells[templateKey] = cell
        }
        prepareSizingCell(cell, width: width)
        configure(cell, forId: id, block: block)
        let attrs = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: 0, section: 0))
        attrs.frame = CGRect(x: 0, y: 0, width: width, height: 1)
        var height: CGFloat = 1
        _ = ObjCExceptionCatcher.catchException {
            cell.contentView.setNeedsLayout()
            cell.contentView.layoutIfNeeded()
            height = cell.preferredLayoutAttributesFitting(attrs).frame.height
        }
        // Same teardown the collection view runs when it recycles a real cell —
        // stops any spinner timer or download the offscreen configure started.
        cell.prepareForReuse()
        return CGFloat(ChatCrashProofPolicy.boundedHeight(Double(max(height, 1))))
    }

    /// Flipped `contentView` must be sized via `bounds`. Setting only `frame`
    /// leaves width ≈ 1, wraps markdown into a viewport of blank, and the
    /// height cache then watchdog-kills on the next enter.
    private func prepareSizingCell(_ cell: CCBaseCell, width: CGFloat) {
        let size = CGSize(width: max(width, 1), height: 1)
        let box = CGRect(origin: .zero, size: size)
        cell.bounds = box
        cell.contentView.bounds = box
        cell.contentView.frame = box
    }

    /// Create the concrete cell type for a reuse-id (offscreen sizing only).
    private func makeSizingCell(reuseId: String) -> CCBaseCell {
        switch reuseId {
        case CCUserCell.reuseId:             return CCUserCell(frame: .zero)
        case CCSubagentCell.reuseId:         return CCSubagentCell(frame: .zero)
        case CCAssistantCell.reuseId:        return CCAssistantCell(frame: .zero)
        case CCThinkingCell.reuseId:         return CCThinkingCell(frame: .zero)
        case CCToolUseCell.reuseId:          return CCToolUseCell(frame: .zero)
        case CCAskQuestionCell.reuseId:      return CCAskQuestionCell(frame: .zero)
        case CCToolResultCell.reuseId:       return CCToolResultCell(frame: .zero)
        case CCImageCell.reuseId:
            let c = CCImageCell(frame: .zero); c.isSizingTemplate = true; return c
        case CCToolImageClosedCell.reuseId:  return CCToolImageClosedCell(frame: .zero)
        case CCSystemCell.reuseId:           return CCSystemCell(frame: .zero)
        case CCVoicePendingCell.reuseId:     return CCVoicePendingCell(frame: .zero)
        case CCWorkingCell.reuseId:          return CCWorkingCell(frame: .zero)
        case CCPromptCell.reuseId:           return CCPromptCell(frame: .zero)
        case CCTranscriptStatusCell.reuseId: return CCTranscriptStatusCell(frame: .zero)
        default:                             return CCSystemCell(frame: .zero)
        }
    }

    private func paperFingerprint(
        blocks: [CCBlock],
        isWorking: Bool,
        prompt: CCPrompt?
    ) -> AgentTranscriptPaintPolicy.PaperFingerprint {
        AgentTranscriptPaintPolicy.PaperFingerprint(
            ids: blocks.map(\.rowKey),
            rowSigs: blocks.map { block in
                AgentTranscriptPaintPolicy.rowSig(
                    id: block.id,
                    kind: String(describing: block.kind),
                    text: block.text,
                    running: block.isRunning,
                    streaming: block.isStreaming,
                    failed: block.failed,
                    extra: "\(block.sentAt?.timeIntervalSince1970 ?? 0)|\(block.handoffConfirmed)|\(block.sending)|\(block.queued)|\(block.waiting)|\(block.mediaUnavailable)|\(block.toolImageCollapsed)|\(block.localImageURL?.lastPathComponent ?? "")|\(block.isError)|\(block.retryAllowed)|\(block.hiddenOnOfficialWindow)|\(block.failureText ?? "")|\(block.failureReason ?? "")|\(block.failureDetail ?? "")|\(block.askAnswers?.description ?? "")|\(block.statsLine ?? "")|\(block.toolName ?? "")|\(block.subagent?.presentationKey ?? "")|\(block.subagentObservationLive)|\(block.media?.thumbUrl ?? "")|\(block.media?.thumbnailUrl ?? "")|\(block.media?.url ?? "")")
            },
            working: isWorking,
            promptId: prompt?.id,
            askId: activeAsk.map { "\($0.id):\($0.submissionRevision)" },
            history: historyStatus.map { "\($0.style)-\($0.text)" })
    }

    private func paintKind(forId id: String) -> AgentTranscriptPaintPolicy.RowKind {
        if id == Self.workingId { return .working }
        if id == Self.promptId { return .prompt }
        if id == Self.askId { return .ask }
        if id == Self.historyStatusId { return .historyStatus }
        switch blocksById[id]?.kind {
        case .user: return .user
        case .assistant: return .assistant
        case .thinking: return .thinking
        case .toolUse: return .toolUse
        case .toolResult: return .toolResult
        case .image: return .image
        case .voicePending: return .voicePending
        case .system, .none: return .system
        }
    }

    /// Offscreen placeholder height. A flow layout asks every row's size on
    /// each pass, so the estimate is remembered per row: copying a 1024-scalar
    /// prefix for each unmeasured row was most of a 5k paper's per-update cost
    /// (measured in a profile). Revalidated by kind, expansion and text length.
    private func estimatedHeight(forId id: String) -> CGFloat {
        let kind = paintKind(forId: id)
        let source = blocksById[id]?.text ?? ""
        let isExpanded = expanded.contains(id)
        let length = source.utf8.count
        if let cached = estimateCache[id], cached.kind == kind, cached.expanded == isExpanded, cached.length == length {
            return cached.height
        }
        let text = String(String.UnicodeScalarView(source.unicodeScalars.prefix(1024)))
        let height = CGFloat(AgentTranscriptPaintPolicy.estimatedHeight(
            kind: kind,
            lineCount: AgentTranscriptPaintPolicy.lineCount(text),
            charCount: text.count,
            expanded: isExpanded))
        // Bounded, but never below the paper: clearing while every row still
        // needs an estimate would recompute all of them on each pass.
        if estimateCache.count > max(Self.retiredRowLimit, ids.count * 2) { estimateCache.removeAll(keepingCapacity: true) }
        estimateCache[id] = (kind, isExpanded, length, height)
        return height
    }
}

// MARK: - UICollectionViewDataSource

extension CCTranscriptCollectionView: UICollectionViewDataSource {
    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
        ids.count
            + (working ? 1 : 0)
            + (prompt == nil ? 0 : 1)
            + (renderedAsk == nil ? 0 : 1)
            + (renderedHistoryStatus == nil ? 0 : 1)
    }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        let reversed = reversedCache
        guard indexPath.item < reversed.count else {
            // Data-source race: return an empty system cell instead of crashing.
            return collectionView.dequeueReusableCell(withReuseIdentifier: CCSystemCell.reuseId, for: indexPath)
        }
        let id = reversed[indexPath.item]
        let cell = collectionView.dequeueReusableCell(withReuseIdentifier: reuseId(forId: id), for: indexPath)
        configure(cell, forId: id)
        return cell
    }
}

// MARK: - UICollectionViewDelegateFlowLayout

extension CCTranscriptCollectionView: UICollectionViewDelegateFlowLayout {
    func collectionView(_ collectionView: UICollectionView, layout collectionViewLayout: UICollectionViewLayout, sizeForItemAt indexPath: IndexPath) -> CGSize {
        Self.sizeQueries &+= 1
        let flow = collectionViewLayout as? UICollectionViewFlowLayout
        let rawWidth = collectionView.bounds.width
        // Width not established yet — measuring at ~1pt wraps text to a
        // screen-tall height and poisons the cache. Match Codex: provisional
        // height, no cache write.
        guard rawWidth > 1 else { return CGSize(width: 1, height: 44) }
        if abs(rawWidth - cachedWidth) > 1 {
            heightCache.removeAll()
            lastPaper = nil
            cachedWidth = rawWidth
        }
        let width = flow.map { contentWidth(for: $0) } ?? rawWidth
        let reversed = reversedCache
        guard indexPath.item < reversed.count else { return CGSize(width: width, height: 1) }
        let id = reversed[indexPath.item]
        if let cached = heightCache[id] {
            return CGSize(
                width: width,
                height: CGFloat(ChatCrashProofPolicy.boundedHeight(Double(cached)))
            )
        }
        if visibleMeasurementIds.contains(id) || AgentTranscriptPaintPolicy.shouldExactMeasure(
            reversedIndex: indexPath.item,
            visibleLowerBound: nil,
            visibleUpperBound: nil)
        {
            let height = measuredHeight(forId: id, width: width)
            heightCache[id] = height
            return CGSize(width: width, height: height)
        }
        // Offscreen only: the flow layout measures the viewport before publishing frames.
        return CGSize(width: width, height: estimatedHeight(forId: id))
    }
}

// MARK: - UICollectionViewDelegate

extension CCTranscriptCollectionView: UICollectionViewDelegate {
    /// Load-earlier trigger: in a flipped list the OLDEST rows sit at the HIGHEST
    /// data-source indices, so approaching the end of the section = scrolling up
    /// toward the start of history. Mirrors the main chat's load-more cell at
    /// `reversed.count` (`ChatCollectionView`). The model de-dupes concurrent calls
    /// (`isLoadingOlder`), so a fire on every near-oldest cell is harmless.
    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        historyPager.scrolled()
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        historyPager.scrolled()
        let atBottom = AgentTranscriptScrollPosition.isPinnedToBottom(
            offsetY: scrollView.contentOffset.y,
            bottomInset: scrollView.contentInset.top
        )
        onScroll?(atBottom, centeredUserId())
        evaluateWindow()
        schedulePrefetch()
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        historyPager.userBeganDragging()
        onUserDrag?()
    }

    /// Midline pin: a user bubble below mid-screen is not current. Every
    /// loaded user boundary counts, so a long answer cannot steal a newer
    /// prompt. Display position grows with age, so "passed the midline" is
    /// monotonic over user rows: binary search the newest one that passed
    /// instead of laying out every user row on each scroll step.
    private func centeredUserId() -> String? {
        let users: [Int]
        if let cached = userRowsCache {
            users = cached
        } else {
            users = rowFlags.indices.filter { rowFlags[$0] & Self.flagUser != 0 }
            userRowsCache = users
        }
        guard let first = users.first else {
            readingOwner = hasOlder ? .beforeWindow : .noQuestion
            return nil
        }
        let head = (renderedAsk != nil ? 1 : 0) + (prompt != nil ? 1 : 0) + (working ? 1 : 0)
        let n = ids.count
        let inset = collectionView.contentInset.top
        let itemCount = collectionView.numberOfSections > 0 ? collectionView.numberOfItems(inSection: 0) : 0
        func passed(_ chrono: Int) -> Bool {
            let index = head + n - 1 - chrono
            guard index < itemCount,
                  let attrs = collectionView.layoutAttributesForItem(at: IndexPath(item: index, section: 0)) else { return false }
            return AgentStickyLocatePolicy.isAtOrAboveMidpoint(
                visualTopY: Double(attrs.frame.maxY),
                contentOffsetY: Double(collectionView.contentOffset.y),
                viewportHeight: Double(collectionView.bounds.height),
                bottomInset: Double(inset))
        }
        var low = 0, high = users.count - 1, newest: Int?
        while low <= high {
            let mid = (low + high) / 2
            if passed(users[mid]) { newest = users[mid]; low = mid + 1 } else { high = mid - 1 }
        }
        let firstId = ids[first]
        let passedIds = newest.map { Set([ids[$0]]) } ?? []
        let reading = AgentStickyLocatePolicy.readingUserId(
            userIdsOldestFirst: newest.map { $0 == first ? [firstId] : [firstId, ids[$0]] } ?? [firstId],
            passedMidpoint: passedIds,
            hasOlder: hasOlder)
        readingOwner = reading.map { .row($0) } ?? .beforeWindow
        return reading
    }
}

// MARK: - Claude Code spinner verb vocabulary

/// Claude Code's working-row verb list. Codex owns a separate transcript view
/// and model with its own Codex TUI vocabulary.
enum CCSpinnerVerbs {
    /// Claude Code's spinner verbs (the terminal picks one of these at random;
    /// we rotate through the same list so the phone reads like the Mac).
    /// Extracted verbatim from the claude CLI 2.1.170 word list — the terminal's
    /// pick is process-local randomness that never reaches the jsonl/stream, so
    /// word-for-word sync is impossible; same-vocabulary is the parity target.
    /// Re-extract after claude upgrades so the vocabulary does not drift.
    static let claude: [String] = [
        "Accomplishing", "Actioning", "Actualizing", "Architecting", "Baking", "Beaming",
        "Beboppin'", "Befuddling", "Billowing", "Blanching", "Bloviating", "Boogieing",
        "Boondoggling", "Booping", "Bootstrapping", "Brewing", "Bunning", "Burrowing",
        "Calculating", "Canoodling", "Caramelizing", "Cascading", "Catapulting", "Cerebrating",
        "Channeling", "Channelling", "Choreographing", "Churning", "Clauding", "Coalescing",
        "Cogitating", "Combobulating", "Composing", "Computing", "Concocting", "Considering",
        "Contemplating", "Cooking", "Crafting", "Creating", "Crunching", "Crystallizing",
        "Cultivating", "Deciphering", "Deliberating", "Determining", "Dilly-dallying",
        "Discombobulating", "Doing", "Doodling", "Drizzling", "Ebbing", "Effecting",
        "Elucidating", "Embellishing", "Enchanting", "Envisioning", "Evaporating",
        "Fermenting", "Fiddle-faddling", "Finagling", "Flambéing", "Flibbertigibbeting",
        "Flowing", "Flummoxing", "Fluttering", "Forging", "Forming", "Frolicking",
        "Frosting", "Gallivanting", "Galloping", "Garnishing", "Generating", "Gesticulating",
        "Germinating", "Gitifying", "Grooving", "Gusting", "Harmonizing", "Hashing",
        "Hatching", "Herding", "Honking", "Hullaballooing", "Hyperspacing", "Ideating",
        "Imagining", "Improvising", "Incubating", "Inferring", "Infusing", "Ionizing",
        "Jitterbugging", "Julienning", "Kneading", "Leavening", "Levitating", "Lollygagging",
        "Manifesting", "Marinating", "Meandering", "Metamorphosing", "Misting", "Moonwalking",
        "Moseying", "Mulling", "Mustering", "Musing", "Nebulizing", "Nesting", "Newspapering",
        "Noodling", "Nucleating", "Orbiting", "Orchestrating", "Osmosing", "Perambulating",
        "Percolating", "Perusing", "Philosophising", "Photosynthesizing", "Pollinating",
        "Pondering", "Pontificating", "Pouncing", "Precipitating", "Prestidigitating",
        "Processing", "Proofing", "Propagating", "Puttering", "Puzzling", "Quantumizing",
        "Razzle-dazzling", "Razzmatazzing", "Recombobulating", "Reticulating", "Roosting",
        "Ruminating", "Sautéing", "Scampering", "Schlepping", "Scurrying", "Seasoning",
        "Shenaniganing", "Shimmying", "Simmering", "Skedaddling", "Sketching", "Slithering",
        "Smooshing", "Sock-hopping", "Spelunking", "Spinning", "Sprouting", "Stewing",
        "Sublimating", "Swirling", "Swooping", "Symbioting", "Synthesizing", "Tempering",
        "Thinking", "Thundering", "Tinkering", "Tomfoolering", "Topsy-turvying",
        "Transfiguring", "Transmuting", "Twisting", "Undulating", "Unfurling", "Unravelling",
        "Vibing", "Waddling", "Wandering", "Warping", "Whatchamacalliting", "Whirlpooling",
        "Whirring", "Whisking", "Wibbling", "Working", "Wrangling", "Zesting", "Zigzagging",
    ]
}

// MARK: - Working spinner cell

/// Terminal-parity status row — `✻ Vibing… (21s · ↓ 585 tokens)`, mirroring the
/// line Claude Code renders above the input box while a turn runs: the
/// asterisk pulse animation, a verb from Claude's word list (injected
/// via configure),
/// elapsed seconds and the live token count. Animation + the once-a-second
/// refresh ride the shared `CCSpinnerLabel`; it self-stops off-window and on reuse.
private final class CCWorkingCell: CCBaseCell {
    static let reuseId = "CCWorkingCell"

    /// Engine vocabulary — set on configure (reused cells get re-injected).
    private var verbs: [String] = CCSpinnerVerbs.claude
    /// Keep one verb for this many seconds before rotating (the terminal also
    /// swaps words mid-turn, just not every frame).
    private static let verbHoldSecs = 20

    private let spinner = CCSpinnerLabel()
    private let textLabel = UILabel()
    private var tokens: Int?
    private var startedAt: Date?
    /// Current activity description (in-flight tool name) — the freshness
    /// segment between verb and parenthetical: `Vibing… · Read (21s)`.
    private var activity: String?
    /// When the token count last moved — drives the ↓/↑ arrow flip below.
    private var lastTokensChange: Date?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        spinner.glyphs = CCSpinnerLabel.asterisk
        spinner.font = ChatPaperTypography.mono(13, weight: .bold)
        spinner.textColor = CCTermUI.tan
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.setContentHuggingPriority(.required, for: .horizontal)
        spinner.setContentCompressionResistancePriority(.required, for: .horizontal)
        spinner.onSecondTick = { [weak self] in self?.refreshText() }
        contentView.addSubview(spinner)

        textLabel.font = ChatPaperTypography.mono(12)
        textLabel.numberOfLines = 0
        textLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(textLabel)

        NSLayoutConstraint.activate([
            spinner.topAnchor.constraint(equalTo: contentView.topAnchor),
            spinner.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            spinner.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            textLabel.topAnchor.constraint(equalTo: spinner.topAnchor),
            textLabel.leadingAnchor.constraint(equalTo: spinner.trailingAnchor, constant: 8),
            textLabel.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor),
            textLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
    }

    private var officialVerb: String?
    private var officialTip: String?

    func configure(verbs: [String], tokens: Int?, startedAt: Date?, activity: String?, officialVerb: String? = nil, officialTip: String? = nil) {
        if !verbs.isEmpty { self.verbs = verbs }
        if let t = tokens, t != self.tokens { lastTokensChange = Date() }
        self.tokens = tokens
        self.startedAt = startedAt
        self.activity = activity
        self.officialVerb = officialVerb
        self.officialTip = officialTip
        refreshText()
        spinner.isAnimating = true
    }

    /// `Vibing… (21s · ↓ 585 tokens)` — verb tinted like the terminal's accent,
    /// the parenthetical dimmed. The verb is seeded by the turn start and held
    /// for `verbHoldSecs`, so reconfigures don't reshuffle it. Width changes
    /// don't need a re-measure: single line inside flexible constraints.
    private func refreshText() {
        let secs = startedAt.map { max(0, Int(Date().timeIntervalSince($0))) } ?? 0
        let seed = Int((startedAt ?? .distantPast).timeIntervalSince1970)
        let pool = verbs.isEmpty ? CCSpinnerVerbs.claude : verbs
        let idx = (abs(seed) &+ secs / Self.verbHoldSecs) % pool.count
        let verb = officialVerb?.isEmpty == false ? officialVerb! : pool[idx]

        var parts: [String] = []
        if secs >= 1 { parts.append(CCOfficialWindowChrome.formatElapsedSeconds(secs)) }
        if let t = tokens {
            // Terminal parity: the CLI status line flips the arrow by activity —
            // ↓ while output streams in, ↑ while waiting on the API/tools
            // (cli 2.1.170: `progress.lastActivity ? arrowDown : arrowUp`).
            // Approximated as "token count moved within the last 3s".
            let streaming = lastTokensChange.map { Date().timeIntervalSince($0) < 3 } ?? false
            let arrow = streaming ? "↓" : "↑"
            parts.append(t >= 1000
                ? String(format: "%@ %.1fk tokens", arrow, Double(t) / 1000)
                : "\(arrow) \(t) tokens")
        }

        let line = NSMutableAttributedString(
            string: "\(verb)…",
            attributes: [.font: ChatPaperTypography.mono(12), .foregroundColor: CCTermUI.tan])
        if let activity, !activity.isEmpty {
            line.append(NSAttributedString(
                string: " · \(activity)",
                attributes: [.font: ChatPaperTypography.mono(12), .foregroundColor: CCTermUI.dim]))
        }
        if let officialTip, !officialTip.isEmpty {
            line.append(NSAttributedString(
                string: "\nTip: \(officialTip)",
                attributes: [.font: ChatPaperTypography.mono(12), .foregroundColor: CCTermUI.dim]))
        }
        if !parts.isEmpty {
            line.append(NSAttributedString(
                string: " (\(parts.joined(separator: " · ")))",
                attributes: [.font: ChatPaperTypography.mono(12), .foregroundColor: CCTermUI.dim]))
        }
        textLabel.attributedText = line
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        spinner.isAnimating = false
        startedAt = nil
        tokens = nil
        activity = nil
        lastTokensChange = nil
    }
}

// MARK: - File-inject spanning rail

/// One decoration per inject AI group. Unions thinking + tools + reply + stats
/// so the bar is continuous across the 9pt row gaps.
final class CCInjectRailDecoration: UICollectionReusableView {
    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = CCTermUI.hiddenRail
        layer.cornerRadius = 1.5
        isUserInteractionEnabled = false
    }
    required init?(coder: NSCoder) { fatalError() }
}

final class CCTranscriptFlowLayout: SafeChatFlowLayout {
    static let railKind = "cc-inject-rail"

    /// Measures the given rows that have no exact height yet; returns those rows.
    var prepareRows: (([IndexPath]) -> [IndexPath])?
    var isRowPrepared: ((IndexPath) -> Bool)?
    private var preparingRows = false

    override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool { true }

    /// No historical ink is drawn into an estimated-height box. Preserve the
    /// visual beginning (maxY on this flipped paper) while the frontier grows.
    override func prepare() {
        super.prepare()
        guard !preparingRows, let cv = collectionView, cv.bounds.width > 1,
              cv.bounds.height > 1, let prepareRows else { return }
        preparingRows = true
        defer { preparingRows = false }
        while true {
            let viewport = cv.bounds
            let near = viewport.insetBy(dx: 0, dy: -viewport.height * 0.5)
            let attributes = (super.layoutAttributesForElements(in: near) ?? [])
                .filter { $0.representedElementCategory == .cell }
            let visible = attributes.filter { $0.frame.intersects(viewport) }
            let settled = visible.filter { isRowPrepared?($0.indexPath) == true }
            let anchor = (settled.isEmpty ? visible : settled)
                .max { $0.frame.maxY < $1.frame.maxY }
            let path = anchor?.indexPath
            let oldTop = anchor?.frame.maxY
            // Each successful pass caches at least one previously unmeasured
            // row. Offscreen history is never walked; stop when frontier settles.
            let measured = prepareRows(attributes.map(\.indexPath))
            guard !measured.isEmpty else { break }
            // Re-query only the rows just measured. Invalidating every row's
            // delegate metrics here asked sizeForItemAt for the whole paper on
            // each scroll step that revealed an unmeasured row.
            let context = UICollectionViewFlowLayoutInvalidationContext()
            context.invalidateItems(at: measured)
            super.invalidateLayout(with: context)
            super.prepare()
            if cv.contentOffset.y > -cv.contentInset.top + 1,
               let path, let oldTop,
               let newTop = super.layoutAttributesForItem(at: path)?.frame.maxY {
                let lower = -cv.contentInset.top
                let upper = max(lower, collectionViewContentSize.height - cv.bounds.height + cv.contentInset.bottom)
                cv.contentOffset.y = min(max(cv.contentOffset.y + newTop - oldTop, lower), upper)
            }
        }
    }


    /// Each inner array is the flipped index paths that share one rail.
    var railIndexGroups: [[IndexPath]] = []

    var railDecorationIndexPaths: [IndexPath] {
        (0..<railIndexGroups.count).map { IndexPath(item: $0, section: 0) }
    }

    override init() {
        super.init()
        register(CCInjectRailDecoration.self, forDecorationViewOfKind: Self.railKind)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        var attrs = super.layoutAttributesForElements(in: rect) ?? []
        for index in railIndexGroups.indices {
            if let rail = railAttributes(group: index), rail.frame.intersects(rect) {
                attrs.append(rail)
            }
        }
        return attrs
    }

    override func layoutAttributesForDecorationView(
        ofKind elementKind: String,
        at indexPath: IndexPath
    ) -> UICollectionViewLayoutAttributes? {
        guard elementKind == Self.railKind else {
            return super.layoutAttributesForDecorationView(ofKind: elementKind, at: indexPath)
        }
        return railAttributes(group: indexPath.item)
    }

    private func railAttributes(group: Int) -> UICollectionViewLayoutAttributes? {
        guard railIndexGroups.indices.contains(group) else { return nil }
        let itemCount = collectionView.map { cv in
            cv.numberOfSections > 0 ? cv.numberOfItems(inSection: 0) : 0
        } ?? 0
        var union: CGRect?
        for indexPath in railIndexGroups[group] {
            guard indexPath.item >= 0, indexPath.item < itemCount else { continue }
            guard let item = super.layoutAttributesForItem(at: indexPath) else { continue }
            union = union.map { $0.union(item.frame) } ?? item.frame
        }
        guard let frame = union, frame.height > 0 else { return nil }
        let attrs = UICollectionViewLayoutAttributes(
            forDecorationViewOfKind: Self.railKind,
            with: IndexPath(item: group, section: 0))
        attrs.frame = CGRect(
            x: frame.minX - CCOfficialWindowChrome.railOutset,
            y: frame.minY,
            width: CCOfficialWindowChrome.railWidth,
            height: frame.height)
        attrs.zIndex = -1
        return attrs
    }
}
