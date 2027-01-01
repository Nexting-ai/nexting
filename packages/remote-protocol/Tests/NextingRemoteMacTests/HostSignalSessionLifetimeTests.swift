import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

@Test func directHandshakeReplayKeepsOneOfferAndReplacesObsoleteCandidates() {
    var replay = HostDirectSignalReplay()
    let offer = RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=ice-ufrag:first\r\n")
    let candidate = RemoteICECandidate(candidate: "candidate:h 1 udp 123 192.168.1.2 5000 typ host", sdpMid: "0", sdpMLineIndex: 0)
    replay.record(.description(offer))
    replay.record(.candidate(candidate))
    replay.record(.candidate(candidate))
    replay.record(.description(offer))
    #expect(replay.messages == [.description(offer), .candidate(candidate)])
    let next = RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=ice-ufrag:second\r\n")
    replay.record(.description(next))
    #expect(replay.messages == [.description(next)])
    let relay = RemoteICECandidate(candidate: "candidate:r 1 udp 1 8.8.8.8 4000 typ relay", sdpMid: "0", sdpMLineIndex: 0)
    replay.record(.candidate(relay))
    #expect(replay.messages == [.description(next), .candidate(relay)])
}

@Test func coldRelayRecoveryKeepsTheRemainingConnectionBudget() {
    let relay = RemoteICEServer(urls: ["turn:example.invalid:3478?transport=tcp"], username: "u", credential: "c")
    #expect(HostRecoveryTimeoutPolicy.timeout(
        iceServers: [relay], streamingStarted: false, elapsed: .seconds(22)
    ) == .seconds(23))
    #expect(HostRecoveryTimeoutPolicy.timeout(
        iceServers: [relay], streamingStarted: false, elapsed: .seconds(40)
    ) == .seconds(5))
    #expect(HostRecoveryTimeoutPolicy.timeout(
        iceServers: [relay], streamingStarted: false, elapsed: .seconds(50)
    ) == .zero)
    #expect(HostRecoveryTimeoutPolicy.timeout(
        iceServers: [relay], streamingStarted: true, elapsed: .seconds(500)
    ) == .seconds(45))
    #expect(HostRecoveryTimeoutPolicy.timeout(
        iceServers: [], streamingStarted: true, elapsed: .seconds(500)
    ) == .seconds(10))
}

@Test func disconnectedTransportStartsDirectRecoveryBeforeLeaseExpiry() {
    #expect(HostDirectRecoveryPolicy.shouldRetryImmediately(after: .disconnected, path: .lan))
    #expect(HostDirectRecoveryPolicy.shouldRetryImmediately(after: .recoveryRequired, path: .p2p))
    #expect(!HostDirectRecoveryPolicy.shouldRetryImmediately(after: .disconnected, path: .relay))
    #expect(!HostDirectRecoveryPolicy.shouldRetryImmediately(after: .disconnected, path: nil))
    #expect(!HostDirectRecoveryPolicy.shouldRetryImmediately(after: .connected, path: .lan))
}

private actor LifetimeWaiterProbe {
    private var started = false
    private var completed = false
    private var continuations: [CheckedContinuation<Void, Never>] = []

    func markStarted() {
        started = true
        continuations.forEach { $0.resume() }
        continuations.removeAll()
    }

    func markCompleted() {
        completed = true
    }

    var isCompleted: Bool {
        completed
    }

    func waitUntilStarted() async {
        guard !started else { return }
        await withCheckedContinuation { continuation in
            continuations.append(continuation)
        }
    }
}

@Test
func signalLossEndsAttemptBeforeTransportIsEstablished() async {
    let lifetime = HostSignalSessionLifetime()

    #expect(await lifetime.signalLossDisposition() == .endAttempt)
}

@Test
func signalLossAwaitsPeerAfterTransportIsEstablished() async {
    let lifetime = HostSignalSessionLifetime()

    await lifetime.markTransportEstablished()

    #expect(await lifetime.signalLossDisposition() == .awaitPeerCompletion)
}

@Test
func waiterRemainsSuspendedUntilFinish() async throws {
    let lifetime = HostSignalSessionLifetime()
    let probe = LifetimeWaiterProbe()
    let waiter = Task {
        await probe.markStarted()
        try await lifetime.waitUntilFinished()
        await probe.markCompleted()
    }

    await probe.waitUntilStarted()
    await Task.yield()
    #expect(await !probe.isCompleted)

    await lifetime.finish()
    try await waiter.value
    #expect(await probe.isCompleted)
}

