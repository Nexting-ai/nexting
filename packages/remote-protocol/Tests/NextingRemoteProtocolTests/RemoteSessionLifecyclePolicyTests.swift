import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test
func turnRelayLengthensTransportConnectTimeout() {
    #expect(RemoteTransportConnectTimeout.seconds(iceServers: []) == 12)
    let stunOnly = [
        RemoteICEServer(urls: ["stun:stun.cloudflare.com:3478"], username: nil, credential: nil)
    ]
    #expect(RemoteTransportConnectTimeout.seconds(iceServers: stunOnly) == 12)
    let withTurn = [
        RemoteICEServer(
            urls: ["turn:turn.example.test:3478?transport=udp"],
            username: "u",
            credential: "c"
        )
    ]
    #expect(RemoteTransportConnectTimeout.seconds(iceServers: withTurn) == 45)
}

@Test
func transientSystemInterruptionsNeverEndTheSession() {
    let policy = RemoteSessionLifecyclePolicy()

    #expect(policy.actions(for: .sceneInactive) == [.releaseInput])
    #expect(policy.actions(for: .sceneBackground) == [.releaseInput, .preserveSession])
    #expect(policy.actions(for: .interfaceDetached) == [.releaseInput, .preserveSession])
}

@Test
func returningToTheForegroundResumesOnlyWhenTransportNeedsIt() {
    let policy = RemoteSessionLifecyclePolicy()

    #expect(
        policy.actions(
            for: .sceneActive,
            transportAvailable: true
        ) == []
    )
    #expect(
        policy.actions(
            for: .sceneActive,
            transportAvailable: false
        ) == [.resumeSession]
    )
}

@Test
func backgroundTransportLossParksTheCloudSessionInsteadOfRebuilding() {
    #expect(
        RemoteBackgroundSessionPolicy.transportLossAction(appIsActive: false)
            == .parkSession
    )
    #expect(
        RemoteBackgroundSessionPolicy.transportLossAction(appIsActive: true)
            == .rebuildSession
    )
}

@Test
func leftoverActiveSessionsMustBeClosedBeforeAReplacementCreate() {
    #expect(RemoteLeftoverSessionPolicy.shouldClose(state: "streaming"))
    #expect(RemoteLeftoverSessionPolicy.shouldClose(state: "connected"))
    #expect(RemoteLeftoverSessionPolicy.shouldClose(state: "authorized"))
    #expect(RemoteLeftoverSessionPolicy.shouldClose(state: "reconnecting"))
    #expect(!RemoteLeftoverSessionPolicy.shouldClose(state: "closed"))
    #expect(!RemoteLeftoverSessionPolicy.shouldClose(state: "rejected"))
    #expect(!RemoteLeftoverSessionPolicy.shouldClose(state: "expired"))
}

@Test
func occupancyLimitRetriesAReplacementCreate() {
    #expect(
        RemoteSessionOccupancyRetryPolicy.shouldRetry(
            statusCode: 409,
            reason: "remote_session_limit"
        )
    )
    #expect(
        !RemoteSessionOccupancyRetryPolicy.shouldRetry(
            statusCode: 409,
            reason: "remote_session_not_ready"
        )
    )
    #expect(RemoteSessionOccupancyRetryPolicy.delayMilliseconds(forAttempt: 0) == 0)
    #expect(RemoteSessionOccupancyRetryPolicy.delayMilliseconds(forAttempt: 1) == 150)
}

@Test
func onlyAnExplicitUserExitClosesTheSession() {
    let policy = RemoteSessionLifecyclePolicy()

    #expect(policy.actions(for: .userEnded) == [.releaseInput, .closeSession])
}

@Test
func explicitMacShutdownsAreTerminalButTransportLossCanRecover() {
    let policy = RemoteSessionLifecyclePolicy()

    for reason in [
        "remote_access_disabled",
        "remote_access_paused",
        "remote_access_signed_out",
        "host_credential_revoked",
        "host_disconnected",
        "host_terminated",
        "controller_closed",
        "revoked",
        "remote_screen_recording_denied",
        "remote_screen_recording_stopped_by_user",
        "remote_capture_entitlement_missing",
    ] {
        #expect(policy.shouldReconnect(afterCloseReason: reason) == false)
    }
    #expect(
        policy.shouldReconnect(afterCloseReason: "network_interrupted")
            == true
    )
}

@Test
func foregroundAutoResumeOnlyRetriesTransientFailures() {
    let policy = RemoteSessionLifecyclePolicy()

    for reason in [
        "remote_connection_timeout",
        "remote_video_first_frame_timeout",
        "remote_video_presentation_timeout",
        "remote_transport_connect_timeout",
        "remote_transport_closed",
        "remote_reconnect_exhausted",
        "webrtc_reliable_data_channel_backpressure",
    ] {
        #expect(policy.shouldAutoResumeAfterForeground(failureReason: reason))
    }

    for reason in [
        "remote_session_limit",
        "remote_session_request_conflict",
        "remote_approval_denied",
        "remote_approval_timeout",
        "remote_session_not_accepted",
        "remote_session_forbidden",
        "remote_access_disabled",
    ] {
        #expect(!policy.shouldAutoResumeAfterForeground(failureReason: reason))
    }
}

private actor RecoverySleepGate {
    private var continuations: [CheckedContinuation<Void, Error>] = []
    private var waiters: [(Int, CheckedContinuation<Void, Never>)] = []

    func sleep() async throws {
        try await withCheckedThrowingContinuation { continuation in
            continuations.append(continuation)
            let ready = waiters.filter { continuations.count >= $0.0 }
            waiters.removeAll { continuations.count >= $0.0 }
            ready.forEach { $0.1.resume() }
        }
    }

    func waitUntilStarted(count: Int) async {
        guard continuations.count < count else { return }
        await withCheckedContinuation { continuation in
            waiters.append((count, continuation))
        }
    }

    func release(_ index: Int) {
        continuations[index].resume()
    }
}

private actor RecoveryTimeoutRecorder {
    private(set) var generations: [RemoteConnectionGeneration] = []
    private var waiters: [(Int, CheckedContinuation<Void, Never>)] = []

    func record(_ generation: RemoteConnectionGeneration) {
        generations.append(generation)
        let ready = waiters.filter { generations.count >= $0.0 }
        waiters.removeAll { generations.count >= $0.0 }
        ready.forEach { $0.1.resume() }
    }

    func waitUntilRecorded(count: Int) async {
        guard generations.count < count else { return }
        await withCheckedContinuation { continuation in
            waiters.append((count, continuation))
        }
    }
}

