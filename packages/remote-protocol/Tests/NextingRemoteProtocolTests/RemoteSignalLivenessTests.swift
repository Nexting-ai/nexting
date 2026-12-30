import Foundation
import Testing
@testable import NextingRemoteProtocol

private enum RemoteSignalLivenessTestError: Error, Equatable {
    case ping
    case sleep
}

private actor KeepaliveRecorder {
    private(set) var sleepDurations: [Duration] = []
    private(set) var pingCount = 0

    func recordSleep(_ duration: Duration) {
        sleepDurations.append(duration)
    }

    func recordPing() -> Int {
        pingCount += 1
        return pingCount
    }
}

private actor CancellationSleepGate {
    private var started = false
    private var startedWaiters: [CheckedContinuation<Void, Never>] = []
    private var sleepContinuation: CheckedContinuation<Void, Never>?
    private(set) var duration: Duration?

    func sleep(for duration: Duration) async {
        self.duration = duration
        started = true
        startedWaiters.forEach { $0.resume() }
        startedWaiters.removeAll()

        await withCheckedContinuation { continuation in
            sleepContinuation = continuation
        }
    }

    func waitUntilStarted() async {
        guard !started else { return }
        await withCheckedContinuation { continuation in
            startedWaiters.append(continuation)
        }
    }

    func release() {
        sleepContinuation?.resume()
        sleepContinuation = nil
    }
}

@Test
func signalLossRequiresControlReadyForInputSessions() {
    #expect(
        RemoteSignalLossPolicy.action(
            controlTransportReady: false,
            inputRequested: true,
            controlReadyReceived: false
        ) == .rebuildSession
    )
    #expect(
        RemoteSignalLossPolicy.action(
            controlTransportReady: true,
            inputRequested: true,
            controlReadyReceived: false
        ) == .rebuildSession
    )
    #expect(
        RemoteSignalLossPolicy.action(
            controlTransportReady: true,
            inputRequested: true,
            controlReadyReceived: true
        ) == .preserveEstablishedPeer
    )
    #expect(
        RemoteSignalLossPolicy.action(
            controlTransportReady: true,
            inputRequested: false,
            controlReadyReceived: false
        ) == .preserveEstablishedPeer
    )
}

@Test
func reconnectScheduleUsesSixCappedBackoffAttempts() {
    #expect(RemoteReconnectSchedule.maximumAttempts == 6)
    #expect(
        (0..<RemoteReconnectSchedule.maximumAttempts).map {
            RemoteReconnectSchedule.delaySeconds(forAttempt: $0)
        } == [0, 0, 1, 2, 3, 5]
    )
    #expect(RemoteReconnectSchedule.delaySeconds(forAttempt: 6) == 5)
    #expect(RemoteReconnectSchedule.delaySeconds(forAttempt: 100) == 5)
    #expect(RemoteHostAcceptTimeout.seconds == 30)
}

@Test
func reconnectBudgetSurvivesSeparateSignalingThenFailureCycles() {
    var budget = RemoteReconnectBudget(maximumAttempts: RemoteReconnectSchedule.maximumAttempts)
    var attempted: [Int] = []
    // Each successful HTTP/WS bootstrap returns its reconnect task before
    // ICE fails later. Starting that next task must retain the old budget.
    for _ in 0..<20 {
        if let attempt = budget.takeNextAttempt() {
            attempted.append(attempt)
        }
    }
    #expect(attempted == [0, 1, 2, 3, 4, 5])
    #expect(budget.attempts == 6)
    #expect(budget.takeNextAttempt() == nil)
}

@Test
func presentedMediaOrExplicitRetryReplenishesOutageBudget() {
    var budget = RemoteReconnectBudget(maximumAttempts: RemoteReconnectSchedule.maximumAttempts)
    for _ in 0..<RemoteReconnectSchedule.maximumAttempts {
        #expect(budget.takeNextAttempt() != nil)
    }
    #expect(budget.takeNextAttempt() == nil)
    budget.reset()
    #expect(budget.takeNextAttempt() == 0)
    #expect(budget.takeNextAttempt() == 1)
}