@Test
func cancelledWaiterReturnsCancellationWithoutFinishingLifetime() async throws {
    let lifetime = HostSignalSessionLifetime()
    let probe = LifetimeWaiterProbe()
    let waiter = Task {
        await probe.markStarted()
        try await lifetime.waitUntilFinished()
    }

    await probe.waitUntilStarted()
    waiter.cancel()

    await #expect(throws: CancellationError.self) {
        try await waiter.value
    }
    #expect(await lifetime.signalLossDisposition() == .endAttempt)
}


@Test
func finishIsIdempotentAndFutureWaitersReturnImmediately() async throws {
    let lifetime = HostSignalSessionLifetime()

    await lifetime.finish()
    await lifetime.finish()

    try await lifetime.waitUntilFinished()
}

private actor LifetimeReleaseGate {
    private var continuation: CheckedContinuation<Void, Never>?
    private var waiting = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        waiting = true
        waiters.forEach { $0.resume() }
        waiters.removeAll()
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func waitUntilWaiting() async {
        guard !waiting else { return }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
    }

    func release() {
        continuation?.resume()
        continuation = nil
    }
}

private enum HostRecoveryTestError: Error, Equatable {
    case recoveryFailed
}

private actor HostRecoverySequenceProbe {
    private var recoveryStarted = false
    private var recoveryStartedWaiters: [CheckedContinuation<Void, Never>] = []
    private var recoveryContinuation: CheckedContinuation<Void, Error>?
    private(set) var readyCount = 0

    func markTransportRecovered() async throws {
        recoveryStarted = true
        recoveryStartedWaiters.forEach { $0.resume() }
        recoveryStartedWaiters.removeAll()
        try await withCheckedThrowingContinuation { continuation in
            recoveryContinuation = continuation
        }
    }

    func waitUntilRecoveryStarted() async {
        guard !recoveryStarted else { return }
        await withCheckedContinuation { continuation in
            recoveryStartedWaiters.append(continuation)
        }
    }

    func completeRecovery() {
        recoveryContinuation?.resume()
        recoveryContinuation = nil
    }

    func failRecovery() {
        recoveryContinuation?.resume(
            throwing: HostRecoveryTestError.recoveryFailed
        )
        recoveryContinuation = nil
    }

    func sendControlReady() {
        readyCount += 1
    }
}

@Test
func hostRecoveryWaitsForInputBeforeSendingControlReady() async throws {
    let probe = HostRecoverySequenceProbe()
    let operation = Task {
        try await HostTransportRecoveryOperation.run(
            markTransportRecovered: {
                try await probe.markTransportRecovered()
            },
            sendControlReady: {
                await probe.sendControlReady()
            }
        )
    }

    await probe.waitUntilRecoveryStarted()
    #expect(await probe.readyCount == 0)

    await probe.completeRecovery()
    try await operation.value
    #expect(await probe.readyCount == 1)
}

@Test
func failedHostRecoveryDoesNotSendControlReady() async {
    let probe = HostRecoverySequenceProbe()
    let operation = Task {
        try await HostTransportRecoveryOperation.run(
            markTransportRecovered: {
                try await probe.markTransportRecovered()
            },
            sendControlReady: {
                await probe.sendControlReady()
            }
        )
    }

    await probe.waitUntilRecoveryStarted()
    await probe.failRecovery()

    await #expect(throws: HostRecoveryTestError.recoveryFailed) {
        try await operation.value
    }
    #expect(await probe.readyCount == 0)
}

private enum SignalSendTestError: Error, Equatable {
    case unavailable
    case sendFailed
}

private actor SignalSendGate {
    private var started = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []
    private var continuation: CheckedContinuation<Void, Error>?

    func send() async throws {
        started = true
        startWaiters.forEach { $0.resume() }
        startWaiters.removeAll()
        try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
        }
    }

    func waitUntilStarted() async {
        guard !started else { return }
        await withCheckedContinuation { continuation in
            startWaiters.append(continuation)
        }
    }

    func fail() {
        continuation?.resume(throwing: SignalSendTestError.sendFailed)
        continuation = nil
    }
}