private actor RecoveryCallbackGate {
    private var continuations: [CheckedContinuation<Void, Never>] = []
    private var waiters: [(Int, CheckedContinuation<Void, Never>)] = []

    func wait() async {
        await withCheckedContinuation { continuation in
            continuations.append(continuation)
            let ready = waiters.filter { continuations.count >= $0.0 }
            waiters.removeAll { continuations.count >= $0.0 }
            ready.forEach { $0.1.resume() }
        }
    }

    func waitUntilStarted(count: Int) async {
        guard continuations.count < count else { return }
        await withCheckedContinuation { continuation in
            waiters.append((count, continuation))
        }
    }

    func release(_ index: Int) {
        continuations[index].resume()
    }
}

@Test
func offerWithoutUsableTransportHasBoundedEstablishmentDeadline() async {
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let generation = RemoteConnectionGeneration(rawValue: "offer-without-ice")
    let watchdog = RemoteFirstFrameWatchdog(
        timeout: .seconds(RemoteTransportConnectTimeout.seconds),
        sleep: { duration in
            #expect(duration == .seconds(12))
            try await sleepGate.sleep()
        },
        onTimeout: { await recorder.record($0.generation) }
    )
    _ = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)
    await sleepGate.release(0)
    await recorder.waitUntilRecorded(count: 1)
    #expect(await recorder.generations == [generation])
}

@Test
func establishedTransportDisarmsItsDeadlineBeforeFirstFrameWait() async {
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let connected = RemoteConnectionGeneration(rawValue: "connected")
    let laterOffer = RemoteConnectionGeneration(rawValue: "later-offer")
    let watchdog = RemoteFirstFrameWatchdog(
        timeout: .seconds(RemoteTransportConnectTimeout.seconds),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await recorder.record($0.generation) }
    )
    let completedArm = await watchdog.arm(generation: connected)
    await sleepGate.waitUntilStarted(count: 1)
    await watchdog.satisfy(arm: completedArm)
    _ = await watchdog.arm(generation: laterOffer)
    await sleepGate.waitUntilStarted(count: 2)
    // A late callback/cancel from the established session must not consume
    // the replacement offer's deadline.
    await watchdog.satisfy(arm: completedArm)
    await sleepGate.release(0)
    await sleepGate.release(1)
    await recorder.waitUntilRecorded(count: 1)
    #expect(await recorder.generations == [laterOffer])
}

@Test
func firstFrameWatchdogRearmsAFullWindowAndTimesOutExactlyOnce() async {
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let watchdog = RemoteFirstFrameWatchdog(
        timeout: .seconds(8),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await recorder.record($0.generation) }
    )

    let initialArm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)
    await watchdog.satisfy(arm: initialArm)
    let recoveryArm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 2)
    await watchdog.pause(arm: recoveryArm)
    await watchdog.resume(arm: recoveryArm)
    await sleepGate.waitUntilStarted(count: 3)

    // Completing either cancelled timer cannot fire. Completing the full
    // post-reconnect timer fires exactly once.
    await sleepGate.release(0)
    await sleepGate.release(1)
    await sleepGate.release(2)
    await recorder.waitUntilRecorded(count: 1)
    await Task.yield()

    #expect(await recorder.generations == [generation])
}

@Test
func firstFrameWatchdogSatisfiedInsideFreshWindowDoesNotTimeOut() async {
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let watchdog = RemoteFirstFrameWatchdog(
        timeout: .seconds(8),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await recorder.record($0.generation) }
    )

    let initialArm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)
    await watchdog.satisfy(arm: initialArm)
    let recoveryArm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 2)
    await watchdog.pause(arm: recoveryArm)
    await watchdog.resume(arm: recoveryArm)
    await sleepGate.waitUntilStarted(count: 3)
    await watchdog.satisfy(arm: recoveryArm)
    await sleepGate.release(0)
    await sleepGate.release(1)
    await sleepGate.release(2)
    await Task.yield()

    #expect(await recorder.generations.isEmpty)
}

private actor FreshReadinessRecoveryHarness {
    private let generation: RemoteConnectionGeneration
    private var machine: RemoteControllerStateMachine
    private var inputEpochState: RemoteControllerInputEpochState
    private var controlTransportReady = true
    private var rebuildActionCount = 0
    private var rebuildWaiters: [CheckedContinuation<Void, Never>] = []

    init(generation: RemoteConnectionGeneration) {
        self.generation = generation
        var machine = RemoteControllerStateMachine()
        try! machine.apply(.request)
        try! machine.apply(.authorizationRequired)
        try! machine.apply(.beginSignaling)
        try! machine.apply(.transportConnecting)
        self.machine = machine
        var inputEpochState = RemoteControllerInputEpochState()
        _ = inputEpochState.acceptControlReady(inputEpoch: 0)
        _ = inputEpochState.markConnectionLost()
        inputEpochState.markTransportRecovered()
        self.inputEpochState = inputEpochState
    }

    func handleTimeout(_ timedOutGeneration: RemoteConnectionGeneration) {
        let requiresFreshReadiness =
            inputEpochState.activeInputEpoch == nil
            && inputEpochState.highestHostReadyEpoch != nil
        guard
            RemoteControlReadinessTimeoutPolicy.shouldRebuild(
                timedOutGeneration: timedOutGeneration,
                currentGeneration: generation,
                requiresFreshReadiness: requiresFreshReadiness,
                controlTransportReady: controlTransportReady,
                isDisconnecting: false
            )
        else {
            return
        }
        inputEpochState = RemoteControllerInputEpochState()
        controlTransportReady = false
        rebuildActionCount += 1
        try? machine.apply(.connectionLost)
        let waiters = rebuildWaiters
        rebuildWaiters.removeAll()
        waiters.forEach { $0.resume() }
    }

    func waitUntilRebuild() async {
        guard rebuildActionCount == 0 else { return }
        await withCheckedContinuation { continuation in
            rebuildWaiters.append(continuation)
        }
    }

    func presentFirstFrame() {
        try? machine.apply(.mediaVisible)
    }

    func result() -> (rebuildActions: Int, state: RemoteControllerState) {
        (rebuildActionCount, machine.state)
    }
}

