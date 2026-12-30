import Testing
@testable import NextingRemoteProtocol

@Test func signalRecoveryBackoffNeverSpinsAndBoundsOutageTraffic() {
    #expect(RemoteSignalRecoveryPolicy.delay(forAttempt: -1, jitterUnit: -1) == .zero)
    #expect(RemoteSignalRecoveryPolicy.delay(forAttempt: 0, jitterUnit: 1) == .zero)
    #expect(RemoteSignalRecoveryPolicy.delay(forAttempt: 5, jitterUnit: 1) == .milliseconds(18_750))
    #expect(RemoteSignalRecoveryPolicy.delay(forAttempt: Int.max, jitterUnit: 1) == .seconds(30))
    #expect(RemoteSignalRecoveryPolicy.delay(forAttempt: 0, jitterUnit: .nan) == .zero)
}

@Test func transientSignalFailureNeverMeansTheMediaSessionWasRevoked() {
    #expect(!RemoteSignalRecoveryPolicy.isTerminal(code: "remote_host_control_unavailable"))
    #expect(!RemoteSignalRecoveryPolicy.isTerminal(code: "remote_host_control_rejected"))
    #expect(RemoteSignalRecoveryPolicy.isTerminal(code: "remote_session_expired"))
    #expect(RemoteSignalRecoveryPolicy.isTerminal(code: "remote_host_revoked"))
}

@Test func startupPingFailureDoesNotTearDownAConnectingMediaSession() {
    #expect(!RemoteSignalStartupProbePolicy.shouldRecoverAfterImmediateFailure(
        verifyImmediately: true,
        mediaTransportReady: false
    ))
    #expect(RemoteSignalStartupProbePolicy.shouldRecoverAfterImmediateFailure(
        verifyImmediately: true,
        mediaTransportReady: true
    ))
    #expect(RemoteSignalStartupProbePolicy.shouldRecoverAfterImmediateFailure(
        verifyImmediately: false,
        mediaTransportReady: false
    ))
}

@Test func closedSignalingRoomOnlyRebuildsForKnownTransportEndReasons() {
    for reason in ["peer_unreachable_timeout", "webrtc_peer_disconnected_timeout", "webrtc_control_channel_closed"] {
        #expect(RemoteSignalRecoveryPolicy.shouldRebuildClosedSession(state: "closed", closeReason: reason))
        for state in ["streaming", "reconnecting", "rejected"] {
            #expect(!RemoteSignalRecoveryPolicy.shouldRebuildClosedSession(state: state, closeReason: reason))
        }
    }
    for reason in [nil, "controller_closed", "revoked", "remote_access_paused", "remote_access_disabled",
                   "remote_access_signed_out", "remote_screen_recording_denied", "accessibility_revoked", "unknown"] as [String?] {
        #expect(!RemoteSignalRecoveryPolicy.shouldRebuildClosedSession(state: "closed", closeReason: reason))
    }
}

@Test func expiredOwnedLeaseCanRecoverButUnknownClosureCannot() {
    #expect(RemoteSignalRecoveryPolicy.shouldRebuildClosedSession(state: "expired", closeReason: "session_heartbeat_expired"))
    #expect(RemoteSignalRecoveryPolicy.shouldRebuildClosedSession(state: "expired", closeReason: "authorization_expired"))
    #expect(!RemoteSessionLifecyclePolicy().shouldReconnect(afterCloseReason: "unknown_new_reason"))
    #expect(!RemoteSessionLifecyclePolicy().shouldAutoResumeAfterForeground(failureReason: "remote_session_limit"))
}

@Test func hostProcessExitIsRecoverableButADeliberateHostEndIsNot() {
    #expect(RemoteSignalRecoveryPolicy.hostRestartingReason == "host_restarting")
    #expect(RemoteSignalRecoveryPolicy.shouldRebuildClosedSession(state: "closed", closeReason: "host_restarting"))
    #expect(RemoteSessionLifecyclePolicy().shouldReconnect(afterCloseReason: "host_restarting"))
    for deliberate in ["host_disconnected", "remote_access_disabled", "remote_access_signed_out", "host_terminated"] {
        #expect(!RemoteSessionLifecyclePolicy().shouldReconnect(afterCloseReason: deliberate))
    }
    #expect(!RemoteSignalRecoveryPolicy.isTerminal(code: "host_restarting"))
}

@Test func releasedControllersReceiveARestartReasonTheyAlreadyRebuildAfter() {
    let restart = RemoteSignalRecoveryPolicy.hostRestartingReason
    #expect(RemoteSignalRecoveryPolicy.announcedEndReason(restart, controllerSupportsHostRestart: true) == restart)
    let legacy = RemoteSignalRecoveryPolicy.announcedEndReason(restart, controllerSupportsHostRestart: false)
    #expect(legacy == "webrtc_peer_closed")
    #expect(RemoteSignalRecoveryPolicy.isRecoverableEndReason(legacy))
    for deliberate in ["host_disconnected", "remote_access_disabled", "remote_access_signed_out"] {
        #expect(RemoteSignalRecoveryPolicy.announcedEndReason(deliberate, controllerSupportsHostRestart: false) == deliberate)
    }
}

@Test func hostReturnWaitBacksOffAndNeverOutlivesItsWindow() {
    let start = ContinuousClock.now
    var wait = RemoteHostReturnWait(startedAt: start)
    #expect(wait.deadline == start.advanced(by: .seconds(180)))
    #expect(wait.nextDelay(now: start, jitterUnit: 0) == .seconds(1))
    #expect(wait.nextDelay(now: start, jitterUnit: 0) == .seconds(2))
    #expect(wait.nextDelay(now: start, jitterUnit: 0) == .seconds(4))
    #expect(wait.nextDelay(now: start, jitterUnit: 1) == .seconds(10))
    #expect(wait.nextDelay(now: start, jitterUnit: .nan) == .seconds(15))
    #expect(wait.nextDelay(now: start, jitterUnit: 0) == .seconds(15))
    // Clipped to the deadline, then exhausted.
    #expect(wait.nextDelay(now: start.advanced(by: .seconds(175)), jitterUnit: 0) == .seconds(5))
    #expect(wait.nextDelay(now: start.advanced(by: .seconds(180)), jitterUnit: 0) == nil)
    #expect(wait.nextDelay(now: start.advanced(by: .seconds(400)), jitterUnit: 0) == nil)
}
