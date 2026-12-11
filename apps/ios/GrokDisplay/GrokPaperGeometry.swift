import Foundation

// Production Grok Build paper geometry from the Nexting app, copied for the
// open-source app: locate,
// older-page gate, the bounded paper window, scroll pinning and the working
// line. The production page chrome (header, session card, composer) is not
// part of the paper and stays with each app.

/// Pin-bar locate: put the user prompt row at visual mid-screen.
/// Paint items are one TUI row, so this centers that user row — never the
/// bottom of a multi-block turn.
enum GrokLocatePolicy {
    static let userPromptHalfHeight: Double = 28

    static func contentOffsetY(
        userRowMinY: Double,
        userRowHeight: Double,
        viewportHeight: Double,
        topInset: Double,
        contentHeight: Double,
        bottomInset: Double
    ) -> Double {
        let promptCenter = userRowMinY + min(max(0, userRowHeight), userPromptHalfHeight * 2) / 2
        let center = (viewportHeight + topInset) / 2
        let target = promptCenter - center
        let minY = -topInset
        let maxY = max(minY, contentHeight + bottomInset - viewportHeight)
        return min(max(target, minY), maxY)
    }
}

/// Only page older history during a user upward scroll, matching Codex.
struct GrokOlderPageRequestGate {
    private var isUserScrolling = false
    private var requestedDuringGesture = false

    mutating func beginDragging() {
        isUserScrolling = true
        requestedDuringGesture = false
    }

    mutating func endDragging(willDecelerate: Bool) {
        if !willDecelerate { isUserScrolling = false }
    }

    mutating func endDecelerating() {
        isUserScrolling = false
    }

    mutating func cancelUserScroll() {
        isUserScrolling = false
        requestedDuringGesture = false
    }

    mutating func shouldRequest(hasOlder: Bool, visibleItem: Int, total: Int) -> Bool {
        guard isUserScrolling,
              !requestedDuringGesture,
              hasOlder,
              total > 0,
              visibleItem >= max(0, total - 4)
        else { return false }
        requestedDuringGesture = true
        return true
    }
}

// MARK: - Bounded paper window

/// The Grok paper holds a contiguous window of source records, not the whole
/// session. One screen is the readable viewport height. Values are internal;
/// nothing here is shown to users. Screen thresholds are the Claude Code
/// window's; record counts are Grok's own (its rows are taller).
enum GrokPaperWindowPolicy {
    /// Records read for a cached open: Grok rows are tall (tool output pages),
    /// so one archive bucket is already well past ten screens; reading more
    /// only lengthens the first paint (rows the window unloads at once).
    static let openRecords = 240
    /// Records per local attach (half a bucket): smaller pages keep each
    /// attach to one short main-thread step ahead of the reader.
    static let attachPageRecords = 120
    /// Start attaching the archive's next page this close to an end.
    static let localAttachTriggerScreens = 3.0
    /// Unload the far end past this much paper beyond the viewport, down to
    /// `keepScreens` (hysteresis), never closer than `unloadMarginScreens`.
    static let unloadAboveScreens = 40.0
    static let keepScreens = 30.0
    static let unloadMarginScreens = 6.0
    /// Row cap for very short rows, trimmed to `trimRowsTo`.
    static let hardRowCap = 2000
    static let trimRowsTo = 1500
    /// Newest rows kept in memory while the paper does not reach them.
    static let detachedTailRecords = 512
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
        /// … from the newest end (only while reading far up).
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

    /// Memory warning: paper heights to unload above and below so that
    /// `memoryWarningKeepScreens` remain on each side of the reader.
    static func memoryShrink(_ g: Geometry) -> (head: Double, tail: Double) {
        let keep = memoryWarningKeepScreens * max(g.viewport, 1)
        return (max(0, g.above - keep), g.following ? 0 : max(0, g.below - keep))
    }
}

enum GrokTranscriptViewportPolicy {
    /// Extra visual-bottom inset for a flipped list that is shorter than the
    /// viewport. Zero when the scrollback already fills the page.
    static func shortContentTopAlignInset(
        viewportHeight: Double,
        contentHeight: Double
    ) -> Double {
        max(0, viewportHeight - max(0, contentHeight))
    }
}

/// Unflipped Grok scrollback (oldest at the top, latest on the composer).
/// Codex's list is flipped, so its "offset 0 = latest" rule does not apply.
enum GrokTranscriptScrollPolicy {
    static func isPinnedToLatest(
        offsetY: Double,
        viewportHeight: Double,
        bottomInset: Double,
        contentHeight: Double,
        threshold: Double = 2
    ) -> Bool {
        let visibleBottom = offsetY + viewportHeight - bottomInset
        return visibleBottom >= contentHeight - threshold
    }