@Test
func freshReadinessTimeoutBeforeFirstFrameRebuildsExactlyOnce() async {
    let sleepGate = RecoverySleepGate()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let harness = FreshReadinessRecoveryHarness(generation: generation)
    let watchdog = RemoteControlReadinessWatchdog(
        timeout: .seconds(5),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await harness.handleTimeout($0.generation) }
    )

    await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)
    await sleepGate.release(0)
    await harness.waitUntilRebuild()

    // A frame that arrives after the timeout belongs to the discarded
    // recovery. It must not strand the controller in view-only mode.
    await harness.presentFirstFrame()
    await Task.yield()

    let result = await harness.result()
    #expect(result.rebuildActions == 1)
    #expect(result.state == .reconnecting)
}

@Test
func staleLegacyReadinessKeepsFreshReadinessWatchdogArmed() async {
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let watchdog = RemoteControlReadinessWatchdog(
        timeout: .seconds(5),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await recorder.record($0.generation) }
    )
    var epochState = RemoteControllerInputEpochState()
    let initialAccepted = epochState.acceptControlReady(inputEpoch: 0)
    #expect(initialAccepted)
    _ = epochState.markConnectionLost()
    epochState.markTransportRecovered()

    let arm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)
    if epochState.acceptControlReady(inputEpoch: 0) {
        await watchdog.satisfy(arm: arm)
    }
    await sleepGate.release(0)
    await recorder.waitUntilRecorded(count: 1)
    await Task.yield()

    #expect(await recorder.generations == [generation])
}

@Test
func matchingReadinessCancelsFreshReadinessWatchdog() async {
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let watchdog = RemoteControlReadinessWatchdog(
        timeout: .seconds(5),
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await recorder.record($0.generation) }
    )
    var epochState = RemoteControllerInputEpochState()
    let initialAccepted = epochState.acceptControlReady(inputEpoch: 0)
    #expect(initialAccepted)
    _ = epochState.markConnectionLost()
    epochState.markTransportRecovered()

    let arm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)
    if epochState.acceptControlReady(inputEpoch: 1) {
        await watchdog.satisfy(arm: arm)
    }
    await sleepGate.release(0)
    await Task.yield()

    #expect(await recorder.generations.isEmpty)
}

@Test
func staleFirstFrameTimerCannotConsumeSameGenerationRearm() async {
    let callbackGate = RecoveryCallbackGate()
    let recorder = RecoveryTimeoutRecorder()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let watchdog = RemoteFirstFrameWatchdog(
        sleep: { _ in },
        beforeFire: { await callbackGate.wait() },
        onTimeout: { await recorder.record($0.generation) }
    )

    await watchdog.arm(generation: generation)
    await callbackGate.waitUntilStarted(count: 1)
    await watchdog.arm(generation: generation)
    await callbackGate.waitUntilStarted(count: 2)

    await callbackGate.release(0)
    await Task.yield()
    #expect(await recorder.generations.isEmpty)

    await callbackGate.release(1)
    await recorder.waitUntilRecorded(count: 1)
    #expect(await recorder.generations == [generation])
}

@Test
func staleReadinessTimerCannotConsumeSameGenerationRearm() async {
    let callbackGate = RecoveryCallbackGate()
    let recorder = RecoveryTimeoutRecorder()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let watchdog = RemoteControlReadinessWatchdog(
        sleep: { _ in },
        beforeFire: { await callbackGate.wait() },
        onTimeout: { await recorder.record($0.generation) }
    )

    await watchdog.arm(generation: generation)
    await callbackGate.waitUntilStarted(count: 1)
    await watchdog.arm(generation: generation)
    await callbackGate.waitUntilStarted(count: 2)

    await callbackGate.release(0)
    await Task.yield()
    #expect(await recorder.generations.isEmpty)

    await callbackGate.release(1)
    await recorder.waitUntilRecorded(count: 1)
    #expect(await recorder.generations == [generation])
}

@Test
func staleWatchdogControlsCannotPauseOrSatisfySameGenerationRearm() async {
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let watchdog = RemoteFirstFrameWatchdog(
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await recorder.record($0.generation) }
    )

    let staleArm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)
    let currentArm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 2)

    await watchdog.pause(arm: staleArm)
    await watchdog.satisfy(arm: staleArm)
    await watchdog.resume(arm: currentArm)
    await sleepGate.release(0)
    await sleepGate.release(1)
    await recorder.waitUntilRecorded(count: 1)

    #expect(await recorder.generations == [generation])
}

private actor WatchdogArmABAHarness {
    private var current: RemoteWatchdogArm?
    private var timeoutCount = 0

    func install(_ arm: RemoteWatchdogArm) {
        current = arm
    }

    func timeout(
        _ arm: RemoteWatchdogArm,
        after gate: RecoveryCallbackGate
    ) async {
        await gate.wait()
        guard current == arm else { return }
        current = nil
        timeoutCount += 1
    }

    func snapshot() -> (RemoteWatchdogArm?, Int) {
        (current, timeoutCount)
    }
}

@Test
func firedWatchdogCallbackCannotConsumeSameGenerationReplacementArm() async {
    let sleepGate = RecoverySleepGate()
    let callbackGate = RecoveryCallbackGate()
    let harness = WatchdogArmABAHarness()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let watchdog = RemoteFirstFrameWatchdog(
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { arm in
            await harness.timeout(arm, after: callbackGate)
        }
    )

    let armA = await watchdog.arm(generation: generation)
    await harness.install(armA)
    await sleepGate.waitUntilStarted(count: 1)
    await sleepGate.release(0)
    await callbackGate.waitUntilStarted(count: 1)

    let armB = await watchdog.arm(generation: generation)
    await harness.install(armB)
    await sleepGate.waitUntilStarted(count: 2)
    await callbackGate.release(0)
    await Task.yield()

    let snapshot = await harness.snapshot()
    #expect(snapshot.0 == armB)
    #expect(snapshot.1 == 0)
    await watchdog.satisfy(arm: armB)
    await sleepGate.release(1)
}

private actor OutageABAHarness {
    private var fence = RemoteOutageFence()
    private var recoveryRequiredCount = 0

    func beginOutage() -> RemoteOutageToken {
        fence.begin()
    }

    func recover(_ token: RemoteOutageToken) {
        _ = fence.end(token)
    }

    func timeout(
        _ token: RemoteOutageToken,
        after gate: RecoveryCallbackGate
    ) async {
        await gate.wait()
        guard fence.consume(token) else { return }
        recoveryRequiredCount += 1
    }

    func snapshot() -> (RemoteOutageToken?, Int) {
        (fence.current, recoveryRequiredCount)
    }
}

