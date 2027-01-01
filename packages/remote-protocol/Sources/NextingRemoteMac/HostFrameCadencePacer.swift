#if os(macOS)
    import Dispatch
    import Foundation
    import NextingRemoteProtocol

    /// Delivery slots for a fixed encoder cadence. ScreenCaptureKit emits only
    /// changed pictures at an irregular rate; the native video adapter then
    /// decimates that stream on its own 1/fps grid and drops slots (Balanced
    /// measured 43–48 submitted → 23–26 encoded per second). One delivery per
    /// slot, never closer than one interval, keeps every frame past the adapter.
    struct HostFrameCadenceSchedule: Sendable {
        enum OfferDecision: Equatable, Sendable {
            case deliverNow
            case holdUntil(deadlineNs: UInt64)
        }

        let intervalNs: UInt64
        /// Scheduled time of the last delivered slot. Timer lateness does not
        /// accumulate: the next slot is anchored to this grid, not fire time.
        private(set) var anchorNs: UInt64?

        init(framesPerSecond: Int) {
            intervalNs = 1_000_000_000 / UInt64(max(1, min(120, framesPerSecond)))
        }

        var nextDeadlineNs: UInt64? { anchorNs.map { $0 &+ intervalNs } }

        /// A fresh picture after an idle gap goes out immediately; one that
        /// arrives inside the current slot waits for the next slot boundary.
        mutating func offer(nowNs: UInt64) -> OfferDecision {
            guard let deadline = nextDeadlineNs, nowNs < deadline else {
                anchorNs = nowNs
                return .deliverNow
            }
            return .holdUntil(deadlineNs: deadline)
        }

        /// Slot boundary reached: the caller delivers the held fresh picture
        /// or a replay. Returns false for a stale/early timer callback.
        mutating func slotDue(nowNs: UInt64) -> Bool {
            guard let deadline = nextDeadlineNs else { return false }
            guard nowNs >= deadline else { return false }
            // After a stall longer than one more slot, restart the grid at
            // now instead of bursting catch-up frames into the adapter.
            anchorNs = nowNs - deadline >= intervalNs ? nowNs : deadline
            return true
        }

        mutating func reset() { anchorNs = nil }
    }

    enum HostFrameCadencePolicy {
        /// The selected profile cadence is the product promise for the whole
        /// session, static desktop included; replays of an unchanged picture
        /// cost only skip-coded P-frames.
        static func framesPerSecond(profile: RemoteQualityProfile) -> Int {
            profile.targetFramesPerSecond
        }
        /// Below the adapter's half-interval tolerance at 60 fps (8.3 ms).
        static let timerLeeway: DispatchTimeInterval = .microseconds(500)
    }

    /// Feeds the encoder exactly one frame per cadence slot while streaming.
    /// Fresh frames arrive on the ScreenCaptureKit queue; replays come from a
    /// strict timer. Decision and delivery share one lock so the downstream
    /// handler sees strictly ordered, monotonically stamped frames.
    final class HostFrameCadencePacer: @unchecked Sendable {
        typealias ReplaySource = @Sendable () -> HostCapturedFrame?

        private let lock = NSLock()
        private let queue = DispatchQueue(
            label: "com.nexting.remote.frame-cadence",
            qos: .userInteractive
        )
        private let now: @Sendable () -> UInt64
        private var schedule: HostFrameCadenceSchedule?
        private var timer: DispatchSourceTimer?
        private var pending: (frame: HostCapturedFrame, handler: HostCapturedFrameHandler)?
        private var handler: HostCapturedFrameHandler?
        private var replay: ReplaySource?
        private var suspended = false
        private var lastStampNs: Int64 = 0

        init(now: @escaping @Sendable () -> UInt64 = { DispatchTime.now().uptimeNanoseconds }) {
            self.now = now
        }

        var isPacing: Bool { lock.withLock { schedule != nil && !suspended } }

        /// Starts slot delivery and immediately replays the warm picture so
        /// the encoder can emit a keyframe once DTLS is writable.
        func activate(
            framesPerSecond: Int,
            handler: @escaping HostCapturedFrameHandler,
            replay: @escaping ReplaySource
        ) {
            lock.withLock {
                stopTimerLocked()
                schedule = HostFrameCadenceSchedule(framesPerSecond: framesPerSecond)
                self.handler = handler
                self.replay = replay
                pending = nil
                suspended = false
                let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
                timer.setEventHandler { [weak self] in self?.slotTimerFired() }
                self.timer = timer
                timer.resume()
                deliverReplayLocked(nowNs: now())
            }
        }

        func deactivate() {
            lock.withLock {
                stopTimerLocked()
                schedule = nil
                handler = nil
                replay = nil
                pending = nil
                suspended = false
            }
        }

        /// Adjusts cadence rate in-place when live preset or L2 adaptation
        /// changes the target FPS without dropping the stream or forcing a
        /// spurious extra replay frame.
        func updateFramesPerSecond(_ framesPerSecond: Int) {
            let clamped = max(1, min(60, framesPerSecond))
            lock.withLock {
                guard schedule != nil else { return }
                schedule = HostFrameCadenceSchedule(framesPerSecond: clamped)
                if !suspended {
                    _ = schedule?.offer(nowNs: now())
                    armLocked()
                }
            }
        }

        /// A display switch must not replay the previous display's picture
        /// while the new stream starts; fresh frames pass straight through.
        func setSuspended(_ value: Bool) {
            lock.withLock {
                guard suspended != value else { return }
                suspended = value
                pending = nil
                schedule?.reset()
                if value {
                    timer?.schedule(deadline: .distantFuture, repeating: .never)
                } else if schedule != nil {
                    deliverReplayLocked(nowNs: now())
                }
            }
        }

        /// Called with every fresh capture. Before streaming and during a
        /// display switch the frame passes straight through, still under the
        /// lock and monotonically stamped, so edges never reorder frames.
        func offer(_ frame: HostCapturedFrame, handler: @escaping HostCapturedFrameHandler) {
            lock.withLock {
                guard var schedule, !suspended else {
                    deliverLocked(frame, handler: handler, stampNs: frame.timestampNs)
                    return
                }
                self.handler = handler
                let nowNs = now()
                let decision = schedule.offer(nowNs: nowNs)
                self.schedule = schedule
                switch decision {
                case .deliverNow:
                    pending = nil
                    deliverLocked(frame, handler: handler, stampNs: Int64(clamping: nowNs))
                case .holdUntil:
                    // Newest picture wins; an older pending one is superseded.
                    pending = (frame, handler)
                }
            }
        }

        /// A new capture epoch (rebuild, restart, fallback, switch) must not
        /// deliver a picture held from the retired stream.
        func discardPending() {
            lock.withLock { pending = nil }
        }

        private func slotTimerFired() {
            lock.withLock {
                guard !suspended, schedule != nil else { return }
                let nowNs = now()
                guard schedule!.slotDue(nowNs: nowNs) else {
                    armLocked()
                    return
                }
                let stamp = Int64(clamping: nowNs)
                if let pending {
                    self.pending = nil
                    deliverLocked(pending.frame, handler: pending.handler, stampNs: stamp)
                } else if let frame = replay?(), let handler {
                    deliverLocked(frame, handler: handler, stampNs: stamp)
                } else {
                    armLocked()
                }
            }
        }

        private func deliverReplayLocked(nowNs: UInt64) {
            guard let frame = replay?(), let handler else {
                armLocked()
                return
            }
            schedule?.reset()
            _ = schedule?.offer(nowNs: nowNs)
            deliverLocked(frame, handler: handler, stampNs: Int64(clamping: nowNs))
        }

        private func deliverLocked(
            _ frame: HostCapturedFrame, handler: HostCapturedFrameHandler, stampNs: Int64
        ) {
            // Paced frames are stamped at delivery: spacing seen by the native
            // adapter equals the slot spacing, independent of capture age.
            // SCK PTS shares the host-time base with DispatchTime uptime.
            let stamp = max(stampNs, lastStampNs &+ 1)
            lastStampNs = stamp
            handler(HostCapturedFrame(
                pixelBuffer: frame.pixelBuffer, timestampNs: stamp, display: frame.display,
                hasNewContent: frame.hasNewContent, isReplay: frame.isReplay))
            armLocked()
        }

        private func armLocked() {
            guard let timer, !suspended, let deadline = schedule?.nextDeadlineNs else { return }
            timer.schedule(
                deadline: DispatchTime(uptimeNanoseconds: deadline),
                repeating: .never,
                leeway: HostFrameCadencePolicy.timerLeeway
            )
        }

        private func stopTimerLocked() {
            timer?.setEventHandler {}
            timer?.cancel()
            timer = nil
        }
    }
#endif
