import UIKit

/// UIKit owns the reading geometry; each engine owns its cursor and IO.
/// This adapter never counts raw events or treats estimated row heights as ink.
@MainActor
final class TranscriptHistoryPager {
    struct Paper {
        var cursor: String
        var oldestID: String?
        var hasOlder: Bool
    }
    struct Result {
        var cursor: String
        var progressed: Bool
        var cancelled = false
    }

    var prefetch: (() async -> Void)?
    private var prefetchTask: Task<Void, Never>?
    var load: (() async -> Result)?
    var presentation: ChatHistoryFillPolicy.Presentation { suspended ? .idle : fill.presentation }
    var isHoldingPaper: Bool { fill.phase != .idle || candidate != nil || externalHold }
    var preparedCursor: String? {
        guard let candidate, candidate.layoutIsCurrent() else { return nil }
        return candidate.paper.cursor
    }
    private let onStateChange: () -> Void
    private let diagnostic: (String) -> Void
    private let paintTimeoutNanoseconds: UInt64
    private var paintWait: Task<Void, Never>?
    private var publishedPresentation = ChatHistoryFillPolicy.Presentation.idle
    private weak var scroll: UIScrollView?
    private let flipped: Bool
    private let readableHeight: (() -> CGFloat)?
    private let paper: () -> Paper
    private let measure: (String, Double) -> Double
    private var fill = ChatHistoryFillPolicy()
    private var generation = UUID()
    private var task: Task<Void, Never>?
    private struct Candidate {
        var paper: Paper
        var layoutIsCurrent: () -> Bool
        var measure: (String, Double) -> Double
        var publish: () -> Void
    }
    private var candidate: Candidate?
    private var publishingCandidate = false
    private var waitingForInitialViewport = false
    private var layoutTask: Task<Void, Never>?
    private var suspended = false
    private var externalHold = false

    /// Explicit locate owns its target and source loop. Geometry may complete
    /// on each page, but only locating that target authorizes publication.
    func beginExternalPreparation() {
        suspend()
        externalHold = true
        suspended = false
    }

    @discardableResult
    func commitExternalPreparation(cursor: String) -> Bool {
        guard externalHold, preparedCursor == cursor else { return false }
        externalHold = false
        suspended = false
        waitingForInitialViewport = false
        fill.cancel()
        publishCandidate()
        publishState()
        return true
    }

    func suspendExternalPreparation() {
        guard externalHold else { return }
        externalHold = false
        if fill.boundary == nil, let scroll {
            let current = paper()
            _ = fill.begin(viewport: Double(readableViewport(scroll)), distance: 0,
                userScrolling: true, boundary: current.oldestID, cursor: current.cursor)
        }
        suspend()
    }

    /// Called before a prepared snapshot changes the visible data source.
    /// A cold opening stays private until complete; upward reading publishes
    /// each prepared page while retaining one cumulative reading intent.
    /// A failed upward read retains this candidate and its cursor for explicit
    /// retry; a failed cold opening publishes its prepared newest part first.
    @discardableResult
    func stage(paper: Paper, initial: Bool = false,
               layoutIsCurrent: @escaping () -> Bool = { true },
               measure: @escaping (String, Double) -> Double,
               publishVisible: (() -> Void)? = nil,
               publish: @escaping () -> Void) -> Bool {
        guard !publishingCandidate else { return false }
        if initial, fill.phase == .idle, load != nil {
            waitingForInitialViewport = true
        }
        guard fill.phase != .idle || waitingForInitialViewport || externalHold else { return false }
        candidate = Candidate(paper: paper, layoutIsCurrent: layoutIsCurrent, measure: measure, publish: publish)
        // History remains private, but updates inside the already-readable
        // suffix (including real live tokens) do not wait for history IO.
        if let publishVisible {
            publishingCandidate = true
            publishVisible()
            publishingCandidate = false
        }
        if suspended || externalHold { return true }
        consumeCandidate()
        return true
    }

