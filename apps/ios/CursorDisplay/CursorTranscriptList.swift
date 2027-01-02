import ImageIO
import SwiftUI
import UIKit

// Ported from the production Cursor paper (`CursorTranscriptList.swift`):
// the sticky locate bar, the unflipped collection with its bounded window,
// tiled committed replies, the official Cursor Agent rows and the image
// thumbnails. The production SwiftUI wrapper, crash-report and read-receipt
// hooks, the localhost preview and the production media cache are not part
// of it: images load through the session protocol (CCMediaLoader) and links
// to the computer's loopback address are inert on the phone.

/// Links to the computer's own loopback address only resolve on the computer.
enum CursorLoopbackLink {
    static func isLoopback(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
            || host == "0.0.0.0" || host.hasSuffix(".localhost") || host.hasPrefix("127.")
    }
}

/// Production `AgentStickyLocateChrome`, kept with the Cursor paper.
enum CursorStickyLocateChrome {
    static let backgroundColor = NextingTheme.adaptiveUIColor(0xE8E8E8, 0x26292E)

    static func apply(header: UIView, question: UILabel, scope: UIImageView) {
        header.backgroundColor = backgroundColor
        question.font = .monospacedSystemFont(ofSize: AgentSessionSwitcherChrome.locateFontSize, weight: .regular)
        question.textColor = NextingTheme.uiTextPrimary
        question.numberOfLines = 1
        question.lineBreakMode = .byTruncatingTail
        scope.image = UIImage(lucide: "scope")
        scope.tintColor = NextingTheme.uiTextTertiary
        scope.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: AgentSessionSwitcherChrome.locateIconSize)
        scope.contentMode = .scaleAspectFit
    }
}

extension UIButton {
    /// Production jump-to-latest colors: light fill in light mode, white in dark.
    func applyCursorJumpButtonColors(lightFill: UIColor, lightTint: UIColor) {
        backgroundColor = UIColor { traits in
            traits.userInterfaceStyle == .dark ? .white : lightFill.resolvedColor(with: traits)
        }
        tintColor = UIColor { traits in
            traits.userInterfaceStyle == .dark ? .black : lightTint.resolvedColor(with: traits)
        }
        layer.borderWidth = 0.5
        nextingBorderColor(NextingTheme.adaptiveUIColor(0x1A1A1A, 0x000000, lightAlpha: 0.08, darkAlpha: 0))
    }
}

extension CursorTranscriptPresentation.CursorPaintedMedia {
    /// The session protocol's image reference for this thumbnail.
    var transcriptMedia: CCTranscriptMedia {
        var media = CCTranscriptMedia(mediaId: mediaId, url: url ?? fullUrl, filename: filename, mimeType: mimeType)
        media.thumbUrl = thumbUrl ?? thumbnailUrl
        media.thumbMediaId = thumbMediaId ?? thumbnailMediaId
        media.encrypted = encrypted
        media.e2eSessionId = e2eSessionId
        media.width = width
        media.height = height
        return media
    }
}

/// Codex-style paper page: sticky locate UILabel + collection. Scroll never
/// leaves UIKit.
final class CursorSessionPaperView: UIView {
    /// Items the collection itself holds, and the items of the rendered rows
    /// (tests compare the two).
    var displayedItemCount: Int { collection.displayedItemCount }
    var renderedItemCount: Int { collection.renderedItemCount }
    var onHistoryPreparationChange: (() -> Void)?
    var hasVisibleHistory: Bool { collection.hasVisibleHistory }
    var historyPreparationPresentation: ChatHistoryFillPolicy.Presentation { collection.historyFillPresentation }
    func retryHistoryPreparation() { collection.retryEarlierHistory() }
    var fillInitialHistory = false { didSet { collection.fillInitialHistory = fillInitialHistory } }
    var isPreparingHistory: Bool { collection.isPreparingHistory }
    var historyCursor: String = "" { didSet { collection.historyCursor = historyCursor } }
    var onLoadHistoryPage: (() async -> TranscriptHistoryPager.Result)? {
        didSet { collection.onLoadHistoryPage = onLoadHistoryPage }
    }
    var onNeedOlder: (() -> Void)? {
        didSet { collection.onNeedOlder = onNeedOlder }
    }
    var onReveal: ((String) -> Void)?
    var onCopy: ((String) -> Void)? {
        didSet { collection.onCopy = onCopy }
    }
    var onReadFull: ((String) -> Void)? {
        didSet { collection.onReadFull = onReadFull }
    }
    var onRetryFailedUser: ((String) -> Void)? {
        didSet { collection.onRetryFailedUser = onRetryFailedUser }
    }
    var onDiscardFailedUser: ((String) -> Void)? {
        didSet { collection.onDiscardFailedUser = onDiscardFailedUser }
    }
    var onOpenChanges: (() -> Void)? {
        didSet { collection.onOpenChanges = onOpenChanges }
    }
    var onImageTap: ((CursorTranscriptPresentation.CursorPaintedMedia) -> Void)? {
        didSet { collection.onImageTap = onImageTap }
    }
    var onLocalhostLink: ((String, URL) -> Bool)? {
        didSet { collection.onLocalhostLink = onLocalhostLink }
    }
    var onUserScrollEnded: (() -> Void)? {
        didSet { collection.onUserScrollEnded = onUserScrollEnded }
    }
    var hasOlder = false {
        didSet { collection.hasOlder = hasOlder }
    }
    var isUserScrolling: Bool { collection.isUserScrolling }
    /// Bounded paper window.
    var onWindowRequest: ((CursorTranscriptCollectionView.WindowRequest) -> Void)? {
        didSet { collection.onWindowRequest = onWindowRequest }
    }
    /// Back to bottom while the paper is away from the newest rows: true when
    /// the model replaced the window with the newest part.
    var onReanchorLatest: (() -> Bool)? {
        didSet { collection.onReanchorLatest = onReanchorLatest }
    }
    var windowDetached = false { didSet { collection.windowDetached = windowDetached } }
    var canAttachOlderLocal = false { didSet { collection.canAttachOlderLocal = canAttachOlderLocal } }
    func scrollToLatest(animated: Bool) { collection.scrollToLatest(animated: animated) }
    func shrinkForMemoryWarning() { collection.shrinkForMemoryWarning() }
    func readingProbe() -> (id: String, y: CGFloat)? { collection.readingProbe() }
    func readingY(of id: String) -> CGFloat? { collection.readingY(of: id) }

    private let stickyHeader = UIView()
    private let stickyQuestion = UILabel()
    private let stickyScope = UIImageView()
    private var stickyHeaderHeight: NSLayoutConstraint!
    private let degradedBanner = UILabel()
    private var degradedHeight: NSLayoutConstraint!
    private let collection = CursorTranscriptCollectionView()
    private var requestedLoading = false
    private var requestedHistoryStatus: AgentTranscriptStatus?
    private var sourceNotice: String?
    private var olderFailure: String?
    /// Retry from the empty-paper failure entry.
    var onRetryHistory: (() -> Void)?
    private let loadingBox = UIStackView()
    private let loadingSpinner = UIActivityIndicatorView(style: .medium)
    private let loadingLabel = UILabel()
    private var userTurns: [CursorTranscriptBlock] = []
    private var activeQuestionId: String?
    private var renderedStickyId: String?
    private var pendingLocateId: String?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = NextingTheme.uiPaper
        isOpaque = true
        setupStickyHeader()
        setupDegradedBanner()
        setupLoading()
        collection.translatesAutoresizingMaskIntoConstraints = false
        collection.onHistoryFillChange = { [weak self] in
            self?.refreshHistoryBanner()
            self?.onHistoryPreparationChange?()
        }
        collection.onUserNavigation = { [weak self] in self?.pendingLocateId = nil }
        collection.onPinnedUser = { [weak self] id in
            self?.updateActiveQuestion(id)
        }
        addSubview(collection)
        NSLayoutConstraint.activate([
            stickyHeader.topAnchor.constraint(equalTo: topAnchor),
            stickyHeader.leadingAnchor.constraint(equalTo: leadingAnchor),
            stickyHeader.trailingAnchor.constraint(equalTo: trailingAnchor),
            degradedBanner.topAnchor.constraint(equalTo: stickyHeader.bottomAnchor),
            collection.topAnchor.constraint(equalTo: degradedBanner.bottomAnchor),
            collection.leadingAnchor.constraint(equalTo: leadingAnchor),
            collection.trailingAnchor.constraint(equalTo: trailingAnchor),
            collection.bottomAnchor.constraint(equalTo: bottomAnchor),
            loadingBox.widthAnchor.constraint(lessThanOrEqualTo: collection.widthAnchor, constant: -32),
            loadingBox.centerXAnchor.constraint(equalTo: collection.centerXAnchor),
            loadingBox.centerYAnchor.constraint(equalTo: collection.centerYAnchor),
        ])
        bringSubviewToFront(loadingBox)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func setBottomInset(_ inset: CGFloat) {
        collection.setBottomInset(inset)
    }

    func reload(
        rows: [CursorTranscriptPresentation.Row],
        forceFollow: Bool,
        lastAssistantId: String?,
        changesLabel: String?,
        hasFooter: Bool,
        footerToken: String,
        footer: AnyView
    ) {
        collection.reload(
            rows: rows,
            forceFollow: forceFollow,
            lastAssistantId: lastAssistantId,
            changesLabel: changesLabel,
            hasFooter: hasFooter,
            footerToken: footerToken,
            footer: footer)
    }

    func setUserTurns(_ turns: [CursorTranscriptBlock]) {
        userTurns = turns
        refreshStickyHeader()
    }

    func setDegraded(_ degraded: Bool) {
        // Connection health belongs to the header; background catch-up does
        // not add a second status surface above the already readable paper.
        refreshHistoryBanner()
    }

    func setLoading(_ loading: Bool) {
        requestedLoading = loading
        refreshHistoryBanner()
    }

    func setHistoryStatus(_ status: AgentTranscriptStatus?, hasContent: Bool) {
        requestedHistoryStatus = status
        refreshHistoryBanner()
    }

    func setOlderFailure(_ text: String?) {
        guard olderFailure != text else { return }
        olderFailure = text
        refreshHistoryBanner()
    }

    func setSourceNotice(_ notice: String?) {
        guard sourceNotice != notice else { return }
        sourceNotice = notice
        refreshHistoryBanner()
    }

    private func refreshHistoryBanner() {
        let state = collection.historyFillPresentation
        let hasContent = collection.hasVisibleHistory
        var status = state == .idle ? nil
            : AgentTranscriptStatus(style: .info, text: "").duringHistoryFill(state)
        // A failed upward read names its real reason; tapping retries it.
        if state == .failed, let olderFailure { status = .init(style: .error, text: olderFailure) }
        // The top status slot: an active upward fill owns it; otherwise readable
        // paper that the computer no longer has says it is the phone's copy.
        let bannerText = status?.text ?? (hasContent ? sourceNotice : nil)
        degradedBanner.text = bannerText
        degradedBanner.isHidden = bannerText == nil
        degradedHeight.isActive = bannerText == nil
        degradedBanner.isUserInteractionEnabled = state == .failed
        // Source rows are not yet readable while the first complete batch is staged.
        // Keep the existing empty-paper feedback until native publication succeeds.
        let emptyStatus = !hasContent && state == .idle ? requestedHistoryStatus : nil
        let loading = !hasContent && (state == .loading || (state == .idle && requestedLoading))
        loadingBox.isHidden = !loading && emptyStatus == nil
        loadingBox.isUserInteractionEnabled = !loading && emptyStatus?.style == .error
        loadingLabel.text = emptyStatus?.text ?? L10n.Cursor.paperLoading
        loadingLabel.textColor = CursorHistoryStatusChrome.emptyPaperUsesPrimaryInk(isError: emptyStatus?.style == .error)
            ? CursorPaperChrome.textPrimary : CursorPaperChrome.textTertiary
        loadingLabel.numberOfLines = 0
        if loading || emptyStatus?.style == .loading { loadingSpinner.startAnimating() }
        else { loadingSpinner.stopAnimating() }

    }

    @objc private func retryEarlierHistory() { collection.retryEarlierHistory() }
    @objc private func retryHistoryTapped() { onRetryHistory?() }

    func finishPendingLocate() {
        guard let id = pendingLocateId else { return }
        pendingLocateId = nil
        collection.scrollToRow(id: id)
    }

    private func setupStickyHeader() {
        stickyHeader.translatesAutoresizingMaskIntoConstraints = false
        stickyHeader.clipsToBounds = true
        addSubview(stickyHeader)
        stickyQuestion.translatesAutoresizingMaskIntoConstraints = false
        stickyHeader.addSubview(stickyQuestion)
        stickyScope.translatesAutoresizingMaskIntoConstraints = false
        CursorStickyLocateChrome.apply(header: stickyHeader, question: stickyQuestion, scope: stickyScope)
        stickyScope.setContentHuggingPriority(.required, for: .horizontal)
        stickyScope.setContentCompressionResistancePriority(.required, for: .horizontal)
        stickyHeader.addSubview(stickyScope)
        let tap = UITapGestureRecognizer(target: self, action: #selector(stickyTapped))
        stickyHeader.addGestureRecognizer(tap)
        stickyHeader.isUserInteractionEnabled = true
        stickyHeader.accessibilityLabel = L10n.isZh ? "定位到这条消息" : "Locate this message"
        stickyHeader.isAccessibilityElement = true
        NSLayoutConstraint.activate([
            stickyQuestion.leadingAnchor.constraint(equalTo: stickyHeader.leadingAnchor, constant: NextingTheme.spacingLG),
            stickyQuestion.topAnchor.constraint(equalTo: stickyHeader.topAnchor, constant: 8),
            stickyQuestion.bottomAnchor.constraint(equalTo: stickyHeader.bottomAnchor, constant: -8),
            stickyScope.leadingAnchor.constraint(equalTo: stickyQuestion.trailingAnchor, constant: 8),
            stickyScope.trailingAnchor.constraint(equalTo: stickyHeader.trailingAnchor, constant: -NextingTheme.spacingLG),
            stickyScope.topAnchor.constraint(equalTo: stickyHeader.topAnchor, constant: 9),
        ])
        stickyHeaderHeight = stickyHeader.heightAnchor.constraint(equalToConstant: 0)
        stickyHeaderHeight.priority = .required
        stickyHeaderHeight.isActive = true
        stickyHeader.isHidden = true
    }

    private func setupLoading() {
        loadingBox.translatesAutoresizingMaskIntoConstraints = false
        loadingBox.axis = .vertical
        loadingBox.alignment = .center
        loadingBox.spacing = 10
        loadingBox.isHidden = true
        loadingBox.isUserInteractionEnabled = false
        loadingBox.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(retryHistoryTapped)))
        loadingSpinner.color = CursorPaperChrome.textTertiary
        loadingSpinner.hidesWhenStopped = true
        loadingLabel.text = L10n.Cursor.paperLoading
        loadingLabel.font = ChatPaperTypography.system(13)
        loadingLabel.textColor = CursorPaperChrome.textTertiary
        loadingLabel.textAlignment = .center
        loadingBox.addArrangedSubview(loadingSpinner)
        loadingBox.addArrangedSubview(loadingLabel)
        addSubview(loadingBox)
    }

    private func setupDegradedBanner() {
        degradedBanner.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(retryEarlierHistory)))
        degradedBanner.translatesAutoresizingMaskIntoConstraints = false
        degradedBanner.font = ChatPaperTypography.system(11)
        degradedBanner.textColor = NextingTheme.uiTextTertiary
        degradedBanner.numberOfLines = 0
        degradedBanner.isHidden = true
        addSubview(degradedBanner)
        NSLayoutConstraint.activate([
            degradedBanner.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14),
            degradedBanner.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
        ])
        degradedHeight = degradedBanner.heightAnchor.constraint(equalToConstant: 0)
        degradedHeight.isActive = true
    }

    private var pinnedQuestionBlock: CursorTranscriptBlock? {
        if let id = activeQuestionId,
           let block = userTurns.first(where: { $0.id == id }) {
            return block
        }
        return nil
    }

    private func updateActiveQuestion(_ topUserId: String?) {
        guard topUserId != activeQuestionId else { return }
        activeQuestionId = topUserId
        refreshStickyHeader()
    }

    private func refreshStickyHeader() {
        // Showing or collapsing the bar moves the paper by the bar's height,
        // and the moved paper can name a different reading owner. So the bar
        // collapses only when no question can own the reading position (no
        // question and nothing older above); a question without readable text,
        // or the gap above a cut window, keeps the bar as it is. Otherwise the
        // two states feed each other inside one layout pass and the page freezes.
        guard let block = pinnedQuestionBlock else {
            if !stickyHeader.isHidden, hasOlder || canAttachOlderLocal || windowDetached { return }
            renderedStickyId = nil
            stickyHeader.isHidden = true
            if !stickyHeaderHeight.isActive { stickyHeaderHeight.isActive = true }
            return
        }
        let preview = CursorTranscriptPresentation.visibleText(block.text)
        if preview.isEmpty {
            guard stickyHeader.isHidden else { return }
            renderedStickyId = nil
            if !stickyHeaderHeight.isActive { stickyHeaderHeight.isActive = true }
            return
        }
        if block.id == renderedStickyId, preview == stickyQuestion.text, !stickyHeader.isHidden {
            return
        }
        renderedStickyId = block.id
        stickyHeader.isHidden = false
        stickyQuestion.text = preview
        if stickyHeaderHeight.isActive { stickyHeaderHeight.isActive = false }
    }

    @objc private func stickyTapped() {
        guard let id = pinnedQuestionBlock?.id else { return }
        pendingLocateId = id
        onReveal?(id)
        collection.scrollToRow(id: id)
    }
}

