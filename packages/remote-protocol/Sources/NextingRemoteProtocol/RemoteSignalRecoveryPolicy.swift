import Foundation

/// Event-driven signaling recovery only. Healthy sessions do not schedule it.
public enum RemoteSignalRecoveryPolicy {
    /// Host process is exiting (quit, SIGTERM, launchd stop, app replacement)
    /// rather than a person ending the session. Controllers treat it as a
    /// recoverable end and wait for the same host to become ready again.
    public static let hostRestartingReason = "host_restarting"
    /// Controller feature: it rebuilds after `host_restarting`. Older
    /// controllers (allow-listed reasons) would show a final failure instead.
    public static let hostRestartCapability = "session.host-restart.v1"

    /// The reason a host announces. Without the capability, a process exit
    /// uses `webrtc_peer_closed`, which every released controller rebuilds
    /// after; deliberate ends (disconnect, disable, sign-out) are unchanged.
    public static func announcedEndReason(_ code: String, controllerSupportsHostRestart: Bool) -> String {
        code == hostRestartingReason && !controllerSupportsHostRestart ? "webrtc_peer_closed" : code
    }

    public static func delay(forAttempt attempt: Int, jitterUnit: Double) -> Duration {
        // One immediate attempt per outage; repeated failures keep the cost backoff.
        let seconds: [Double] = [0, 1, 2, 4, 8, 15, 30]
        let base = seconds[min(max(0, attempt), seconds.count - 1)]
        let jitter = jitterUnit.isFinite ? min(1, max(0, jitterUnit)) : 0
        return .milliseconds(Int64(min(30, base * (1 + jitter * 0.25)) * 1_000))
    }

    /// A closed signaling room is final for that room, not necessarily for the
    /// user's remote-control intent. Only an owned row with a known transport
    /// end reason permits a replacement; unknown/policy closures stay terminal.
    public static func shouldRebuildClosedSession(state: String, closeReason: String?) -> Bool {
        guard state == "closed" || state == "expired" else { return false }
        return isRecoverableEndReason(closeReason)
    }

    /// Shared by authenticated close messages and owned HTTP session records.
    /// Unknown/new reasons never silently grant another control attempt.
    public static func isRecoverableEndReason(_ reason: String?) -> Bool {
        switch reason {
        case "peer_unreachable_timeout", "webrtc_peer_disconnected_timeout",
             "webrtc_control_channel_closed", "webrtc_peer_closed", "webrtc_peer_failed",
             "network_interrupted", "signal_channel_closed",
             "session_heartbeat_expired", "authorization_expired", hostRestartingReason:
            return true
        default:
            return false
        }
    }

    /// Only explicit authorization/lifecycle outcomes end otherwise healthy media.
    public static func isTerminal(code: String) -> Bool {
        [
            "remote_session_closed", "remote_session_expired", "remote_session_not_found",
            "remote_session_state_conflict", "remote_host_revoked", "remote_host_not_found",
            "remote_session_forbidden", "remote_host_session_forbidden",
            "session_taken_over", "device_revoked",
        ].contains(code)
    }
}

/// After a host-side restart or failure the controller waits, bounded, for the
/// same host to report ready again instead of spending its replacement budget
/// on an absent process. Starts at the first not-ready observation of one
/// outage; a presented frame, a manual reconnect or cancellation discards it.
public struct RemoteHostReturnWait: Sendable, Equatable {
    public static let window: Duration = .seconds(180)

    public let deadline: ContinuousClock.Instant
    public private(set) var polls = 0

    public init(startedAt: ContinuousClock.Instant, window: Duration = Self.window) {
        deadline = startedAt.advanced(by: window)
    }

    /// Controller-local readiness answer that waits: the host (or this
    /// controller's view of it) is absent. Online-but-not-ready, busy,
    /// revoked, missing and authorization answers keep their handling.
    public static let hostOfflineCode = "remote_host_offline"

    /// Signal-recovery backoff without its immediate first step and capped at
    /// 15 s (1/2/4/8/15), clipped to the deadline; nil once the window is spent.
    public mutating func nextDelay(now: ContinuousClock.Instant, jitterUnit: Double) -> Duration? {
        let remaining = now.duration(to: deadline)
        guard remaining > .zero else { return nil }
        polls += 1
        let delay = RemoteSignalRecoveryPolicy.delay(forAttempt: min(polls, 5), jitterUnit: jitterUnit)
        return min(delay, remaining)
    }
}
