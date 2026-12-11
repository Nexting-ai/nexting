import CoreGraphics
import Foundation
import UIKit

/// Geometry only; each paper supplies its own stable row identities. Preserve
/// the start of the text, including when the row being read changes height.
struct TranscriptViewportAnchor {
    let id: String
    let distance: CGFloat
    private let windowY: CGFloat?

    static func edge(_ frame: CGRect, flipped: Bool) -> CGFloat {
        flipped ? frame.maxY : frame.minY
    }

    @MainActor
    static func capture(
        in collection: UICollectionView, ids: [String], flipped: Bool,
        excluding: Set<String> = [], survivingIds: Set<String>? = nil
    ) -> Self? {
        let paths = collection.indexPathsForVisibleItems.sorted {
            flipped ? $0.item > $1.item : $0.item < $1.item
        }
        for path in paths {
            guard path.section == 0, path.item < ids.count,
                  !excluding.contains(ids[path.item]),
                  survivingIds?.contains(ids[path.item]) != false,
                  let attrs = collection.layoutAttributesForItem(at: path) else { continue }
            let edge = edge(attrs.frame, flipped: flipped)
            return Self(id: ids[path.item], distance: edge - collection.contentOffset.y,
                        windowY: collection.window.map { collection.convert(CGPoint(x: 0, y: edge), to: $0).y })
        }
        return nil
    }

    @MainActor
    func restore(in collection: UICollectionView, ids: [String], flipped: Bool) {
        collection.layoutIfNeeded()
        guard let index = ids.firstIndex(of: id), collection.numberOfSections > 0,
              index < collection.numberOfItems(inSection: 0),
              let attrs = collection.layoutAttributesForItem(at: IndexPath(item: index, section: 0)) else { return }
        restoreOffset(in: collection, edge: Self.edge(attrs.frame, flipped: flipped), flipped: flipped)
    }

    @MainActor
    static func capture(in table: UITableView, ids: [String], survivingIds: Set<String>? = nil) -> Self? {
        for path in (table.indexPathsForVisibleRows ?? []).sorted() {
            guard path.section == 0, path.row < ids.count,
                  survivingIds?.contains(ids[path.row]) != false else { continue }
            let edge = table.rectForRow(at: path).minY
            return Self(id: ids[path.row], distance: edge - table.contentOffset.y,
                        windowY: table.window.map { table.convert(CGPoint(x: 0, y: edge), to: $0).y })
        }
        return nil
    }

    @MainActor
    func restore(in table: UITableView, ids: [String]) {
        table.layoutIfNeeded()
        guard let index = ids.firstIndex(of: id), table.numberOfSections > 0,
              index < table.numberOfRows(inSection: 0) else { return }
        restoreOffset(in: table, edge: table.rectForRow(at: IndexPath(row: index, section: 0)).minY)
    }

    @MainActor
    private func restoreOffset(in scroll: UIScrollView, edge: CGFloat, flipped: Bool = false) {
        let low = -scroll.adjustedContentInset.top
        let high = max(low, scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
        let offset: CGFloat
        if let windowY, let window = scroll.window {
            let currentY = scroll.convert(CGPoint(x: 0, y: edge), to: window).y
            offset = scroll.contentOffset.y + (flipped ? windowY - currentY : currentY - windowY)
        } else { offset = edge - distance }
        let target = min(max(offset, low), high)
        if abs(target - scroll.contentOffset.y) > 0.5 {
            scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: target), animated: false)
        }
    }
}

/// Viewport changes (headers, banners, keyboard) are independent of row changes.
/// Keep the same ink at the same window coordinate while reading history.
struct TranscriptViewportGeometry {
    private var origin: CGFloat?
    private var width: CGFloat = 0

    mutating func correction(origin next: CGFloat, width nextWidth: CGFloat,
                             flipped: Bool, preserving: Bool) -> CGFloat {
        defer { origin = next; width = nextWidth }
        guard preserving, let origin, width > 1, abs(width - nextWidth) < 1 else { return 0 }
        return flipped ? origin - next : next - origin
    }
}

extension UIScrollView {
    /// A finger or its deceleration owns scrolling, including the first tick at the bottom.
    var transcriptUserControlsScroll: Bool { isTracking || isDragging || isDecelerating }
}

class ReadingPositionCollectionView: UICollectionView {
    var transcriptFlipped = false
    var preservesTranscriptPosition: (() -> Bool)?
    private var viewportGeometry = TranscriptViewportGeometry()
    private var restoringViewport = false

    override func layoutSubviews() {
        guard !restoringViewport, let window else { super.layoutSubviews(); return }
        let rect = convert(bounds, to: window)
        let correction = viewportGeometry.correction(
            origin: transcriptFlipped ? rect.maxY : rect.minY, width: bounds.width,
            flipped: transcriptFlipped, preserving: preservesTranscriptPosition?() == true)
        let offset = contentOffset.y
        super.layoutSubviews()
        guard abs(correction) > 0.5 else { return }
        restoringViewport = true
        let low = -adjustedContentInset.top
        let high = max(low, contentSize.height - bounds.height + adjustedContentInset.bottom)
        contentOffset.y = min(max(offset + correction, low), high)
        super.layoutSubviews()
        restoringViewport = false
    }
}

final class ReadingPositionTableView: UITableView {
    var preservesTranscriptPosition: (() -> Bool)?
    private var viewportGeometry = TranscriptViewportGeometry()
    private var restoringViewport = false

