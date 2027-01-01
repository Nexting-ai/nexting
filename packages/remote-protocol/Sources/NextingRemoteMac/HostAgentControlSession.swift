#if os(macOS)
    import Foundation
    import NextingRemoteProtocol

    public enum AgentControlRefusal: String, Error, Sendable {
        case pausedByPerson = "paused_by_person"
        case needsHuman = "needs_human"
        case epochStale = "input_epoch_stale"
        case frameStale = "frame_stale"
        case notActive = "session_not_active"
        case personActive = "person_active"
        case notPaused = "not_paused"
    }

    /// One Agent screen-control session. Pure state: no AppKit,
    /// no timers. Every state only changes on a real observation or an
    /// explicit request; the idle / max-duration lease is the only clock rule.
    public actor HostAgentControlSession {
        public enum ResumeOrigin: Sendable { case indicator, source }

        public static let idleTimeoutMs: Int64 = 120_000
        public static let sourceResumeQuietMs: Int64 = 3_000
        public static let indicatorGraceMs: Int64 = 1_000
        public static let minimumSeconds = 60
        public static let maximumSeconds = 3_600

        private var current: AgentControlState
        private var lastLocalInputAt: Int64?
        private var graceUntil: Int64 = .min

        public init(
            sessionId: String,
            source: AgentControlParty,
            initiator: AgentControlInitiator,
            maxSeconds: Int,
            clock: @escaping @Sendable () -> Int64
        ) {
            let startedAt = clock()
            let seconds = min(max(maxSeconds, Self.minimumSeconds), Self.maximumSeconds)
            current = AgentControlState(
                sessionId: sessionId, phase: .starting, reason: nil, epoch: 0,
                startedAt: startedAt, lastRequestAt: startedAt, endsAt: startedAt + Int64(seconds) * 1_000,
                source: source, initiator: initiator, frames: 0, actions: 0)
        }

        public var state: AgentControlState { current }

        private var isTerminal: Bool { current.phase == .ending || current.phase == .ended }

        public func activate() {
            guard current.phase == .starting else { return }
            current.phase = .active
            current.reason = nil
            current.epoch = 1
        }

        /// Real local mouse / keyboard input (not carrying the Agent mark).
        public func observeLocalInput(at time: Int64) {
            guard !isTerminal else { return }
            switch current.phase {
            case .active:
                // The person's own click on the indicator's Continue button.
                guard time >= graceUntil else { return }
                lastLocalInputAt = time
                current.phase = .paused
                current.reason = .person
                current.epoch += 1
            case .paused, .needs_human:
                lastLocalInputAt = time
            default:
                break
            }
        }

        /// A real lock screen, secure input or system authorization signal.
        public func observeNeedsHuman(_ reason: AgentControlReason) {
            guard reason.needsHuman, current.phase == .active || current.phase == .paused
                || current.phase == .needs_human
            else { return }
            if current.phase == .needs_human {
                current.reason = reason
                return
            }
            current.phase = .needs_human
            current.reason = reason
            current.epoch += 1
        }

        public func resume(
            by origin: ResumeOrigin,
            at time: Int64,
            signalsClear: Bool
        ) -> Result<AgentControlState, AgentControlRefusal> {
            guard current.phase == .paused || current.phase == .needs_human else { return .failure(.notPaused) }
            guard signalsClear else { return .failure(.needsHuman) }
            if origin == .source, let last = lastLocalInputAt, time - last < Self.sourceResumeQuietMs {
                return .failure(.personActive)
            }
            current.phase = .active
            current.reason = nil
            current.epoch += 1
            if origin == .indicator { graceUntil = time + Self.indicatorGraceMs }
            return .success(current)
        }

        public func admitAct(epoch: UInt64, frameEpoch: UInt64, at time: Int64) -> Result<Void, AgentControlRefusal> {
            switch current.phase {
            case .active: break
            case .paused: return .failure(.pausedByPerson)
            case .needs_human: return .failure(.needsHuman)
            default: return .failure(.notActive)
            }
            guard epoch == current.epoch else { return .failure(.epochStale) }
            guard frameEpoch == current.epoch else { return .failure(.frameStale) }
            return .success(())
        }

        public func noteRequest(at time: Int64) {
            guard !isTerminal else { return }
            current.lastRequestAt = max(current.lastRequestAt, time)
        }

        public func noteFrame() {
            guard !isTerminal else { return }
            current.frames += 1
        }

        public func noteActions(_ count: Int) {
            guard !isTerminal, count > 0 else { return }
            current.actions += count
        }

        /// The explicit lease rules (not a liveness guess).
        public func idleOrExpired(at time: Int64) -> AgentControlReason? {
            guard !isTerminal else { return nil }
            if time >= current.endsAt { return .maxDuration }
            if time - current.lastRequestAt >= Self.idleTimeoutMs { return .idleTimeout }
            return nil
        }

        /// First end reason wins; later ones are ignored.
        @discardableResult
        public func beginEnding(_ reason: AgentControlReason) -> Bool {
            guard !isTerminal else { return false }
            current.phase = .ending
            current.reason = reason
            return true
        }

        public func finish() {
            guard current.phase == .ending else { return }
            current.phase = .ended
        }
    }
#endif