@Test
func reconnectCopyNamesTheAttemptAndWhatTheUserCanDo() {
    #expect(
        RemoteReconnectCopy.progress(attempt: 3, maximum: 6, chinese: true)
            == "尚未建立直连，正在继续尝试…"
    )
    #expect(
        RemoteReconnectCopy.progress(attempt: 3, maximum: 6, chinese: false)
            == "Direct connection not established yet. Still trying…"
    )
    #expect(
        RemoteReconnectCopy.exhausted(chinese: true)
            == "连不上这台电脑。请在电脑上打开 Nexting 后点重试。同一 Wi-Fi 会更快。"
    )
    #expect(
        RemoteReconnectCopy.exhausted(chinese: false)
            == "Could not reach this computer. Open Nexting on the computer, then retry. Same Wi-Fi is faster."
    )
}

@Test
func cancellingSuspendedWaitPreventsTheDeferredAction() async {
    let sleepGate = CancellationSleepGate()
    let recorder = KeepaliveRecorder()
    let operation = Task {
        try await RemoteWaitThenRunOperation.run(
            delay: .seconds(2),
            sleep: { duration in
                await sleepGate.sleep(for: duration)
            },
            action: {
                _ = await recorder.recordPing()
            }
        )
    }

    await sleepGate.waitUntilStarted()
    operation.cancel()
    await sleepGate.release()

    await #expect(throws: CancellationError.self) {
        try await operation.value
    }
    #expect(await sleepGate.duration == .seconds(2))
    #expect(await recorder.pingCount == 0)
}

@Test
func successfulWaitRunsTheDeferredActionOnce() async throws {
    let recorder = KeepaliveRecorder()

    try await RemoteWaitThenRunOperation.run(
        delay: .seconds(4),
        sleep: { duration in
            await recorder.recordSleep(duration)
        },
        action: {
            _ = await recorder.recordPing()
        }
    )

    #expect(await recorder.sleepDurations == [.seconds(4)])
    #expect(await recorder.pingCount == 1)
}

@Test
func keepaliveSleepsBeforeEveryPingAndPropagatesPingErrors() async {
    let recorder = KeepaliveRecorder()
    let keepalive = RemoteSignalKeepalive { duration in
        await recorder.recordSleep(duration)
    }

    await #expect(throws: RemoteSignalLivenessTestError.ping) {
        try await keepalive.run {
            let count = await recorder.recordPing()
            if count == 2 {
                throw RemoteSignalLivenessTestError.ping
            }
        }
    }

    #expect(await recorder.sleepDurations == [.seconds(15), .seconds(15)])
    #expect(await recorder.pingCount == 2)
}

@Test
func keepalivePropagatesSleepErrorsWithoutPinging() async {
    let recorder = KeepaliveRecorder()
    let keepalive = RemoteSignalKeepalive { duration in
        await recorder.recordSleep(duration)
        throw RemoteSignalLivenessTestError.sleep
    }

    await #expect(throws: RemoteSignalLivenessTestError.sleep) {
        try await keepalive.run {
            _ = await recorder.recordPing()
        }
    }

    #expect(await recorder.sleepDurations == [.seconds(15)])
    #expect(await recorder.pingCount == 0)
}


@Test
func cancellingAfterSleepReturnsPreventsTheNextPing() async {
    let sleepGate = CancellationSleepGate()
    let recorder = KeepaliveRecorder()
    let keepalive = RemoteSignalKeepalive { duration in
        await sleepGate.sleep(for: duration)
    }
    let task = Task {
        try await keepalive.run {
            _ = await recorder.recordPing()
        }
    }

    await sleepGate.waitUntilStarted()
    task.cancel()
    await sleepGate.release()

    await #expect(throws: CancellationError.self) {
        try await task.value
    }
    #expect(await sleepGate.duration == .seconds(15))
    #expect(await recorder.pingCount == 0)
}

private final class PingCompletionStore: @unchecked Sendable {
    private let lock = NSLock()
    private var completion: RemoteSignalPingOperation.Completion?

    var isInstalled: Bool {
        lock.withLock { completion != nil }
    }