/// Exact-measure the viewport plus a nearby band before UIKit publishes
/// frames. Offscreen cached rows stay on a cheap estimate so entering a
/// long Cursor paper does not hitch on the whole tail. Unflipped, so the
/// reading anchor is `minY` like Grok, not Codex's flipped `maxY`.
final class CursorPaperFlowLayout: SafeChatFlowLayout {
    var prepareRows: (([IndexPath]) -> Bool)?
    var isRowPrepared: ((IndexPath) -> Bool)?
    var onPrepareBegin: (() -> Void)?
    var onPrepareHitch: ((Int, Int) -> Void)?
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
        for _ in 0..<8 {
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
            if cv.contentOffset.y > 24,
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
        onPrepareHitch?(
            Int((CACurrentMediaTime() - hitchStart) * 1000), hitchPasses)
    }
}

final class CursorTranscriptCollectionView: UIView, UICollectionViewDataSource,
    UICollectionViewDelegateFlowLayout, UICollectionViewDataSourcePrefetching
{
    var isPreparingHistory: Bool { historyPager.isHoldingPaper }
    var hasVisibleHistory: Bool { !rows.isEmpty }
    var historyCursor = ""
    var fillInitialHistory = false
    private var renderedHistoryCursor = ""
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
            let width = self.contentWidth(for: self.collectionView.collectionViewLayout)
            var height = 0.0
            for index in (0..<end).reversed() {
                let item = self.items[index]
                height += Double(self.measuredItemHeight(item: item, width: width,
                    leadSpacing: self.tileLead(tileIndex: item.tileIndex, itemIndex: index)))
                if height >= target { break }
            }
            return height
        }, onStateChange: { [weak self] in self?.onHistoryFillChange?() })
    var onHistoryFillChange: (() -> Void)?
    var historyFillPresentation: ChatHistoryFillPolicy.Presentation { historyPager.presentation }
    func retryEarlierHistory() { historyPager.retry() }
    var onNeedOlder: (() -> Void)?
    var onUserNavigation: (() -> Void)?
    var onPinnedUser: ((String?) -> Void)?
    var onCopy: ((String) -> Void)?
    /// Full-reader entry for a raster-truncated reply — payload is the row's
    /// FULL source text (the 200-page budget only limits what is tiled).
    var onReadFull: ((String) -> Void)?
    var onOpenChanges: (() -> Void)?
    var onImageTap: ((CursorTranscriptPresentation.CursorPaintedMedia) -> Void)?
    var onLocalhostLink: ((String, URL) -> Bool)?
    var onRetryFailedUser: ((String) -> Void)?
    var onDiscardFailedUser: ((String) -> Void)?
    var onUserScrollEnded: (() -> Void)?
    var hasOlder = false
    var isUserScrolling: Bool { gate.userScrolling }
    var displayedItemCount: Int { collectionView.numberOfSections > 0 ? collectionView.numberOfItems(inSection: 0) : 0 }
    var renderedItemCount: Int { items.count + (hasFooter ? 1 : 0) }

    private var followTail = true
    private var jumpButtonVisible = false
    private var jumpButtonBottom: NSLayoutConstraint!
    private lazy var jumpButton: UIButton = {
        let button = UIButton(type: .system)
        button.translatesAutoresizingMaskIntoConstraints = false
        let config = UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
        button.setImage(UIImage(lucide: "chevron.down", withConfiguration: config), for: .normal)
        button.applyCursorJumpButtonColors(lightFill: NextingTheme.uiSurface, lightTint: NextingTheme.uiTextPrimary)
        button.layer.cornerRadius = 19
        button.layer.shadowColor = UIColor.black.cgColor
        button.layer.shadowOpacity = 0.12
        button.layer.shadowRadius = 6
        button.layer.shadowOffset = CGSize(width: 0, height: 2)
        button.alpha = 0
        button.isUserInteractionEnabled = false
        button.transform = CGAffineTransform(scaleX: 0.85, y: 0.85)
        button.accessibilityLabel = L10n.isZh ? "滚动到底部" : "Scroll to bottom"
        button.addTarget(self, action: #selector(jumpTapped), for: .touchUpInside)
        return button
    }()

    private enum PaperSpacing {
        static let line: CGFloat = 0
        static let inset = UIEdgeInsets(top: 8, left: 14, bottom: 8, right: 14)
    }

    private var collectionView: UICollectionView!
    private var rows: [CursorTranscriptPresentation.Row] = []
    private var items: [CursorPaperItem] = [] {
        didSet { userItemIndexes = items.indices.filter { items[$0].row.kind == .user } }
    }
    /// Positions of user rows: the locate scan on every scroll tick visits
    /// only these, not the whole paper.
    private var userItemIndexes: [Int] = []
    private var userIdsOldestFirst: [String] = []
    private var lastAssistantId: String?
    private var changesLabel: String?
    private var hasFooter = false
    private var footerToken = ""
    private var footer = AnyView(EmptyView())
    private var heightCache: [String: CGFloat] = [:]
    /// Offscreen estimates by `sizeKey` (not exact: never in `heightCache`).
    /// Cleared with every width / type-size / fold change, like the heights.
    private var estimateCache: [String: CGFloat] = [:]
    private var hitchExact = 0
    private var hitchFirstPaint = false
    private var markdownCache: [String: NSAttributedString] = [:]
    private var pagesCache: [String: (pages: [CursorPaperTypesetter.Page], truncated: Bool)] = [:]
    private var imageCache: [String: CursorPaperRaster.Tile] = [:]
    private var cachedWidth: CGFloat = 0
    private var sizingCell: CursorRowCell?
    private var sizingFooter: CursorTranscriptCell?
    private var bottomInset: CGFloat = 0
    private var collapsedWorked = Set<String>()
    private var collapsedThought = Set<String>()
    private var expandedActivity = Set<String>()
    private var activitySortByName = Set<String>()
    private var paginatedRowIds = Set<String>()
    private var gate = CursorOlderPageRequestGate()
    private var needsFirstPin = false
    private let rowReuse = "CursorTranscriptRow"
    private let footerReuse = "CursorTranscriptFooter"

    override init(frame: CGRect) {
        super.init(frame: frame)
        let layout = CursorPaperFlowLayout()
        layout.isRowPrepared = { [weak self] path in
            guard let self, path.section == 0 else { return false }
            if self.hasFooter, path.item == self.items.count {
                let width = self.contentWidth(for: self.collectionView.collectionViewLayout)
                return self.heightCache["footer|\(width)"] != nil
            }
            guard path.item < self.items.count else { return false }
            return self.heightCache[self.items[path.item].sizeKey] != nil
        }
        layout.onPrepareBegin = { [weak self] in
            guard let self else { return }
            self.hitchExact = 0
            self.hitchFirstPaint = self.heightCache.isEmpty
        }
        layout.onPrepareHitch = { [weak self] ms, passes in
            guard let self else { return }
            PaperHitchLog.shared.record(PaperHitchPolicy.Event(
                mode: "cursor",
                ms: ms,
                cause: .layoutPrepare,
                session: "",
                items: self.items.count,
                exact: self.hitchExact,
                passes: passes,
                patch: "prepare",
                firstPaint: self.hitchFirstPaint,
                widthChanged: false,
                streaming: false))
        }
        layout.prepareRows = { [weak self] paths in
            guard let self, self.collectionView.bounds.width > 1 else { return false }
            let width = self.contentWidth(for: self.collectionView.collectionViewLayout)
            var n = 0
            for path in paths where path.section == 0 {
                if self.hasFooter, path.item == self.items.count {
                    let key = "footer|\(width)"
                    guard self.heightCache[key] == nil else { continue }
                    self.heightCache[key] = self.measuredFooterHeight(width: width)
                    n += 1
                    continue
                }
                guard path.item < self.items.count else { continue }
                let item = self.items[path.item]
                let lead = self.tileLead(tileIndex: item.tileIndex, itemIndex: path.item)
                let key = item.sizeKey
                guard self.heightCache[key] == nil else { continue }
                self.heightCache[key] = self.measuredItemHeight(item: item, width: width, leadSpacing: lead)
                n += 1
            }
            self.hitchExact += n
            return n > 0
        }
        layout.scrollDirection = .vertical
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
        backgroundColor = NextingTheme.uiPaper
        isOpaque = true
        collectionView.backgroundColor = NextingTheme.uiPaper
        collectionView.isOpaque = true
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.keyboardDismissMode = .interactive
        collectionView.alwaysBounceVertical = true
        if AgentComposerCoverPolicy.transcriptIgnoresSafeAreaAdjustment {
            collectionView.contentInsetAdjustmentBehavior = .never
        }
        collectionView.register(CursorRowCell.self, forCellWithReuseIdentifier: rowReuse)
        collectionView.register(CursorTranscriptCell.self, forCellWithReuseIdentifier: footerReuse)
        collectionView.dataSource = self
        collectionView.delegate = self
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) {
            (paper: CursorTranscriptCollectionView, _: UITraitCollection) in
            paper.repaintForAppearance()
        }
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleTextScaleChange),
            name: ChatTextScalePolicy.didChangeNotification,
            object: nil
        )
        collectionView.prefetchDataSource = self
        collectionView.isPrefetchingEnabled = true
        addSubview(collectionView)
        addSubview(jumpButton)
        jumpButtonBottom = jumpButton.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -14)
        NSLayoutConstraint.activate([
            collectionView.topAnchor.constraint(equalTo: topAnchor),
            collectionView.leadingAnchor.constraint(equalTo: leadingAnchor),
            collectionView.trailingAnchor.constraint(equalTo: trailingAnchor),
            collectionView.bottomAnchor.constraint(equalTo: bottomAnchor),
            jumpButton.widthAnchor.constraint(equalToConstant: 38),
            jumpButton.heightAnchor.constraint(equalToConstant: 38),
            jumpButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
            jumpButtonBottom,
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    @objc private func handleTextScaleChange() {
        // MIRROR: Codex/CC/Chat/Grok — capture the character being read in
        // the OLD geometry FIRST: the purge below drops the attributed text
        // the capture maps the reading line through.
        let pinned = isPinnedToLatest()
        let textAnchor = pinned ? nil : captureTextAnchor()
        let rowAnchor = pinned ? nil : TranscriptViewportAnchor.capture(
            in: collectionView, ids: items.map(\.id), flipped: false,
            survivingIds: textAnchor.map { tileIds(forRow: $0.row) })
        PaperMarkdownRenderer.cursor.purgeCachedRenders()
        markdownCache.removeAll()
        imageCache.removeAll()
        // Committed assistant pages bake character ranges + tile heights from
        // the old type size; keeping them clips the bottom of every tile.
        pagesCache.removeAll()
        estimateCache.removeAll(keepingCapacity: true)
        if ChatTextScalePolicy.Relayout.dropHeightCache {
            heightCache.removeAll(keepingCapacity: true)
        }
        ChatPaperTypography.applyFlowSpacing(
            collectionView.collectionViewLayout as? UICollectionViewFlowLayout,
            lineSpacing: PaperSpacing.line,
            sectionInset: PaperSpacing.inset
        )
        let paperWidth = contentWidth(for: collectionView.collectionViewLayout)
        rebuildItems(width: paperWidth)
        warmNewestExact(width: paperWidth)
        warmCommittedPaper(width: paperWidth)
        reflowPaper(pinned: pinned, textAnchor: textAnchor, rowAnchor: rowAnchor)
    }

    // MIRROR: Codex/CC/Chat/Grok TextAnchor — the character under the
    // reading line, never an indexPath. Streaming assistant rows anchor by
    // caret (Grok-style); committed raster tiles map the line through the
    // typesetter that baked them, so the anchor is exact even though the
    // ink is an image. Label-only rows keep the row-level anchor.
    private struct TextAnchor {
        let row: String
        let charOffset: Int
        let screenY: CGFloat
    }
    private var reflowing = false
    private var laidOutWidth: CGFloat = 0

    private func tileIds(forRow row: String) -> Set<String> {
        Set(items.filter { $0.row.id == row }.map(\.id))
    }

    /// The first tile of a split row carries the row's top gap; continuation
    /// tiles butt against the previous tile. One rule for measuring,
    /// configuring, and the anchor restore — they must never drift apart.
    private func tileLead(tileIndex: Int, itemIndex: Int) -> CGFloat {
        tileIndex == 0 && itemIndex > 0 ? 12 : 0
    }

    /// The reading line clamped into a visible text view: the viewport y
    /// that maps into the view, the view's paper frame, and the line's
    /// distance from the ideal reading line (the anchor picks the nearest).
    private struct ReadingLine {
        let y: CGFloat
        let frame: CGRect
        let distance: CGFloat
    }

    private func readingLine(in view: UIView, readingY: CGFloat, bottom: CGFloat) -> ReadingLine? {
        let frame = convert(view.bounds, from: view)
        guard frame.maxY > collectionView.contentInset.top, frame.minY < bottom else { return nil }
        let y = min(max(readingY, frame.minY + 1), frame.maxY - 1)
        return ReadingLine(y: y, frame: frame, distance: abs(y - readingY))
    }

    private func captureTextAnchor() -> TextAnchor? {
        let readingY = min(bounds.height * 0.35, max(0, bounds.height - collectionView.contentInset.bottom - 20))
        let bottom = bounds.height - collectionView.contentInset.bottom
        // Only the nearest candidate pays for its mapping — a raster winner
        // costs ONE TextKit pass, not one per visible tile. A winner that
        // fails to map falls back to the row-level anchor rather than
        // promoting a farther line.
        var best: (distance: CGFloat, resolve: () -> TextAnchor?)?
        for path in collectionView.indexPathsForVisibleItems {
            guard path.section == 0, path.item < items.count,
                  let cell = collectionView.cellForItem(at: path) as? CursorRowCell else { continue }
            let item = items[path.item]
            let candidate: (distance: CGFloat, resolve: () -> TextAnchor?)?
            if let text = cell.readingTextView, !(text.text ?? "").isEmpty,
               let line = readingLine(in: text, readingY: readingY, bottom: bottom) {
                candidate = (line.distance, {
                    let point = text.convert(CGPoint(x: line.frame.minX + 8, y: line.y), from: self)
                    guard let position = text.closestPosition(to: point) else { return nil }
                    let caret = self.convert(text.caretRect(for: position), from: text)
                    return TextAnchor(row: item.row.id,
                        charOffset: text.offset(from: text.beginningOfDocument, to: position),
                        screenY: caret.minY)
                })
            } else if item.row.kind == .assistant, item.charLength > 0,
                      // Committed raster tile: the paper image is top-aligned
                      // at cell width, so a viewport y maps 1:1 into the
                      // tile's TextKit page.
                      let paper = cell.readingPaperView,
                      let line = readingLine(in: paper, readingY: readingY, bottom: bottom) {
                candidate = (line.distance, {
                    let painted = self.attributedMarkdown(for: item.row)
                    guard let mapped = CursorPaperTypesetter.charOffset(
                        atY: line.y - line.frame.minY, tileIndex: item.tileIndex,
                        attributed: painted,
                        width: self.contentWidth(for: self.collectionView.collectionViewLayout),
                        pageHeight: CGFloat(CursorPaperTilePolicy.pageHeight)) else { return nil }
                    return TextAnchor(row: item.row.id,
                        charOffset: mapped.offset, screenY: line.frame.minY + mapped.yInTile)
                })
            } else {
                continue
            }
            if let candidate, best == nil || candidate.distance < best!.distance { best = candidate }
        }
        return best?.resolve()
    }

    private func restoreTextAnchor(_ anchor: TextAnchor) {
        guard let row = rows.first(where: { $0.id == anchor.row }) else { return }
        let visible = collectionView.bounds.height - collectionView.contentInset.bottom
        if row.kind == .assistant, row.isStreaming {
            // Caret path: the streaming row is one live text view.
            guard let index = items.firstIndex(where: { $0.row.id == anchor.row }),
                  let cell = collectionView.cellForItem(at: IndexPath(item: index, section: 0)) as? CursorRowCell,
                  let text = cell.readingTextView else { return }
            text.layoutIfNeeded()
            guard let position = text.position(from: text.beginningOfDocument,
                offset: min(anchor.charOffset, (text.text as NSString?)?.length ?? 0)) else { return }
            let y = convert(text.caretRect(for: position), from: text).minY
            scrollCharToScreen(y: y, anchor: anchor, visible: visible)
            return
        }
        guard row.kind == .assistant, !row.isStreaming else { return }
        let rowTiles = items.enumerated().filter { $0.element.row.id == anchor.row }
        guard let lastTile = rowTiles.last?.element else { return }
        // A raster-truncated row clamps the anchor to the last baked tile.
        let offset = min(anchor.charOffset, max(0, lastTile.charLocation + lastTile.charLength - 1))
        let painted = attributedMarkdown(for: row)
        guard let position = CursorPaperTypesetter.tilePosition(
            forCharOffset: offset, attributed: painted,
            width: contentWidth(for: collectionView.collectionViewLayout),
            pageHeight: CGFloat(CursorPaperTilePolicy.pageHeight)),
              let cvIndex = rowTiles.first(where: { $0.element.tileIndex == position.tileIndex })?.offset
        else { return }
        let tilePath = IndexPath(item: cvIndex, section: 0)
        let paperTop: CGFloat
        if let cell = collectionView.cellForItem(at: tilePath) as? CursorRowCell,
           let paper = cell.readingPaperView {
            paperTop = convert(paper.bounds, from: paper).minY
        } else {
            // Pagination shifted the char onto a tile the coarse restore
            // left off-screen: derive the paper top from the layout frame
            // (paper is the first visible stack child at the lead spacing).
            guard let attrs = collectionView.layoutAttributesForItem(at: tilePath) else { return }
            let lead = tileLead(tileIndex: position.tileIndex, itemIndex: cvIndex)
            paperTop = convert(attrs.frame, from: collectionView).minY + lead
        }
        scrollCharToScreen(y: paperTop + position.yInTile, anchor: anchor, visible: visible)
    }

    /// Unflipped paper: increasing the offset moves ink upward.
    private func scrollCharToScreen(y: CGFloat, anchor: TextAnchor, visible: CGFloat) {
        let minY = -collectionView.contentInset.top
        let maxY = max(minY, collectionView.contentSize.height - collectionView.bounds.height + collectionView.contentInset.bottom)
        let screenY = min(anchor.screenY, max(collectionView.contentInset.top + 20, visible - 20))
        let target = min(maxY, max(minY, collectionView.contentOffset.y + y - screenY))
        collectionView.setContentOffset(CGPoint(x: 0, y: target), animated: false)
    }

    /// One synchronous restore serves both the scale notification and the
    /// layoutSubviews width change. The callers purge and rebuild tiles
    /// differently per trigger (scale also drops the markdown renders;
    /// width keeps them), so only the shared restore lives here.
    private func reflowPaper(pinned: Bool, textAnchor: TextAnchor?, rowAnchor: TranscriptViewportAnchor?) {
        guard !reflowing else { return }
        reflowing = true
        defer { reflowing = false }
        UIView.performWithoutAnimation {
            collectionView.reloadData()
            collectionView.layoutIfNeeded()
            if pinned {
                applyOffset(
                    previousOffset: collectionView.contentOffset.y,
                    previousHeight: collectionView.contentSize.height,
                    pinToTail: true,
                    preserveTopGrowth: false)
            } else {
                rowAnchor?.restore(in: collectionView, ids: items.map(\.id), flipped: false)
                collectionView.layoutIfNeeded()
                if let textAnchor { restoreTextAnchor(textAnchor) }
            }
        }
    }

    func setBottomInset(_ inset: CGFloat) {
        let next = max(0, inset)
        guard abs(bottomInset - next) > 0.5 else { return }
        let previousOffset = collectionView.contentOffset.y
        let previousHeight = collectionView.contentSize.height
        let pinned = isPinnedToLatest()
        let pin = CursorTranscriptScrollPolicy.shouldFollowReload(
            followTail: followTail, isPinned: pinned)
        bottomInset = next
        jumpButtonBottom.constant = -(next + 14)
        collectionView.contentInset.bottom = next
        collectionView.verticalScrollIndicatorInsets.bottom = next
        collectionView.layoutIfNeeded()
        applyOffset(
            previousOffset: previousOffset,
            previousHeight: previousHeight,
            pinToTail: pin,
            preserveTopGrowth: false)
        reportJumpButton()
    }

    override func layoutSubviews() {
        // MIRROR: Codex/CC/Chat/Grok layoutSubviews — a width change reflows
        // through the same character anchor as a type-scale change. Capture
        // in the OLD geometry against self.bounds (the pinned collectionView
        // only resizes inside super); markdown renders are width-independent
        // and stay cached, tiles/heights do not.
        let widthChanged = laidOutWidth > 1 && abs(laidOutWidth - bounds.width) > 1
        let pinned = isPinnedToLatest()
        let text = widthChanged && !pinned ? captureTextAnchor() : nil
        let row = widthChanged && !pinned ? TranscriptViewportAnchor.capture(
            in: collectionView, ids: items.map(\.id), flipped: false,
            survivingIds: text.map { tileIds(forRow: $0.row) }) : nil
        laidOutWidth = bounds.width
        super.layoutSubviews()
        historyPager.layoutDidChange()
        let width = collectionView.bounds.width
        if width > 0, abs(width - cachedWidth) > 1 {
            heightCache.removeAll()
            estimateCache.removeAll()
            pagesCache.removeAll()
            imageCache.removeAll()
            cachedWidth = width
            let paperWidth = contentWidth(for: collectionView.collectionViewLayout)
            rebuildItems(width: paperWidth)
            warmNewestExact(width: paperWidth)
            warmCommittedPaper(width: paperWidth)
            // The anchor reflow reloads itself; only a non-anchored width
            // change (first layout) reloads here.
            if !widthChanged { collectionView.reloadData() }
        }
        if widthChanged { reflowPaper(pinned: pinned, textAnchor: text, rowAnchor: row) }
        if needsFirstPin, collectionView.bounds.height > 1, !rows.isEmpty {
            collectionView.layoutIfNeeded()
            applyOffset(
                previousOffset: 0,
                previousHeight: 0,
                pinToTail: true,
                preserveTopGrowth: false)
        } else if CursorPaperScrollIsolationPolicy.allowPinAfterLayout(
            followTail: followTail,
            viewportHeight: Double(collectionView.bounds.height),
            userScrolling: gate.userScrolling),
            CursorTranscriptScrollPolicy.shouldPinAfterLayout(
                followTail: followTail,
                viewportHeight: Double(collectionView.bounds.height)),
            !isPinnedToLatest()
        {
            collectionView.layoutIfNeeded()
            applyOffset(
                previousOffset: collectionView.contentOffset.y,
                previousHeight: collectionView.contentSize.height,
                pinToTail: true,
                preserveTopGrowth: false)
        }
    }

    func reload(
        rows newRows: [CursorTranscriptPresentation.Row],
        forceFollow: Bool,
        lastAssistantId: String?,
        changesLabel: String?,
        hasFooter: Bool,
        footerToken: String,
        footer: AnyView
    ) {
        let cursor = historyCursor
        let candidateItems = historyPager.isHoldingPaper || fillInitialHistory
            ? makeItems(rows: newRows, width: contentWidth(for: collectionView.collectionViewLayout)) : []
        if historyPager.stage(
            paper: .init(cursor: cursor, oldestID: candidateItems.first?.row.id, hasOlder: hasOlder),
            initial: fillInitialHistory && rows.isEmpty && !newRows.isEmpty,
            measure: { [weak self] boundary, target in
                guard let self else { return .nan }
                let width = self.contentWidth(for: self.collectionView.collectionViewLayout)
                let measuredItems = self.makeItems(rows: newRows, width: width)
                let end = boundary == TranscriptHistoryInitialBoundary ? measuredItems.count : measuredItems.firstIndex(where: { $0.row.id == boundary })
                guard let end else { return .nan }
                var height = 0.0
                for index in (0..<end).reversed() {
                    let item = measuredItems[index]
                    height += Double(self.measuredItemHeight(item: item, width: width,
                        leadSpacing: self.tileLead(tileIndex: item.tileIndex, itemIndex: index)))
                    if height >= target { break }
                }
                return height
            },
            publishVisible: { [weak self] in
                guard let self, !self.rows.isEmpty else { return }
                let visible = ChatHistoryVisibleSuffix.rows(previous: self.rows, candidate: newRows, id: { $0.id })
                self.reload(rows: visible, forceFollow: forceFollow, lastAssistantId: lastAssistantId,
                    changesLabel: changesLabel, hasFooter: hasFooter, footerToken: footerToken, footer: footer)
            },
            publish: { [weak self] in
                guard let self else { return }
                self.fillInitialHistory = false
                self.historyCursor = cursor
                self.reload(rows: newRows, forceFollow: forceFollow, lastAssistantId: lastAssistantId,
                    changesLabel: changesLabel, hasFooter: hasFooter, footerToken: footerToken, footer: footer)
            }) { return }
        renderedHistoryCursor = historyCursor
        defer { historyPager.didRender() }
        if newRows == rows,
           self.lastAssistantId == lastAssistantId,
           self.changesLabel == changesLabel,
           self.hasFooter == hasFooter,
           self.footerToken == footerToken
        {
            return
        }
        let hitchStart = CACurrentMediaTime()
        let hitchFirst = rows.isEmpty && !newRows.isEmpty
        let previousOffset = collectionView.contentOffset.y
        let previousHeight = collectionView.contentSize.height
        let oldRows = rows
        let footerChanged = self.hasFooter != hasFooter || self.footerToken != footerToken
        let oldFirst = oldRows.first?.id
        let isFirstPaint = oldRows.isEmpty && !newRows.isEmpty
        let prepended = oldFirst != nil
            && newRows.first?.id != oldFirst
            && newRows.contains(where: { $0.id == oldFirst })
        // The oldest rows left the bounded window (far above the reader): the
        // rows on screen stay where they are, as for a prepend.
        let headRemoved = !prepended && oldFirst != nil
            && newRows.first.map { first in oldRows.dropFirst().contains(where: { $0.id == first.id }) } == true
        // Rows below the reader left (a far-up window cut its tail).
        let tailRemoved = !newRows.isEmpty && oldRows.last.map { last in !newRows.contains(where: { $0.id == last.id }) } == true
        // Rows joined or left somewhere other than the tail (a window edge
        // inside a turn also renames or adds that turn's rows).
        let reshaped = !oldRows.isEmpty && !newRows.isEmpty
            && !(newRows.count >= oldRows.count && zip(oldRows, newRows).allSatisfy { $0.id == $1.id })
        // The text being read is the anchor of a window change: rows joining
        // or leaving above and below never move it.
        let readingAnchors = prepended || headRemoved || tailRemoved || reshaped ? visibleReadingAnchors() : []
        let pinned = isPinnedToLatest()
        if forceFollow { followTail = true }
        // The bottom of a window that did not reach the newest rows is not
        // the latest: rows joining below it never pull the reader down.
        let wasDetached = renderedDetached
        renderedDetached = windowDetached
        let pin = !wasDetached && !windowDetached && CursorTranscriptScrollPolicy.shouldPinToTail(
            isFirstPaint: isFirstPaint,
            forceFollow: forceFollow || followTail,
            userIsAtBottom: pinned) || forceFollow
        dropChangedHeights(oldRows: oldRows, newRows: newRows)
        // The changes chip is not part of an item: a chip that appeared,
        // changed or moved redraws the replies that carry it.
        let chipRows: Set<String> = self.changesLabel == changesLabel && self.lastAssistantId == lastAssistantId
            ? [] : Set([self.lastAssistantId, lastAssistantId].compactMap { $0 })
        rows = newRows
        self.lastAssistantId = lastAssistantId
        self.changesLabel = changesLabel
        let oldHasFooter = self.hasFooter
        self.hasFooter = hasFooter
        self.footerToken = footerToken
        self.footer = footer
        let oldItems = items
        let paperWidth = contentWidth(for: collectionView.collectionViewLayout)
        rebuildItems(width: paperWidth)
        warmNewestExact(width: paperWidth)
        warmCommittedPaper(width: paperWidth)
        var kind = CursorTranscriptListReloadPolicy.kind(
            oldIds: oldItems.map(\.id), newIds: items.map(\.id))
        let shared = min(oldItems.count, items.count)
        let prefixUpdates = (0..<shared).filter { oldItems[$0] != items[$0] }
        kind = CursorTranscriptListReloadPolicy.resolve(
            kind: kind, prefixUpdates: prefixUpdates)
        applyReload(kind, footerChanged: footerChanged, oldHasFooter: oldHasFooter)
        if !CursorTranscriptListReloadPolicy.usesFullReload(kind) {
            let redrawn: Set<Int>
            switch kind {
            case .updateLast: redrawn = [max(0, items.count - 1)]
            case .updateIndexes(let indexes), .appendAndUpdate(_, let indexes): redrawn = Set(indexes)
            default: redrawn = []
            }
            let chips = (0..<shared).filter { index in
                let item = items[index]
                return chipRows.contains(item.row.id) && item.tileIndex == item.tileCount - 1 && !redrawn.contains(index)
            }
            if !chips.isEmpty { reloadIndexes(chips) }
        }
        collectionView.layoutIfNeeded()
        let patchName: String
        switch kind {
        case .none: patchName = "none"
        case .reloadAll: patchName = "full"
        case .append: patchName = "suffix"
        case .updateIndexes: patchName = "indexes"
        case .updateLast: patchName = "updateLast"
        case .appendAndUpdate: patchName = "suffix"
        }
        PaperHitchLog.shared.record(PaperHitchPolicy.Event(
            mode: "cursor",
            ms: Int((CACurrentMediaTime() - hitchStart) * 1000),
            cause: .reload,
            session: "",
            items: items.count,
            exact: 0,
            passes: 0,
            patch: patchName,
            firstPaint: hitchFirst,
            widthChanged: false,
            streaming: false))
        if isFirstPaint { needsFirstPin = true }
        applyOffset(
            previousOffset: previousOffset,
            previousHeight: previousHeight,
            pinToTail: pin,
            preserveTopGrowth: (prepended || headRemoved) && !pin)
        if !pin, !readingAnchors.isEmpty { restoreReading(readingAnchors) }
        if pin { followTail = true }
        reportPinnedUser()
        reportJumpButton()
        windowRequestPending = false
        evaluateWindow()
    }

    private func dropChangedHeights(
        oldRows: [CursorTranscriptPresentation.Row],
        newRows: [CursorTranscriptPresentation.Row]
    ) {
        var newById: [String: CursorTranscriptPresentation.Row] = [:]
        for row in newRows { newById[row.id] = row }
        for old in oldRows {
            // A row that left the bounded window keeps its geometry: it
            // attaches again unchanged when the reader comes back.
            guard let next = newById[old.id] else { continue }
            if next == old { continue }
            heightCache = heightCache.filter { !$0.key.hasPrefix(old.id) }
            estimateCache = estimateCache.filter { !$0.key.hasPrefix(old.id) }
            let md = markdownKey(old)
            markdownCache.removeValue(forKey: md)
            pagesCache = pagesCache.filter { !$0.key.hasPrefix(md + "|") && $0.key != md }
            imageCache = imageCache.filter { !$0.key.hasPrefix(old.id) }
        }
    }

    private func rowHeightKey(_ row: CursorTranscriptPresentation.Row) -> String {
        "\(row.id)|\(row.text.count)|\(row.isStreaming)|\(row.sending)|\(row.failed)|\(row.waiting)|\(row.canRetry)|\(row.sentAt?.timeIntervalSince1970 ?? 0)|\(row.handoffConfirmed)|\(row.deliveryText ?? "")|\(row.checkDelivery)|\(row.media?.map { $0.thumbUrl ?? $0.url ?? "pending" }.joined(separator: ",") ?? "")|\(expandedActivity.contains(row.id))|\(collapsedThought.contains(row.id))|\(activitySortByName.contains(row.id))"
    }

    private func applyRow(
        _ cell: CursorRowCell,
        item: CursorPaperItem,
        width: CGFloat,
        leadSpacing: CGFloat,
        interactive: Bool = true
    ) {
        let row = item.row
        let onLink: ((URL) -> Bool)?
        if interactive, let sessionId = row.sourceSessionId, let onLocalhostLink {
            onLink = { onLocalhostLink(sessionId, $0) }
        } else {
            onLink = nil
        }
        cell.configure(
            row,
            attributed: paperSlice(for: item),
            paperTile: paperTile(for: item, width: width),
            leadSpacing: leadSpacing,
            showActions: item.tileIndex == item.tileCount - 1,
            tailTruncated: item.tailTruncated,
            showChanges: row.id == lastAssistantId && item.tileIndex == item.tileCount - 1,
            changesLabel: row.id == lastAssistantId && item.tileIndex == item.tileCount - 1
                ? changesLabel : nil,
            workedOpen: !collapsedWorked.contains(row.id),
            thoughtOpen: !collapsedThought.contains(row.id),
            activityOpen: expandedActivity.contains(row.id),
            sortByName: activitySortByName.contains(row.id),
            onCopy: { [weak self] in self?.onCopy?(row.text) },
            // Only offer the reader when a host actually wired it — a visible
            // button that no-ops is worse than none.
            onReadFull: onReadFull != nil ? { [weak self] in self?.onReadFull?(row.text) } : nil,
            onOpenChanges: { [weak self] in self?.onOpenChanges?() },
            onImageTap: { [weak self] media in self?.onImageTap?(media) },
            onLocalhostLink: onLink,
            onRetry: row.failed && row.canRetry ? { [weak self] in self?.onRetryFailedUser?(row.id) } : nil,
            onDiscard: row.failed || row.waiting ? { [weak self] in self?.onDiscardFailedUser?(row.id) } : nil,
            onWorkedTap: interactive ? { [weak self] in self?.foldWorked(row.id) } : nil,
            onThoughtTap: interactive ? { [weak self] in self?.foldThought(row.id) } : nil,
            onActivityTap: interactive ? { [weak self] in self?.foldActivity(row.id) } : nil,
            onSortTap: interactive ? { [weak self] in self?.foldSort(row.id) } : nil)
    }

    private func foldWorked(_ id: String) {
        if collapsedWorked.contains(id) { collapsedWorked.remove(id) } else { collapsedWorked.insert(id) }
        relayoutFold(id)
    }

    private func foldThought(_ id: String) {
        if collapsedThought.contains(id) { collapsedThought.remove(id) } else { collapsedThought.insert(id) }
        relayoutFold(id)
    }

    private func foldActivity(_ id: String) {
        if expandedActivity.contains(id) { expandedActivity.remove(id) } else { expandedActivity.insert(id) }
        relayoutFold(id)
    }

    private func foldSort(_ id: String) {
        if activitySortByName.contains(id) { activitySortByName.remove(id) } else { activitySortByName.insert(id) }
        relayoutFold(id)
    }

    private func relayoutFold(_ id: String) {
        heightCache = heightCache.filter { !$0.key.contains(id) }
        estimateCache = estimateCache.filter { !$0.key.contains(id) }
        // Every fold changes the row's height key, which is built into the
        // items, so the items are rebuilt for each fold (not only Worked).
        rebuildItems(width: contentWidth(for: collectionView.collectionViewLayout))
        collectionView.reloadData()
    }

    private func applyReload(
        _ kind: CursorTranscriptListReloadPolicy.Kind,
        footerChanged: Bool,
        oldHasFooter: Bool
    ) {
        if footerChanged,
           CursorTranscriptListReloadPolicy.footerForcesFullReload(
            hasFooter: hasFooter, footerTokenChanged: true)
        {
            collectionView.reloadData()
            collectionView.layoutIfNeeded()
            return
        }
        switch kind {
        case .none:
            break
        case .reloadAll:
            collectionView.reloadData()
            collectionView.layoutIfNeeded()
            return
        case .append(let count):
            insertTail(count: count)
        case .updateLast:
            reloadIndexes([max(0, items.count - 1)])
        case .updateIndexes(let indexes):
            reloadIndexes(indexes)
        case .appendAndUpdate(let count, let indexes):
            // One batch. A reload batch on its own is checked against a data
            // source that already holds the appended rows; UIKit raises, and
            // the caught exception leaves the collection ignoring every later
            // update and reload: a turn's tool row and final answer arriving
            // in one publication froze the paper until the session reopened.
            let prefix = items.count - count
            let reloads = indexes.filter { $0 >= 0 && $0 < prefix }.map { IndexPath(item: $0, section: 0) }
            let inserts = (prefix..<items.count).map { IndexPath(item: $0, section: 0) }
            let oldCount = collectionView.numberOfSections > 0 ? collectionView.numberOfItems(inSection: 0) : 0
            if oldCount + count != items.count + (hasFooter ? 1 : 0) || inserts.isEmpty {
                collectionView.reloadData()
                collectionView.layoutIfNeeded()
            } else {
                applyOrReload {
                    if !reloads.isEmpty { collectionView.reloadItems(at: reloads) }
                    collectionView.insertItems(at: inserts)
                }
            }
        }
        applyFooterChange(oldHasFooter: oldHasFooter, footerChanged: footerChanged)
    }

    private func applyFooterChange(oldHasFooter: Bool, footerChanged: Bool) {
        guard footerChanged || oldHasFooter != hasFooter else { return }
        let footerIndex = items.count
        switch (oldHasFooter, hasFooter) {
        case (false, true):
            applyOrReload { collectionView.insertItems(at: [IndexPath(item: footerIndex, section: 0)]) }
        case (true, false):
            applyOrReload { collectionView.deleteItems(at: [IndexPath(item: footerIndex, section: 0)]) }
        case (true, true):
            applyOrReload { collectionView.reloadItems(at: [IndexPath(item: footerIndex, section: 0)]) }
        case (false, false):
            break
        }
    }

    private func insertTail(count: Int) {
        let start = max(0, items.count - count)
        let paths = (start..<items.count).map { IndexPath(item: $0, section: 0) }
        let oldCount = collectionView.numberOfSections > 0
            ? collectionView.numberOfItems(inSection: 0) : 0
        let expected = oldCount + count
        let nextCount = items.count + (hasFooter ? 1 : 0)
        if expected != nextCount || paths.isEmpty {
            collectionView.reloadData()
            collectionView.layoutIfNeeded()
        } else {
            applyOrReload { collectionView.insertItems(at: paths) }
        }
    }

    private func reloadIndexes(_ indexes: [Int]) {
        let paths = indexes.filter { $0 >= 0 && $0 < items.count }.map {
            IndexPath(item: $0, section: 0)
        }
        guard !paths.isEmpty else { return }
        applyOrReload { collectionView.reloadItems(at: paths) }
    }

    /// UIKit aborts the process on invalid batch updates. Catch that and
    /// rebuild — the same net Grok / Codex use. Do not let a suffix insert
    /// during SwiftUI layoutSubviews take down Cursor.
    private func applyOrReload(_ body: () -> Void) {
        let raised = ObjCExceptionCatcher.catchException {
            UIView.performWithoutAnimation {
                self.collectionView.performBatchUpdates(body, completion: nil)
            }
        }
        if raised != nil {
            collectionView.reloadData()
            collectionView.layoutIfNeeded()
        }
    }

    private func applyOffset(
        previousOffset: CGFloat,
        previousHeight: CGFloat,
        pinToTail: Bool,
        preserveTopGrowth: Bool
    ) {
        guard collectionView.bounds.height > 1 else { return }
        guard !pinToTail || !collectionView.transcriptUserControlsScroll else { return }
        if pinToTail {
            needsFirstPin = false
            followTail = true
        }
        let offset = CursorTranscriptScrollPolicy.contentOffsetY(
            previousOffsetY: Double(previousOffset),
            previousContentHeight: Double(previousHeight),
            newContentHeight: Double(collectionView.contentSize.height),
            viewportHeight: Double(collectionView.bounds.height),
            bottomInset: Double(bottomInset),
            pinToTail: pinToTail,
            preserveTopGrowth: preserveTopGrowth)
        collectionView.contentOffset.y = CGFloat(offset)
    }

    func scrollToRow(id: String) {
        historyPager.suspend()
        followTail = false
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        guard let index = items.firstIndex(where: { $0.row.id == id }) else { return }
        let path = IndexPath(item: index, section: 0)
        collectionView.layoutIfNeeded()
        guard let attrs = collectionView.layoutAttributesForItem(at: path) else { return }
        let visible = collectionView.bounds.height - bottomInset
        let target = attrs.frame.midY - visible / 2
        let maxY = max(0, collectionView.contentSize.height - visible)
        collectionView.setContentOffset(
            CGPoint(x: 0, y: min(max(0, target), maxY)), animated: true)
    }

    func scrollToLatest(animated: Bool) {
        windowEpoch &+= 1
        onUserNavigation?()
        historyPager.suspend()
        gate.cancelUserScroll()
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        followTail = true
        if collectionView.contentSize.height <= 1 {
            collectionView.layoutIfNeeded()
        }
        let y = CursorTranscriptScrollPolicy.contentOffsetY(
            previousOffsetY: 0,
            previousContentHeight: 0,
            newContentHeight: Double(collectionView.contentSize.height),
            viewportHeight: Double(collectionView.bounds.height),
            bottomInset: Double(bottomInset),
            pinToTail: true)
        collectionView.setContentOffset(CGPoint(x: 0, y: y), animated: animated)
        reportJumpButton()
    }

    @objc private func jumpTapped() {
        // Far up: the model shows the newest part, then the paper lands on it.
        if onReanchorLatest?() == true { return }
        scrollToLatest(animated: false)
    }

    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
        items.count + (hasFooter ? 1 : 0)
    }

    func collectionView(
        _ collectionView: UICollectionView,
        cellForItemAt indexPath: IndexPath
    ) -> UICollectionViewCell {
        if hasFooter, indexPath.item == items.count {
            let cell = collectionView.dequeueReusableCell(
                withReuseIdentifier: footerReuse, for: indexPath) as! CursorTranscriptCell
            cell.installFooter(footer)
            return cell
        }
        let cell = collectionView.dequeueReusableCell(
            withReuseIdentifier: rowReuse, for: indexPath) as! CursorRowCell
        let item = items[indexPath.item]
        let row = item.row
        applyRow(
            cell,
            item: item,
            width: contentWidth(for: collectionView.collectionViewLayout),
            leadSpacing: tileLead(tileIndex: item.tileIndex, itemIndex: indexPath.item))
        return cell
    }

    func collectionView(
        _ collectionView: UICollectionView,
        layout collectionViewLayout: UICollectionViewLayout,
        sizeForItemAt indexPath: IndexPath
    ) -> CGSize {
        let rawWidth = collectionView.bounds.width
        guard rawWidth > 1 else { return CGSize(width: 1, height: 44) }
        let width = contentWidth(for: collectionViewLayout)
        if hasFooter, indexPath.item == items.count {
            let key = "footer|\(width)"
            if let cached = heightCache[key] {
                return CGSize(width: width, height: cached)
            }
            let height = measuredFooterHeight(width: width)
            heightCache[key] = height
            return CGSize(width: width, height: height)
        }
        let item = items[indexPath.item]
        let lead = tileLead(tileIndex: item.tileIndex, itemIndex: indexPath.item)
        let key = item.sizeKey
        if let cached = heightCache[key] {
            return CGSize(width: width, height: cached)
        }
        if item.height > 1 && item.tileIndex < item.tileCount - 1 {
            let height = item.height + lead
            heightCache[key] = height
            return CGSize(width: width, height: height)
        }
        if let estimate = estimateCache[key] { return CGSize(width: width, height: estimate) }
        let estimate = estimatedHeight(item: item, width: width, leadSpacing: lead)
        estimateCache[key] = estimate
        return CGSize(width: width, height: estimate)
    }

    func collectionView(
        _ collectionView: UICollectionView,
        willDisplay cell: UICollectionViewCell,
        forItemAt indexPath: IndexPath
    ) {
        requestOlderIfNeeded(visibleItem: indexPath.item)
    }

    func collectionView(
        _ collectionView: UICollectionView,
        prefetchItemsAt indexPaths: [IndexPath]
    ) {
        let width = contentWidth(for: collectionView.collectionViewLayout)
        for path in indexPaths where path.item < items.count {
            _ = paperTile(for: items[path.item], width: width)
        }
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if let oldest = collectionView.indexPathsForVisibleItems.map(\.item).min() {
            requestOlderIfNeeded(visibleItem: oldest)
        }
        followTail = !windowDetached && CursorTranscriptScrollPolicy.shouldKeepFollowTail(
            current: followTail,
            viewportHeight: Double(collectionView.bounds.height),
            isPinned: isPinnedToLatest(),
            userScrolling: gate.userScrolling)
        if CursorPaperScrollIsolationPolicy.shouldReportPinnedUser(
            userScrolling: gate.userScrolling)
        {
            reportPinnedUser()
        }
        reportJumpButton()
        evaluateWindow()
    }

    // MARK: - Bounded window

    /// What the paper asks of its model as the reader moves. Unloads cut at a
    /// turn: the id is the user row that becomes the first kept row
    /// (`unloadHead`) or the first row to leave (`unloadTail`).
    enum WindowRequest: Equatable {
        case attachOlder
        case attachNewer
        case unloadHead(before: String)
        case unloadTail(from: String)
    }
    var onWindowRequest: ((WindowRequest) -> Void)?
    var onReanchorLatest: (() -> Bool)?
    /// Set before each render: the paper ends before the newest rows.
    var windowDetached = false
    /// Set before each render: the phone's archive holds rows above the paper.
    var canAttachOlderLocal = false
    private var renderedDetached = false
    /// Advances when back to bottom replaces the paper; window requests
    /// decided before it are dropped.
    private var windowEpoch = 0
    private var windowRequestPending = false
    private var windowRequestedAt: CFTimeInterval = 0

    private var windowGeometry: CursorPaperWindowPolicy.Geometry? {
        guard !items.isEmpty, collectionView.bounds.width > 1, collectionView.bounds.height > 1 else { return nil }
        let viewport = max(1, collectionView.bounds.height - bottomInset)
        let offset = collectionView.contentOffset.y
        let content = collectionView.collectionViewLayout.collectionViewContentSize.height
        return CursorPaperWindowPolicy.Geometry(
            above: Double(max(0, offset)),
            below: Double(max(0, content - (offset + viewport))),
            viewport: Double(viewport),
            rows: items.count,
            following: !windowDetached && followTail && !gate.userScrolling)
    }

    /// Decide after a scroll step or a render, from laid-out heights only.
    private func evaluateWindow() {
        if windowRequestPending, CACurrentMediaTime() - windowRequestedAt > 1 { windowRequestPending = false }
        guard let onWindowRequest, !windowRequestPending, historyPager.presentation == .idle,
              let geometry = windowGeometry else { return }
        let request: WindowRequest?
        switch CursorPaperWindowPolicy.decide(geometry, canAttachOlder: canAttachOlderLocal, detached: windowDetached) {
        case .none: request = nil
        case .attachOlder: request = .attachOlder
        case .attachNewer: request = .attachNewer
        case .unloadHead(let height, let rows): request = headBoundary(height: height, rows: rows).map { .unloadHead(before: $0) }
        case .unloadTail(let height, let rows): request = tailBoundary(height: height, rows: rows).map { .unloadTail(from: $0) }
        }
        guard let request else { return }
        windowRequestPending = true
        windowRequestedAt = CACurrentMediaTime()
        // Never re-enter the model from inside a scroll or layout callback.
        // Back to bottom in between replaces the paper: the request is void.
        let epoch = windowEpoch
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.windowEpoch == epoch else { self.windowRequestPending = false; return }
            onWindowRequest(request)
        }
    }

    /// The first row tile fully on screen and its distance from the viewport
    /// top: the reading position a window change must keep (Chat page check).
    func readingProbe() -> (id: String, y: CGFloat)? {
        let top = collectionView.contentOffset.y
        let cells = (collectionView.collectionViewLayout.layoutAttributesForElements(in: collectionView.bounds) ?? [])
            .filter { $0.representedElementCategory == .cell && $0.frame.minY >= top && $0.indexPath.item < items.count }
            .min { $0.frame.minY < $1.frame.minY }
        return cells.map { (items[$0.indexPath.item].id, $0.frame.minY - top) }
    }

    /// Tiles on screen, top first, with their distance from the viewport top.
    private func visibleReadingAnchors() -> [(item: CursorPaperItem, y: CGFloat)] {
        let top = collectionView.contentOffset.y
        return (collectionView.collectionViewLayout.layoutAttributesForElements(in: collectionView.bounds) ?? [])
            .filter { $0.representedElementCategory == .cell && $0.indexPath.item < items.count }
            .sorted { $0.frame.minY < $1.frame.minY }
            .map { (items[$0.indexPath.item], $0.frame.minY - top) }
    }

    /// Puts the first unchanged tile that is still on the paper back at its
    /// distance from the viewport top (a tile whose turn gained or lost rows
    /// may change height; one whose content is the same does not), clamped
    /// to the content.
    private func restoreReading(_ anchors: [(item: CursorPaperItem, y: CGFloat)]) {
        collectionView.layoutIfNeeded()
        var found: (index: Int, y: CGFloat)?
        var fallback: (index: Int, y: CGFloat)?
        for anchor in anchors {
            guard let index = items.firstIndex(where: { $0.id == anchor.item.id }) else { continue }
            if items[index].row == anchor.item.row, anchor.y >= 0 { found = (index, anchor.y); break }
            if fallback == nil { fallback = (index, anchor.y) }
        }
        guard let target = found ?? fallback, let attributes = collectionView.layoutAttributesForItem(
            at: IndexPath(item: target.index, section: 0)) else { return }
        let lower = -collectionView.adjustedContentInset.top
        let upper = max(lower, collectionView.contentSize.height - collectionView.bounds.height
            + collectionView.adjustedContentInset.bottom)
        let offset = min(max(attributes.frame.minY - target.y, lower), upper)
        if abs(offset - collectionView.contentOffset.y) > 0.5 { collectionView.contentOffset.y = offset }
    }

    /// Where the tile `id` sits now, from the top of the viewport.
    func readingY(of id: String) -> CGFloat? {
        collectionView.layoutIfNeeded()
        guard let index = items.firstIndex(where: { $0.id == id }),
              let attributes = collectionView.layoutAttributesForItem(at: IndexPath(item: index, section: 0)) else { return nil }
        return attributes.frame.minY - collectionView.contentOffset.y
    }

    /// System memory warning: keep the reader's ±10 screens.
    func shrinkForMemoryWarning() {
        guard let onWindowRequest, let geometry = windowGeometry else { return }
        let shrink = CursorPaperWindowPolicy.memoryShrink(geometry)
        let head = shrink.head > 1 ? headBoundary(height: shrink.head, rows: .max) : nil
        let tail = shrink.tail > 1 ? tailBoundary(height: shrink.tail, rows: .max) : nil
        markdownCache.removeAll()
        pagesCache.removeAll()
        imageCache.removeAll()
        if let head { onWindowRequest(.unloadHead(before: head)) }
        if let tail { onWindowRequest(.unloadTail(from: tail)) }
    }

    private func itemHeightForWindow(_ index: Int, width: CGFloat) -> Double {
        let item = items[index]
        if let cached = heightCache[item.sizeKey] { return Double(cached) }
        if let estimate = estimateCache[item.sizeKey] { return Double(estimate) }
        return Double(estimatedHeight(item: item, width: width,
                                      leadSpacing: tileLead(tileIndex: item.tileIndex, itemIndex: index)))
    }

    /// The user row that becomes the paper's first row after about `height`
    /// points or `rows` rows leave the top (whole turns leave).
    private func headBoundary(height: Double, rows: Int) -> String? {
        let width = contentWidth(for: collectionView.collectionViewLayout)
        var removed = 0.0
        var index = 0
        while index < items.count - 1, removed < height, index < rows {
            removed += itemHeightForWindow(index, width: width)
            index += 1
        }
        // Back to the turn that holds the cut: no turn is split.
        while index > 0, items[index].row.kind != .user { index -= 1 }
        guard index > 0, items[index].row.kind == .user else { return nil }
        return items[index].row.id
    }

    /// The first user row to leave when about `height` points or `rows` rows
    /// leave the bottom (whole turns leave).
    private func tailBoundary(height: Double, rows: Int) -> String? {
        let width = contentWidth(for: collectionView.collectionViewLayout)
        var removed = 0.0
        var count = 0
        var index = items.count - 1
        while index > 0, removed < height, count < rows {
            removed += itemHeightForWindow(index, width: width)
            count += 1
            index -= 1
        }
        guard count > 0 else { return nil }
        // Forward to the next turn start: the reader's turn stays whole.
        var cut = index + 1
        while cut < items.count, items[cut].row.kind != .user { cut += 1 }
        guard cut < items.count, cut > 0 else { return nil }
        return items[cut].row.id
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        onUserNavigation?()
        historyPager.userBeganDragging()
        followTail = false
        gate.beginDragging()
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        gate.endDragging(willDecelerate: decelerate)
        if !decelerate { followTail = isPinnedToLatest() }
        if !decelerate {
            reportPinnedUser()
            onUserScrollEnded?()
        }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        gate.endDecelerating()
        followTail = isPinnedToLatest()
        reportPinnedUser()
        onUserScrollEnded?()
    }

    private func isPinnedToLatest() -> Bool {
        CursorTranscriptScrollPolicy.isAtBottom(
            offsetY: Double(collectionView.contentOffset.y),
            contentHeight: Double(collectionView.contentSize.height),
            viewportHeight: Double(collectionView.bounds.height),
            bottomInset: Double(bottomInset))
    }

    private func reportJumpButton() {
        // A window that ends before the newest rows is never at the bottom.
        setJumpButtonVisible(
            CursorTranscriptScrollPolicy.jumpButtonVisible(isPinned: isPinnedToLatest()) || windowDetached)
    }

    private func setJumpButtonVisible(_ visible: Bool) {
        guard visible != jumpButtonVisible else { return }
        jumpButtonVisible = visible
        jumpButton.isUserInteractionEnabled = visible
        let apply = {
            self.jumpButton.alpha = visible ? 1 : 0
            self.jumpButton.transform = visible
                ? .identity
                : CGAffineTransform(scaleX: 0.85, y: 0.85)
        }
        if gate.userScrolling {
            apply()
            return
        }
        UIView.animate(withDuration: 0.18, delay: 0, options: [.beginFromCurrentState], animations: apply)
    }

    private func requestOlderIfNeeded(visibleItem: Int) {
        if onLoadHistoryPage != nil { historyPager.scrolled(); return }
        guard CursorTranscriptScrollPolicy.shouldRequestOlder(
            hasOlder: hasOlder,
            userScrolling: gate.userScrolling,
            alreadyRequested: gate.alreadyRequested,
            visibleItem: visibleItem)
        else { return }
        gate.markRequested()
        onNeedOlder?()
    }

    private func reportPinnedUser() {
        var passed = Set<String>()
        for index in userItemIndexes where index < items.count {
            let row = items[index].row
            guard row.kind == .user else { continue }
            guard let attrs = collectionView.layoutAttributesForItem(at: IndexPath(item: index, section: 0))
            else { continue }
            if AgentStickyLocatePolicy.isAtOrAboveMidpoint(
                visualTopY: Double(attrs.frame.minY),
                contentOffsetY: Double(collectionView.contentOffset.y),
                viewportHeight: Double(collectionView.bounds.height),
                bottomInset: Double(collectionView.adjustedContentInset.bottom),
                flipped: false)
            {
                passed.insert(row.id)
            }
        }
        onPinnedUser?(AgentStickyLocatePolicy.readingUserId(
            userIdsOldestFirst: userIdsOldestFirst,
            passedMidpoint: passed,
            hasOlder: hasOlder))
    }

    private func contentWidth(for layout: UICollectionViewLayout) -> CGFloat {
        let inset = (layout as? UICollectionViewFlowLayout).map {
            $0.sectionInset.left + $0.sectionInset.right
        } ?? 28
        let width = collectionView.bounds.width - inset
        return width > 0 ? width : max(UIScreen.main.bounds.width - inset, 1)
    }

    private func markdownKey(_ row: CursorTranscriptPresentation.Row) -> String {
        "\(row.id)|\(row.text.count)|\(row.isStreaming)"
    }

    private func attributedMarkdown(for row: CursorTranscriptPresentation.Row) -> NSAttributedString {
        let key = markdownKey(row)
        if let cached = markdownCache[key] { return cached }
        let painted = CursorMarkdownPaint.attributed(
            row.text, isStreaming: row.isStreaming)
        markdownCache[key] = painted
        return painted
    }

    private func paperSlice(for item: CursorPaperItem) -> NSAttributedString {
        let painted = attributedMarkdown(for: item.row)
        guard item.charLength > 0,
              item.charLocation >= 0,
              item.charLocation + item.charLength <= painted.length
        else { return painted }
        return painted.attributedSubstring(
            from: NSRange(location: item.charLocation, length: item.charLength))
    }

    private func paperTile(for item: CursorPaperItem, width: CGFloat) -> CursorPaperRaster.Tile? {
        guard !CursorPaperRasterPolicy.usesLiveText(
            isStreaming: item.row.isStreaming,
            isAssistant: item.row.kind == .assistant)
        else { return nil }
        guard width > 1 else { return nil }
        let key = "\(itemHeightKey(item))|\(Int(width.rounded()))"
        if let cached = imageCache[key] { return cached }
        let tile = CursorPaperRaster.tile(
            attributed: paperSlice(for: item),
            width: width,
            height: item.height,
            traits: traitCollection)
        imageCache[key] = tile
        return tile
    }

    private func repaintForAppearance() {
        imageCache.removeAll(keepingCapacity: true)
        guard window != nil else { return }
        let width = contentWidth(for: collectionView.collectionViewLayout)
        warmCommittedPaper(width: width, measureMissingHeights: false)
        for path in collectionView.indexPathsForVisibleItems where items.indices.contains(path.item) {
            guard let cell = collectionView.cellForItem(at: path) as? CursorRowCell,
                  let tile = paperTile(for: items[path.item], width: width) else { continue }
            cell.replacePaperTile(tile)
        }
    }

    private func warmCommittedPaper(width: CGFloat, measureMissingHeights: Bool = true) {
        guard width > 1, !items.isEmpty else { return }
        let viewport = max(collectionView.bounds.height, UIScreen.main.bounds.height)
        let visibleItems = collectionView.indexPathsForVisibleItems.map(\.item).sorted()
        let visible: Range<Int>? = visibleItems.isEmpty
            ? nil
            : visibleItems.first!..<(visibleItems.last! + 1)
        let range = CursorPaperRasterPolicy.warmupRange(
            itemCount: items.count,
            heights: items.map { $0.height > 0 ? Double($0.height) : 80 },
            viewportHeight: Double(viewport),
            visible: visible,
            pinToTail: followTail || visible == nil)
        for index in range {
            let item = items[index]
            if CursorPaperRasterPolicy.shouldWarmBeforeScroll(
                isStreaming: item.row.isStreaming,
                isAssistant: item.row.kind == .assistant)
            {
                _ = paperTile(for: item, width: width)
            }
            let lead = tileLead(tileIndex: item.tileIndex, itemIndex: index)
            let key = item.sizeKey
            if measureMissingHeights, heightCache[key] == nil {
                heightCache[key] = item.height > 1 && item.tileIndex < item.tileCount - 1
                    ? item.height + lead
                    : measuredItemHeight(item: item, width: width, leadSpacing: lead)
            }
        }
    }

    private func itemHeightKey(_ item: CursorPaperItem) -> String { item.heightKey }

    private func pagesKey(_ row: CursorTranscriptPresentation.Row, width: CGFloat) -> String {
        "\(markdownKey(row))|\(Int(width.rounded()))"
    }

    private func warmNewestExact(width: CGFloat) {
        guard width > 1, !items.isEmpty else { return }
        let newest = Set(rows.suffix(CursorPaperMeasurePolicy.newestExactPrefetch).map(\.id))
        for (index, item) in items.enumerated()
        where newest.contains(item.row.id)
            || CursorPaperMeasurePolicy.shouldExactMeasure(
                itemIndex: index,
                itemCount: items.count,
                visibleLowerBound: nil,
                visibleUpperBound: nil)
        {
            let lead = tileLead(tileIndex: item.tileIndex, itemIndex: index)
            let key = item.sizeKey
            if heightCache[key] == nil {
                heightCache[key] = item.height > 1 && item.tileIndex < item.tileCount - 1
                    ? item.height + lead
                    : measuredItemHeight(item: item, width: width, leadSpacing: lead)
            }
            if CursorPaperRasterPolicy.shouldWarmBeforeScroll(
                isStreaming: item.row.isStreaming,
                isAssistant: item.row.kind == .assistant)
            {
                _ = paperTile(for: item, width: width)
            }
        }
    }

    private func estimatedHeight(
        item: CursorPaperItem,
        width: CGFloat,
        leadSpacing: CGFloat
    ) -> CGFloat {
        if item.height > 1 {
            return item.height + leadSpacing
        }
        let kind: AgentTranscriptPaintPolicy.RowKind
        switch item.row.kind {
        case .user: kind = .user
        case .assistant: kind = .assistant
        case .thought: kind = .thinking
        case .worked, .activity: kind = .toolUse
        case .notice: kind = .system
        }
        let sample = String(item.row.text.prefix(1024))
        let scale = ChatTextScalePolicy.multiplier(for: ChatTextScalePolicy.currentLevel())
        let height: Double
        if kind == .assistant {
            height = AgentTranscriptPaintPolicy.estimatedTextHeight(
                sample, width: Double(max(1, width)) / scale) * scale
        } else {
            let expanded = (item.row.kind == .thought && !collapsedThought.contains(item.row.id))
                || (item.row.kind == .activity && expandedActivity.contains(item.row.id))
            height = AgentTranscriptPaintPolicy.estimatedHeight(
                kind: kind,
                lineCount: AgentTranscriptPaintPolicy.lineCount(sample),
                charCount: sample.utf8.count,
                expanded: expanded) * scale
        }
        return CGFloat(height) + leadSpacing
    }

    private func rebuildItems(width: CGFloat) {
        userIdsOldestFirst = rows.compactMap { $0.kind == .user ? $0.id : nil }
        items = makeItems(rows: rows, width: width)
    }

    private func makeItems(rows: [CursorTranscriptPresentation.Row], width: CGFloat) -> [CursorPaperItem] {
        var next: [CursorPaperItem] = []
        var hidingWorked = false
        let newest = Set(rows.suffix(CursorPaperMeasurePolicy.newestExactPrefetch).map(\.id))
        // Once a tail reply is tiled, keep those tile ids. Collapsing it
        // after it ages out of the newest 16 turns a live append into
        // reloadAll. Do not union the current viewport — scrolling over an
        // old novel must not retile it on the next SSE tick.
        paginatedRowIds = paginatedRowIds.intersection(Set(rows.map(\.id))).union(newest)
        var rowKey = ""
        func add(_ item: CursorPaperItem) {
            var item = item
            item.heightKey = "\(item.id)|\(rowKey)|\(item.charLocation)|\(item.charLength)|\(item.tileIndex)"
            item.sizeKey = "\(item.heightKey)|\(Int(tileLead(tileIndex: item.tileIndex, itemIndex: next.count)))"
            next.append(item)
        }
        for (rowIndex, row) in rows.enumerated() {
            if row.kind == .user { hidingWorked = false }
            if row.kind == .worked {
                hidingWorked = collapsedWorked.contains(row.id)
            } else if hidingWorked, row.kind == .thought || row.kind == .activity {
                continue
            }
            rowKey = rowHeightKey(row)
            let paginate = row.kind == .assistant && !row.isStreaming && width > 1
                && (paginatedRowIds.contains(row.id)
                    || CursorPaperMeasurePolicy.shouldPaginateAssistant(
                        itemIndex: rowIndex,
                        itemCount: rows.count,
                        visibleLowerBound: nil,
                        visibleUpperBound: nil))
            if paginate {
                let painted = attributedMarkdown(for: row)
                let key = pagesKey(row, width: width)
                let result: (pages: [CursorPaperTypesetter.Page], truncated: Bool)
                if let cached = pagesCache[key] {
                    result = cached
                } else {
                    result = CursorPaperTypesetter.pages(
                        attributed: painted,
                        width: width,
                        pageHeight: CGFloat(CursorPaperTilePolicy.pageHeight))
                    pagesCache[key] = result
                }
                let pages = result.pages
                let count = max(1, pages.count)
                for (index, page) in pages.enumerated() {
                    add(CursorPaperItem(
                        id: "\(row.id)#t\(index)",
                        row: row,
                        tileIndex: index,
                        tileCount: count,
                        charLocation: page.location,
                        charLength: page.length,
                        height: page.height,
                        tailTruncated: result.truncated && index == count - 1))
                }
            } else {
                add(CursorPaperItem(
                    id: "\(row.id)#t0",
                    row: row,
                    tileIndex: 0,
                    tileCount: 1,
                    charLocation: 0,
                    charLength: 0,
                    height: 0))
            }
        }
        return next
    }

    private func measuredItemHeight(
        item: CursorPaperItem,
        width: CGFloat,
        leadSpacing: CGFloat
    ) -> CGFloat {
        let cell = sizingCell ?? CursorRowCell(frame: CGRect(x: 0, y: 0, width: width, height: 1))
        if sizingCell == nil {
            // Off-hierarchy only. addSubview lets layoutIfNeeded walk a
            // fitting cell and recurse until SIGSEGV (Grok 61/62 class).
            cell.isHidden = true
            cell.isUserInteractionEnabled = false
            sizingCell = cell
        }
        cell.contentView.frame = CGRect(x: 0, y: 0, width: width, height: 1)
        applyRow(cell, item: item, width: width, leadSpacing: leadSpacing, interactive: false)
        return cell.preferredHeight(width: width)
    }

    private func measuredFooterHeight(width: CGFloat) -> CGFloat {
        let cell = sizingFooter ?? CursorTranscriptCell(frame: CGRect(x: 0, y: 0, width: width, height: 1))
        if sizingFooter == nil {
            cell.isHidden = true
            cell.isUserInteractionEnabled = false
            sizingFooter = cell
        }
        cell.frame = CGRect(x: 0, y: 0, width: width, height: 1)
        cell.installFooter(footer)
        return cell.preferredHeight(width: width)
    }
}