private actor SignalSenderState {
    private(set) var identity: String?
    private(set) var invalidationCount = 0
    private(set) var terminalCount = 0
    private(set) var sendCount = 0

    init(identity: String?) {
        self.identity = identity
    }

    func replaceIdentity(with identity: String?) {
        self.identity = identity
    }

    func invalidateCurrent(expectedIdentity: String) -> Bool {
        guard identity == expectedIdentity else { return false }
        identity = nil
        invalidationCount += 1
        return true
    }

    func markTerminal() {
        terminalCount += 1
    }

    func markSend() {
        sendCount += 1
    }
}

private struct SupersededSignalSendError: Error {}

@Test
func supersededSignalSendDoesNotInvalidateCurrentTransport() async throws {
    let lifetime = HostSignalSessionLifetime()
    await lifetime.markTransportEstablished()
    let state = SignalSenderState(identity: "socket-a")

    let disposition = try await HostSignalSendOperation.run(
        capturedIdentity: "socket-a",
        currentIdentity: { await state.identity },
        unavailableDisposition: {
            await lifetime.signalSendDisposition(
                signalTransportAvailable: false
            )
        },
        unavailableError: { SignalSendTestError.unavailable },
        invalidateCurrent: {
            await state.invalidateCurrent(expectedIdentity: $0)
        },
        ignoreSendError: { $0 is SupersededSignalSendError },
        send: { throw SupersededSignalSendError() }
    )

    #expect(disposition == .ignoreForEstablishedPeer)
    #expect(await state.identity == "socket-a")
    #expect(await state.invalidationCount == 0)
}

@Test
func inFlightPostConnectSignalFailurePreservesThePeerAfterSignalLoss() async throws {
    let lifetime = HostSignalSessionLifetime()
    await lifetime.markTransportEstablished()
    let state = SignalSenderState(identity: "socket-a")
    let gate = SignalSendGate()
    let operation = Task {
        do {
            return try await HostSignalSendOperation.run(
                capturedIdentity: "socket-a",
                currentIdentity: { await state.identity },
                unavailableDisposition: {
                    await lifetime.signalSendDisposition(
                        signalTransportAvailable: false
                    )
                },
                unavailableError: { SignalSendTestError.unavailable },
                invalidateCurrent: {
                    await state.invalidateCurrent(expectedIdentity: $0)
                },
                send: { try await gate.send() }
            )
        } catch {
            await state.markTerminal()
            throw error
        }
    }

    await gate.waitUntilStarted()
    await state.replaceIdentity(with: nil)
    await gate.fail()

    #expect(try await operation.value == .ignoreForEstablishedPeer)
    #expect(await state.terminalCount == 0)
    #expect(await state.invalidationCount == 0)
}

@Test
func inFlightPreConnectSignalFailureStillThrowsAfterSignalLoss() async {
    let lifetime = HostSignalSessionLifetime()
    let state = SignalSenderState(identity: "socket-a")
    let gate = SignalSendGate()
    let operation = Task {
        try await HostSignalSendOperation.run(
            capturedIdentity: "socket-a",
            currentIdentity: { await state.identity },
            unavailableDisposition: {
                await lifetime.signalSendDisposition(
                    signalTransportAvailable: false
                )
            },
            unavailableError: { SignalSendTestError.unavailable },
            invalidateCurrent: {
                await state.invalidateCurrent(expectedIdentity: $0)
            },
            send: { try await gate.send() }
        )
    }

    await gate.waitUntilStarted()
    await state.replaceIdentity(with: nil)
    await #expect(throws: SignalSendTestError.self) {
        await gate.fail()
        _ = try await operation.value
    }
    #expect(await state.invalidationCount == 0)
}

@Test
func unavailableSignalSenderFailsBeforePeerEstablishment() async {
    let lifetime = HostSignalSessionLifetime()
    let state = SignalSenderState(identity: nil)

    await #expect(throws: SignalSendTestError.self) {
        try await HostSignalSendOperation.run(
            capturedIdentity: Optional<String>.none,
            currentIdentity: { await state.identity },
            unavailableDisposition: {
                await lifetime.signalSendDisposition(
                    signalTransportAvailable: false
                )
            },
            unavailableError: { SignalSendTestError.unavailable },
            invalidateCurrent: {
                await state.invalidateCurrent(expectedIdentity: $0)
            },
            send: { await state.markSend() }
        )
    }
    #expect(await state.sendCount == 0)
}