    func install(_ completion: @escaping RemoteSignalPingOperation.Completion) {
        lock.withLock {
            self.completion = completion
        }
    }

    func invoke(_ error: Error?) {
        let completion = lock.withLock { self.completion }
        completion?(error)
    }
}

@Test
func pingOperationCompletesFromSuccessfulCallback() async throws {
    let operation = RemoteSignalPingOperation(timeout: .seconds(5))

    try await operation.run { completion in
        completion(nil)
    }
}

@Test
func pingOperationPropagatesCallbackError() async {
    let operation = RemoteSignalPingOperation(timeout: .seconds(5))

    await #expect(throws: RemoteSignalLivenessTestError.ping) {
        try await operation.run { completion in
            completion(RemoteSignalLivenessTestError.ping)
        }
    }
}

@Test
func pingOperationUsesFirstCallbackWhenCompletionRepeats() async throws {
    let operation = RemoteSignalPingOperation(timeout: .seconds(5))

    try await operation.run { completion in
        completion(nil)
        completion(RemoteSignalLivenessTestError.ping)
    }
}

@Test
func pingOperationTimesOutAndIgnoresLateCallback() async {
    let store = PingCompletionStore()
    let operation = RemoteSignalPingOperation(timeout: .milliseconds(20))

    await #expect(throws: RemoteSignalPingError.timedOut) {
        try await operation.run { completion in
            store.install(completion)
        }
    }

    store.invoke(nil)
    store.invoke(RemoteSignalLivenessTestError.ping)
}

@Test
func pingOperationCancellationReturnsWithoutWaitingForCallback() async {
    let store = PingCompletionStore()
    let operation = RemoteSignalPingOperation(timeout: .seconds(5))
    let task = Task {
        try await operation.run { completion in
            store.install(completion)
        }
    }

    while !store.isInstalled {
        await Task.yield()
    }
    task.cancel()

    await #expect(throws: CancellationError.self) {
        try await task.value
    }
    store.invoke(nil)
    store.invoke(RemoteSignalLivenessTestError.ping)
}

