import Foundation

// MARK: - Claude Code paper changes
//
// The model publishes each paper change as row operations with a revision
// number instead of a whole array that the view must diff. Committed rows are
// keyed by their absolute source position (`CCBlock.rowKey`), so keys are
// unique by construction and operations never move a row: rows only enter or
// leave at the head (older) or tail (newer) end, or change in place. A view
// that misses a revision, or holds another paper, reloads once.

/// Which paper a change belongs to.
struct CCPaperIdentity: Equatable {
    var session = ""
    var owner = ""
    /// Bumped when the source coordinates behind the rows are replaced
    /// (rewrite, re-anchor of the index space). Rows of different generations
    /// never batch against each other.
    var generation = 0
}

enum CCPaperReloadReason: String, Equatable {
    /// First paper, another session/owner, or a replaced generation.
    case identity
    /// The change is not a head/tail edit (e.g. a row in the middle changed
    /// its row count), or too large to batch.
    case structure
    /// The window moved to the newest source rows (back to bottom, send).
    case latest
    /// Following the newest rows across a confirmed gap too large to replay.
    case bigGap
    /// The window was re-centred on a located question.
    case locate
    /// The window shrank around the reading position (memory warning).
    case memory
}

enum CCPaperOp: Equatable {
    case reload(CCPaperReloadReason)
    /// The first n rows of the previous paper left.
    case removeHead(Int)
    /// The first n rows of the new paper are new.
    case insertHead(Int)
    /// The last n rows of the previous paper left.
    case removeTail(Int)
    /// The last n rows of the new paper are new.
    case insertTail(Int)
    /// Rows present before and after whose content changed (`rowKey`s).
    case update([String])
}

struct CCPaperChange {
    let identity: CCPaperIdentity
    let revision: Int
    /// Applied in order: head edits, tail edits, then updates.
    let ops: [CCPaperOp]
    /// The complete paper after this change (shared copy-on-write).
    let rows: [CCBlock]

    var reloadReason: CCPaperReloadReason? {
        for op in ops { if case .reload(let reason) = op { return reason } }
        return nil
    }
}

enum CCPaperDiff {
    /// A prepended page or unloaded head is found within this many rows.
    static let headScanLimit = 8192
    /// A tail replacement larger than this reloads instead of batching.
    static let tailReplaceLimit = 1024

    /// Operations turning `old` into `new`; empty when nothing changed.
    /// O(n) key comparisons plus row equality on the shared middle; rows
    /// handed out by the row cache share storage, so unchanged rows compare
    /// in constant time per field.
    static func ops(old: [CCBlock], new: [CCBlock]) -> [CCPaperOp] {
        if old.isEmpty && new.isEmpty { return [] }
        if old.isEmpty || new.isEmpty { return [.reload(.structure)] }
        var ops: [CCPaperOp] = []
        var i = 0
        var j = 0
        let oldFirst = old[0].rowKey
        let newFirst = new[0].rowKey
        if oldFirst != newFirst {
            if let h = firstIndex(of: oldFirst, in: new) {
                ops.append(.insertHead(h))
                j = h
            } else if let h = firstIndex(of: newFirst, in: old) {
                ops.append(.removeHead(h))
                i = h
            } else {
                return [.reload(.structure)]
            }
        }
        var updated: [String] = []
        while i < old.count, j < new.count, old[i].rowKey == new[j].rowKey {
            if old[i] != new[j] { updated.append(new[j].rowKey) }
            i += 1
            j += 1
        }
        let removed = old.count - i
        let inserted = new.count - j
        if removed + inserted > tailReplaceLimit { return [.reload(.structure)] }
        if removed > 0 { ops.append(.removeTail(removed)) }
        if inserted > 0 { ops.append(.insertTail(inserted)) }
        if !updated.isEmpty { ops.append(.update(updated)) }
        return ops
    }

    private static func firstIndex(of key: String, in rows: [CCBlock]) -> Int? {
        let limit = min(rows.count, headScanLimit)
        var index = 1
        while index < limit {
            if rows[index].rowKey == key { return index }
            index += 1
        }
        return nil
    }
}

/// Several consecutive changes folded into one batch against the paper a
/// view rendered. Rows only enter or leave at the ends, so the rendered rows
/// that survive stay one contiguous run `old[keptFrom..<keptTo]`, placed at
/// `new[insertedHead..<insertedHead + kept]`.
struct CCPaperBatch: Equatable {
    var keptFrom: Int
    var keptTo: Int
    var insertedHead = 0
    var insertedTail = 0
    /// Keys that changed in place (may include rows later removed).
    var updated: [String] = []

    var kept: Int { keptTo - keptFrom }

    /// nil: reload (a reload op, or every rendered row left, so head and
    /// tail edits can no longer be told apart).
    static func compose(renderedCount: Int, changes: [[CCPaperOp]]) -> CCPaperBatch? {
        guard renderedCount > 0 else { return nil }
        var batch = CCPaperBatch(keptFrom: 0, keptTo: renderedCount)
        for ops in changes {
            for op in ops {
                switch op {
                case .reload:
                    return nil
                case .removeHead(let n):
                    if n <= batch.insertedHead {
                        batch.insertedHead -= n
                    } else {
                        let rest = n - batch.insertedHead
                        batch.insertedHead = 0
                        guard rest < batch.kept else { return nil }
                        batch.keptFrom += rest
                    }
                case .insertHead(let n):
                    batch.insertedHead += n
                case .removeTail(let n):
                    if n <= batch.insertedTail {
                        batch.insertedTail -= n
                    } else {
                        let rest = n - batch.insertedTail
                        batch.insertedTail = 0
                        guard rest < batch.kept else { return nil }
                        batch.keptTo -= rest
                    }
                case .insertTail(let n):
                    batch.insertedTail += n
                case .update(let keys):
                    batch.updated.append(contentsOf: keys)
                }
            }
        }
        return batch
    }
}