private struct CursorOlderPageRequestGate {
    var userScrolling = false
    var alreadyRequested = false

    mutating func beginDragging() {
        userScrolling = true
        alreadyRequested = false
    }

    mutating func endDragging(willDecelerate: Bool) {
        if !willDecelerate { userScrolling = false }
    }

    mutating func endDecelerating() {
        userScrolling = false
    }

    mutating func markRequested() {
        alreadyRequested = true
    }

    mutating func cancelUserScroll() {
        userScrolling = false
        alreadyRequested = false
    }
}

private enum CursorPaperChrome {
    static let textPrimary = NextingTheme.uiTextPrimary
    static let textSecondary = NextingTheme.uiTextSecondary
    static let textTertiary = NextingTheme.uiTextTertiary
    static let error = NextingTheme.adaptiveUIColor(0xFF3B30, 0xFFAAA2)
    static let bubble = NextingTheme.adaptiveUIColor(0xEDEDEB, 0x2D3036)
}

private struct CursorPaperItem: Equatable {
    var id: String
    var row: CursorTranscriptPresentation.Row
    var tileIndex: Int
    var tileCount: Int
    var charLocation: Int
    var charLength: Int
    var height: CGFloat
    /// True on the last tile when the 200-page raster budget cut the reply's
    /// tail — the cell must disclose the cut and offer the full reader.
    var tailTruncated = false
    /// Height-cache keys, built once when the item is made: the flow layout
    /// asks `sizeForItemAt` for every item on each pass, so building the key
    /// (and counting the row text) there made every pass O(total text).
    var heightKey = ""
    /// `heightKey` plus the tile's lead spacing at its paper position.
    var sizeKey = ""
}