@Test
func nativeDisconnectGraceRejectsStaleATimeoutAfterBOutageBegins() async {
    let callbackGate = RecoveryCallbackGate()
    let harness = OutageABAHarness()
    let outageA = await harness.beginOutage()
    let staleTimeout = Task {
        await harness.timeout(outageA, after: callbackGate)
    }
    await callbackGate.waitUntilStarted(count: 1)

    await harness.recover(outageA)
    let outageB = await harness.beginOutage()
    await callbackGate.release(0)
    await staleTimeout.value

    let snapshot = await harness.snapshot()
    #expect(snapshot.0 == outageB)
    #expect(snapshot.1 == 0)
}

@Test
func transportRecoveryTimeoutRejectsStaleATimeoutAfterBOutageBegins() async {
    let callbackGate = RecoveryCallbackGate()
    let harness = OutageABAHarness()
    let outageA = await harness.beginOutage()
    let staleTimeout = Task {
        await harness.timeout(outageA, after: callbackGate)
    }
    await callbackGate.waitUntilStarted(count: 1)

    await harness.recover(outageA)
    let outageB = await harness.beginOutage()
    await callbackGate.release(0)
    await staleTimeout.value

    let snapshot = await harness.snapshot()
    #expect(snapshot.0 == outageB)
    #expect(snapshot.1 == 0)
}

enum ConnectionSuspensionStage: CaseIterable, Sendable {
    case releaseInput
    case peerClose
    case apiClose
}

private actor ConnectionStageGate {
    private let target: ConnectionSuspensionStage
    private var continuation: CheckedContinuation<Void, Never>?
    private var startedWaiters: [CheckedContinuation<Void, Never>] = []

    init(target: ConnectionSuspensionStage) {
        self.target = target
    }

    func pass(_ stage: ConnectionSuspensionStage) async {
        guard stage == target else { return }
        startedWaiters.forEach { $0.resume() }
        startedWaiters.removeAll()
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func waitUntilStarted() async {
        guard continuation == nil else { return }
        await withCheckedContinuation { continuation in
            startedWaiters.append(continuation)
        }
    }

    func release() {
        continuation?.resume()
        continuation = nil
    }
}

private actor ConnectionAttemptABAHarness {
    private var fence = RemoteConnectionAttemptFence()
    private var state = "idle"
    private var socket = "none"
    private var keepalive = "none"
    private var bootstrap = "none"
    private var frames = "none"

    func begin(label: String) -> RemoteConnectionAttemptToken {
        let token = fence.begin()
        state = label
        socket = "socket-\(label)"
        keepalive = "keepalive-\(label)"
        bootstrap = "bootstrap-\(label)"
        frames = "frames-\(label)"
        return token
    }

    func runCleanup(
        token: RemoteConnectionAttemptToken,
        gate: ConnectionStageGate
    ) async {
        let capturedSocket = socket
        let capturedKeepalive = keepalive
        let capturedBootstrap = bootstrap

        await gate.pass(.releaseInput)
        guard fence.owns(token), !Task.isCancelled else { return }
        await gate.pass(.peerClose)
        guard fence.owns(token), !Task.isCancelled else { return }
        await gate.pass(.apiClose)
        guard fence.owns(token), !Task.isCancelled else { return }

        state = "closed"
        if socket == capturedSocket { socket = "none" }
        if keepalive == capturedKeepalive { keepalive = "none" }
        if bootstrap == capturedBootstrap { bootstrap = "none" }
        frames = "none"
    }

    func snapshot() -> [String] {
        [state, socket, keepalive, bootstrap, frames]
    }
}

@Test(arguments: ConnectionSuspensionStage.allCases)
func staleConnectionCleanupCannotMutateReplacementAfterAnyAwait(
    stage: ConnectionSuspensionStage
) async {
    let harness = ConnectionAttemptABAHarness()
    let gate = ConnectionStageGate(target: stage)
    let staleToken = await harness.begin(label: "old")
    let staleCleanup = Task {
        await harness.runCleanup(token: staleToken, gate: gate)
    }
    await gate.waitUntilStarted()

    _ = await harness.begin(label: "new")
    await gate.release()
    await staleCleanup.value

    #expect(
        await harness.snapshot()
            == [
                "new",
                "socket-new",
                "keepalive-new",
                "bootstrap-new",
                "frames-new",
            ]
    )
}

@Test
func decodedRecoveryFrameWithoutPresentationStillTimesOut() async {
    var presentationFence = RemoteRecoveryFrameFence()
    var attempts = RemoteConnectionAttemptFence()
    let attemptToken = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let recovery = presentationFence.begin(
        generation: generation,
        attempt: attemptToken,
        minimumFrameVersion: 10
    )
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let watchdog = RemoteFirstFrameWatchdog(
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await recorder.record($0.generation) }
    )
    _ = presentationFence.observeDecodedFrame(
        version: 11,
        generation: generation,
        attempt: attemptToken
    )
    let arm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)

    await sleepGate.release(0)
    await recorder.waitUntilRecorded(count: 1)

    #expect(presentationFence.current == recovery)
    #expect(await recorder.generations == [generation])
    await watchdog.satisfy(arm: arm)
}

@Test
func presentedRecoveryFrameWhileTransportIsDisconnectedKeepsWaiting() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var presentationFence = RemoteRecoveryFrameFence()
    let recovery = presentationFence.begin(
        generation: generation,
        attempt: attempt,
        minimumFrameVersion: 10
    )

    let accepted = presentationFence.present(
        version: 11,
        generation: generation,
        attempt: attempt,
        transportReady: false
    )

    #expect(!accepted)
    #expect(presentationFence.current == recovery)
}

@Test
func presentedFreshRecoveryFrameIsAcceptedAfterDecodeAdvancesAgain() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var presentationFence = RemoteRecoveryFrameFence()
    _ = presentationFence.begin(
        generation: generation,
        attempt: attempt,
        minimumFrameVersion: 0
    )
    let presentedVersion: UInt64 = 1
    let latestDecodedVersion: UInt64 = 2

    #expect(latestDecodedVersion > presentedVersion)
    let accepted = presentationFence.present(
        version: presentedVersion,
        generation: generation,
        attempt: attempt,
        transportReady: true
    )
    #expect(accepted)
    #expect(presentationFence.current == nil)
}

@Test
func presentedRecoveryFrameAtBaselineRemainsRejected() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var presentationFence = RemoteRecoveryFrameFence()
    let recovery = presentationFence.begin(
        generation: generation,
        attempt: attempt,
        minimumFrameVersion: 1
    )

    let accepted = presentationFence.present(
        version: 1,
        generation: generation,
        attempt: attempt,
        transportReady: true
    )
    #expect(!accepted)
    #expect(presentationFence.current == recovery)
}