@Test
func inFlightSignalFailureThrowsBeforePeerEstablishment() async {
    let lifetime = HostSignalSessionLifetime()
    let state = SignalSenderState(identity: "socket-a")
    let gate = SignalSendGate()
    let operation = Task {
        try await HostSignalSendOperation.run(
            capturedIdentity: "socket-a",
            currentIdentity: { await state.identity },
            unavailableDisposition: {
                await lifetime.signalSendDisposition(
                    signalTransportAvailable: false
                )
            },
            unavailableError: { SignalSendTestError.unavailable },
            invalidateCurrent: {
                await state.invalidateCurrent(expectedIdentity: $0)
            },
            send: { try await gate.send() }
        )
    }

    await gate.waitUntilStarted()
    await #expect(throws: SignalSendTestError.self) {
        await gate.fail()
        _ = try await operation.value
    }
    #expect(await state.identity == nil)
    #expect(await state.invalidationCount == 1)
}

@Test
func staleInFlightSignalFailureCannotInvalidateReplacement() async throws {
    let lifetime = HostSignalSessionLifetime()
    let state = SignalSenderState(identity: "socket-a")
    let gate = SignalSendGate()
    let operation = Task {
        try await HostSignalSendOperation.run(
            capturedIdentity: "socket-a",
            currentIdentity: { await state.identity },
            unavailableDisposition: {
                await lifetime.signalSendDisposition(
                    signalTransportAvailable: false
                )
            },
            unavailableError: { SignalSendTestError.unavailable },
            invalidateCurrent: {
                await state.invalidateCurrent(expectedIdentity: $0)
            },
            send: { try await gate.send() }
        )
    }

    await gate.waitUntilStarted()
    await state.replaceIdentity(with: "socket-b")
    await gate.fail()

    #expect(try await operation.value == .ignoreForEstablishedPeer)
    #expect(await state.identity == "socket-b")
    #expect(await state.invalidationCount == 0)
}

@Test
func capturedPostConnectCandidateKeepsItsSocketAcrossSignalLoss() {
    let decision = HostSignalSendPolicy.decide(
        capturedTransportAvailable: true,
        unavailableDisposition: .failAttempt
    )

    #expect(decision == .send)
}

@Test
func unavailableSignalTransportFailsBeforePeerEstablishment() async {
    let lifetime = HostSignalSessionLifetime()
    let disposition = await lifetime.signalSendDisposition(
        signalTransportAvailable: false
    )

    #expect(
        HostSignalSendPolicy.decide(
            capturedTransportAvailable: false,
            unavailableDisposition: disposition
        ) == .failAttempt
    )
}

@Test
func unavailableSignalTransportIgnoresLateSignalsAfterPeerEstablishment() async {
    let lifetime = HostSignalSessionLifetime()
    await lifetime.markTransportEstablished()
    let disposition = await lifetime.signalSendDisposition(
        signalTransportAvailable: false
    )

    #expect(
        HostSignalSendPolicy.decide(
            capturedTransportAvailable: false,
            unavailableDisposition: disposition
        ) == .ignoreForEstablishedPeer
    )
}

@Test
func staleSignalSocketFailureCannotAffectReplacement() {
    #expect(
        !HostSignalTransportFailurePolicy.shouldHandle(
            failedIdentity: "signal-socket-1",
            currentIdentity: "signal-socket-2",
            failedGeneration: "generation-1",
            currentGeneration: "generation-1",
            stopped: false
        )
    )
}

private actor ControlReadyDeliveryProbe {
    private(set) var sendCount = 0
    private(set) var establishedCount = 0

    func markSend() {
        sendCount += 1
    }

    func markEstablished() {
        establishedCount += 1
    }
}