    private func consumeCandidate() {
        guard !suspended, !externalHold else { return }
        if waitingForInitialViewport, let candidate, let scroll,
           readableViewport(scroll) > 1 {
            waitingForInitialViewport = false
            _ = fill.beginInitial(viewport: Double(readableViewport(scroll)), cursor: candidate.paper.cursor)
            publishState()
        }
        guard let candidate, let boundary = fill.boundary,
              fill.canMeasure(cursor: candidate.paper.cursor) else { return }
        if let scroll { fill.updateViewport(Double(readableViewport(scroll))) }
        let height = candidate.measure(boundary, fill.targetHeight)
        guard height.isFinite, height >= 0 else {
            if paintWait == nil { awaitPaint() }
            return
        }
        paintWait?.cancel(); paintWait = nil
        if fill.painted(cursor: candidate.paper.cursor, measuredHeight: height,
                        hasOlder: candidate.paper.hasOlder) {
            if boundary != TranscriptHistoryInitialBoundary {
                publishCandidate()
            }
            if fill.isActive && !suspended { requestNext() }
        } else if fill.phase == .idle {
            publishCandidate()
        }
        publishState()
    }

    /// Cold opening: the newest window already arrived and was measured, then an
    /// older read failed or timed out. Hiding it would leave blank paper behind a
    /// generic error. Publish the prepared newest contiguous part once and keep
    /// the failure as the top older-history retry; retry resumes from that row.
    /// Paint (layout) timeouts keep the existing local wait, not this branch.
    private func publishPreparedInitialAfterFailure() {
        guard fill.boundary == TranscriptHistoryInitialBoundary, candidate != nil,
              !suspended, !externalHold else { return }
        diagnostic("op=\(generation) initial_older_failed publish_newest")
        waitingForInitialViewport = false
        publishCandidate()
        fill.publishedInitialAfterFailure(boundary: paper().oldestID)
    }

    private func publishCandidate() {
        guard let candidate else { return }
        self.candidate = nil
        publishingCandidate = true
        candidate.publish()
        publishingCandidate = false
    }

    /// Initial data may beat Auto Layout. Retain it until the real readable
    /// viewport exists, then evaluate outside the collection's layout stack.
    func layoutDidChange() {
        guard layoutTask == nil,
              candidate != nil || (fill.phase == .idle && !suspended && !externalHold) else { return }
        let owner = generation
        layoutTask = Task { [weak self] in
            await Task.yield()
            guard let self, self.generation == owner, !Task.isCancelled else { return }
            self.layoutTask = nil
            self.consumeCandidate()
            self.fillShortPaper()
        }
    }

    init(scroll: UIScrollView, flipped: Bool, readableHeight: (() -> CGFloat)? = nil, paper: @escaping () -> Paper,
         measure: @escaping (String, Double) -> Double,
         paintTimeoutNanoseconds: UInt64 = 15_000_000_000,
         onStateChange: @escaping () -> Void = {},
         diagnostic: @escaping (String) -> Void = { _ in }) {
        self.scroll = scroll
        self.flipped = flipped
        self.readableHeight = readableHeight
        self.paper = paper
        self.measure = measure
        self.paintTimeoutNanoseconds = paintTimeoutNanoseconds
        self.onStateChange = onStateChange
        self.diagnostic = diagnostic
    }

    func cancel() {
        generation = UUID()
        task?.cancel()
        task = nil
        paintWait?.cancel()
        paintWait = nil
        fill.cancel()
        candidate = nil
        waitingForInitialViewport = false
        suspended = false
        externalHold = false
        layoutTask?.cancel(); layoutTask = nil
        prefetchTask?.cancel(); prefetchTask = nil
        publishState()
    }

