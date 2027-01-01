import Foundation
import Testing

@testable import NextingRemoteMac

@Test
func captureRecoveryStopsImmediatelyOnTerminalScreenCaptureErrors() {
    #expect(
        HostCaptureRecoveryPolicy.decision(
            errorCode: -3801,
            failedAttempt: 1
        ) == .stop(code: "remote_screen_recording_denied")
    )
    #expect(
        HostCaptureRecoveryPolicy.decision(
            errorCode: -3803,
            failedAttempt: 1
        ) == .stop(code: "remote_capture_entitlement_missing")
    )
    #expect(
        HostCaptureRecoveryPolicy.decision(
            errorCode: -3817,
            failedAttempt: 1
        ) == .stop(code: "remote_screen_recording_stopped_by_user")
    )
}

@Test
func captureRecoveryRetriesTransientErrorsWithBackoffThenGivesUp() {
    for code in [-3805, -3811, -3821] {
        #expect(
            HostCaptureRecoveryPolicy.decision(
                errorCode: code,
                failedAttempt: 1
            ) == .retry(afterMilliseconds: 250)
        )
        #expect(
            HostCaptureRecoveryPolicy.decision(
                errorCode: code,
                failedAttempt: 2
            ) == .retry(afterMilliseconds: 1_000)
        )
        #expect(
            HostCaptureRecoveryPolicy.decision(
                errorCode: code,
                failedAttempt: 3
            ) == .retry(afterMilliseconds: 3_000)
        )
        #expect(
            HostCaptureRecoveryPolicy.decision(
                errorCode: code,
                failedAttempt: 4
            ) == .stop(code: "remote_host_capture_recovery_exhausted")
        )
    }
}

@Test
func captureRecoveryStopsOnUnknownErrorCodes() {
    // 0 is also what the SCStreamErrorDomain guard maps foreign errors to.
    for code in [0, 42, -9999] {
        #expect(
            HostCaptureRecoveryPolicy.decision(
                errorCode: code,
                failedAttempt: 1
            ) == .stop(code: "remote_host_capture_stopped")
        )
    }
}