@Test
func inputCapableControlReadyFailsWhenSignalSocketIsUnavailable() async {
    let lifetime = HostSignalSessionLifetime()
    await lifetime.markTransportEstablished()
    let state = SignalSenderState(identity: nil)
    let probe = ControlReadyDeliveryProbe()

    await #expect(throws: RemoteTransportError.self) {
        try await HostControlReadySignalOperation.run(
            inputCapable: true,
            sendControlReady: {
                let disposition = try await HostSignalSendOperation.run(
                    capturedIdentity: Optional<String>.none,
                    currentIdentity: { await state.identity },
                    unavailableDisposition: {
                        await lifetime.signalSendDisposition(
                            signalTransportAvailable: false
                        )
                    },
                    unavailableError: { SignalSendTestError.unavailable },
                    invalidateCurrent: {
                        await state.invalidateCurrent(expectedIdentity: $0)
                    },
                    send: { await probe.markSend() }
                )
                return HostSignalDeliveryResult(disposition)
            },
            markTransportEstablished: {
                await probe.markEstablished()
            }
        )
    }

    #expect(await probe.sendCount == 0)
    #expect(await probe.establishedCount == 0)
}

@Test
func inputCapableControlReadyFailsAfterInFlightSignalSendFailure() async {
    let lifetime = HostSignalSessionLifetime()
    await lifetime.markTransportEstablished()
    let state = SignalSenderState(identity: "socket-a")
    let gate = SignalSendGate()
    let probe = ControlReadyDeliveryProbe()
    let operation = Task {
        try await HostControlReadySignalOperation.run(
            inputCapable: true,
            sendControlReady: {
                let disposition = try await HostSignalSendOperation.run(
                    capturedIdentity: "socket-a",
                    currentIdentity: { await state.identity },
                    unavailableDisposition: {
                        await lifetime.signalSendDisposition(
                            signalTransportAvailable: false
                        )
                    },
                    unavailableError: { SignalSendTestError.unavailable },
                    invalidateCurrent: {
                        await state.invalidateCurrent(expectedIdentity: $0)
                    },
                    send: { try await gate.send() }
                )
                return HostSignalDeliveryResult(disposition)
            },
            markTransportEstablished: {
                await probe.markEstablished()
            }
        )
    }

    await gate.waitUntilStarted()
    await #expect(throws: RemoteTransportError.self) {
        await gate.fail()
        try await operation.value
    }
    #expect(await state.invalidationCount == 1)
    #expect(await probe.establishedCount == 0)
}

@Test
func viewOnlyRecoveryDoesNotRequireControlReadyDelivery() async throws {
    let probe = ControlReadyDeliveryProbe()

    try await HostControlReadySignalOperation.run(
        inputCapable: false,
        sendControlReady: {
            await probe.markSend()
            return .sent
        },
        markTransportEstablished: {
            await probe.markEstablished()
        }
    )

    #expect(await probe.sendCount == 0)
    #expect(await probe.establishedCount == 1)
}

private actor RecoveryWatchdogSleepGate {
    private var sleepContinuations: [CheckedContinuation<Void, Error>] = []
    private var startedWaiters: [(count: Int, continuation: CheckedContinuation<Void, Never>)] = []
    private(set) var durations: [Duration] = []

    func sleep(_ duration: Duration = .zero) async throws {
        durations.append(duration)
        try await withCheckedThrowingContinuation { continuation in
            sleepContinuations.append(continuation)
            let ready = startedWaiters.filter {
                sleepContinuations.count >= $0.count
            }
            startedWaiters.removeAll {
                sleepContinuations.count >= $0.count
            }
            ready.forEach { $0.continuation.resume() }
        }
    }

    func waitUntilStarted(count: Int) async {
        guard sleepContinuations.count < count else { return }
        await withCheckedContinuation { continuation in
            startedWaiters.append((count, continuation))
        }
    }

    func release(_ index: Int) {
        sleepContinuations[index].resume()
    }
}

private actor RecoveryWatchdogProbe {
    private var tokens: [HostRecoveryWatchdogToken] = []
    private var waiters: [(count: Int, continuation: CheckedContinuation<Void, Never>)] = []

    func record(_ token: HostRecoveryWatchdogToken) {
        tokens.append(token)
        let ready = waiters.filter { tokens.count >= $0.count }
        waiters.removeAll { tokens.count >= $0.count }
        ready.forEach { $0.continuation.resume() }
    }

    func waitUntilRecorded(count: Int) async {
        guard tokens.count < count else { return }
        await withCheckedContinuation { continuation in
            waiters.append((count, continuation))
        }
    }

    func recordedTokens() -> [HostRecoveryWatchdogToken] {
        tokens
    }
}

private actor RecoveryFinishProbe {
    private(set) var count = 0

    func finish() {
        count += 1
    }
}