    /// A user navigation cancels the reading intent, not the source cache.
    /// Keep its unpainted prefix so a live update cannot reveal it accidentally.
    func suspend() {
        guard isHoldingPaper, presentation != .failed,
              fill.boundary != TranscriptHistoryInitialBoundary else { return }
        generation = UUID()
        task?.cancel(); task = nil
        paintWait?.cancel(); paintWait = nil
        prefetchTask?.cancel(); prefetchTask = nil
        layoutTask?.cancel(); layoutTask = nil
        fill.fail()
        suspended = true
        publishState()
    }

    func userBeganDragging() {
        // A failed source/paint remains retryable only by the explicit action.
        // Ordinary reading gestures must not silently restart network IO.
        // Direction is unknown at finger-down. A repeated upward stroke must
        // continue the current fill; scrolled() cancels once the user reverses.
    }

    func retry() {
        guard !fill.isActive else { return }
        if resumeCandidate() { return }
        if resumePaint() { return }
        guard let scroll, scroll.window != nil, load != nil else { return }
        let current = candidate?.paper ?? paper()
        guard current.hasOlder else { cancel(); return }
        if fill.resumeRead(cursor: current.cursor) {
            suspended = false
            publishState()
            requestNext()
            return
        }
        cancel()
        let height = readableViewport(scroll)
        guard current.hasOlder, fill.begin(viewport: Double(height), distance: 0,
            userScrolling: true, boundary: current.oldestID, cursor: current.cursor) else { return }
        publishState()
        requestNext()
    }

    func scrolled() {
        guard let scroll, scroll.window != nil, load != nil else { return }
        // Finger movement toward newer text retires the old prefetch intent.
        if scroll.isDragging,
           scroll.panGestureRecognizer.velocity(in: scroll.superview).y < -20 {
            suspend()
            return
        }
        let height = readableViewport(scroll)
        let distance = flipped
            ? scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom - scroll.contentOffset.y
            : scroll.contentOffset.y + scroll.adjustedContentInset.top
        let current = paper()
        if suspended, distance <= height * CGFloat(ChatHistoryFillPolicy.prefetchScreens),
           scroll.transcriptUserControlsScroll {
            // The suspended intent was retired by navigation; measure a full
            // new batch from the visible top instead of its leftover target.
            _ = fill.rebase(boundary: current.oldestID, viewport: Double(height))
            if resumeCandidate() { return }
            // A progressive page may already be published when navigation
            // cancels the next read. Resume from that committed boundary.
            if current.hasOlder, candidate == nil, fill.resumeRead(cursor: current.cursor) {
                suspended = false
                publishState()
                requestNext()
                return
            }
        }
        guard current.hasOlder,
              fill.begin(viewport: Double(height), distance: Double(max(0, distance)),
                         userScrolling: scroll.transcriptUserControlsScroll,
                         boundary: current.oldestID, cursor: current.cursor) else { return }
        publishState()
        requestNext()
    }

    /// A published paper shorter than the readable viewport already shows its
    /// oldest row at rest: the reader is at the real top without a gesture.
    /// Start the same ten-screen batch instead of asking for a swipe. Failed,
    /// suspended or held intents never re-arm from layout callbacks.
    func fillShortPaper() {
        guard let scroll, scroll.window != nil, load != nil, fill.phase == .idle,
              candidate == nil, !suspended, !externalHold,
              !scroll.transcriptUserControlsScroll else { return }
        let viewport = readableViewport(scroll)
        guard viewport > 1, scroll.contentSize.height < viewport else { return }
        let current = paper()
        guard current.hasOlder,
              fill.begin(viewport: Double(viewport), distance: 0, userScrolling: true,
                         boundary: current.oldestID, cursor: current.cursor) else { return }
        diagnostic("op=\(generation) short_paper height=\(scroll.contentSize.height) viewport=\(viewport)")
        publishState()
        requestNext()
    }

