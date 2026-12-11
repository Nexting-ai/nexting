import Foundation

// Ported from the production Cursor paper's layout policies: bounded window,
// tiling of committed replies, raster warmup, scroll isolation and reload
// diffing. Values are internal; nothing here is shown to people.

/// The Cursor paper holds a bounded window of the conversation's events, not
/// the whole band. Screen
/// thresholds are the Claude Code window's; event counts are Cursor's own.
/// Values are internal; nothing here is shown to users.
enum CursorPaperWindowPolicy {
    /// Stored events read for a cached open (the Cloud page size: about ten
    /// screens of Cursor rows).
    static let openEvents = 500
    /// Stored events per local attach (one archive bucket): one short main
    /// thread step ahead of the reader.
    static let attachPageEvents = 256
    /// Blocks a detached window's end moves down per attach.
    static let attachNewerBlocks = 240
    /// Blocks the reducer keeps when back to bottom / a send shows the newest part.
    static let reanchorBlocks = 600
    /// Start attaching this close to an end of the paper.
    static let localAttachTriggerScreens = 3.0
    /// Unload the far end past this much paper beyond the viewport, down to
    /// `keepScreens` (hysteresis), never closer than `unloadMarginScreens`.
    static let unloadAboveScreens = 40.0
    static let keepScreens = 30.0
    static let unloadMarginScreens = 6.0
    /// Row cap for very short rows, trimmed to `trimRowsTo`.
    static let hardRowCap = 2000
    static let trimRowsTo = 1500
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
        case unloadHead(height: Double, rows: Int)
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

    /// Memory warning: paper heights to unload above and below.
    static func memoryShrink(_ g: Geometry) -> (head: Double, tail: Double) {
        let keep = memoryWarningKeepScreens * max(g.viewport, 1)
        return (max(0, g.above - keep), g.following ? 0 : max(0, g.below - keep))
    }
}

/// Committed assistant ink is a printed page, not one live novel
/// UITextView. A reply taller than the phone viewport is split into
/// recycled tiles so scrolling only composites one screen of glyphs.
enum CursorPaperTilePolicy {
    static let pageHeight: Double = 560

    static func tileCount(measuredHeight: Double, isStreaming: Bool) -> Int {
        if isStreaming { return 1 }
        guard measuredHeight.isFinite, measuredHeight > 0 else { return 1 }
        if measuredHeight <= pageHeight { return 1 }
        return Int(ceil(measuredHeight / pageHeight))
    }

    static func tileHeight(measuredHeight: Double, index: Int, count: Int) -> Double {
        let n = max(1, count)
        let i = min(max(0, index), n - 1)
        if n == 1 { return max(1, measuredHeight) }
        if i < n - 1 { return pageHeight }
        return max(1, measuredHeight - pageHeight * Double(n - 1))
    }

    static func shouldTile(measuredHeight: Double, isStreaming: Bool) -> Bool {
        tileCount(measuredHeight: measuredHeight, isStreaming: isStreaming) > 1
    }
}

/// Committed assistant ink is a bitmap. Streaming stays a live UITextView.
enum CursorPaperRasterPolicy {
    /// One extra screen beyond the viewport. The rest wait for prefetch.
    static let prefetchScreens: Double = 1

    static func usesLiveText(isStreaming: Bool, isAssistant: Bool) -> Bool {
        !isAssistant || isStreaming
    }

    /// A flick must never TextKit-draw a tile that just entered the viewport.
    static func shouldWarmBeforeScroll(isStreaming: Bool, isAssistant: Bool) -> Bool {
        !usesLiveText(isStreaming: isStreaming, isAssistant: isAssistant)
    }