/// TextKit pagination for committed assistant ink. One NSTextContainer
/// per phone page so a recycled cell never binds a multi-screen novel.
enum CursorPaperTypesetter {
    struct Page: Equatable {
        var location: Int
        var length: Int
        var height: CGFloat
    }

    /// The character under a point inside a tile, mapped through the same
    /// TextKit stack that baked the tile (the raster draws the slice the
    /// layout paginates, so image y and container y are one coordinate).
    /// One extra layout per anchor capture — never on the scroll path.
    static func charOffset(
        atY y: CGFloat, tileIndex: Int,
        attributed: NSAttributedString, width: CGFloat, pageHeight: CGFloat
    ) -> (offset: Int, yInTile: CGFloat)? {
        guard attributed.length > 0, width > 1, pageHeight > 1, tileIndex >= 0 else { return nil }
        return withPaperLayout(
            attributed: attributed, width: width, pageHeight: pageHeight,
            throughContainer: tileIndex
        ) { manager in
            guard tileIndex < manager.textContainers.count else { return nil }
            let container = manager.textContainers[tileIndex]
            guard manager.glyphRange(for: container).length > 0 else { return nil }
            let glyph = manager.glyphIndex(for: CGPoint(x: 8, y: max(0, y)), in: container)
            guard glyph < manager.numberOfGlyphs else { return nil }
            let rect = manager.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container)
            return (manager.characterIndexForGlyph(at: glyph), rect.minY)
        }
    }

    /// The tile and y-in-tile of a source character after a reflow changed
    /// the pagination. Lays out only through the covering tile — a char on
    /// page 2 of 200 never pays for the other 198.
    static func tilePosition(
        forCharOffset offset: Int,
        attributed: NSAttributedString, width: CGFloat, pageHeight: CGFloat
    ) -> (tileIndex: Int, yInTile: CGFloat)? {
        guard attributed.length > 0, width > 1, pageHeight > 1 else { return nil }
        return withPaperLayout(
            attributed: attributed, width: width, pageHeight: pageHeight,
            throughCharOffset: offset
        ) { manager in
            for (index, container) in manager.textContainers.enumerated() {
                let glyphs = manager.glyphRange(for: container)
                guard glyphs.length > 0 else { continue }
                let chars = manager.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
                let covered = chars.location + chars.length
                guard offset < covered || covered >= attributed.length else { continue }
                let clamped = min(max(offset, chars.location), covered - 1)
                let glyph = manager.glyphIndexForCharacter(at: clamped)
                guard glyph < manager.numberOfGlyphs else { return nil }
                let rect = manager.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container)
                return (index, rect.minY)
            }
            return nil
        }
    }

    /// Runs `body` against the paginated layout stack built exactly the way
    /// `pages` does — same container size and order, so tile boundaries
    /// agree. The closure form is load-bearing: NSLayoutManager does NOT
    /// retain its NSTextStorage, so every glyph query must run while the
    /// storage is still in scope. Stops after `throughContainer` (capture
    /// knows its tile already) or after the container covering
    /// `throughCharOffset` (restore bounds its search), and always stops
    /// once the text is exhausted.
    private static func withPaperLayout<T>(
        attributed: NSAttributedString, width: CGFloat, pageHeight: CGFloat,
        throughContainer: Int? = nil, throughCharOffset: Int? = nil,
        body: (NSLayoutManager) -> T
    ) -> T {
        let storage = NSTextStorage(attributedString: attributed)
        let manager = NSLayoutManager()
        storage.addLayoutManager(manager)
        var index = 0
        while true {
            if let limit = throughContainer, index > limit { break }
            let container = NSTextContainer(size: CGSize(width: width, height: pageHeight))
            container.lineFragmentPadding = 0
            container.widthTracksTextView = false
            container.heightTracksTextView = false
            manager.addTextContainer(container)
            manager.ensureLayout(for: container)
            var glyphs = manager.glyphRange(for: container)
            if glyphs.length == 0 {
                container.size = CGSize(width: width, height: .greatestFiniteMagnitude)
                manager.ensureLayout(for: container)
                glyphs = manager.glyphRange(for: container)
            }
            index += 1
            if glyphs.length == 0 { break }
            let chars = manager.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
            let covered = chars.location + chars.length
            if covered >= attributed.length { break }
            if let stop = throughCharOffset, covered > stop { break }
        }
        return body(manager)
    }

    static func pages(
        attributed: NSAttributedString,
        width: CGFloat,
        pageHeight: CGFloat
    ) -> (pages: [Page], truncated: Bool) {
        guard attributed.length > 0, width > 1, pageHeight > 1 else {
            return ([Page(location: 0, length: attributed.length, height: 24)], false)
        }
        // One pagination loop serves both the tiles and the anchor mapping —
        // never maintain a second copy: the anchor is only exact while it
        // paginates byte-identically to the ink it maps.
        return withPaperLayout(
            attributed: attributed, width: width, pageHeight: pageHeight,
            throughContainer: 199
        ) { manager in
            var pages: [Page] = []
            for container in manager.textContainers {
                let glyphs = manager.glyphRange(for: container)
                if glyphs.length == 0 { break }
                let chars = manager.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
                let used = manager.usedRect(for: container)
                pages.append(Page(
                    location: chars.location,
                    length: chars.length,
                    height: max(1, ceil(used.height))))
                if chars.location + chars.length >= attributed.length { break }
            }
            guard !pages.isEmpty else {
                return ([Page(location: 0, length: attributed.length, height: 24)], false)
            }
            // Raster budget: beyond 200 phone pages the paper stops tiling and
            // the cell discloses the cut with a full-reader entry instead of
            // silently dropping the tail.
            let last = pages[pages.count - 1]
            return (pages, last.location + last.length < attributed.length)
        }
    }
}