/// The model-side publisher: remembers the last published paper and turns
/// the next one into a revisioned change. No change, no publication.
@MainActor final class CCPaperPublisher {
    private(set) var rows: [CCBlock] = []
    private(set) var revision = 0
    private(set) var identity = CCPaperIdentity()
    private var published = false

    /// nil when `next` equals the published paper (same identity, no forced
    /// reload). A forced `reload` reason replaces the whole paper once.
    func publish(_ next: [CCBlock], identity: CCPaperIdentity,
                 reload reason: CCPaperReloadReason? = nil) -> CCPaperChange? {
        let ops: [CCPaperOp]
        if !published || identity != self.identity {
            ops = [.reload(.identity)]
        } else if let reason {
            ops = [.reload(reason)]
        } else {
            ops = CCPaperDiff.ops(old: rows, new: next)
        }
        guard !ops.isEmpty else { return nil }
        published = true
        revision &+= 1
        rows = next
        self.identity = identity
        return CCPaperChange(identity: identity, revision: revision, ops: ops, rows: next)
    }
}

// MARK: - Bounded window

/// The Claude Code paper holds a contiguous window of source records, not the
/// whole session. One screen is the readable viewport height. Values are
/// internal; nothing here is shown to users.
enum CCPaperWindowPolicy {
    /// Records read for a cached open: the warm tail plus the archive just
    /// below it, about ten screens of ordinary rows.
    static let openEntries = 480
    /// Start attaching the archive's previous page this close to the top.
    static let localAttachTriggerScreens = 3.0
    /// Records per local attach (one archive bucket).
    static let attachPageEntries = 240
    /// Unload the far end past this much paper beyond the viewport, down to
    /// `keepScreens` (hysteresis), never so close that the reader's side
    /// would attach again at once.
    static let unloadAboveScreens = 40.0
    static let keepScreens = 30.0
    static let unloadMarginScreens = 6.0
    /// Row cap for very short rows, trimmed to `trimRowsTo`.
    static let hardRowCap = 2000
    static let trimRowsTo = 1500
    /// Following the newest row across a confirmed gap larger than this many
    /// source records shows the newest part instead of replaying the gap.
    static let bigGapRecords = 2000
    /// Newest records kept in memory while the window does not reach them.
    static let detachedTailEntries = 512
    /// Records on each side of a located question when the window moves to it.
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
        /// … from the newest end (only while reading far up).
        case unloadTail(height: Double, rows: Int)
    }

    static func decide(_ g: Geometry, canAttachOlder: Bool, detached: Bool) -> Decision {
        let screen = max(g.viewport, 1)
        if canAttachOlder, g.above < localAttachTriggerScreens * screen { return .attachOlder }
        if detached, g.below < localAttachTriggerScreens * screen { return .attachNewer }
        let margin = unloadMarginScreens * screen
        // Rows past the cap: trim the far side by count.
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

// MARK: - Locate bar ownership

/// Which question owns the reading position, as the paper sees it.
enum CCReadingOwner: Equatable {
    /// A question row of the window (its `rowKey`).
    case row(String)
    /// No question row of the window is at or above the reading midline and
    /// the window starts after the session start: the owner is the newest
    /// question before the window's first record, read from the archive.
    case beforeWindow
    /// No question precedes the reading position.
    case noQuestion
}

/// What the locate bar shows. It always names the question that owns the
/// text being read: never the last one seen, never a newer one.
enum CCLocateBarPolicy {
    enum Display<Block> {
        case show(Block)
        case hide
        /// The owner is being read from the archive: leave the bar as it is
        /// until that read returns. The read starts as soon as the window
        /// start moves, long before the reader gets there.
        case keep
    }

    /// The archive answer for the window that starts at `start`; `block`
    /// nil when no question precedes it on the phone.
    struct BeforeWindow<Block> {
        var start: Int
        var block: Block?
    }

    /// `owner` nil: the paper has not reported a reading position yet. It
    /// opens at the newest row, owned by the window's newest question.
    static func display<Block>(
        owner: CCReadingOwner?,
        windowStart: Int,
        row: (String) -> Block?,
        newestInWindow: () -> Block?,
        beforeWindow: BeforeWindow<Block>?
    ) -> Display<Block> {
        switch owner {
        case nil:
            return newestInWindow().map { .show($0) } ?? .hide
        case .row(let key):
            // The row left the window since the report; the paper reports
            // again once it renders.
            return row(key).map { .show($0) } ?? .keep
        case .beforeWindow:
            guard let answer = beforeWindow, answer.start == windowStart else { return .keep }
            return answer.block.map { .show($0) } ?? .hide
        case .noQuestion:
            return .hide
        }
    }
}