    /// First paint and live ticks stay on the main thread. Raster only the
    /// on-screen page plus one prefetch. Warming the whole window is what
    /// painted Nexting 6–7s and tripped the iOS watchdog.
    static func warmupRange(
        itemCount: Int,
        heights: [Double],
        viewportHeight: Double,
        visible: Range<Int>?,
        pinToTail: Bool
    ) -> Range<Int> {
        guard itemCount > 0 else { return 0..<0 }
        let view = max(1, viewportHeight)
        let prefetch = view * prefetchScreens
        func height(at index: Int) -> Double {
            guard heights.indices.contains(index) else { return view }
            return max(1, heights[index])
        }
        if pinToTail || visible == nil {
            var used = 0.0
            var start = itemCount
            while start > 0 {
                let next = height(at: start - 1)
                if used > 0 && used + next > view + prefetch { break }
                start -= 1
                used += next
            }
            return start..<itemCount
        }
        let shown = visible!
        let first = min(max(0, shown.lowerBound), itemCount)
        let last = min(max(first, shown.upperBound), itemCount)
        var start = first
        var extra = 0.0
        while start > 0 && extra < prefetch {
            start -= 1
            extra += height(at: start)
        }
        var end = last
        extra = 0
        while end < itemCount && extra < prefetch {
            extra += height(at: end)
            end += 1
        }
        return start..<end
    }
}

/// Finger-down scroll must not talk to SwiftUI or yank the tail.
/// Locate chrome is a UILabel sibling, so a flick may update it.
enum CursorPaperScrollIsolationPolicy {
    static func publishesLocateToSwiftUI() -> Bool { false }

    static func shouldReportPinnedUser(userScrolling: Bool) -> Bool {
        true
    }

    static func allowPinAfterLayout(
        followTail: Bool,
        viewportHeight: Double,
        userScrolling: Bool
    ) -> Bool {
        !userScrolling
            && CursorTranscriptScrollPolicy.shouldPinAfterLayout(
                followTail: followTail, viewportHeight: viewportHeight)
    }

    static func allowSwiftUIApply(userScrolling: Bool) -> Bool {
        !userScrolling
    }
}

/// Cursor is not a flipped TUI. The list is top-to-bottom like Grok's
/// unflipped collection: first layout must land on the tail, later
/// markdown height is measured before the frame, and a user who left
/// the composer keeps their offset. SwiftUI ScrollView + late UITextView
/// sizing cannot do this.
enum CursorTranscriptScrollPolicy {
    static func shouldPinToTail(
        isFirstPaint: Bool,
        forceFollow: Bool,
        userIsAtBottom: Bool
    ) -> Bool {
        isFirstPaint || forceFollow || userIsAtBottom
    }

    /// Same rule as Grok: stay on the live tail until the user leaves it.
    static func shouldFollowReload(followTail: Bool, isPinned: Bool) -> Bool {
        followTail || isPinned
    }

    /// First `reloadData` often runs at height 0, which looks unpinned.
    /// Content-size growth also fires `didScroll` while still at offset 0.
    /// Only a user drag/decelerate may leave the tail.
    static func shouldKeepFollowTail(
        current: Bool,
        viewportHeight: Double,
        isPinned: Bool,
        userScrolling: Bool
    ) -> Bool {
        if userScrolling { return false }
        if viewportHeight <= 1 { return true }
        return current || isPinned
    }

    static func shouldPinAfterLayout(followTail: Bool, viewportHeight: Double) -> Bool {
        followTail && viewportHeight > 1
    }

    static func jumpButtonVisible(isPinned: Bool) -> Bool {
        !isPinned
    }

    static func isAtBottom(
        offsetY: Double,
        contentHeight: Double,
        viewportHeight: Double,
        bottomInset: Double
    ) -> Bool {
        let visible = viewportHeight - bottomInset
        guard visible > 0 else { return true }
        return offsetY + visible >= contentHeight - 2
    }

    static func contentOffsetY(
        previousOffsetY: Double,
        previousContentHeight: Double,
        newContentHeight: Double,
        viewportHeight: Double,
        bottomInset: Double,
        pinToTail: Bool,
        preserveTopGrowth: Bool = false
    ) -> Double {
        let visible = viewportHeight - bottomInset
        if pinToTail {
            return max(0, newContentHeight - max(0, visible))
        }
        if preserveTopGrowth {
            return max(0, previousOffsetY + (newContentHeight - previousContentHeight))
        }
        return max(0, previousOffsetY)
    }

