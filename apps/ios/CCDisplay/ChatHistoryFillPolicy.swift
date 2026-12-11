import Foundation

/// Per-source read budget, independent of the ten-screen presentation goal.
/// Response bytes include encryption/routing overhead, so reserve half of the
/// observed throughput. Cold paper — including a page re-entered after the
/// route went idle — can seed the existing bounded maximum. Idle time alone is
/// not slowness evidence (a 24 KiB restart turned a 1.4 MB catch-up into 23
/// serial pages). A failed route stays conservative until a page
/// succeeds; slow measurements shrink the following pages.
struct TranscriptHistoryTransferPolicy {
    static let minimumBytes = 24 * 1024
    static let maximumBytes = 192 * 1024
    static let sourceRecords = 240
    private var scope = ""
    private var updatedAt = -Double.infinity
    private var bytes = minimumBytes
    private var failedSinceSuccess = false

    mutating func budget(scope: String, now: Double, initialPaper: Bool = false) -> Int {
        if self.scope != scope {
            self.scope = scope
            failedSinceSuccess = false
            bytes = initialPaper ? Self.maximumBytes : Self.minimumBytes
        } else if now - updatedAt > 60 || now < updatedAt {
            bytes = initialPaper && !failedSinceSuccess ? Self.maximumBytes : Self.minimumBytes
        }
        updatedAt = now
        return bytes
    }

    mutating func received(scope: String, requested: Int, responseBytes: Int, elapsed: Double, now: Double) {
        guard self.scope == scope, requested == bytes,
              responseBytes > 1024, elapsed.isFinite, elapsed > 0 else { return }
        // Target <=4 seconds, allow <=2x growth, and never use oversized single
        // entries as evidence to jump above the requested window.
        failedSinceSuccess = false
        let observed = Double(min(responseBytes, requested * 2))
        let target = observed / max(0.05, elapsed) * 2
        bytes = max(Self.minimumBytes, Int(min(Double(Self.maximumBytes), Double(requested * 2), target)))
        updatedAt = now
    }

    mutating func failed(scope: String) {
        guard self.scope == scope else { return }
        failedSinceSuccess = true
        bytes = Self.minimumBytes
    }
}

/// Codex older pages. Codex tool records are up to ~16 KB each, so the
/// conservative budget returned one or two records per round trip and the
/// throughput estimate never grew on a high-latency link (loading earlier
/// history fetched one message at a time). Request the bounded maximum; after a failure retry this
/// source with the conservative budget until a page succeeds.
struct CodexOlderPageBudget {
    private var failedScope: String?
    func bytes(scope: String) -> Int {
        failedScope == scope ? TranscriptHistoryTransferPolicy.minimumBytes : TranscriptHistoryTransferPolicy.maximumBytes
    }
    mutating func succeeded(scope: String) { if failedScope == scope { failedScope = nil } }
    mutating func failed(scope: String) { failedScope = scope }
}

/// One upward reading intent owns IO, paint confirmation and its terminal state.
/// Source cursors must advance on every page; successful small pages are not a
/// reason to stop before ten readable screens. Engines validate source ordering.
struct ChatHistoryFillPolicy {
    static let screens = 10.0
    static let prefetchScreens = 0.0

    enum Phase: Equatable {
        case idle
        case loading(String)
        case painting(String)
        case paintFailed(String)
        case failed
    }
    enum Presentation: Equatable { case idle, loading, failed }

    private(set) var phase: Phase = .idle
    private(set) var boundary: String?
    private(set) var targetHeight = 0.0
    var isActive: Bool { presentation == .loading }
    var presentation: Presentation {
        switch phase {
        case .idle: return .idle
        case .loading, .painting: return .loading
        case .failed, .paintFailed: return .failed
        }
    }

    mutating func begin(
        viewport: Double, distance: Double, userScrolling: Bool,
        boundary: String?, cursor: String
    ) -> Bool {
        guard phase == .idle, userScrolling, let boundary,
              viewport.isFinite, viewport > 1, distance.isFinite,
              distance <= viewport * Self.prefetchScreens else { return false }
        self.boundary = boundary
        targetHeight = viewport * Self.screens
        phase = .loading(cursor)
        return true
    }