    /// Called after the new source cursor's paper has actually been prepared.
    /// A loading-row or unrelated streaming repaint cannot advance a history IO.
    func didRender() {
        guard !publishingCandidate else { return }
        if candidate != nil {
            consumeCandidate()
            return
        }
        guard let scroll, scroll.window != nil else { cancel(); return }
        guard let boundary = fill.boundary else {
            fillShortPaper()
            return
        }
        let current = paper()
        if !current.hasOlder { cancel(); return }
        guard fill.canMeasure(cursor: current.cursor) else { return }
        let viewport = readableViewport(scroll)
        fill.updateViewport(Double(viewport))
        let height = measure(boundary, fill.targetHeight)
        diagnostic("op=\(generation) paint cursor=\(current.cursor) height=\(height) target=\(fill.targetHeight)")
        if fill.painted(cursor: current.cursor, measuredHeight: height, hasOlder: current.hasOlder) {
            paintWait?.cancel()
            paintWait = nil
            requestNext()
        } else if !fill.isActive {
            prefetchTask?.cancel(); prefetchTask = nil
            paintWait?.cancel()
            paintWait = nil
        }
        publishState()
    }

    private func readableViewport(_ scroll: UIScrollView) -> CGFloat {
        readableHeight?() ?? (scroll.bounds.height - scroll.adjustedContentInset.top - scroll.adjustedContentInset.bottom)
    }

    private func publishState() {
        guard publishedPresentation != presentation else { return }
        publishedPresentation = presentation
        onStateChange()
    }

    private func resumePaint() -> Bool {
        guard let scroll, scroll.window != nil, fill.resumePaint() else { return false }
        awaitPaint()
        publishState()
        if candidate != nil { consumeCandidate() } else { didRender() }
        return true
    }

    private func resumeCandidate() -> Bool {
        guard let candidate, fill.resumePrepared(cursor: candidate.paper.cursor) else { return false }
        suspended = false
        consumeCandidate()
        publishState()
        return true
    }

    private func awaitPaint() {
        paintWait?.cancel()
        let owner = generation
        paintWait = Task { [weak self, paintTimeoutNanoseconds] in
            do { try await Task.sleep(nanoseconds: paintTimeoutNanoseconds) } catch { return }
            guard let self, self.generation == owner, !Task.isCancelled else { return }
            self.prefetchTask?.cancel(); self.prefetchTask = nil
            self.fill.paintTimedOut()
            self.diagnostic("op=\(owner) paint_timeout cursor=\(self.paper().cursor)")
            self.publishState()
        }
    }

    private func requestNext() {
        guard let load else { cancel(); return }
        let owner = generation
        // Yield out of collection layout/Combine callbacks before loading again.
        task = Task { [weak self] in
            await Task.yield()
            guard !Task.isCancelled else { return }
            let result = await load()
            guard let self, self.generation == owner, !Task.isCancelled else { return }
            self.task = nil
            if result.cancelled { self.cancel(); return }
            self.diagnostic("op=\(owner) read cursor=\(result.cursor) progressed=\(result.progressed)")
            self.fill.finished(cursor: result.cursor, progressed: result.progressed)
            if self.fill.presentation == .failed { self.publishPreparedInitialAfterFailure() }
            // An authoritative EOF may add no rows and retain the same cursor.
            // It completes the existing prepared batch, never invents progress.
            if let candidate = self.candidate, !candidate.paper.hasOlder,
               candidate.paper.cursor == result.cursor {
                self.fill.cancel()
                self.publishCandidate()
            }
            if self.candidate == nil, !self.paper().hasOlder { self.fill.cancel() }
            if self.fill.isActive {
                self.prefetchTask?.cancel()
                if let prefetch = self.prefetch {
                    self.prefetchTask = Task { await prefetch() }
                }
                self.awaitPaint()
            } else {
                self.prefetchTask?.cancel(); self.prefetchTask = nil
            }
            self.publishState()
            if self.candidate != nil { self.consumeCandidate() }
            else { self.didRender() }
        }
    }
}