@Test
func duplicateRecoveryRequiredWaitsForSingleRestartWatchdog() async {
    let firstDecision = HostRecoveryRequiredPolicy.decision(
        signalTransportAvailable: true,
        restartInFlight: false
    )
    let duplicateDecision = HostRecoveryRequiredPolicy.decision(
        signalTransportAvailable: false,
        restartInFlight: true
    )
    let sleepGate = RecoveryWatchdogSleepGate()
    let finishProbe = RecoveryFinishProbe()
    let watchdog = HostRecoveryWatchdog(
        timeout: .seconds(10),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { _ in await finishProbe.finish() }
    )
    let token = HostRecoveryWatchdogToken(outage: 1, attempt: 1)
    var restartCount = 0
    var watchdogTask: Task<Void, Never>?

    #expect(firstDecision == .startRestart)
    #expect(duplicateDecision == .waitForRestart)
    #expect(
        HostRecoveryRequiredPolicy.decision(
            signalTransportAvailable: false,
            restartInFlight: false
        ) == .finish
    )
    for decision in [firstDecision, duplicateDecision] {
        if decision == .startRestart {
            restartCount += 1
            watchdogTask = await watchdog.arm(token: token)
        } else if decision == .finish {
            await finishProbe.finish()
        }
    }

    await sleepGate.waitUntilStarted(count: 1)
    #expect(restartCount == 1)
    #expect(await finishProbe.count == 0)

    await sleepGate.release(0)
    await watchdogTask?.value
    #expect(await finishProbe.count == 1)
}

@Test
func unansweredHostRecoveryOfferTimesOutExactlyOnce() async {
    let sleepGate = RecoveryWatchdogSleepGate()
    let probe = RecoveryWatchdogProbe()
    let watchdog = HostRecoveryWatchdog(
        timeout: .seconds(10),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await probe.record($0) }
    )
    let token = HostRecoveryWatchdogToken(outage: 1, attempt: 1)

    let task = await watchdog.arm(token: token)
    await sleepGate.waitUntilStarted(count: 1)
    await sleepGate.release(0)
    await task.value

    #expect(await probe.recordedTokens() == [token])
}

@Test
func reconnectedHostRecoveryCancelsTimeout() async {
    let sleepGate = RecoveryWatchdogSleepGate()
    let probe = RecoveryWatchdogProbe()
    let watchdog = HostRecoveryWatchdog(
        timeout: .seconds(10),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await probe.record($0) }
    )
    let token = HostRecoveryWatchdogToken(outage: 1, attempt: 1)

    let task = await watchdog.arm(token: token)
    await sleepGate.waitUntilStarted(count: 1)
    await watchdog.cancel(token: token)
    await sleepGate.release(0)
    await task.value

    #expect(await probe.recordedTokens().isEmpty)
}

@Test
func staleHostRecoveryTimeoutCannotFinishNewOutage() async {
    let sleepGate = RecoveryWatchdogSleepGate()
    let probe = RecoveryWatchdogProbe()
    let watchdog = HostRecoveryWatchdog(
        timeout: .seconds(10),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await probe.record($0) }
    )
    let oldToken = HostRecoveryWatchdogToken(outage: 1, attempt: 1)
    let newToken = HostRecoveryWatchdogToken(outage: 2, attempt: 1)

    let oldTask = await watchdog.arm(token: oldToken)
    await sleepGate.waitUntilStarted(count: 1)
    let newTask = await watchdog.arm(token: newToken)
    await sleepGate.waitUntilStarted(count: 2)

    await sleepGate.release(0)
    await oldTask.value
    #expect(await probe.recordedTokens().isEmpty)

    await sleepGate.release(1)
    await newTask.value
    #expect(await probe.recordedTokens() == [newToken])
}

