import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func hostAgentRecognizesItsLaunchArgument() {
    #expect(
        RemoteHostAgentPolicy.isHostProcess(
            arguments: ["Nexting", "--remote-host"]
        )
    )
    #expect(
        !RemoteHostAgentPolicy.isHostProcess(
            arguments: ["Nexting"]
        )
    )
    #expect(
        !RemoteHostAgentPolicy.isHostProcess(
            arguments: ["Nexting", "--remote-agent"]
        )
    )
}

@Test
func helperProcessIncludesHostAndLockAgents() {
    #expect(
        RemoteHostAgentPolicy.isHelperProcess(
            arguments: ["Nexting", "--remote-host"]
        )
    )
    #expect(
        RemoteHostAgentPolicy.isHelperProcess(
            arguments: ["Nexting", "--remote-agent"]
        )
    )
    #expect(
        !RemoteHostAgentPolicy.isHelperProcess(
            arguments: ["Nexting"]
        )
    )
}

@Test
func dashboardUniquenessIgnoresHelperPids() {
    #expect(
        RemoteHostAgentPolicy.shouldIgnoreInGuiUniqueness(otherIsHelper: true)
    )
    #expect(
        !RemoteHostAgentPolicy.shouldIgnoreInGuiUniqueness(otherIsHelper: false)
    )
}

@Test
func onlyHelpersRunHostLoops() {
    #expect(
        RemoteHostAgentPolicy.shouldRunHostLoops(
            isHostProcess: true,
            isLockAgent: false
        )
    )
    #expect(
        RemoteHostAgentPolicy.shouldRunHostLoops(
            isHostProcess: false,
            isLockAgent: true
        )
    )
    #expect(
        !RemoteHostAgentPolicy.shouldRunHostLoops(
            isHostProcess: false,
            isLockAgent: false
        )
    )
}

@Test
func onlyHelpersRecycleAfterExhaustedLocalCaptureRecovery() {
    #expect(
        RemoteHostAgentPolicy.shouldRecycleAfterSession(
            isHostProcess: true,
            isLockAgent: false,
            closeCode: "remote_host_capture_recovery_exhausted",
            observedLocalCaptureFailure: true
        )
    )
    #expect(
        RemoteHostAgentPolicy.shouldRecycleAfterSession(
            isHostProcess: false,
            isLockAgent: true,
            closeCode: "remote_host_capture_recovery_exhausted",
            observedLocalCaptureFailure: true
        )
    )
    #expect(
        !RemoteHostAgentPolicy.shouldRecycleAfterSession(
            isHostProcess: false,
            isLockAgent: false,
            closeCode: "remote_host_capture_recovery_exhausted",
            observedLocalCaptureFailure: true
        )
    )
}

@Test
func aCleanHangupDoesNotRecycleTheHostProcess() {
    for code in [
        "remote_session_closed",
        "controller_closed",
        "webrtc_peer_disconnected_timeout",
        "webrtc_peer_closed",
        "signal_channel_closed",
        "cancelled",
    ] {
        #expect(
            !RemoteHostAgentPolicy.shouldRecycleAfterSession(
                isHostProcess: true,
                isLockAgent: false,
                closeCode: code
            )
        )
        #expect(
            !RemoteHostSessionRecyclePolicy.requiresProcessRestart(
                closeCode: code
            )
        )
    }
}

@Test
func captureAlreadyRunningDoesNotRecycleTheHostProcess() {
    #expect(
        !RemoteHostAgentPolicy.shouldRecycleAfterSession(
            isHostProcess: true,
            isLockAgent: false,
            closeCode: "remote_host_capture_already_running"
        )
    )
    #expect(
        !RemoteHostSessionRecyclePolicy.requiresProcessRestart(
            closeCode: "remote_host_capture_already_running"
        )
    )
}