@Test func directWaitHasNoAttemptLimitAndBackoffIsCapped() {
    var budget = RemoteReconnectBudget()
    for attempt in 0..<30 { #expect(budget.takeNextAttempt() == attempt) }
    #expect(RemoteDirectRetryPolicy.delay(attempt: 0) == .seconds(0))
    #expect(RemoteDirectRetryPolicy.delay(attempt: 1) == .seconds(1))
    #expect(RemoteDirectRetryPolicy.delay(attempt: 10000) == .seconds(15))
}

@Test func delayedFailureCannotRestartANewerDirectHandshake() throws {
    let first = RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=ice-ufrag:first\r\n")
    let next = RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=ice-ufrag:next\r\n")
    let reason = RemoteDirectRetryPolicy.failureReason(offer: first)
    #expect(RemoteDirectRetryPolicy.confirmsFailure(reason, offer: first, allowLegacy: false))
    #expect(!RemoteDirectRetryPolicy.confirmsFailure(reason, offer: next, allowLegacy: true))
    #expect(!RemoteDirectRetryPolicy.confirmsFailure("ice_failed", offer: next, allowLegacy: false))
    #expect(RemoteDirectRetryPolicy.confirmsFailure("ice_failed", offer: next, allowLegacy: true))
    let message = RemoteSignalMessage.restartRequest(reason: reason)
    #expect(try RemoteSignalCodec.decode(RemoteSignalCodec.encode(message)) == message)
}

@Test
func relayCandidateAvailabilityPolicyDistinguishesZeroCandidatesSlowTurnAndDirectLan() {
    let earlyCellular701 = RemoteIceGatheringSummary(
        relayOnly: true,
        configuredRelayServers: true,
        gatheringComplete: false,
        localAdmittedCount: 0,
        localRelayCount: 0,
        candidateErrorCount: 3,
        elapsedSeconds: 2
    )
    #expect(
        RemoteRelayCandidateAvailabilityPolicy.decision(
            summary: earlyCellular701,
            controlTransportReady: false,
            hasActiveOutage: false
        ) == .none
    )

    let settledCellular701 = RemoteIceGatheringSummary(
        relayOnly: true,
        configuredRelayServers: true,
        gatheringComplete: false,
        localAdmittedCount: 0,
        localRelayCount: 0,
        candidateErrorCount: 12,
        elapsedSeconds: RemoteRelayStartupPolicy.timeoutSeconds
    )
    #expect(
        RemoteRelayCandidateAvailabilityPolicy.decision(
            summary: settledCellular701,
            controlTransportReady: false,
            hasActiveOutage: false
        ) == .failImmediately(reasonCode: "remote_relay_unavailable")
    )

    let slowCrossBorderTurn = RemoteIceGatheringSummary(
        relayOnly: true,
        configuredRelayServers: true,
        gatheringComplete: false,
        localAdmittedCount: 0,
        localRelayCount: 0,
        candidateErrorCount: 0,
        elapsedSeconds: RemoteRelayStartupPolicy.timeoutSeconds
    )
    #expect(
        RemoteRelayCandidateAvailabilityPolicy.decision(
            summary: slowCrossBorderTurn,
            controlTransportReady: false,
            hasActiveOutage: false
        ) == .none
    )

    let silentCellularExhaustion = RemoteIceGatheringSummary(
        relayOnly: true,
        configuredRelayServers: true,
        gatheringComplete: false,
        localAdmittedCount: 0,
        localRelayCount: 0,
        candidateErrorCount: 0,
        elapsedSeconds: RemoteRelayStartupPolicy.silentExhaustionSeconds
    )
    #expect(
        RemoteRelayCandidateAvailabilityPolicy.decision(
            summary: silentCellularExhaustion,
            controlTransportReady: false,
            hasActiveOutage: false
        ) == .failImmediately(reasonCode: "remote_relay_unavailable")
    )

    let completeWithoutTurn = RemoteIceGatheringSummary(
        relayOnly: false,
        configuredRelayServers: false,
        gatheringComplete: true,
        localAdmittedCount: 0,
        localRelayCount: 0,
        candidateErrorCount: 1,
        elapsedSeconds: 1
    )
    #expect(
        RemoteRelayCandidateAvailabilityPolicy.decision(
            summary: completeWithoutTurn,
            controlTransportReady: false,
            hasActiveOutage: false
        ) == .failImmediately(reasonCode: "remote_ice_candidates_unavailable")
    )

    let wifiDirectOnly = RemoteIceGatheringSummary(
        relayOnly: false,
        configuredRelayServers: true,
        gatheringComplete: true,
        localAdmittedCount: 2,
        localRelayCount: 0,
        candidateErrorCount: 4,
        elapsedSeconds: 8
    )
    #expect(
        RemoteRelayCandidateAvailabilityPolicy.decision(
            summary: wifiDirectOnly,
            controlTransportReady: false,
            hasActiveOutage: false
        ) == .tightenDirectConnectTimeout(seconds: RemoteTransportConnectTimeout.seconds)
    )

    #expect(
        RemoteRelayCandidateAvailabilityPolicy.decision(
            summary: settledCellular701,
            controlTransportReady: true,
            hasActiveOutage: false
        ) == .none
    )
    #expect(
        RemoteRelayCandidateAvailabilityPolicy.decision(
            summary: settledCellular701,
            controlTransportReady: false,
            hasActiveOutage: true
        ) == .none
    )

    for chinese in [true, false] {
        let relayMsg = RemoteRelayCandidateAvailabilityPolicy.failureMessage(
            reasonCode: "remote_relay_unavailable",
            chinese: chinese
        )
        let candidateMsg = RemoteRelayCandidateAvailabilityPolicy.failureMessage(
            reasonCode: "remote_ice_candidates_unavailable",
            chinese: chinese
        )
        #expect(!relayMsg.localizedCaseInsensitiveContains("ipv6"))
        #expect(!candidateMsg.localizedCaseInsensitiveContains("ipv6"))
        #expect(!relayMsg.contains("remote_relay_unavailable"))
    }
}