@Test
func repeatedColdRecoveryUsesTheRemainingBudgetAndFencesOldTimeouts() async {
    let sleepGate = RecoveryWatchdogSleepGate()
    let probe = RecoveryWatchdogProbe()
    let watchdog = HostRecoveryWatchdog(
        sleep: { try await sleepGate.sleep($0) },
        onTimeout: { await probe.record($0) }
    )
    let first = HostRecoveryWatchdogToken(outage: 1, attempt: 1)
    let second = HostRecoveryWatchdogToken(outage: 1, attempt: 2)
    let firstTask = await watchdog.arm(token: first, timeout: .seconds(23))
    await sleepGate.waitUntilStarted(count: 1)
    let secondTask = await watchdog.arm(token: second, timeout: .seconds(5))
    await sleepGate.waitUntilStarted(count: 2)
    #expect(await sleepGate.durations == [.seconds(23), .seconds(5)])
    await sleepGate.release(0)
    await firstTask.value
    #expect(await probe.recordedTokens().isEmpty)
    await sleepGate.release(1)
    await secondTask.value
    #expect(await probe.recordedTokens() == [second])
}

private actor ControlReadyRetryProbe {
    private(set) var sends: [(token: HostRecoveryWatchdogToken, epoch: UInt64)] = []

    func record(token: HostRecoveryWatchdogToken, epoch: UInt64) {
        sends.append((token, epoch))
    }
}

private actor CurrentInputEpochGate {
    private var readContinuation: CheckedContinuation<UInt64, Never>?
    private var startedContinuation: CheckedContinuation<Void, Never>?
    private var started = false

    func read() async -> UInt64 {
        started = true
        startedContinuation?.resume()
        startedContinuation = nil
        return await withCheckedContinuation { continuation in
            readContinuation = continuation
        }
    }

    func waitUntilStarted() async {
        guard !started else { return }
        await withCheckedContinuation { continuation in
            startedContinuation = continuation
        }
    }

    func release(epoch: UInt64) {
        readContinuation?.resume(returning: epoch)
        readContinuation = nil
    }
}

private actor ControlReadyRetryFenceProbe {
    private var currentToken: HostRecoveryWatchdogToken
    private(set) var sendCount = 0

    init(currentToken: HostRecoveryWatchdogToken) {
        self.currentToken = currentToken
    }

    func advance(to token: HostRecoveryWatchdogToken) {
        currentToken = token
    }

    func sendIfCurrent(
        token: HostRecoveryWatchdogToken,
        observedInputEpoch: UInt64,
        expectedInputEpoch: UInt64
    ) {
        guard
            token == currentToken,
            observedInputEpoch == expectedInputEpoch
        else {
            return
        }
        sendCount += 1
    }
}

@Test
func newOutageWhileReadingInputEpochCannotSendStaleControlReady() async {
    let epochGate = CurrentInputEpochGate()
    let oldToken = HostRecoveryWatchdogToken(outage: 1, attempt: 1)
    let newToken = HostRecoveryWatchdogToken(outage: 2, attempt: 1)
    let probe = ControlReadyRetryFenceProbe(currentToken: oldToken)

    let retry = Task {
        await HostControlReadyRetryOperation.run(
            token: oldToken,
            inputEpoch: 4,
            currentInputEpoch: { await epochGate.read() },
            attemptSendIfCurrent: { token, observedInputEpoch in
                await probe.sendIfCurrent(
                    token: token,
                    observedInputEpoch: observedInputEpoch,
                    expectedInputEpoch: 4
                )
            }
        )
    }

    await epochGate.waitUntilStarted()
    await probe.advance(to: newToken)
    await epochGate.release(epoch: 4)
    await retry.value

    #expect(await probe.sendCount == 0)
}

@Test
func controlReadyRecoveryRetriesAreBoundedAndKeepTheSameEpoch() async {
    let sleepGate = RecoveryWatchdogSleepGate()
    let probe = ControlReadyRetryProbe()
    let scheduler = HostControlReadyRetryScheduler(
        retryDelays: [.milliseconds(100), .milliseconds(300)],
        sleep: { _ in try await sleepGate.sleep() },
        send: { token, epoch in
            await probe.record(token: token, epoch: epoch)
        }
    )
    let token = HostRecoveryWatchdogToken(outage: 1, attempt: 1)

    let task = await scheduler.arm(token: token, inputEpoch: 4)
    await sleepGate.waitUntilStarted(count: 1)
    await sleepGate.release(0)
    await sleepGate.waitUntilStarted(count: 2)
    await sleepGate.release(1)
    await task.value

    #expect(await probe.sends.map(\.token) == [token, token])
    #expect(await probe.sends.map(\.epoch) == [4, 4])
}