enum CursorPaperRaster {
    struct Link {
        let url: URL
        let label: String
        let rects: [CGRect]
    }

    struct Tile {
        let image: UIImage
        let links: [Link]
    }

    static func tile(
        attributed: NSAttributedString,
        width: CGFloat,
        height: CGFloat = 0,
        traits: UITraitCollection = .current
    ) -> Tile {
        let drawnHeight: CGFloat
        if height > 1 {
            drawnHeight = ceil(height)
        } else {
            let bounds = attributed.boundingRect(
                with: CGSize(width: width, height: .greatestFiniteMagnitude),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                context: nil)
            drawnHeight = max(1, ceil(bounds.height))
        }
        let size = CGSize(width: max(1, width), height: drawnHeight)
        let format = UIGraphicsImageRendererFormat.preferred()
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        let bounds = CGRect(origin: .zero, size: size)
        var linkRanges: [(URL, NSRange)] = []
        attributed.enumerateAttribute(.link, in: NSRange(location: 0, length: attributed.length)) { value, range, _ in
            guard let url = value as? URL, CursorLoopbackLink.isLoopback(url) else { return }
            linkRanges.append((url, range))
        }
        var links: [Link] = []
        let image = renderer.image { ctx in
            traits.performAsCurrent {
                NextingTheme.uiPaper.resolvedColor(with: traits).setFill()
                ctx.fill(bounds)
                if linkRanges.isEmpty {
                    attributed.draw(
                        with: bounds, options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
                } else {
                    links = drawLinkedText(attributed, linkRanges: linkRanges, bounds: bounds)
                }
            }
        }
        return Tile(image: image, links: links)
    }

    /// Paint and measure hit areas using one layout so taps match the printed glyphs.
    private static func drawLinkedText(
        _ attributed: NSAttributedString, linkRanges: [(URL, NSRange)], bounds: CGRect
    ) -> [Link] {
        let storage = NSTextStorage(attributedString: attributed)
        let manager = NSLayoutManager()
        let container = NSTextContainer(size: bounds.size)
        container.lineFragmentPadding = 0
        storage.addLayoutManager(manager)
        manager.addTextContainer(container)
        let visible = manager.glyphRange(for: container)
        manager.drawBackground(forGlyphRange: visible, at: .zero)
        manager.drawGlyphs(forGlyphRange: visible, at: .zero)
        let text = attributed.string as NSString
        return linkRanges.compactMap { url, range in
            let glyphs = NSIntersectionRange(
                manager.glyphRange(forCharacterRange: range, actualCharacterRange: nil), visible)
            guard glyphs.length > 0 else { return nil }
            var rects: [CGRect] = []
            manager.enumerateEnclosingRects(
                forGlyphRange: glyphs,
                withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0),
                in: container
            ) { rect, _ in
                let clipped = rect.intersection(bounds)
                if !clipped.isEmpty { rects.append(clipped) }
            }
            guard !rects.isEmpty else { return nil }
            return Link(url: url, label: text.substring(with: range), rects: rects)
        }
    }
}

