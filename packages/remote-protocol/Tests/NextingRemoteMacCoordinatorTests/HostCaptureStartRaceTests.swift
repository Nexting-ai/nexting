#if os(macOS)
import Foundation
import Testing
@testable import NextingRemoteMac

private struct StartFailure: Error, Equatable {}

@Test func firstSampleReleasesStartBeforeStartCaptureReturns() async throws {
    let race = HostCaptureStartRace()
    let waiter = Task { try await race.wait() }
    try await Task.sleep(for: .milliseconds(20))
    #expect(race.recordFirstSample())
    #expect(try await waiter.value == .firstSample)
    // The late successful return confirms the stream.
    #expect(race.recordStartCompletion(nil).isConfirmedLate)
}

@Test func startReturnBeforeAnySampleSettlesAsReturned() async throws {
    let race = HostCaptureStartRace()
    #expect(race.recordStartCompletion(nil).isSettled)
    #expect(try await race.wait() == .startReturned)
    #expect(!race.recordFirstSample())
}

@Test func startFailureBeforeAnySampleFailsTheWait() async {
    let race = HostCaptureStartRace()
    let waiter = Task { try await race.wait() }
    #expect(race.recordStartCompletion(StartFailure()).isSettled)
    await #expect(throws: StartFailure.self) { try await waiter.value }
    // A frame after the failure cannot resurrect the start.
    #expect(!race.recordFirstSample())
}

@Test func startFailureAfterFirstSampleIsHandedBackAsRuntimeStop() async throws {
    let race = HostCaptureStartRace()
    #expect(race.recordFirstSample())
    #expect(try await race.wait() == .firstSample)
    guard case .failedLate(let late) = race.recordStartCompletion(StartFailure()) else {
        Issue.record("late failure must be handed back")
        return
    }
    #expect(late is StartFailure)
    // The completion handler fires once; a duplicate is ignored.
    #expect(race.recordStartCompletion(StartFailure()).isIgnored)
}

@Test func repeatedSamplesResumeTheWaiterOnce() async throws {
    let race = HostCaptureStartRace()
    let waiter = Task { try await race.wait() }
    try await Task.sleep(for: .milliseconds(20))
    let released = await withTaskGroup(of: Bool.self) { group in
        for _ in 0..<32 { group.addTask { race.recordFirstSample() } }
        var count = 0
        for await value in group where value { count += 1 }
        return count
    }
    #expect(released == 1)
    #expect(try await waiter.value == .firstSample)
}

@Test func restartReleasedBySampleKeepsCountingUntilRecoveryIsExhausted() {
    // -3821 restart loop: each restart streams frames (released by sample),
    // then startCapture fails late. Without a confirmed start the attempts
    // must keep counting and finally stop instead of looping forever.
    var ledger = HostCaptureRecoveryLedger()
    var decisions: [HostCaptureRecoveryDecision] = []
    for _ in 0..<4 {
        let attempt = ledger.recordFailure()
        decisions.append(HostCaptureRecoveryPolicy.decision(errorCode: -3821, failedAttempt: attempt))
        ledger.recordRecovered(streamID: UUID(), outcome: .firstSample)
    }
    #expect(decisions.prefix(3).allSatisfy { if case .retry = $0 { true } else { false } })
    #expect(decisions.last == .stop(code: "remote_host_capture_recovery_exhausted"))
}

@Test func confirmedStartResetsRecoveryOnlyForThatStream() {
    var ledger = HostCaptureRecoveryLedger()
    _ = ledger.recordFailure()
    let stream = UUID()
    ledger.recordRecovered(streamID: stream, outcome: .firstSample)
    #expect(ledger.failedAttempts == 1)
    ledger.recordStartConfirmed(streamID: UUID())
    #expect(ledger.failedAttempts == 1)
    ledger.recordStartConfirmed(streamID: stream)
    #expect(ledger.failedAttempts == 0)
    _ = ledger.recordFailure()
    ledger.recordRecovered(streamID: UUID(), outcome: .startReturned)
    #expect(ledger.failedAttempts == 0)
}

@Test func lateStartFailureFallsBackUnlessRetryableOrPermission() {
    #expect(HostLateStartFailurePolicy.action(isScreenCaptureDomain: true, code: -3802) == .directFallback)
    #expect(HostLateStartFailurePolicy.action(isScreenCaptureDomain: false, code: -3801) == .directFallback)
    for code in [-3805, -3811, -3821, -3801, -3803, -3817] {
        #expect(HostLateStartFailurePolicy.action(isScreenCaptureDomain: true, code: code) == .runtimeStop)
    }
}

private extension HostCaptureStartRace.StartCompletion {
    var isSettled: Bool { if case .settled = self { true } else { false } }
    var isConfirmedLate: Bool { if case .confirmedLate = self { true } else { false } }
    var isIgnored: Bool { if case .ignored = self { true } else { false } }
}
#endif
