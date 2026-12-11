import UIKit

/// The deferred `_UIFlowLayoutInfo setSizes:forItemsAtIndexPaths:` size-writeback
/// pass crashes "index 0 beyond bounds for empty array"
/// when a targeted item invalidation — e.g. a streaming-cell height update via
/// `UICollectionViewFlowLayoutInvalidationContext.invalidateItems(at:)` — outlives a
/// `reloadData()` that emptied or shrank the section: at the next CA::Transaction
/// commit the layout writes a size for an index path that no longer exists. The
/// crash is DEFERRED to the run-loop commit, so the synchronous ObjC catcher around
/// `performBatchUpdates` can't reach it (this is why prior guard-based attempts
/// recurred).
///
/// Guard: when an incoming targeted invalidation references an index path that is
/// now out of bounds (or the collection view is empty), drop the unsafe targeted
/// writeback and do a clean FULL invalidation instead — it rebuilds the layout from
/// the current data source via the explicit `sizeForItemAt` path, so there is no
/// size-writeback for a vanished index path. In-bounds invalidations pass through
/// unchanged, so normal streaming stays cheap (no 失效风暴 on the happy path).
class SafeChatFlowLayout: UICollectionViewFlowLayout {
    override func invalidationContext(forBoundsChange newBounds: CGRect) -> UICollectionViewLayoutInvalidationContext {
        let context = super.invalidationContext(forBoundsChange: newBounds)
        if let current = collectionView?.bounds, abs(current.width - newBounds.width) > 0.5,
           let flow = context as? UICollectionViewFlowLayoutInvalidationContext {
            // Folding can shrink the viewport before asynchronous paper reflow
            // publishes. Re-query widths now instead of placing wide cached items
            // into the narrow viewport. Scrolling does not invalidate metrics.
            flow.invalidateFlowLayoutDelegateMetrics = true
        }
        return context
    }

    override func invalidateLayout(with context: UICollectionViewLayoutInvalidationContext) {
        // UICollectionViewFlowLayout.abort()s a non-subclass context. A decoration
        // rail invalidation used the base type and crashed restore-on-launch.
        guard context is UICollectionViewFlowLayoutInvalidationContext else {
            super.invalidateLayout()
            return
        }
        if let cv = collectionView,
           let paths = (context as? UICollectionViewFlowLayoutInvalidationContext)?
               .invalidatedItemIndexPaths,
           !paths.isEmpty {
            let sectionCount = cv.numberOfSections
            let stale = paths.contains { ip in
                ip.section < 0 || ip.section >= sectionCount
                    || ip.item < 0 || ip.item >= cv.numberOfItems(inSection: ip.section)
            }
            if stale {
                // invalidateLayout() re-enters this override with an empty
                // item-path context, so it falls through to super safely.
                super.invalidateLayout()
                return
            }
        }
        super.invalidateLayout(with: context)
    }

    /// Decoration validation asks `layoutAttributesForItem` for every path a
    /// rail still names. After a 40-row window, a leftover 212 throws
    /// `NSRangeException` in the next `layoutSubviews` — outside the batch
    /// ObjC catcher.
    override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        guard let cv = collectionView,
              indexPath.section >= 0, indexPath.section < cv.numberOfSections,
              indexPath.item >= 0,
              indexPath.item < cv.numberOfItems(inSection: indexPath.section)
        else { return nil }
        return super.layoutAttributesForItem(at: indexPath)
    }
}