    static func shouldRequestOlder(
        hasOlder: Bool,
        userScrolling: Bool,
        alreadyRequested: Bool,
        visibleItem: Int
    ) -> Bool {
        hasOlder && userScrolling && !alreadyRequested && visibleItem <= 1
    }
}

/// Unflipped Cursor paper: newest rows sit at the end. Cold open exact-
/// measures the newest prefetch; everything else stays a 96pt estimate
/// until `CursorPaperFlowLayout.prepare` brings it into view. Same
/// numbers as `AgentTranscriptPaintPolicy` so Codex/Grok/Cursor hitch
/// the same way.
enum CursorPaperMeasurePolicy {
    static let newestExactPrefetch = 16

    static func usesEstimatedHeightWhenUnprepared() -> Bool { true }

    static func resolvesViewportBeforeFrames() -> Bool { true }

    static func shouldExactMeasure(
        itemIndex: Int,
        itemCount: Int,
        visibleLowerBound: Int?,
        visibleUpperBound: Int?,
        prefetchNewest: Int = newestExactPrefetch
    ) -> Bool {
        guard itemIndex >= 0, itemCount > 0, itemIndex < itemCount else { return false }
        if itemIndex >= itemCount - prefetchNewest { return true }
        if let lo = visibleLowerBound, let hi = visibleUpperBound, hi > lo {
            let pad = 2
            return itemIndex >= max(0, lo - pad) && itemIndex < hi + pad
        }
        return false
    }

    static func shouldPaginateAssistant(
        itemIndex: Int,
        itemCount: Int,
        visibleLowerBound: Int?,
        visibleUpperBound: Int?
    ) -> Bool {
        shouldExactMeasure(
            itemIndex: itemIndex,
            itemCount: itemCount,
            visibleLowerBound: visibleLowerBound,
            visibleUpperBound: visibleUpperBound)
    }
}

/// Codex diffs the collection. Cursor must not wipe heights or reloadData
/// when the paper only appended or mutated the tail.
enum CursorTranscriptListReloadPolicy {
    enum Kind: Equatable {
        case none
        case reloadAll
        case append(count: Int)
        case updateIndexes([Int])
        case updateLast
        case appendAndUpdate(append: Int, indexes: [Int])
    }

    static func resolve(kind: Kind, prefixUpdates: [Int]) -> Kind {
        switch kind {
        case .append(let count) where !prefixUpdates.isEmpty:
            return .appendAndUpdate(append: count, indexes: prefixUpdates)
        case .none where prefixUpdates.count == 1:
            return .updateLast
        case .none where !prefixUpdates.isEmpty:
            return .updateIndexes(prefixUpdates)
        default:
            return kind
        }
    }

    static func usesFullReload(_ kind: Kind) -> Bool {
        if case .reloadAll = kind { return true }
        return false
    }

    /// Footer is the last collection item. A token change must not wipe
    /// already-measured cached rows.
    static func footerForcesFullReload(hasFooter: Bool, footerTokenChanged: Bool) -> Bool {
        _ = hasFooter
        _ = footerTokenChanged
        return false
    }

    static func kind(oldIds: [String], newIds: [String]) -> Kind {
        if oldIds == newIds { return .none }
        if oldIds.isEmpty { return .reloadAll }
        if newIds.count > oldIds.count, Array(newIds.prefix(oldIds.count)) == oldIds {
            return .append(count: newIds.count - oldIds.count)
        }
        if newIds.count == oldIds.count {
            let changed = zip(oldIds.indices, zip(oldIds, newIds)).compactMap { index, pair in
                pair.0 == pair.1 ? nil : Optional(index)
            }
            return changed.isEmpty ? .none : .updateIndexes(changed)
        }
        return .reloadAll
    }
}

enum CursorHistoryStatusChrome {
    static func emptyPaperUsesPrimaryInk(isError: Bool) -> Bool { isError }
}