@Test
func newOutageFencesOldControlReadyRetries() async {
    let sleepGate = RecoveryWatchdogSleepGate()
    let probe = ControlReadyRetryProbe()
    let scheduler = HostControlReadyRetryScheduler(
        retryDelays: [.milliseconds(100), .milliseconds(300)],
        sleep: { _ in try await sleepGate.sleep() },
        send: { token, epoch in
            await probe.record(token: token, epoch: epoch)
        }
    )
    let oldToken = HostRecoveryWatchdogToken(outage: 1, attempt: 1)
    let newToken = HostRecoveryWatchdogToken(outage: 2, attempt: 1)

    let oldTask = await scheduler.arm(token: oldToken, inputEpoch: 4)
    await sleepGate.waitUntilStarted(count: 1)
    let newTask = await scheduler.arm(token: newToken, inputEpoch: 5)
    await sleepGate.waitUntilStarted(count: 2)

    await sleepGate.release(0)
    await oldTask.value
    await sleepGate.release(1)
    await sleepGate.waitUntilStarted(count: 3)
    await sleepGate.release(2)
    await newTask.value

    #expect(await probe.sends.map(\.token) == [newToken, newToken])
    #expect(await probe.sends.map(\.epoch) == [5, 5])
}

@Test
func finishingSessionCancelsControlReadyRetries() async {
    let sleepGate = RecoveryWatchdogSleepGate()
    let probe = ControlReadyRetryProbe()
    let scheduler = HostControlReadyRetryScheduler(
        retryDelays: [.milliseconds(100), .milliseconds(300)],
        sleep: { _ in try await sleepGate.sleep() },
        send: { token, epoch in
            await probe.record(token: token, epoch: epoch)
        }
    )
    let token = HostRecoveryWatchdogToken(outage: 1, attempt: 1)

    let task = await scheduler.arm(token: token, inputEpoch: 4)
    await sleepGate.waitUntilStarted(count: 1)
    await scheduler.cancel()
    await sleepGate.release(0)
    await task.value

    #expect(await probe.sends.isEmpty)
}

@Test
func stoppedOrCancelledStartupCannotContinue() async throws {
    #expect(throws: CancellationError.self) {
        try HostSessionStartupPolicy.checkCanContinue(stopped: true)
    }

    let gate = LifetimeReleaseGate()
    let cancelledStartup = Task {
        await gate.wait()
        try HostSessionStartupPolicy.checkCanContinue(stopped: false)
    }
    await gate.waitUntilWaiting()
    cancelledStartup.cancel()
    await gate.release()

    await #expect(throws: CancellationError.self) {
        try await cancelledStartup.value
    }
}

@Test
func cancelledCompletionWaiterStillWaitsForTheFirstFinish() async throws {
    let lifetime = HostSignalSessionLifetime()
    let finishGate = LifetimeReleaseGate()
    let probe = LifetimeWaiterProbe()
    let firstFinisher = Task {
        await finishGate.wait()
        await lifetime.finish()
    }
    let secondFinisher = Task {
        await probe.markStarted()
        await lifetime.waitUntilFinishedIgnoringCancellation()
        await probe.markCompleted()
    }

    await finishGate.waitUntilWaiting()
    await probe.waitUntilStarted()
    secondFinisher.cancel()
    await Task.yield()
    #expect(await !probe.isCompleted)

    await finishGate.release()
    await firstFinisher.value
    await secondFinisher.value
    #expect(await probe.isCompleted)
}

@Test
func restartRequestsStayPacedWithoutExhaustingTheUserWait() {
    #expect(
        HostRestartRequestPolicy.shouldHandle(
            handledCount: 0,
            elapsedSinceLastHandled: nil
        )
    )
    #expect(
        !HostRestartRequestPolicy.shouldHandle(
            handledCount: 0,
            elapsedSinceLastHandled: .milliseconds(500)
        )
    )
    #expect(
        HostRestartRequestPolicy.shouldHandle(
            handledCount: 1,
            elapsedSinceLastHandled: HostRestartRequestPolicy.minimumInterval
        )
    )
    #expect(
        HostRestartRequestPolicy.shouldHandle(
            handledCount: HostRestartRequestPolicy.maximumPerOutage,
            elapsedSinceLastHandled: nil
        )
    )
    #expect(
        !HostRestartRequestPolicy.shouldHandle(
            handledCount: -1,
            elapsedSinceLastHandled: nil
        )
    )
}