    override func layoutSubviews() {
        guard !restoringViewport, let window else { super.layoutSubviews(); return }
        let correction = viewportGeometry.correction(
            origin: convert(bounds, to: window).minY, width: bounds.width,
            flipped: false, preserving: preservesTranscriptPosition?() == true)
        let offset = contentOffset.y
        super.layoutSubviews()
        guard abs(correction) > 0.5 else { return }
        restoringViewport = true
        let low = -adjustedContentInset.top
        let high = max(low, contentSize.height - bounds.height + adjustedContentInset.bottom)
        contentOffset.y = min(max(offset + correction, low), high)
        super.layoutSubviews()
        restoringViewport = false
    }
}

struct AgentTranscriptScrollPosition {
    /// Synthetic rows in the flipped CC/Codex list. Pinning the viewport to
    /// these after `loadEarlier` glues the user to the new page's top chrome.
    static let transcriptChromeIds: Set<String> = [
        "working", "prompt", "ask-user", "history-status",
    ]

    static func isTranscriptChrome(_ id: String) -> Bool {
        transcriptChromeIds.contains(id)
    }

    /// Keep the row the user is reading, not the older-page hint/loading cell.
    static func preferredViewportAnchorId(
        visibleIdsFromVisualTop: [String],
        fallbackOldestContentId: String?
    ) -> String? {
        visibleIdsFromVisualTop.first { !isTranscriptChrome($0) }
            ?? fallbackOldestContentId
    }

    /// Newest-first reversed ids: a WeChat older page appends at the oldest end,
    /// so the previous content stays the prefix of the new list.
    static func isOlderPagePrepend(
        oldReversedContentIds: [String],
        newReversedContentIds: [String]
    ) -> Bool {
        guard !oldReversedContentIds.isEmpty,
              newReversedContentIds.count > oldReversedContentIds.count
        else { return false }
        return Array(newReversedContentIds.prefix(oldReversedContentIds.count))
            == oldReversedContentIds
    }

    static func isPinnedToBottom(
        offsetY: CGFloat,
        bottomInset: CGFloat,
        threshold: CGFloat = 1
    ) -> Bool {
        offsetY <= -bottomInset + threshold
    }
}

struct AgentComposerMetrics {
    static func fittingHeight(
        for textView: UITextView,
        fallbackHeight: CGFloat
    ) -> CGFloat {
        let width = textView.bounds.width
        guard width > 0 else { return fallbackHeight }

        let inset = textView.textContainerInset
        let containerWidth = max(0, width - inset.left - inset.right)
        guard containerWidth > 0 else { return fallbackHeight }

        let baseText = textView.attributedText
            ?? NSAttributedString(
                string: textView.text ?? "",
                attributes: [.font: textView.font as Any])
        let attributed = NSMutableAttributedString(attributedString: baseText)
        if attributed.length == 0 || attributed.string.hasSuffix("\n") {
            var attrs = textView.typingAttributes
            if attrs[.font] == nil, let font = textView.font {
                attrs[.font] = font
            }
            attributed.append(NSAttributedString(string: " ", attributes: attrs))
        }

        let storage = NSTextStorage(attributedString: attributed)
        let layoutManager = NSLayoutManager()
        let container = NSTextContainer(
            size: CGSize(width: containerWidth, height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = textView.textContainer.lineFragmentPadding
        container.lineBreakMode = textView.textContainer.lineBreakMode
        container.maximumNumberOfLines = 0
        container.widthTracksTextView = false
        container.heightTracksTextView = false

        layoutManager.addTextContainer(container)
        storage.addLayoutManager(layoutManager)
        layoutManager.ensureLayout(for: container)

        let used = layoutManager.usedRect(for: container)
        return ceil(used.height + inset.top + inset.bottom)
    }

    static func height(
        fittingHeight: CGFloat,
        minHeight: CGFloat,
        maxHeight: CGFloat
    ) -> (height: CGFloat, shouldScroll: Bool) {
        AgentComposerGrowthPolicy.clamp(
            fittingHeight: fittingHeight,
            minHeight: minHeight,
            maxHeight: maxHeight)
    }
}

struct AgentComposerLayoutState {
    private var measuredWidth: CGFloat = 0
    private let threshold: CGFloat

    init(threshold: CGFloat = 0.5) {
        self.threshold = threshold
    }

    mutating func shouldMeasureForLayout(width: CGFloat) -> Bool {
        guard width > 0 else { return false }
        defer { measuredWidth = width }
        return measuredWidth <= 0 || abs(measuredWidth - width) > threshold
    }

    mutating func recordMeasuredWidth(_ width: CGFloat) {
        guard width > 0 else { return }
        measuredWidth = width
    }

    mutating func invalidate() {
        measuredWidth = 0
    }
}

struct AgentSendDeliveryTimeout {
    static let defaultTimeout: TimeInterval = 12

    static func shouldFailPendingSend(
        pendingStillVisible: Bool,
        pendingAlreadyFailed: Bool,
        lastProgressAt: Date?,
        sentAt: Date,
        now: Date = Date(),
        timeout: TimeInterval = defaultTimeout
    ) -> Bool {
        guard pendingStillVisible, !pendingAlreadyFailed else { return false }
        guard now.timeIntervalSince(sentAt) >= timeout else { return false }
        if let lastProgressAt, lastProgressAt > sentAt { return false }
        return true
    }
}