/// Codex-style UIKit row. SwiftUI hosting + nested UITextView was the
/// scroll hitch: every recycle rebuilt a hosting tree. A tall committed
/// reply is now one tile per cell, not one novel UITextView.
private final class CursorRowCell: UICollectionViewCell, UITextViewDelegate {
    private let stack = UIStackView()
    private let userRow = UIStackView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let bubble = UIView()
    private let bubbleStack = UIStackView()
    private let userLabel = UILabel()
    private let messageReceipt = OutgoingMessageReceiptView()
    private let thumbRow = UIStackView()
    private let failCard = UIView()
    private let failLabel = UILabel()
    private let retryButton = UIButton(type: .system)
    private let discardButton = UIButton(type: .system)
    private var onRetry: (() -> Void)?
    private var onDiscard: (() -> Void)?
    private let workedButton = UIButton(type: .system)
    private let thoughtButton = UIButton(type: .system)
    private let activityButton = UIButton(type: .system)
    private let sortButton = UIButton(type: .system)
    private let noticeLabel = UILabel()
    private let thoughtLabel = UILabel()
    private let filesLabel = UILabel()
    private var onWorkedTap: (() -> Void)?
    private var onThoughtTap: (() -> Void)?
    private var onActivityTap: (() -> Void)?
    private var onSortTap: (() -> Void)?
    private let assistantView = TranscriptCopyTextView()
    private let paperView = UIImageView()
    private var paperLinks: [CursorPaperRaster.Link] = []
    private var onLocalhostLink: ((URL) -> Bool)?
    private var linkGeneration = 0
    private let actionRow = UIStackView()
    private let copyButton = UIButton(type: .system)
    private let readFullButton = UIButton(type: .system)
    private let tailNoticeLabel = UILabel()
    private let changesButton = UIButton(type: .system)
    private var onCopy: (() -> Void)?
    private var onReadFull: (() -> Void)?
    private var onOpenChanges: (() -> Void)?
    private var onImageTap: ((CursorTranscriptPresentation.CursorPaintedMedia) -> Void)?
    private var thumbTasks: [Int: Task<Void, Never>] = [:]
    private var thumbMedia: [CursorTranscriptPresentation.CursorPaintedMedia] = []
    private var assistantHeight: NSLayoutConstraint!
    private var paperViewHeight: NSLayoutConstraint!
    private var stackTop: NSLayoutConstraint!