    mutating func updateViewport(_ viewport: Double) {
        switch phase { case .idle, .failed: return; default: break }
        guard viewport.isFinite, viewport > 1 else { return }
        targetHeight = viewport * Self.screens
    }

    /// Cold opens have no reading gesture or existing row boundary. The first
    /// source response is measured offscreen with the same ten-screen budget.
    mutating func beginInitial(viewport: Double, cursor: String) -> Bool {
        guard phase == .idle, viewport.isFinite, viewport > 1 else { return false }
        boundary = TranscriptHistoryInitialBoundary
        targetHeight = viewport * Self.screens
        phase = .painting(cursor)
        return true
    }

    mutating func finished(cursor: String, progressed: Bool) {
        guard case .loading(let previous) = phase else { return }
        guard progressed, cursor != previous else { fail(); return }
        phase = .painting(cursor)
    }

    func canMeasure(cursor: String) -> Bool {
        phase == .painting(cursor) || phase == .paintFailed(cursor)
    }

    mutating func paintTimedOut() {
        guard case .painting(let cursor) = phase else { return }
        phase = .paintFailed(cursor)
    }

    /// The page is already received. Retry its geometry, retaining the original
    /// boundary and accumulated ink; do not download or reset the batch.
    mutating func resumePaint() -> Bool {
        guard case .paintFailed(let cursor) = phase else { return false }
        phase = .painting(cursor)
        return true
    }

    mutating func resumeRead(cursor: String) -> Bool {
        guard phase == .failed, boundary != nil else { return false }
        phase = .loading(cursor)
        return true
    }

    /// A genuine reversal, locate or jump-to-bottom ended the old reading
    /// intent. Reaching the top again is a new intent: ten fresh screens above
    /// the row the reader actually sees, reusing any page already received.
    mutating func rebase(boundary: String?, viewport: Double) -> Bool {
        guard phase == .failed, let boundary, viewport.isFinite, viewport > 1 else { return false }
        self.boundary = boundary
        targetHeight = viewport * Self.screens
        return true
    }

    mutating func resumePrepared(cursor: String) -> Bool {
        guard boundary != nil, phase == .failed else { return false }
        phase = .painting(cursor)
        return true
    }

    mutating func painted(cursor: String, measuredHeight: Double, hasOlder: Bool) -> Bool {
        guard canMeasure(cursor: cursor) else { return false }
        if !hasOlder { cancel(); return false }
        // A missing layout is not successful completion. The adapter waits for
        // a valid repaint, with a bounded paint deadline and a visible retry.
        guard measuredHeight.isFinite, measuredHeight >= 0 else { return false }
        guard measuredHeight < targetHeight else { cancel(); return false }
        phase = .loading(cursor)
        return true
    }

    mutating func fail() {
        guard isActive else { return }
        phase = .failed
    }

    /// A cold opening whose older read failed has published its prepared newest
    /// part. The failed intent now belongs to that real top row: an explicit
    /// retry continues upward from it with an ordinary ten-screen budget.
    mutating func publishedInitialAfterFailure(boundary: String?) {
        guard phase == .failed, self.boundary == TranscriptHistoryInitialBoundary else { return }
        guard let boundary else { cancel(); return }
        self.boundary = boundary
    }

    mutating func cancel() {
        phase = .idle
        boundary = nil
        targetHeight = 0
    }
}

let TranscriptHistoryInitialBoundary = "__initial_history_paper__"

/// A history candidate may contain a new prefix while its live suffix keeps
/// changing. Expose updates from the first surviving stable reading boundary.
/// Engines with compacted absolute ranges preserve a straddling boundary row
/// separately; a stable ID alone must never freeze live text in the first row.
enum ChatHistoryVisibleSuffix {
    static func rows<Row>(previous: [Row], candidate: [Row], id: (Row) -> String) -> [Row] {
        for (index, row) in previous.enumerated() {
            if let boundary = candidate.firstIndex(where: { id($0) == id(row) }) {
                return Array(previous.prefix(index)) + candidate.dropFirst(boundary)
            }
        }
        return previous
    }
}