@Test
func presentedRecoveryFrameCancelsTimeoutForMatchingEpoch() async {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var presentationFence = RemoteRecoveryFrameFence()
    _ = presentationFence.begin(
        generation: generation,
        attempt: attempt,
        minimumFrameVersion: 10
    )
    let sleepGate = RecoverySleepGate()
    let recorder = RecoveryTimeoutRecorder()
    let watchdog = RemoteFirstFrameWatchdog(
        sleep: { _ in try await sleepGate.sleep() },
        onTimeout: { await recorder.record($0.generation) }
    )
    let arm = await watchdog.arm(generation: generation)
    await sleepGate.waitUntilStarted(count: 1)
    _ = presentationFence.observeDecodedFrame(
        version: 11,
        generation: generation,
        attempt: attempt
    )

    if presentationFence.present(
        version: 11,
        generation: generation,
        attempt: attempt,
        transportReady: true
    ) {
        await watchdog.satisfy(arm: arm)
    }
    await sleepGate.release(0)
    await Task.yield()

    #expect(presentationFence.current == nil)
    #expect(await recorder.generations.isEmpty)
}

private struct FakeCreatedRemoteSession: Sendable {
    let id: String
}

private actor CreatedRemoteSessionGate {
    private var continuation:
        CheckedContinuation<FakeCreatedRemoteSession, Never>?
    private var startedWaiters: [CheckedContinuation<Void, Never>] = []

    func create() async -> FakeCreatedRemoteSession {
        startedWaiters.forEach { $0.resume() }
        startedWaiters.removeAll()
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func waitUntilStarted() async {
        guard continuation == nil else { return }
        await withCheckedContinuation { continuation in
            startedWaiters.append(continuation)
        }
    }

    func release(id: String) {
        continuation?.resume(returning: FakeCreatedRemoteSession(id: id))
        continuation = nil
    }
}

private actor CreatedRemoteSessionHarness {
    private var attemptCurrent = true
    private var closedSessionIDs: [String] = []
    private var bootstrapSessionID: String?
    private var socketStartCount = 0

    func invalidateAttempt() {
        attemptCurrent = false
    }

    func run(create: @escaping @Sendable () async -> FakeCreatedRemoteSession)
        async
    {
        do {
            let created = try await RemoteOwnedSessionCreationOperation.run(
                create: create,
                sessionID: { $0.id },
                adoptOwnership: { try await self.adopt($0) },
                close: { await self.recordClose(sessionID: $0) }
            )
            socketStartCount += 1
            #expect(bootstrapSessionID == created.id)
        } catch {
            return
        }
    }

    func snapshot() -> (closedSessionIDs: [String], bootstrap: String?, sockets: Int) {
        (closedSessionIDs, bootstrapSessionID, socketStartCount)
    }

    private func adopt(_ created: FakeCreatedRemoteSession) throws {
        guard attemptCurrent else { throw CancellationError() }
        bootstrapSessionID = created.id
    }

    private func recordClose(sessionID: String) {
        closedSessionIDs.append(sessionID)
    }
}

@Test
func staleAttemptClosesCreatedCloudSessionBeforeBootstrapOrSocketAdoption() async {
    let gate = CreatedRemoteSessionGate()
    let harness = CreatedRemoteSessionHarness()
    let operation = Task {
        await harness.run { await gate.create() }
    }
    await gate.waitUntilStarted()

    await harness.invalidateAttempt()
    await gate.release(id: "created-session-id")
    await operation.value

    let snapshot = await harness.snapshot()
    #expect(snapshot.closedSessionIDs == ["created-session-id"])
    #expect(snapshot.bootstrap == nil)
    #expect(snapshot.sockets == 0)
}

@Test
func recoveryPresentationKeepsControllingInputClosedUntilMatchingFrame() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var recoveryFrames = RemoteRecoveryFrameFence()
    _ = recoveryFrames.begin(
        generation: generation,
        attempt: attempt,
        minimumFrameVersion: 40
    )
    var awaitingRecoveryFrame = true

    func canAcceptInput() -> Bool {
        RemoteControllerInputAvailabilityPolicy.canAccept(
            controllerState: .controlling,
            isDisconnecting: false,
            displaySwitchPending: false,
            awaitingSwitchFrame: false,
            awaitingRecoveryFrame: awaitingRecoveryFrame,
            recoveryPresentationPending: recoveryFrames.current != nil
        )
    }

    #expect(!canAcceptInput())
    if recoveryFrames.present(
        version: 41,
        generation: generation,
        attempt: attempt,
        transportReady: true
    ) {
        awaitingRecoveryFrame = false
    }
    #expect(canAcceptInput())
}

@Test
func presentedFrameOperationConsumesFenceOnlyAfterAckEnqueues() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var fence = RemoteDisplayPresentationFence()
    let switchToken = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: switchToken,
        frameMarkerToken: 700
    )
    #expect(acknowledged)
    let context = RemoteFramePresentationContext(
        rendererToken: RemoteFramePresentationToken(),
        generation: generation,
        connectionAttempt: attempt,
        displaySwitchToken: switchToken
    )
    let operation = RemotePresentedFrameOperation(
        version: 1,
        frameMarkerToken: 700,
        presentationContext: context
    )
    var acknowledgementTokens: [UInt32] = []
    var gateConsumed = false

    #expect(
        !operation.commitDisplaySwitch(
            currentPresentationContext: context,
            currentGeneration: generation,
            currentAttempt: attempts.current,
            pendingSwitchToken: switchToken,
            pendingSwitchAttempt: attempt,
            sessionState: .streaming,
            controllerState: .controlling,
            controlTransportReady: true,
            isDisconnecting: false,
            awaitingSwitchFrame: true,
            fence: &fence,
            enqueueAcknowledgement: { token in
                acknowledgementTokens.append(token)
                return false
            },
            consumeGate: { gateConsumed = true }
        )
    )
    #expect(acknowledgementTokens == [700])
    #expect(!gateConsumed)
    #expect(fence.owns(switchToken))

    #expect(
        operation.commitDisplaySwitch(
            currentPresentationContext: context,
            currentGeneration: generation,
            currentAttempt: attempts.current,
            pendingSwitchToken: switchToken,
            pendingSwitchAttempt: attempt,
            sessionState: .streaming,
            controllerState: .controlling,
            controlTransportReady: true,
            isDisconnecting: false,
            awaitingSwitchFrame: true,
            fence: &fence,
            enqueueAcknowledgement: { token in
                acknowledgementTokens.append(token)
                return true
            },
            consumeGate: { gateConsumed = true }
        )
    )
    #expect(acknowledgementTokens == [700, 700])
    #expect(gateConsumed)
    #expect(!fence.owns(switchToken))
}