    /// Caret-addressable text (streaming assistant) — the Grok-style anchor
    /// path. Committed rows are raster and anchor through the typesetter.
    var readingTextView: UITextView? { assistantView.isHidden ? nil : assistantView }
    /// The baked tile image: top-aligned at cell width, so a viewport y maps
    /// 1:1 into the tile's TextKit page.
    var readingPaperView: UIImageView? {
        paperView.isHidden || paperView.image == nil ? nil : paperView
    }

    func replacePaperTile(_ tile: CursorPaperRaster.Tile) {
        applyPaperTile(tile)
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = NextingTheme.uiPaper
        contentView.backgroundColor = NextingTheme.uiPaper
        isOpaque = true
        contentView.isOpaque = true
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(stack)
        stackTop = stack.topAnchor.constraint(equalTo: contentView.topAnchor)
        NSLayoutConstraint.activate([
            stackTop,
            stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])

        userRow.axis = .horizontal
        userRow.alignment = .center
        userRow.spacing = 8
        spinner.color = CursorPaperChrome.textTertiary
        spinner.hidesWhenStopped = true
        bubble.backgroundColor = CursorPaperChrome.bubble
        bubble.layer.cornerRadius = 12
        bubble.layer.cornerCurve = .continuous
        userLabel.font = ChatPaperTypography.system(15)
        userLabel.textColor = CursorPaperChrome.textPrimary
        userLabel.numberOfLines = 0
        thumbRow.axis = .horizontal
        thumbRow.alignment = .top
        thumbRow.spacing = 8
        thumbRow.isHidden = true
        bubbleStack.axis = .vertical
        bubbleStack.spacing = 8
        bubbleStack.translatesAutoresizingMaskIntoConstraints = false
        bubbleStack.addArrangedSubview(userLabel)
        bubble.addSubview(bubbleStack)
        NSLayoutConstraint.activate([
            bubbleStack.topAnchor.constraint(
                equalTo: bubble.topAnchor,
                constant: ChatPaperTypography.spacing(10)),
            bubbleStack.leadingAnchor.constraint(
                equalTo: bubble.leadingAnchor,
                constant: ChatPaperTypography.spacing(14)),
            bubbleStack.trailingAnchor.constraint(
                equalTo: bubble.trailingAnchor,
                constant: -ChatPaperTypography.spacing(14)),
            bubbleStack.bottomAnchor.constraint(
                equalTo: bubble.bottomAnchor,
                constant: -ChatPaperTypography.spacing(10)),
        ])
        userRow.addArrangedSubview(spinner)
        userRow.addArrangedSubview(bubble)
        failLabel.font = ChatPaperTypography.system(13, weight: .semibold)
        failLabel.textColor = CursorPaperChrome.error
        failLabel.numberOfLines = 2
        failLabel.text = L10n.Cursor.deliveryFailedRetryable
        retryButton.setTitle(L10n.Cursor.deliveryRetry, for: .normal)
        retryButton.setTitleColor(CursorPaperChrome.error, for: .normal)
        retryButton.titleLabel?.font = ChatPaperTypography.system(13, weight: .semibold)
        retryButton.contentHorizontalAlignment = .leading
        retryButton.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)
        discardButton.setTitle(L10n.Cursor.deliveryDelete, for: .normal)
        discardButton.setTitleColor(CursorPaperChrome.error, for: .normal)
        discardButton.titleLabel?.font = ChatPaperTypography.system(13, weight: .semibold)
        discardButton.contentHorizontalAlignment = .leading
        discardButton.addTarget(self, action: #selector(discardTapped), for: .touchUpInside)
        let failActions = UIStackView(arrangedSubviews: [retryButton, discardButton, UIView()])
        failActions.axis = .horizontal
        failActions.spacing = 16
        let failStack = UIStackView(arrangedSubviews: [failLabel, failActions])
        failStack.axis = .vertical
        failStack.spacing = 6
        failStack.translatesAutoresizingMaskIntoConstraints = false
        failCard.translatesAutoresizingMaskIntoConstraints = false
        failCard.backgroundColor = CursorPaperChrome.error.withAlphaComponent(0.06)
        failCard.layer.cornerRadius = 12
        failCard.layer.cornerCurve = .continuous
        failCard.layer.borderWidth = 1
        failCard.nextingBorderColor(CursorPaperChrome.error.withAlphaComponent(0.25))
        failCard.addSubview(failStack)
        NSLayoutConstraint.activate([
            failStack.topAnchor.constraint(
                equalTo: failCard.topAnchor,
                constant: ChatPaperTypography.spacing(10)),
            failStack.leadingAnchor.constraint(
                equalTo: failCard.leadingAnchor,
                constant: ChatPaperTypography.spacing(12)),
            failStack.trailingAnchor.constraint(
                equalTo: failCard.trailingAnchor,
                constant: -ChatPaperTypography.spacing(12)),
            failStack.bottomAnchor.constraint(
                equalTo: failCard.bottomAnchor,
                constant: -ChatPaperTypography.spacing(10)),
        ])

        styleHeader(workedButton, size: 12)
        workedButton.addTarget(self, action: #selector(workedTapped), for: .touchUpInside)
        styleHeader(thoughtButton, size: 12)
        thoughtButton.addTarget(self, action: #selector(thoughtTapped), for: .touchUpInside)
        styleHeader(activityButton, size: 12)
        activityButton.addTarget(self, action: #selector(activityTapped), for: .touchUpInside)
        sortButton.contentHorizontalAlignment = .leading
        sortButton.titleLabel?.font = ChatPaperTypography.system(12, weight: .semibold)
        sortButton.setTitleColor(CursorPaperChrome.textTertiary, for: .normal)
        sortButton.addTarget(self, action: #selector(sortTapped), for: .touchUpInside)
        thoughtLabel.font = ChatPaperTypography.system(14)
        thoughtLabel.textColor = CursorPaperChrome.textSecondary
        thoughtLabel.numberOfLines = 0
        filesLabel.font = ChatPaperTypography.mono(12)
        filesLabel.textColor = CursorPaperChrome.textSecondary
        filesLabel.numberOfLines = 0

        assistantView.isScrollEnabled = false
        assistantView.isEditable = false
        assistantView.isSelectable = true
        assistantView.delegate = self
        assistantView.backgroundColor = NextingTheme.uiPaper
        assistantView.isOpaque = true
        assistantView.textContainerInset = .zero
        assistantView.textContainer.lineFragmentPadding = 0
        assistantView.dataDetectorTypes = []
        assistantView.layoutManager.allowsNonContiguousLayout = true
        assistantView.setContentCompressionResistancePriority(.required, for: .vertical)
        paperView.isOpaque = true
        paperView.backgroundColor = NextingTheme.uiPaper
        paperView.contentMode = .top
        paperView.clipsToBounds = true
        paperView.isHidden = true
        paperView.isAccessibilityElement = false
        paperView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(paperLinkTapped(_:))))
        paperView.isUserInteractionEnabled = false
        paperView.setContentCompressionResistancePriority(.required, for: .vertical)
        assistantHeight = assistantView.heightAnchor.constraint(equalToConstant: 1)
        assistantHeight.isActive = true
        paperViewHeight = paperView.heightAnchor.constraint(equalToConstant: 1)
        paperViewHeight.isActive = true

        copyButton.isHidden = true
        copyButton.titleLabel?.font = ChatPaperTypography.system(12)
        copyButton.setTitle(L10n.Cursor.copyReply, for: .normal)
        copyButton.setTitleColor(CursorPaperChrome.textTertiary, for: .normal)
        copyButton.contentHorizontalAlignment = .leading
        copyButton.addTarget(self, action: #selector(copyTapped), for: .touchUpInside)
        readFullButton.isHidden = true
        readFullButton.titleLabel?.font = ChatPaperTypography.system(12)
        readFullButton.setTitleColor(CursorPaperChrome.textTertiary, for: .normal)
        readFullButton.contentHorizontalAlignment = .leading
        readFullButton.setTitle(L10n.Cursor.readFull, for: .normal)
        readFullButton.addTarget(self, action: #selector(readFullTapped), for: .touchUpInside)
        tailNoticeLabel.isHidden = true
        tailNoticeLabel.font = ChatPaperTypography.system(11)
        tailNoticeLabel.textColor = CursorPaperChrome.textTertiary
        tailNoticeLabel.numberOfLines = 0
        tailNoticeLabel.text = L10n.Cursor.paperTailTruncated
        changesButton.titleLabel?.font = ChatPaperTypography.system(12)
        changesButton.setTitleColor(CursorPaperChrome.textTertiary, for: .normal)
        changesButton.contentHorizontalAlignment = .leading
        changesButton.addTarget(self, action: #selector(changesTapped), for: .touchUpInside)
        actionRow.axis = .horizontal
        actionRow.spacing = 16
        actionRow.addArrangedSubview(copyButton)
        actionRow.addArrangedSubview(readFullButton)
        actionRow.addArrangedSubview(changesButton)
        actionRow.addArrangedSubview(UIView())

        noticeLabel.numberOfLines = 0
        noticeLabel.textAlignment = .center
        noticeLabel.textColor = CursorPaperChrome.textTertiary
        noticeLabel.accessibilityIdentifier = "cursor-continuation-boundary"
        stack.addArrangedSubview(noticeLabel)
        stack.addArrangedSubview(userRow)
        stack.addArrangedSubview(thumbRow)
        stack.addArrangedSubview(failCard)
        stack.addArrangedSubview(workedButton)
        stack.addArrangedSubview(thoughtButton)
        stack.addArrangedSubview(thoughtLabel)
        stack.addArrangedSubview(activityButton)
        stack.addArrangedSubview(sortButton)
        stack.addArrangedSubview(filesLabel)
        stack.addArrangedSubview(assistantView)
        stack.addArrangedSubview(paperView)
        stack.addArrangedSubview(tailNoticeLabel)
        stack.addArrangedSubview(actionRow)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func prepareForReuse() {
        super.prepareForReuse()
        TranscriptCopyInteraction.clear(on: contentView)
        spinner.stopAnimating()
        onLocalhostLink = nil
        applyPaperTile(nil)
        onCopy = nil
        onReadFull = nil
        onOpenChanges = nil
        readFullButton.isHidden = true
        tailNoticeLabel.isHidden = true
        onImageTap = nil
        onRetry = nil
        onDiscard = nil
        onWorkedTap = nil
        onThoughtTap = nil
        onActivityTap = nil
        onSortTap = nil
        thumbTasks.values.forEach { $0.cancel() }
        thumbTasks = [:]
        thumbMedia = []
        thumbRow.arrangedSubviews.forEach { $0.removeFromSuperview() }
        thumbRow.isHidden = true
        userLabel.isHidden = false
    }

    func configure(
        _ row: CursorTranscriptPresentation.Row,
        attributed: NSAttributedString,
        paperTile: CursorPaperRaster.Tile? = nil,
        leadSpacing: CGFloat = 0,
        showActions: Bool = true,
        tailTruncated: Bool = false,
        showChanges: Bool,
        changesLabel: String? = nil,
        workedOpen: Bool = true,
        thoughtOpen: Bool = true,
        activityOpen: Bool = false,
        sortByName: Bool = false,
        onCopy: @escaping () -> Void,
        onReadFull: (() -> Void)? = nil,
        onOpenChanges: @escaping () -> Void,
        onImageTap: @escaping (CursorTranscriptPresentation.CursorPaintedMedia) -> Void,
        onLocalhostLink: ((URL) -> Bool)? = nil,
        onRetry: (() -> Void)? = nil,
        onDiscard: (() -> Void)? = nil,
        onWorkedTap: (() -> Void)? = nil,
        onThoughtTap: (() -> Void)? = nil,
        onActivityTap: (() -> Void)? = nil,
        onSortTap: (() -> Void)? = nil
    ) {
        TranscriptCopyInteraction.configure(on: contentView, text: row.text)
        self.onCopy = onCopy
        self.onReadFull = onReadFull
        self.onOpenChanges = onOpenChanges
        self.onImageTap = onImageTap
        self.onLocalhostLink = onLocalhostLink
        applyPaperTile(paperTile)
        self.onRetry = onRetry
        self.onDiscard = onDiscard
        self.onWorkedTap = onWorkedTap
        self.onThoughtTap = onThoughtTap
        self.onActivityTap = onActivityTap
        self.onSortTap = onSortTap
        userLabel.font = ChatPaperTypography.system(15)
        failLabel.font = ChatPaperTypography.system(13, weight: .semibold)
        retryButton.titleLabel?.font = ChatPaperTypography.system(13, weight: .semibold)
        discardButton.titleLabel?.font = ChatPaperTypography.system(13, weight: .semibold)
        workedButton.titleLabel?.font = ChatPaperTypography.system(12)
        thoughtButton.titleLabel?.font = ChatPaperTypography.system(12)
        activityButton.titleLabel?.font = ChatPaperTypography.system(12)
        sortButton.titleLabel?.font = ChatPaperTypography.system(12, weight: .semibold)
        thoughtLabel.font = ChatPaperTypography.system(14)
        filesLabel.font = ChatPaperTypography.mono(12)
        copyButton.titleLabel?.font = ChatPaperTypography.system(12)
        changesButton.titleLabel?.font = ChatPaperTypography.system(12)
        stackTop.constant = leadSpacing
        let receipt = OutgoingMessageReceipt(sentAt: row.sentAt, confirmed: row.handoffConfirmed)
        let showBubble = CursorUserBubblePolicy.showsBubble(text: row.text) || receipt.isVisible
        bubble.isHidden = row.kind != .user || !showBubble
        userRow.isHidden = row.kind != .user || (!showBubble && !row.sending)
        failCard.isHidden = row.kind != .user || (!row.failed && !row.waiting)
        failLabel.text = row.deliveryText ?? L10n.Cursor.deliveryFailedRetryable
        failLabel.numberOfLines = 0
        // Waiting for the phone's network is not a failure: neutral, not red.
        let deliveryColor = row.waiting && !row.failed ? CursorPaperChrome.textTertiary : CursorPaperChrome.error
        failLabel.textColor = deliveryColor
        failCard.backgroundColor = deliveryColor.withAlphaComponent(0.06)
        failCard.nextingBorderColor(deliveryColor.withAlphaComponent(0.25))
        retryButton.isHidden = !row.failed || !row.canRetry
        retryButton.setTitle(L10n.Cursor.deliveryRetry, for: .normal)
        retryButton.setTitleColor(deliveryColor, for: .normal)
        discardButton.isHidden = !row.failed && !row.waiting
        discardButton.setTitleColor(deliveryColor, for: .normal)
        workedButton.isHidden = row.kind != .worked
        thoughtButton.isHidden = row.kind != .thought
        thoughtLabel.isHidden = row.kind != .thought || !thoughtOpen
        activityButton.isHidden = row.kind != .activity
        let showFiles = row.kind == .activity && activityOpen
        sortButton.isHidden = !showFiles || row.files.count < 2
        filesLabel.isHidden = !showFiles
        if row.kind != .user {
            thumbRow.isHidden = true
            thumbRow.arrangedSubviews.forEach { $0.removeFromSuperview() }
        }
        let live = CursorPaperRasterPolicy.usesLiveText(
            isStreaming: row.isStreaming, isAssistant: row.kind == .assistant)
        assistantView.isHidden = row.kind != .assistant || !live
        paperView.isHidden = paperTile == nil
        actionRow.isHidden = row.kind != .assistant || !showActions
        readFullButton.isHidden = true
        tailNoticeLabel.isHidden = true
        noticeLabel.isHidden = row.kind != .notice
        noticeLabel.font = ChatPaperTypography.system(12)
        messageReceipt.update(nil)
        switch row.kind {
        case .notice:
            noticeLabel.text = row.text
        case .user:
            userLabel.text = row.text
            userLabel.isHidden = !showBubble
            messageReceipt.update(receipt, in: userLabel)
            installThumbs(row.media ?? [])
            if row.sending {
                spinner.startAnimating()
                spinner.accessibilityLabel = L10n.isZh ? "正在发送" : "Sending"
            } else {
                spinner.stopAnimating()
            }
            applyBubbleBorder(hiddenOnOfficialWindow: row.hiddenOnOfficialWindow)
        case .worked:
            applyHeader(workedButton, title: row.text, open: workedOpen)
        case .thought:
            applyHeader(thoughtButton, title: L10n.Cursor.thought, open: thoughtOpen)
            thoughtLabel.text = row.text
        case .activity:
            applyHeader(activityButton, title: row.text, open: activityOpen)
            sortButton.setTitle(L10n.Cursor.sort, for: .normal)
            let files = sortByName ? row.files.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending } : row.files
            var lines = files
            if !row.commands.isEmpty { lines += row.commands }
            filesLabel.text = lines.joined(separator: "\n")
        case .assistant:
            if let paperImage = paperTile?.image {
                paperViewHeight.constant = paperImage.size.height
                assistantHeight.constant = 1
            } else if assistantView.attributedText != attributed {
                assistantView.attributedText = attributed
            }
            // The Copy control was once force-hidden as "dead" — it had
            // no target then. It now copies the row's FULL source text (the
            // raster cap only limits what is tiled), so it stays visible on
            // every assistant row's action tile.
            copyButton.isHidden = row.text.allSatisfy { $0.isWhitespace }
            // Raster-truncated tail: disclose the cut and offer the reader.
            readFullButton.isHidden = !tailTruncated || self.onReadFull == nil
            tailNoticeLabel.isHidden = !tailTruncated
            changesButton.isHidden = !showChanges || changesLabel == nil
            changesButton.setTitle(changesLabel, for: .normal)
            actionRow.isHidden = row.kind != .assistant || !showActions
                || (copyButton.isHidden && readFullButton.isHidden && changesButton.isHidden)
        }
        if paperTile == nil {
            applyAssistantHeight(width: bounds.width > 1 ? bounds.width : contentView.bounds.width)
        }
    }

    private func applyPaperTile(_ tile: CursorPaperRaster.Tile?) {
        linkGeneration &+= 1
        paperView.image = tile?.image
        paperLinks = onLocalhostLink == nil ? [] : (tile?.links ?? [])
        paperView.isUserInteractionEnabled = !paperLinks.isEmpty
        let generation = linkGeneration
        paperView.accessibilityElements = paperLinks.isEmpty ? nil : paperLinks.map { link in
            let element = UIAccessibilityElement(accessibilityContainer: paperView)
            element.accessibilityLabel = link.label
            element.accessibilityTraits = .link
            element.accessibilityFrameInContainerSpace = link.rects.reduce(CGRect.null) { $0.union($1) }
            element.accessibilityActivationPointBlock = { [weak paperView] in
                guard let paperView, let rect = link.rects.first else { return .zero }
                let screen = UIAccessibility.convertToScreenCoordinates(rect, in: paperView)
                return CGPoint(x: screen.midX, y: screen.midY)
            }
            element.accessibilityActivateBlock = { [weak self] in
                guard let self, self.linkGeneration == generation, self.paperView.window != nil
                else { return false }
                return self.onLocalhostLink?(link.url) ?? false
            }
            return element
        }
    }

    @objc private func paperLinkTapped(_ gesture: UITapGestureRecognizer) {
        let point = gesture.location(in: paperView)
        if let link = paperLinks.first(where: { $0.rects.contains(where: { $0.contains(point) }) }) {
            _ = onLocalhostLink?(link.url)
        }
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        if case .link(let url) = textItem.content, let code = PaperMarkdownRenderer.cursor.codeBlockContent(for: url) {
            return UIAction(title: L10n.Cursor.copyReply) { _ in UIPasteboard.general.string = code }
        }
        guard case .link(let url) = textItem.content, CursorLoopbackLink.isLoopback(url)
        else { return defaultAction }
        guard onLocalhostLink != nil else { return nil }
        let generation = linkGeneration
        return UIAction(title: defaultAction.title, image: defaultAction.image) { [weak self] _ in
            guard let self, self.linkGeneration == generation, self.assistantView.window != nil else { return }
            _ = self.onLocalhostLink?(url)
        }
    }

    func textView(
        _ textView: UITextView, menuConfigurationFor textItem: UITextItem, defaultMenu: UIMenu
    ) -> UITextItem.MenuConfiguration? {
        // The system URL peek would resolve localhost on the phone.
        if case .link(let url) = textItem.content, CursorLoopbackLink.isLoopback(url) { return nil }
        return .init(menu: defaultMenu)
    }

    func preferredHeight(width: CGFloat) -> CGFloat {
        contentView.frame = CGRect(x: 0, y: 0, width: width, height: 1)
        applyAssistantHeight(width: width)
        contentView.setNeedsLayout()
        contentView.layoutIfNeeded()
        let fitting = contentView.systemLayoutSizeFitting(
            CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required,
            verticalFittingPriority: .fittingSizeLevel)
        return max(24, ceil(fitting.height))
    }

    private func applyAssistantHeight(width: CGFloat) {
        if paperView.isHidden {
            paperViewHeight.constant = 1
        }
        guard !assistantView.isHidden, width > 1 else {
            assistantHeight.constant = 1
            return
        }
        let size = assistantView.sizeThatFits(
            CGSize(width: width, height: CGFloat.greatestFiniteMagnitude))
        assistantHeight.constant = max(1, ceil(size.height))
    }

    private func applyBubbleBorder(hiddenOnOfficialWindow: Bool) {
        guard hiddenOnOfficialWindow else {
            bubble.layer.borderWidth = 0
            return
        }
        bubble.layer.borderWidth = 2
        bubble.nextingBorderColor(NextingTheme.uiContrastFill)
    }

    private func installThumbs(_ media: [CursorTranscriptPresentation.CursorPaintedMedia]) {
        thumbTasks.values.forEach { $0.cancel() }
        thumbTasks = [:]
        thumbRow.arrangedSubviews.forEach { $0.removeFromSuperview() }
        thumbMedia = Array(media.prefix(4))
        thumbRow.isHidden = thumbMedia.isEmpty
        guard !thumbMedia.isEmpty else { return }
        for (index, item) in thumbMedia.enumerated() {
            // One fixed frame for placeholder, loading and image.
            let size = CursorTranscriptPresentation.thumbnailSize(item)
            let thumb = CursorThumbView(size: size)
            thumb.tag = index
            thumb.addGestureRecognizer(UITapGestureRecognizer(
                target: self, action: #selector(thumbTapped(_:))))
            thumb.show(item.isReadable || item.failed != true ? .loading : .failed)
            thumbRow.addArrangedSubview(thumb)
        }
        for index in thumbMedia.indices where thumbMedia[index].isReadable { loadThumb(at: index) }
    }

    /// Loads one thumbnail; a retry reloads only this one.
    private func loadThumb(at index: Int) {
        guard thumbMedia.indices.contains(index), thumbRow.arrangedSubviews.indices.contains(index),
              let thumb = thumbRow.arrangedSubviews[index] as? CursorThumbView else { return }
        let item = thumbMedia[index]
        thumb.show(.loading)
        let previous = thumbTasks[index]
        thumbTasks[index] = Task { @MainActor [weak self, weak thumb] in
            previous?.cancel()
            // Read from the person's own server and opened with the session
            // key by the session protocol (CCMediaLoader); never a local URL.
            let url = item.thumbUrl ?? item.thumbnailUrl ?? item.url
            let mediaId = item.thumbMediaId ?? item.thumbnailMediaId ?? item.mediaId ?? url ?? ""
            let cacheId = item.encrypted == true ? "\(mediaId)-e2e-v1" : mediaId
            let path = mediaId.isEmpty ? nil : await CCMediaLoader.shared.localPathOrDownload(
                mediaId: cacheId, url: url, media: item.transcriptMedia)
            guard !Task.isCancelled, let self, let thumb, thumb.superview === self.thumbRow else { return }
            // File read and decode run off the main thread, downsampled
            // to the frame; the main thread only assigns the finished bitmap.
            var image: UIImage?
            if let path {
                image = await CursorThumbnailDecoder.image(
                    path: path, maxSide: max(thumb.frameSize.width, thumb.frameSize.height),
                    scale: self.traitCollection.displayScale)
            }
            guard !Task.isCancelled, thumb.superview === self.thumbRow else { return }
            if let image {
                thumb.show(.image(image))
            } else {
                thumb.show(.failed)
            }
        }
    }

    @objc private func thumbTapped(_ gesture: UITapGestureRecognizer) {
        guard let thumb = gesture.view as? CursorThumbView else { return }
        let index = thumb.tag
        guard thumbMedia.indices.contains(index) else { return }
        let item = thumbMedia[index]
        switch thumb.state {
        case .image:
            onImageTap?(item)
        case .failed where item.isReadable:
            loadThumb(at: index)
        case .failed:
            // The computer could not produce it: ask the computer again.
            onImageTap?(item)
        case .loading, .expired:
            break
        }
    }

    private func styleHeader(_ button: UIButton, size: CGFloat) {
        var config = UIButton.Configuration.plain()
        if CursorFoldHeaderLayoutPolicy.chevronAfterTitle {
            config.imagePlacement = .trailing
        } else {
            config.imagePlacement = .leading
        }
        config.imagePadding = 4
        config.contentInsets = NSDirectionalEdgeInsets(top: 2, leading: 0, bottom: 2, trailing: 0)
        config.baseForegroundColor = CursorPaperChrome.textTertiary
        config.titleAlignment = .leading
        config.titleLineBreakMode = .byWordWrapping
        button.configuration = config
        if CursorFoldHeaderLayoutPolicy.hugsLeadingEdge {
            button.contentHorizontalAlignment = .left
        } else {
            button.contentHorizontalAlignment = .right
        }
        button.titleLabel?.font = ChatPaperTypography.system(size)
        button.titleLabel?.numberOfLines = 0
        button.titleLabel?.textAlignment = .left
        button.setTitleColor(CursorPaperChrome.textTertiary, for: .normal)
        button.tintColor = CursorPaperChrome.textTertiary
    }

    private func applyHeader(_ button: UIButton, title: String, open: Bool) {
        let symbol = UIImage.SymbolConfiguration(pointSize: 10, weight: .semibold)
        let image = UIImage(lucide: open ? "chevron.down" : "chevron.right", withConfiguration: symbol)
        if var config = button.configuration {
            var titleAttr = AttributedString(title)
            titleAttr.font = ChatPaperTypography.system(12)
            titleAttr.foregroundColor = CursorPaperChrome.textTertiary
            config.attributedTitle = titleAttr
            config.image = image
            config.baseForegroundColor = CursorPaperChrome.textTertiary
            button.configuration = config
            return
        }
        button.setTitle(title, for: .normal)
        button.setImage(image, for: .normal)
    }

    @objc private func workedTapped() { onWorkedTap?() }
    @objc private func thoughtTapped() { onThoughtTap?() }
    @objc private func activityTapped() { onActivityTap?() }
    @objc private func sortTapped() { onSortTap?() }
    @objc private func changesTapped() { onOpenChanges?() }
    @objc private func copyTapped() { onCopy?() }
    @objc private func readFullTapped() { onReadFull?() }
    @objc private func retryTapped() { onRetry?() }
    @objc private func discardTapped() { onDiscard?() }
}

private final class CursorTranscriptCell: UICollectionViewCell {
    private var host: UIHostingController<AnyView>?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        contentView.backgroundColor = .clear
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func installFooter(_ footer: AnyView) {
        install(footer)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        host?.view.frame = contentView.bounds
    }

    func preferredHeight(width: CGFloat) -> CGFloat {
        guard let host else { return 36 }
        host.view.bounds = CGRect(x: 0, y: 0, width: width, height: 1)
        let size = host.sizeThatFits(
            in: CGSize(width: width, height: UIView.layoutFittingCompressedSize.height))
        return max(24, ceil(size.height))
    }

    private func install(_ root: AnyView) {
        if let host {
            host.rootView = root
            host.view.frame = contentView.bounds
            return
        }
        let next = UIHostingController(rootView: root)
        next.view.backgroundColor = .clear
        next.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        contentView.addSubview(next.view)
        next.view.frame = contentView.bounds
        host = next
    }
}

/// One fixed-size Cursor thumbnail: loading (spinner, no retry), failed
/// (tap to retry) or the image. The frame never follows the bitmap.
private final class CursorThumbView: UIView {
    enum State {
        case loading
        case failed
        /// The object is gone (3-day retention): quiet, not tappable.
        case expired
        case image(UIImage)
    }

    private(set) var state: State = .loading
    let frameSize: CGSize
    private let imageView = UIImageView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let failure = UIImageView(image: UIImage(lucide: "arrow.clockwise"))
    private let expiredLabel = UILabel()

    init(size: CGSize) {
        frameSize = size
        super.init(frame: CGRect(origin: .zero, size: size))
        translatesAutoresizingMaskIntoConstraints = false
        clipsToBounds = true
        layer.cornerRadius = 8
        backgroundColor = NextingTheme.uiSurfaceHover
        isUserInteractionEnabled = true
        imageView.contentMode = .scaleAspectFill
        imageView.clipsToBounds = true
        failure.tintColor = CursorPaperChrome.textTertiary
        failure.contentMode = .center
        expiredLabel.text = L10n.Media.imageExpired
        expiredLabel.font = .systemFont(ofSize: 12)
        expiredLabel.textColor = CursorPaperChrome.textTertiary
        expiredLabel.textAlignment = .center
        expiredLabel.numberOfLines = 2
        expiredLabel.isHidden = true
        for view in [imageView, spinner, failure, expiredLabel] as [UIView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: size.width),
            heightAnchor.constraint(equalToConstant: size.height),
            imageView.leadingAnchor.constraint(equalTo: leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: trailingAnchor),
            imageView.topAnchor.constraint(equalTo: topAnchor),
            imageView.bottomAnchor.constraint(equalTo: bottomAnchor),
            spinner.centerXAnchor.constraint(equalTo: centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: centerYAnchor),
            failure.centerXAnchor.constraint(equalTo: centerXAnchor),
            failure.centerYAnchor.constraint(equalTo: centerYAnchor),
            expiredLabel.centerXAnchor.constraint(equalTo: centerXAnchor),
            expiredLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
            expiredLabel.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 6),
            expiredLabel.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -6),
        ])
    }

    required init?(coder: NSCoder) { nil }

    func show(_ next: State) {
        state = next
        expiredLabel.isHidden = true
        accessibilityTraits = .button
        switch next {
        case .loading:
            imageView.image = nil
            failure.isHidden = true
            spinner.startAnimating()
            accessibilityLabel = L10n.isZh ? "图片加载中" : "Image loading"
        case .failed:
            imageView.image = nil
            spinner.stopAnimating()
            failure.isHidden = false
            accessibilityLabel = L10n.isZh ? "图片加载失败，点按重试" : "Image failed to load. Tap to retry"
        case .expired:
            imageView.image = nil
            spinner.stopAnimating()
            failure.isHidden = true
            expiredLabel.isHidden = false
            accessibilityLabel = L10n.Media.imageExpired
            accessibilityTraits = .image
        case .image(let image):
            spinner.stopAnimating()
            failure.isHidden = true
            imageView.image = image
            accessibilityLabel = L10n.isZh ? "图片" : "Image"
        }
        isAccessibilityElement = true
    }
}

/// Reads and downsamples a cached image file away from the main thread.
enum CursorThumbnailDecoder {
    static func image(path: String, maxSide: CGFloat, scale: CGFloat) async -> UIImage? {
        let pixels = max(1, Int((max(maxSide, 1) * max(scale, 1)).rounded(.up)))
        return await Task.detached(priority: .userInitiated) { () -> UIImage? in
            let url = URL(fileURLWithPath: path) as CFURL
            guard let source = CGImageSourceCreateWithURL(url, [kCGImageSourceShouldCache: false] as CFDictionary)
            else { return nil }
            let options = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: pixels,
            ] as CFDictionary
            guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { return nil }
            return UIImage(cgImage: cgImage, scale: max(scale, 1), orientation: .up)
        }.value
    }
}