@Test
func hostStatusFileRoundTripsPresenceAndSession() throws {
    let stamped = Date(timeIntervalSince1970: 1_787_414_400)
    let status = RemoteHostPublishedStatus(
        lastPresenceSuccessAt: stamped,
        phase: .controlled,
        controllerId: "iphone-1",
        controllerName: "Example phone",
        controlReady: true,
        hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    )
    let data = try RemoteHostStatusFilePolicy.encode(status)
    let decoded = try RemoteHostStatusFilePolicy.decode(data)
    #expect(decoded.phase == .controlled)
    #expect(decoded.controllerId == "iphone-1")
    #expect(decoded.controlReady)
    #expect(decoded.lastPresenceSuccessAt == stamped)
    #expect(decoded.hostId == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
}

@Test
func hostStatusFileDecodesLegacyPayloadWithoutHostId() throws {
    let data = Data(
        #"{"controlReady":false,"phase":"idle"}"#.utf8
    )
    let decoded = try RemoteHostStatusFilePolicy.decode(data)
    #expect(decoded.phase == .idle)
    #expect(decoded.hostId == nil)
}

@Test
func networkAndAuthorizationFailuresKeepRemoteHelpersAlive() {
    for code in [
        "webrtc_recovery_timeout", "webrtc_peer_failed",
        "webrtc_peer_disconnected_timeout", "signal_channel_closed",
        "remote_host_control_unavailable", "remote_session_expired",
        "remote_host_revoked", "remote_session_forbidden",
    ] {
        for isHost in [true, false] {
            #expect(!RemoteHostAgentPolicy.shouldRecycleAfterSession(
                isHostProcess: isHost,
                isLockAgent: !isHost,
                closeCode: code
            ), "A transport/auth failure must not restart a helper: \(code)")
        }
    }
}

@Test
func unknownSessionFailuresDoNotAuthorizeProcessRestart() {
    for code in ["", "future_transport_failure", "remote_host_capture_stopped",
                 "accessibility_revoked", "remote_host_display_unavailable"] {
        #expect(!RemoteHostSessionRecyclePolicy.requiresProcessRestart(closeCode: code))
    }
}

@Test
func aCloseReasonAloneCannotAuthorizeCaptureProcessRecovery() {
    // A peer/server can supply a close reason. The string is not proof that
    // our local ScreenCaptureKit recovery actually exhausted its attempts.
    #expect(!RemoteHostSessionRecyclePolicy.requiresProcessRestart(
        closeCode: "remote_host_capture_recovery_exhausted"
    ))
}

@Test
func localCaptureErrorsStillNeedExhaustedRecoveryBeforeRestart() {
    for code in [
        "remote_host_capture_stopped", "remote_host_capture_interrupted",
        "remote_screen_recording_denied", "remote_screen_recording_stopped_by_user",
        "remote_capture_entitlement_missing", "webrtc_recovery_timeout", "",
    ] {
        #expect(!RemoteHostSessionRecyclePolicy.requiresProcessRestart(
            closeCode: code,
            observedLocalCaptureFailure: true
        ))
    }
}

@Test
func hostStatusFilePreservesReconnectingPhase() throws {
    let data = Data(#"{"controlReady":false,"phase":"reconnecting","controllerId":"iphone-1"}"#.utf8)
    let status = try RemoteHostStatusFilePolicy.decode(data)
    #expect(status.phase.rawValue == "reconnecting")
    #expect(!status.controlReady)
    #expect(try RemoteHostStatusFilePolicy.decode(RemoteHostStatusFilePolicy.encode(status)) == status)
}

@Test
func hostStatusFileCarriesRejectedCredentialToTheDashboard() throws {
    let legacy = try RemoteHostStatusFilePolicy.decode(Data(#"{"controlReady":false,"phase":"idle"}"#.utf8))
    #expect(legacy.rejectedCredentialVersion == nil)
    let rejected = RemoteHostPublishedStatus(hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", rejectedCredentialVersion: 3)
    #expect(try RemoteHostStatusFilePolicy.decode(RemoteHostStatusFilePolicy.encode(rejected)) == rejected)
}