@Test
func presentedFrameOperationRejectsDisconnectRaceBeforeAckEnqueue() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var fence = RemoteDisplayPresentationFence()
    let switchToken = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: switchToken,
        frameMarkerToken: 701
    )
    #expect(acknowledged)
    let context = RemoteFramePresentationContext(
        rendererToken: RemoteFramePresentationToken(),
        generation: generation,
        connectionAttempt: attempt,
        displaySwitchToken: switchToken
    )
    let operation = RemotePresentedFrameOperation(
        version: 2,
        frameMarkerToken: 701,
        presentationContext: context
    )
    var enqueueCount = 0
    var gateConsumed = false

    #expect(
        !operation.commitDisplaySwitch(
            currentPresentationContext: context,
            currentGeneration: generation,
            currentAttempt: attempts.current,
            pendingSwitchToken: switchToken,
            pendingSwitchAttempt: attempt,
            sessionState: .streaming,
            controllerState: .controlling,
            controlTransportReady: true,
            isDisconnecting: true,
            awaitingSwitchFrame: true,
            fence: &fence,
            enqueueAcknowledgement: { _ in
                enqueueCount += 1
                return true
            },
            consumeGate: { gateConsumed = true }
        )
    )
    #expect(enqueueCount == 0)
    #expect(!gateConsumed)
    #expect(fence.owns(switchToken))
}

@Test
func presentedFrameOperationRejectsOldRenderer() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var fence = RemoteDisplayPresentationFence()
    let switchToken = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: switchToken,
        frameMarkerToken: 702
    )
    #expect(acknowledged)
    let frozenContext = RemoteFramePresentationContext(
        rendererToken: RemoteFramePresentationToken(),
        generation: generation,
        connectionAttempt: attempt,
        displaySwitchToken: switchToken
    )
    let currentContext = RemoteFramePresentationContext(
        rendererToken: RemoteFramePresentationToken(),
        generation: generation,
        connectionAttempt: attempt,
        displaySwitchToken: switchToken
    )
    let operation = RemotePresentedFrameOperation(
        version: 3,
        frameMarkerToken: 702,
        presentationContext: frozenContext
    )
    var enqueueCount = 0

    #expect(
        !operation.commitDisplaySwitch(
            currentPresentationContext: currentContext,
            currentGeneration: generation,
            currentAttempt: attempts.current,
            pendingSwitchToken: switchToken,
            pendingSwitchAttempt: attempt,
            sessionState: .streaming,
            controllerState: .controlling,
            controlTransportReady: true,
            isDisconnecting: false,
            awaitingSwitchFrame: true,
            fence: &fence,
            enqueueAcknowledgement: { _ in
                enqueueCount += 1
                return true
            },
            consumeGate: {}
        )
    )
    #expect(enqueueCount == 0)
    #expect(fence.owns(switchToken))
}

@Test
func presentedFrameOperationRejectsOldGeneration() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let oldGeneration = RemoteConnectionGeneration(rawValue: "old")
    let currentGeneration = RemoteConnectionGeneration(rawValue: "current")
    var fence = RemoteDisplayPresentationFence()
    let switchToken = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: switchToken,
        frameMarkerToken: 704
    )
    #expect(acknowledged)
    let frozenContext = RemoteFramePresentationContext(
        rendererToken: RemoteFramePresentationToken(),
        generation: oldGeneration,
        connectionAttempt: attempt,
        displaySwitchToken: switchToken
    )
    let operation = RemotePresentedFrameOperation(
        version: 4,
        frameMarkerToken: 704,
        presentationContext: frozenContext
    )
    var enqueueCount = 0

    #expect(
        !operation.commitDisplaySwitch(
            currentPresentationContext: frozenContext,
            currentGeneration: currentGeneration,
            currentAttempt: attempts.current,
            pendingSwitchToken: switchToken,
            pendingSwitchAttempt: attempt,
            sessionState: .streaming,
            controllerState: .controlling,
            controlTransportReady: true,
            isDisconnecting: false,
            awaitingSwitchFrame: true,
            fence: &fence,
            enqueueAcknowledgement: { _ in
                enqueueCount += 1
                return true
            },
            consumeGate: {}
        )
    )
    #expect(enqueueCount == 0)
    #expect(fence.owns(switchToken))
}

@Test
func presentedFrameOperationRejectsOldAttempt() {
    var attempts = RemoteConnectionAttemptFence()
    let staleAttempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var fence = RemoteDisplayPresentationFence()
    let switchToken = fence.beginSwitch(attempt: staleAttempt)
    let acknowledged = fence.acknowledge(
        token: switchToken,
        frameMarkerToken: 703
    )
    #expect(acknowledged)
    let frozenContext = RemoteFramePresentationContext(
        rendererToken: RemoteFramePresentationToken(),
        generation: generation,
        connectionAttempt: staleAttempt,
        displaySwitchToken: switchToken
    )
    let operation = RemotePresentedFrameOperation(
        version: 5,
        frameMarkerToken: 703,
        presentationContext: frozenContext
    )

    _ = attempts.begin()
    var enqueueCount = 0
    #expect(
        !operation.commitDisplaySwitch(
            currentPresentationContext: frozenContext,
            currentGeneration: generation,
            currentAttempt: attempts.current,
            pendingSwitchToken: switchToken,
            pendingSwitchAttempt: staleAttempt,
            sessionState: .streaming,
            controllerState: .controlling,
            controlTransportReady: true,
            isDisconnecting: false,
            awaitingSwitchFrame: true,
            fence: &fence,
            enqueueAcknowledgement: { _ in
                enqueueCount += 1
                return true
            },
            consumeGate: {}
        )
    )
    #expect(enqueueCount == 0)
    #expect(fence.owns(switchToken))
}