    static func latestOffsetY(
        viewportHeight: Double,
        bottomInset: Double,
        contentHeight: Double
    ) -> Double {
        let visible = viewportHeight - bottomInset
        guard visible > 0, contentHeight > visible else { return 0 }
        return contentHeight - visible
    }

    static func shouldFollowReload(followTail: Bool, isPinned: Bool) -> Bool {
        followTail || isPinned
    }

    /// New tail rows or a taller last row. Unflipped lists must pin after
    /// layout — a pin against the pre-insert contentSize leaves the new
    /// Mac prompt in the composer overlay, overlapping Waiting.
    static func shouldPinAfterTailGrowth(followTail: Bool) -> Bool {
        followTail
    }

    /// Composer / Waiting / keyboard changed the cover inset.
    /// Stick if we were following or already on the latest row.
    /// An unchanged inset must still pin when follow-tail and the tail
    /// is no longer in view (new Mac row, same chrome).
    static func shouldPinAfterCoverInset(
        followTail: Bool,
        wasPinned: Bool,
        insetChanged: Bool,
        isPinnedNow: Bool
    ) -> Bool {
        guard shouldFollowReload(followTail: followTail, isPinned: wasPinned) else {
            return false
        }
        return insetChanged || !isPinnedNow
    }

    static func jumpButtonVisible(isPinned: Bool) -> Bool {
        !isPinned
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

    static func shouldResetForSession(previousId: String, nextId: String) -> Bool {
        !nextId.isEmpty && previousId != nextId
    }

    /// History receipts update ink. Only existing follow-tail intent owns the viewport.
    static let shouldFollowAfterMacHistory = false

    /// The top "load earlier" row is on screen during a failed first-pin.
    /// Do not treat that as a user swipe for older history.
    static func shouldRequestOlder(
        followTail: Bool,
        hasOlder: Bool,
        visibleItem: Int,
        contentFitsViewport: Bool = false
    ) -> Bool {
        guard hasOlder, visibleItem <= 1 else { return false }
        if !followTail { return true }
        return contentFitsViewport
    }

    /// Unflipped list: older rows and the top loader grow content at y=0.
    /// Keep the pixels the user was reading instead of restoring a raw offset
    /// that now points at the newly prepended page.
    static func shouldPreserveTopGrowth(
        follow: Bool,
        oldIds: [String],
        newIds: [String],
        oldOlderSlot: Int,
        newOlderSlot: Int
    ) -> Bool {
        if follow { return false }
        if oldOlderSlot != newOlderSlot { return true }
        guard !oldIds.isEmpty, newIds.count > oldIds.count else { return false }
        return Array(newIds.suffix(oldIds.count)) == oldIds
    }

    static func contentOffsetY(
        previousOffsetY: Double,
        previousContentHeight: Double,
        newContentHeight: Double,
        viewportHeight: Double,
        bottomInset: Double,
        pinToLatest: Bool,
        preserveTopGrowth: Bool
    ) -> Double {
        if pinToLatest {
            return latestOffsetY(
                viewportHeight: viewportHeight,
                bottomInset: bottomInset,
                contentHeight: newContentHeight)
        }
        if preserveTopGrowth {
            return max(0, previousOffsetY + (newContentHeight - previousContentHeight))
        }
        return max(0, previousOffsetY)
    }
}

/// Official TUI pins Waiting under the scrollback. On the phone that is
/// aboveCompose, above the session card — not between the card and the
/// capsule, and not in the full-screen transcript body.
enum GrokWorkingStatusPlacement {
    static let host = "above-compose"
    static let statusSitsAboveSessionCard = true
    /// Spinner + "Waiting for response... Ns" + vertical padding. The content
    /// scales with the in-app paper type size, so the floor must too.
    static var lineHeight: Double {
        ChatTextScalePolicy.scaled(28, level: ChatTextScalePolicy.currentLevel())
    }

    /// Keyboard-up model/permission control. A fixed control height: sizing
    /// it from the paper text scale squeezed it to ~12pt at small scales.
    static let composerStatusChipHeight: Double = 30
    /// `GrokAboveComposeBar` stack spacing between the chip and the card.
    static let composerStatusSpacing: Double = 8

    static func shouldPaintInTranscriptBody() -> Bool { false }

    static func shouldPaintInAboveCompose(isWorking: Bool) -> Bool {
        isWorking
    }

    /// Floor on top of the session card. Intrinsic size can report 0 after a
    /// rootView refresh; without this the Waiting line sits on the last user turn.
    static func extraReservedHeight(
        isWorking: Bool,
        composerStatusVisible: Bool = false
    ) -> Double {
        var extra: Double = 0
        if isWorking { extra += lineHeight }
        if composerStatusVisible { extra += composerStatusChipHeight + composerStatusSpacing }
        return extra
    }
}