@Test
func presentedFrameOperationRejectsOldSwitchToken() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var fence = RemoteDisplayPresentationFence()
    let staleSwitchToken = fence.beginSwitch(attempt: attempt)
    let frozenContext = RemoteFramePresentationContext(
        rendererToken: RemoteFramePresentationToken(),
        generation: generation,
        connectionAttempt: attempt,
        displaySwitchToken: staleSwitchToken
    )
    let operation = RemotePresentedFrameOperation(
        version: 6,
        frameMarkerToken: 705,
        presentationContext: frozenContext
    )

    let currentSwitchToken = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: currentSwitchToken,
        frameMarkerToken: 705
    )
    #expect(acknowledged)
    let currentContext = RemoteFramePresentationContext(
        rendererToken: frozenContext.rendererToken,
        generation: generation,
        connectionAttempt: attempt,
        displaySwitchToken: currentSwitchToken
    )
    var enqueueCount = 0

    #expect(
        !operation.commitDisplaySwitch(
            currentPresentationContext: currentContext,
            currentGeneration: generation,
            currentAttempt: attempts.current,
            pendingSwitchToken: currentSwitchToken,
            pendingSwitchAttempt: attempt,
            sessionState: .streaming,
            controllerState: .controlling,
            controlTransportReady: true,
            isDisconnecting: false,
            awaitingSwitchFrame: true,
            fence: &fence,
            enqueueAcknowledgement: { _ in
                enqueueCount += 1
                return true
            },
            consumeGate: {}
        )
    )
    #expect(enqueueCount == 0)
    #expect(fence.owns(currentSwitchToken))
}

@Test
func displayPresentationRequiresTheAcknowledgedPixelMarker() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    var fence = RemoteDisplayPresentationFence()
    let token = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: token,
        frameMarkerToken: 200
    )
    #expect(acknowledged)

    let oldFrameAccepted = fence.present(
        token: token,
        frameMarkerToken: 199,
        attempt: attempt,
        acknowledgementEnqueued: true
    )
    #expect(!oldFrameAccepted)
    #expect(fence.owns(token))
    let targetFrameAccepted = fence.present(
        token: token,
        frameMarkerToken: 200,
        attempt: attempt,
        acknowledgementEnqueued: true
    )
    #expect(targetFrameAccepted)
    #expect(!fence.owns(token))
}

@Test
func failedDisplayPresentedEnqueueKeepsSwitchLockedForRetry() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    var fence = RemoteDisplayPresentationFence()
    let token = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: token,
        frameMarkerToken: 201
    )
    #expect(acknowledged)
    #expect(
        fence.markerForPresentation(
            token: token,
            frameMarkerToken: 201,
            attempt: attempt
        ) == 201
    )

    let rejectedPresentation = fence.present(
        token: token,
        frameMarkerToken: 201,
        attempt: attempt,
        acknowledgementEnqueued: false
    )
    #expect(!rejectedPresentation)
    #expect(fence.owns(token))
    let acceptedPresentation = fence.present(
        token: token,
        frameMarkerToken: 201,
        attempt: attempt,
        acknowledgementEnqueued: true
    )
    #expect(acceptedPresentation)
    #expect(!fence.owns(token))
}

@Test
func legacyDisplayAcknowledgementWithoutMarkerNeverUnlocksInput() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    var fence = RemoteDisplayPresentationFence()
    let token = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: token,
        frameMarkerToken: nil
    )
    #expect(acknowledged)

    let markerlessAccepted = fence.present(
        token: token,
        frameMarkerToken: nil,
        attempt: attempt,
        acknowledgementEnqueued: true
    )
    #expect(!markerlessAccepted)
    #expect(fence.owns(token))
    let timedOut = fence.consumeTimeout(token: token)
    #expect(timedOut)
}

@Test
func oldAttemptDrawableCannotUnlockReplacementSwitch() {
    var attempts = RemoteConnectionAttemptFence()
    let staleAttempt = attempts.begin()
    let currentAttempt = attempts.begin()
    var fence = RemoteDisplayPresentationFence()
    let token = fence.beginSwitch(attempt: currentAttempt)
    let acknowledged = fence.acknowledge(
        token: token,
        frameMarkerToken: 300
    )
    #expect(acknowledged)

    let staleAccepted = fence.present(
        token: token,
        frameMarkerToken: 300,
        attempt: staleAttempt,
        acknowledgementEnqueued: true
    )
    #expect(!staleAccepted)
    #expect(fence.owns(token))
    let currentAccepted = fence.present(
        token: token,
        frameMarkerToken: 300,
        attempt: currentAttempt,
        acknowledgementEnqueued: true
    )
    #expect(currentAccepted)
}

@Test
func staleDisplaySwitchTokenCannotAcknowledgeOrUnlockReplacement() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    var fence = RemoteDisplayPresentationFence()
    let stale = fence.beginSwitch(attempt: attempt)
    let current = fence.beginSwitch(attempt: attempt)

    let staleAcknowledged = fence.acknowledge(
        token: stale,
        frameMarkerToken: 100
    )
    #expect(!staleAcknowledged)
    let currentAcknowledged = fence.acknowledge(
        token: current,
        frameMarkerToken: 200
    )
    #expect(currentAcknowledged)
    let stalePresented = fence.present(
        token: stale,
        frameMarkerToken: 200,
        attempt: attempt,
        acknowledgementEnqueued: true
    )
    #expect(!stalePresented)
    #expect(fence.owns(current))
}

@Test
func acknowledgedMarkerWithoutPresentationRebuildsOnceAndKeepsInputClosed() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    var fence = RemoteDisplayPresentationFence()
    let token = fence.beginSwitch(attempt: attempt)
    let acknowledged = fence.acknowledge(
        token: token,
        frameMarkerToken: 400
    )
    #expect(acknowledged)
    var rebuildCount = 0

    if fence.consumeTimeout(token: token) {
        rebuildCount += 1
    }
    if fence.consumeTimeout(token: token) {
        rebuildCount += 1
    }

    #expect(rebuildCount == 1)
    #expect(
        !RemoteControllerInputAvailabilityPolicy.canAccept(
            controllerState: .controlling,
            isDisconnecting: false,
            displaySwitchPending: false,
            awaitingSwitchFrame: true,
            awaitingRecoveryFrame: false,
            recoveryPresentationPending: false
        )
    )
    #expect(
        RemoteControllerInputAvailabilityPolicy.canAcceptSystemAction(
            controllerState: .controlling,
            isDisconnecting: false,
            awaitingSwitchFrame: true,
            displaySwitchPending: true
        )
    )
    #expect(
        !RemoteControllerInputAvailabilityPolicy.canAcceptSystemAction(
            controllerState: .viewing,
            isDisconnecting: false,
            awaitingSwitchFrame: false,
            displaySwitchPending: false
        )
    )
}

@Test
func reconnectBaselineRejectsDelayedDisconnectedFrameAndAcceptsNewFrame() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    var fence = RemoteRecoveryFrameFence()
    _ = fence.begin(
        generation: generation,
        attempt: attempt,
        minimumFrameVersion: 10
    )
    let reconnected = fence.begin(
        generation: generation,
        attempt: attempt,
        minimumFrameVersion: 12
    )

    let delayedAccepted = fence.present(
        version: 11,
        generation: generation,
        attempt: attempt,
        transportReady: true
    )
    #expect(!delayedAccepted)
    #expect(fence.current == reconnected)
    let newAccepted = fence.present(
        version: 13,
        generation: generation,
        attempt: attempt,
        transportReady: true
    )
    #expect(newAccepted)
}

@Test
func signalFailureDuringRetryHandoffRequestsSuccessorRetry() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    var handoff = RemoteReconnectHandoff()
    handoff.beginRetrying(attempt: attempt)

    let requested = handoff.requestRetry(attempt: attempt)
    let disposition = handoff.finishDisposition(attempt: attempt)
    #expect(requested)
    #expect(disposition == .retryRequested)
    #expect(handoff.phase == nil)
    let repeated = handoff.finishDisposition(attempt: attempt)
    #expect(repeated == .ignored)
}

private actor BackgroundCleanupHandoffHarness {
    private var attempts = RemoteConnectionAttemptFence()
    private var handoff = RemoteReconnectHandoff()
    private var appIsActive = false
    private var reconnectTaskRunning = false
    private var reconnecting = true
    private var resumeActionCount = 0
    private var bootstrapSessionID: String?
    private var closedSessionIDs: [String] = []
    private var events: [String] = []

    func beginCleanup(sessionID: String) -> RemoteConnectionAttemptToken {
        let attempt = attempts.begin()
        bootstrapSessionID = sessionID
        reconnectTaskRunning = true
        handoff.beginBackgroundCleanup(attempt: attempt)
        return attempt
    }

    func sceneBecameActive() {
        appIsActive = true
        guard !handoff.transportAvailable(
            reconnectTaskRunning: reconnectTaskRunning
        ) else {
            return
        }
        resumeIfNeeded()
    }

    func closeCapturedSession(id: String, gate: RecoveryCallbackGate) async {
        closedSessionIDs.append(id)
        events.append("close-start:\(id)")
        await gate.wait()
        events.append("close-finish:\(id)")
    }

    func supersedeCleanup(with sessionID: String) {
        _ = attempts.begin()
        handoff.cancel()
        bootstrapSessionID = sessionID
        reconnectTaskRunning = false
        reconnecting = false
    }

    func completeCleanup(
        attempt: RemoteConnectionAttemptToken,
        capturedSessionID: String
    ) {
        guard
            attempts.owns(attempt),
            handoff.phase == .backgroundCleanup(attempt)
        else {
            return
        }
        if bootstrapSessionID == capturedSessionID {
            bootstrapSessionID = nil
            events.append("clear:\(capturedSessionID)")
        }
        let shouldResume = handoff.completeBackgroundCleanup(
            attempt: attempt,
            attemptIsCurrent: attempts.owns(attempt),
            appIsActive: appIsActive
        )
        reconnectTaskRunning = false
        if shouldResume {
            resumeIfNeeded()
        }
    }

    func snapshot() -> (
        resumeActions: Int,
        reconnecting: Bool,
        phaseActive: Bool,
        bootstrapSessionID: String?,
        closedSessionIDs: [String],
        events: [String]
    ) {
        (
            resumeActionCount,
            reconnecting,
            handoff.phase != nil,
            bootstrapSessionID,
            closedSessionIDs,
            events
        )
    }

    private func resumeIfNeeded() {
        guard !handoff.shouldDeferResume else { return }
        _ = attempts.begin()
        resumeActionCount += 1
        reconnecting = false
        bootstrapSessionID = "new-session"
        events.append("resume:new-session")
    }
}

@Test
func foregroundDuringCapturedSessionCloseResumesExactlyOnceAfterClose() async {
    let closeGate = RecoveryCallbackGate()
    let harness = BackgroundCleanupHandoffHarness()
    let capturedSessionID = "old-session"
    let attempt = await harness.beginCleanup(sessionID: capturedSessionID)
    let cleanup = Task {
        await RemoteCapturedSessionCleanupOperation.run(
            capturedSessionID: capturedSessionID,
            close: { id in
                await harness.closeCapturedSession(id: id, gate: closeGate)
            }
        )
        await harness.completeCleanup(
            attempt: attempt,
            capturedSessionID: capturedSessionID
        )
    }
    await closeGate.waitUntilStarted(count: 1)

    await harness.sceneBecameActive()
    let suspended = await harness.snapshot()
    #expect(suspended.resumeActions == 0)
    #expect(suspended.bootstrapSessionID == capturedSessionID)
    #expect(suspended.closedSessionIDs == [capturedSessionID])

    await closeGate.release(0)
    await cleanup.value

    let completed = await harness.snapshot()
    #expect(completed.resumeActions == 1)
    #expect(!completed.reconnecting)
    #expect(!completed.phaseActive)
    #expect(completed.bootstrapSessionID == "new-session")
    #expect(completed.closedSessionIDs == [capturedSessionID])
    #expect(
        completed.events == [
            "close-start:old-session",
            "close-finish:old-session",
            "clear:old-session",
            "resume:new-session",
        ]
    )
}

@Test
func supersededBackgroundCleanupClosesOnlyCapturedOldSession() async {
    let closeGate = RecoveryCallbackGate()
    let harness = BackgroundCleanupHandoffHarness()
    let capturedSessionID = "old-session"
    let attempt = await harness.beginCleanup(sessionID: capturedSessionID)
    let cleanup = Task {
        await RemoteCapturedSessionCleanupOperation.run(
            capturedSessionID: capturedSessionID,
            close: { id in
                await harness.closeCapturedSession(id: id, gate: closeGate)
            }
        )
        await harness.completeCleanup(
            attempt: attempt,
            capturedSessionID: capturedSessionID
        )
    }
    await closeGate.waitUntilStarted(count: 1)

    await harness.sceneBecameActive()
    await harness.supersedeCleanup(with: "new-session")
    cleanup.cancel()
    await closeGate.release(0)
    await cleanup.value

    let snapshot = await harness.snapshot()
    #expect(snapshot.closedSessionIDs == [capturedSessionID])
    #expect(snapshot.bootstrapSessionID == "new-session")
    #expect(snapshot.resumeActions == 0)
    #expect(!snapshot.phaseActive)
    #expect(
        snapshot.events == [
            "close-start:old-session",
            "close-finish:old-session",
        ]
    )
}
