#if os(macOS)
    import CoreVideo
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    private actor RecordingCaptureSession: HostCaptureSession {
        private(set) var startCount = 0
        private(set) var stopCount = 0
        private(set) var switchedTo: [String] = []
        private var frameHandler: HostCapturedFrameHandler?
        private var switchWaiters: [CheckedContinuation<Void, Never>] = []
        private var blockSwitch = false
        private var blockedSwitch: CheckedContinuation<Void, Never>?
        var switchError: Error?

        func start(
            profile: RemoteQualityProfile,
            frameHandler: @escaping HostCapturedFrameHandler,
            eventHandler: @escaping HostCaptureRuntimeEventHandler
        ) async throws -> HostDisplayGeometry {
            startCount += 1
            self.frameHandler = frameHandler
            return coordinatorDisplay
        }

        func switchDisplay(
            to displayId: String
        ) async throws -> HostDisplayGeometry {
            if let switchError {
                throw switchError
            }
            switchedTo.append(displayId)
            switchWaiters.forEach { $0.resume() }
            switchWaiters.removeAll()
            if blockSwitch {
                await withCheckedContinuation { blockedSwitch = $0 }
            }
            return HostDisplayGeometry(
                id: displayId,
                framePoints: .init(x: 800, y: 0, width: 800, height: 450),
                pixelWidth: 1_600,
                pixelHeight: 900
            )
        }

        func waitUntilSwitched() async {
            guard switchedTo.isEmpty else { return }
            await withCheckedContinuation { continuation in
                switchWaiters.append(continuation)
            }
        }

        func holdDisplaySwitch() { blockSwitch = true }

        func releaseDisplaySwitch() {
            blockSwitch = false
            blockedSwitch?.resume()
            blockedSwitch = nil
        }

        func emit(displayId: String, timestampNs: Int64) {
            let display = HostDisplayGeometry(
                id: displayId,
                framePoints: .init(x: 0, y: 0, width: 800, height: 450),
                pixelWidth: 1_600,
                pixelHeight: 900
            )
            frameHandler?(
                HostCapturedFrame(
                    pixelBuffer: makeTestPixelBuffer(),
                    timestampNs: timestampNs,
                    display: display
                )
            )
        }

        func armStallWatchdog() {}

        func stop() async {
            stopCount += 1
        }

        func setSwitchError(_ error: Error?) {
            switchError = error
        }

        func snapshot() -> (Int, Int) {
            (startCount, stopCount)
        }
    }

    private actor RecordingInputSession: HostInputSession {
        private(set) var applied: [RemoteInputEvent] = []
        private(set) var beginCount = 0
        private(set) var authorizeMicOnlyCount = 0
        private(set) var stopCount = 0
        private(set) var lastDisplay: HostDisplayGeometry?

        func begin(
            generation: RemoteConnectionGeneration,
            display: HostDisplayGeometry
        ) async {
            beginCount += 1
            lastDisplay = display
        }

        func authorizeForMicOnly(
            generation: RemoteConnectionGeneration
        ) async {
            authorizeMicOnlyCount += 1
        }

        func apply(
            _ event: RemoteInputEvent,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool {
            applied.append(event)
            return true
        }

        func stop() async {
            stopCount += 1
        }

        func snapshot() -> (Int, Int, Int) {
            (applied.count, beginCount, stopCount)
        }
    }

    private actor DisplaySwitchRecorder {
        private(set) var displays: [HostDisplayGeometry] = []
        private(set) var frameMarkerTokens: [UInt32] = []

        func record(
            _ display: HostDisplayGeometry,
            frameMarkerToken: UInt32
        ) {
            displays.append(display)
            frameMarkerTokens.append(frameMarkerToken)
        }
    }

    private final class NativeFrameSubmissionRecorder: @unchecked Sendable {
        struct Submission: Equatable {
            let displayId: String
            let frameMarkerToken: UInt32?
        }

        private struct PendingCompletion: @unchecked Sendable {
            let token: UInt32?
            let callback: @Sendable (UInt32) -> Void
        }

        private let lock = NSLock()
        private var submissions: [Submission] = []
        private var completions: [PendingCompletion] = []

        var values: [Submission] { lock.withLock { submissions } }

        func submit(
            _ frame: HostCapturedFrame,
            frameMarkerToken: UInt32?,
            onEncoded: @escaping @Sendable (UInt32) -> Void
        ) {
            lock.withLock {
                submissions.append(
                    .init(
                        displayId: frame.display.id,
                        frameMarkerToken: frameMarkerToken
                    )
                )
                completions.append(
                    .init(token: frameMarkerToken, callback: onEncoded)
                )
            }
        }

        func completeSubmission(
            at index: Int,
            reporting reportedToken: UInt32? = nil
        ) {
            let completion = lock.withLock { completions[index] }
            if let token = completion.token {
                completion.callback(reportedToken ?? token)
            }
        }
    }

    private actor CloseRecorder {
        private(set) var count = 0

        func close() {
            count += 1
        }
    }

    private let coordinatorDisplay = HostDisplayGeometry(
        id: "display-a",
        framePoints: .init(x: 0, y: 0, width: 800, height: 450),
        pixelWidth: 1_600,
        pixelHeight: 900
    )

    private func makeTestPixelBuffer() -> CVPixelBuffer {
        var pixelBuffer: CVPixelBuffer?
        let status = CVPixelBufferCreate(
            kCFAllocatorDefault,
            2,
            2,
            kCVPixelFormatType_32BGRA,
            nil,
            &pixelBuffer
        )
        precondition(status == kCVReturnSuccess)
        return pixelBuffer!
    }

    @Test
    func queuedOldCaptureEpochCannotBeRelabeledAsTheTargetDisplay() {
        let old = HostCaptureOutputEpoch(display: coordinatorDisplay)
        let target = HostCaptureOutputEpoch(
            display: HostDisplayGeometry(
                id: "display-b",
                framePoints: .init(x: 800, y: 0, width: 800, height: 450),
                pixelWidth: 1_600,
                pixelHeight: 900
            )
        )

        old.deactivate()

        #expect(old.activeDisplay == nil)
        #expect(target.activeDisplay?.id == "display-b")
    }

    @Test
    func inputIsAcceptedOnlyWhileStreamingForTheCurrentGeneration() async throws {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let coordinator = HostSessionCoordinator(
            capture: capture,
            input: input
        )
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await coordinator.authorize(generation: generation)

        #expect(
            try await !coordinator.receive(
                .button(sequence: 1, button: .left, isDown: true),
                generation: generation
            )
        )
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .responsive,
            generation: generation
        )
        #expect(
            try await coordinator.receive(
                .button(sequence: 2, button: .left, isDown: true),
                generation: generation
            )
        )
        #expect(
            try await !coordinator.receive(
                .button(sequence: 3, button: .left, isDown: false),
                generation: .init(rawValue: "stale")
            )
        )
        #expect(await input.snapshot().0 == 1)
        #expect(await capture.snapshot().0 == 1)
    }

    @Test
    func captureCanStartBeforeIceWithoutOpeningInput() async throws {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let coordinator = HostSessionCoordinator(
            capture: capture,
            input: input
        )
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await coordinator.authorize(generation: generation)

        try await coordinator.startCapture(
            profile: .responsive,
            generation: generation
        )
        #expect(await capture.snapshot().0 == 1)
        #expect(
            try await !coordinator.receive(
                .button(sequence: 1, button: .left, isDown: true),
                generation: generation
            )
        )
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .responsive,
            generation: generation
        )
        #expect(await capture.snapshot().0 == 1)
        #expect(
            try await coordinator.receive(
                .button(sequence: 2, button: .left, isDown: true),
                generation: generation
            )
        )
        #expect(await input.snapshot().0 == 1)
    }

    @Test
    func disconnectAlwaysStopsCaptureReleasesInputAndClosesTransport() async throws {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let closeRecorder = CloseRecorder()
        let coordinator = HostSessionCoordinator(
            capture: capture,
            input: input,
            closeTransport: {
                await closeRecorder.close()
            }
        )
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await coordinator.authorize(generation: generation)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .balanced,
            generation: generation
        )

        await coordinator.disconnect(reason: .normal)
        await coordinator.disconnect(reason: .normal)

        #expect(await capture.snapshot() == (1, 1))
        #expect(await input.snapshot().2 == 1)
        #expect(await closeRecorder.count == 1)
        #expect(await coordinator.state == .closed)
    }

    @Test
    func connectionLossPausesInputUntilTheNewMediaPathStreams() async throws {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let coordinator = HostSessionCoordinator(
            capture: capture,
            input: input
        )
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await coordinator.authorize(generation: generation)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .balanced,
            generation: generation
        )
        try await coordinator.markConnectionLost(generation: generation)

        #expect(
            try await !coordinator.receive(
                .pointerMove(sequence: 1, dx: 1, dy: 1),
                generation: generation
            )
        )
        #expect(await input.snapshot().2 == 1)

        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .balanced,
            generation: generation
        )
        #expect(
            try await coordinator.receive(
                .pointerMove(sequence: 2, dx: 1, dy: 1)
                    .stamped(inputEpoch: 1),
                generation: generation
            )
        )
        #expect(await capture.snapshot().0 == 1)
    }

    @Test
    func transportRecoveryFencesOldReliableInputAndAcceptsFreshEpoch()
        async throws
    {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let coordinator = HostSessionCoordinator(
            capture: capture,
            input: input
        )
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await coordinator.authorize(generation: generation)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .balanced,
            generation: generation
        )

        #expect(await coordinator.currentInputEpoch == 0)
        #expect(
            try await coordinator.receive(
                .button(sequence: 1, button: .left, isDown: true),
                generation: generation
            )
        )

        try await coordinator.markConnectionLost(generation: generation)
        try await coordinator.markConnectionLost(generation: generation)
        #expect(await coordinator.currentInputEpoch == 1)
        #expect(
            try await !coordinator.receive(
                .button(sequence: 2, button: .left, isDown: false)
                    .stamped(inputEpoch: 0),
                generation: generation
            )
        )
        try await coordinator.markTransportRecovered(generation: generation)

        #expect(await capture.snapshot() == (1, 0))
        #expect(await input.snapshot() == (1, 2, 1))
        #expect(await coordinator.state == .streaming)
        #expect(
            try await !coordinator.receive(
                .button(sequence: 3, button: .left, isDown: false),
                generation: generation
            )
        )
        #expect(
            try await !coordinator.receive(
                .button(sequence: 4, button: .left, isDown: false)
                    .stamped(inputEpoch: 0),
                generation: generation
            )
        )
        #expect(
            try await coordinator.receive(
                .button(sequence: 5, button: .left, isDown: false)
                    .stamped(inputEpoch: 1),
                generation: generation
            )
        )
        #expect(await input.snapshot().0 == 2)
    }

    @Test
    func permissionLossKeepsVideoAndRestorationFencesQueuedInput() async throws {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let coordinator = HostSessionCoordinator(capture: capture, input: input)
        let generation = RemoteConnectionGeneration(rawValue: "permission")
        await coordinator.authorize(generation: generation)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(profile: .balanced, generation: generation)

        #expect(
            try await coordinator.receive(
                .button(sequence: 1, button: .left, isDown: true).stamped(inputEpoch: 0),
                generation: generation
            ))
        #expect(try await coordinator.suspendInputPermission(generation: generation) == 1)
        #expect(try await coordinator.suspendInputPermission(generation: generation) == nil)
        #expect(await coordinator.state == .streaming)
        #expect(await capture.snapshot() == (1, 0))
        #expect(await input.snapshot() == (1, 1, 1))
        #expect(
            try await !coordinator.receive(
                .button(sequence: 2, button: .left, isDown: true).stamped(inputEpoch: 1),
                generation: generation
            ))
        #expect(try await coordinator.resumeInputPermission(generation: generation) == 2)
        #expect(try await coordinator.resumeInputPermission(generation: generation) == nil)
        for staleEpoch in [UInt64(0), 1] {
            #expect(
                try await !coordinator.receive(
                    .button(sequence: 3, button: .left, isDown: true).stamped(
                        inputEpoch: staleEpoch),
                    generation: generation
                ))
        }
        #expect(
            try await coordinator.receive(
                .button(sequence: 4, button: .left, isDown: false).stamped(inputEpoch: 2),
                generation: generation
            ))
        #expect(await input.snapshot() == (2, 2, 1))
    }

    @Test
    func networkRecoveryCannotRestoreRevokedPermissionAndStaleSessionCannotChangeIt()
        async throws
    {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let coordinator = HostSessionCoordinator(capture: capture, input: input)
        let generation = RemoteConnectionGeneration(rawValue: "permission-network")
        let stale = RemoteConnectionGeneration(rawValue: "old")
        await coordinator.authorize(generation: generation)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(profile: .balanced, generation: generation)
        #expect(try await coordinator.suspendInputPermission(generation: stale) == nil)
        try await coordinator.suspendInputPermission(generation: generation)
        try await coordinator.markConnectionLost(generation: generation)
        try await coordinator.markTransportRecovered(generation: generation)
        #expect(await input.snapshot().1 == 1)
        #expect(await coordinator.state == .streaming)
        #expect(try await coordinator.resumeInputPermission(generation: stale) == nil)
        #expect(
            try await !coordinator.receive(
                .button(sequence: 1, button: .left, isDown: true).stamped(inputEpoch: 2),
                generation: generation
            ))
        // Permission restored while transport is down must not start input.
        try await coordinator.markConnectionLost(generation: generation)
        #expect(try await coordinator.resumeInputPermission(generation: generation) == 4)
        #expect(await input.snapshot().1 == 1)
        try await coordinator.markTransportRecovered(generation: generation)
        #expect(await input.snapshot().1 == 2)
        #expect(
            try await coordinator.receive(
                .button(sequence: 2, button: .left, isDown: false).stamped(inputEpoch: 4),
                generation: generation
            ))
        #expect(await capture.snapshot() == (1, 0))
    }

    @Test
    func delayedDisplaySwitchCannotReopenSuspendedInput() async throws {
        for permissionLoss in [true, false] {
            let capture = RecordingCaptureSession()
            let input = RecordingInputSession()
            let coordinator = HostSessionCoordinator(capture: capture, input: input)
            let generation = RemoteConnectionGeneration(rawValue: "switch-suspended")
            await coordinator.authorize(generation: generation)
            try await coordinator.markSignalConnected(generation: generation)
            try await coordinator.startStreaming(profile: .balanced, generation: generation)
            await capture.holdDisplaySwitch()
            let switchTask = Task {
                try await coordinator.receive(
                    .selectDisplay(sequence: 1, displayId: "display-b"),
                    generation: generation
                )
            }
            await capture.waitUntilSwitched()
            if permissionLoss {
                try await coordinator.suspendInputPermission(generation: generation)
            } else {
                try await coordinator.markConnectionLost(generation: generation)
            }
            await capture.releaseDisplaySwitch()
            do {
                _ = try await switchTask.value
                Issue.record("A stale display switch must be cancelled")
            } catch is CancellationError {
                // The suspended epoch owns input until explicit recovery.
            }
            #expect(await input.snapshot().1 == 1)
            #expect(await input.snapshot().2 == 1)
            #expect(await capture.snapshot() == (1, 0))
        }
    }

    @Test
    func selectDisplaySwitchesCaptureAndRebeginsInputWithNewGeometry()
        async throws
    {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let recorder = DisplaySwitchRecorder()
        let nativeFrames = NativeFrameSubmissionRecorder()
        let coordinator = HostSessionCoordinator(
            capture: capture,
            input: input,
            frameHandler: { frame, frameMarkerToken, onEncoded in
                nativeFrames.submit(
                    frame,
                    frameMarkerToken: frameMarkerToken,
                    onEncoded: onEncoded
                )
            },
            displaySwitchHandler: { display, frameMarkerToken in
                await recorder.record(
                    display,
                    frameMarkerToken: frameMarkerToken
                )
            }
        )
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await coordinator.authorize(generation: generation)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .balanced,
            generation: generation
        )

        // A queued old-display sample and a target frame that never reaches a
        // successful encoder call cannot acknowledge the switch. Only the exact
        // target submission's successful encoder completion opens the barrier.
        let switchTask = Task<Result<Bool, any Error>, Never> {
            do {
                return .success(
                    try await coordinator.receive(
                        .selectDisplay(sequence: 1, displayId: "display-b"),
                        generation: generation
                    )
                )
            } catch {
                return .failure(error)
            }
        }
        await capture.waitUntilSwitched()
        await capture.emit(displayId: "display-a", timestampNs: 100)
        await capture.emit(displayId: "display-b", timestampNs: 200)
        await capture.emit(displayId: "display-a", timestampNs: 300)
        await Task.yield()
        #expect(await recorder.displays.isEmpty)
        await capture.emit(displayId: "display-b", timestampNs: 400)
        await Task.yield()
        #expect(await recorder.displays.isEmpty)
        let submittedMarker = try #require(
            nativeFrames.values[3].frameMarkerToken
        )
        nativeFrames.completeSubmission(
            at: 3,
            reporting: submittedMarker &+ 1
        )
        await Task.yield()
        #expect(await recorder.displays.isEmpty)
        nativeFrames.completeSubmission(at: 3)
        let switchResult = await switchTask.value
        guard case .success(let switched) = switchResult else {
            Issue.record("display switch failed: \(switchResult)")
            return
        }
        #expect(switched)

        let markerTokens = await recorder.frameMarkerTokens
        guard let marker = markerTokens.first else {
            Issue.record("missing submitted frame marker")
            return
        }
        #expect(
            nativeFrames.values == [
                .init(displayId: "display-a", frameMarkerToken: nil),
                .init(displayId: "display-b", frameMarkerToken: marker),
                .init(displayId: "display-a", frameMarkerToken: nil),
                .init(displayId: "display-b", frameMarkerToken: marker),
            ]
        )
        #expect(await capture.switchedTo == ["display-b"])
        #expect(await input.snapshot().0 == 0)
        // begin once at streaming start + once for the switched display.
        #expect(await input.snapshot().1 == 2)
        #expect(await input.lastDisplay?.id == "display-b")
        #expect(await recorder.displays.map(\.id) == ["display-b"])
        #expect(await coordinator.activeDisplayId == "display-b")
        #expect(await coordinator.state == .streaming)

        // The marker remains on target frames until the exact presented token
        // returns; old display frames never inherit it.
        await capture.emit(displayId: "display-b", timestampNs: 500)
        #expect(nativeFrames.values.last?.frameMarkerToken == marker)
        #expect(
            try await coordinator.receive(
                .displayPresented(
                    sequence: 2,
                    frameMarkerToken: marker
                ),
                generation: generation
            )
        )
        await capture.emit(displayId: "display-b", timestampNs: 600)
        #expect(nativeFrames.values.last?.frameMarkerToken == nil)

        // Input after the switch flows against the new geometry.
        #expect(
            try await coordinator.receive(
                .button(sequence: 3, button: .left, isDown: true),
                generation: generation
            )
        )
        #expect(await input.snapshot().0 == 1)
    }

    @Test
    func failedDisplaySwitchPropagatesWithoutTouchingInput() async throws {
        let capture = RecordingCaptureSession()
        await capture.setSwitchError(HostCaptureError.displayUnavailable)
        let input = RecordingInputSession()
        let recorder = DisplaySwitchRecorder()
        let coordinator = HostSessionCoordinator(
            capture: capture,
            input: input,
            displaySwitchHandler: { display, frameMarkerToken in
                await recorder.record(
                    display,
                    frameMarkerToken: frameMarkerToken
                )
            }
        )
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await coordinator.authorize(generation: generation)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .balanced,
            generation: generation
        )

        await #expect(throws: HostCaptureError.self) {
            try await coordinator.receive(
                .selectDisplay(sequence: 1, displayId: "display-gone"),
                generation: generation
            )
        }
        #expect(await input.snapshot().1 == 1)
        #expect(await recorder.displays.isEmpty)
        #expect(await coordinator.activeDisplayId == "display-a")
        #expect(await coordinator.state == .streaming)
    }

    @Test
    func firstFrameWaiterSupersedesOldSwitchAndAcceptsFrameBeforeWait()
        async throws
    {
        let waiter = HostFirstFrameWaiter(timeout: .seconds(60))
        let stale = await waiter.begin(displayId: "display-b")
        let staleWait = Task { try await waiter.wait(for: stale) }
        await Task.yield()

        let current = await waiter.begin(displayId: "display-c")
        await #expect(throws: CancellationError.self) {
            try await staleWait.value
        }
        await waiter.observeEncodedMarker(
            token: current,
            displayId: "display-c"
        )
        #expect(
            try await waiter.wait(for: current)
                == current.frameMarkerToken
        )
    }

    @Test
    func staleObservedFrameCannotSatisfySameDisplayReplacement() async throws {
        let waiter = HostFirstFrameWaiter(timeout: .seconds(60))
        let stale = await waiter.begin(displayId: "display-b")
        let current = await waiter.begin(displayId: "display-b")

        await waiter.observeEncodedMarker(
            token: stale,
            displayId: "display-b"
        )
        #expect(await waiter.owns(current))

        await waiter.observeEncodedMarker(
            token: current,
            displayId: "display-b"
        )
        #expect(
            try await waiter.wait(for: current)
                == current.frameMarkerToken
        )
    }

    @Test
    func encodedMarkerExpiresWithoutPresentedAcknowledgement() async throws {
        let waiter = HostFirstFrameWaiter(
            timeout: .seconds(60),
            markerLifetime: .seconds(60),
            markerExpirySleep: { _ in }
        )
        let token = await waiter.begin(displayId: "display-b")
        await waiter.observeEncodedMarker(
            token: token,
            displayId: "display-b"
        )
        #expect(try await waiter.wait(for: token) == token.frameMarkerToken)

        for _ in 0..<20
        where waiter.observationToken(displayId: "display-b") != nil {
            await Task.yield()
        }
        #expect(waiter.observationToken(displayId: "display-b") == nil)
        #expect(
            await !waiter.complete(
                frameMarkerToken: token.frameMarkerToken
            )
        )
    }

    @Test
    func firstFrameWaiterTimesOutWithoutRetainingContinuation() async {
        let waiter = HostFirstFrameWaiter(
            timeout: .seconds(60),
            sleep: { _ in }
        )
        let token = await waiter.begin(displayId: "display-b")

        await #expect(throws: HostFirstFrameWaitError.self) {
            try await waiter.wait(for: token)
        }
        #expect(await !waiter.owns(token))
    }

    @Test
    func micOnlyCoordinatorLifecycleNeverCapturesOrAcceptsGeneralInput() async throws {
        let capture = RecordingCaptureSession()
        let input = RecordingInputSession()
        let coordinator = HostSessionCoordinator(capture: capture, input: input)
        let generation = RemoteConnectionGeneration(rawValue: "gen-mic-only-coord")

        await coordinator.authorize(generation: generation)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startMicOnly(generation: generation, allowHotkey: true)

        #expect(await coordinator.state == .connected)
        #expect(await coordinator.currentInputEpoch == 1)
        #expect(await capture.snapshot().0 == 0)
        #expect(await input.beginCount == 0)
        #expect(await input.authorizeMicOnlyCount == 1)

        // Even with matching inputEpoch == 1, general input events are unconditionally rejected.
        let keyEvent = RemoteInputEvent(
            kind: .keyboard,
            sequence: 1,
            generation: generation.rawValue,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: true,
            pressedKeys: [],
            pressedButtons: [],
            keyCode: 0,
            inputEpoch: 1
        )
        #expect(try await !coordinator.receive(keyEvent, generation: generation))
        #expect(await input.applied.isEmpty)

        // Outage -> increments epoch, stops input; recovery -> returns to .connected and re-authorizes mic-only.
        try await coordinator.markConnectionLost(generation: generation)
        #expect(await coordinator.state == .reconnecting)
        #expect(await coordinator.currentInputEpoch == 2)
        #expect(await input.stopCount == 1)

        try await coordinator.markTransportRecovered(generation: generation)
        #expect(await coordinator.state == .connected)
        #expect(await capture.snapshot().0 == 0)
        #expect(await input.authorizeMicOnlyCount == 2)

        // Accessibility revoke -> increments epoch, stops input; restore -> re-authorizes mic-only.
        let suspendedEpoch = try await coordinator.suspendInputPermission(generation: generation)
        #expect(suspendedEpoch == 3)
        #expect(await input.stopCount == 2)

        let resumedEpoch = try await coordinator.resumeInputPermission(generation: generation)
        #expect(resumedEpoch == 4)
        #expect(await input.authorizeMicOnlyCount == 3)

        await coordinator.disconnect(reason: .normal)
        #expect(await coordinator.state == .closed)
        #expect(await input.stopCount == 3)

        // Audio-only micOnly (scopes: ["mic"], allowHotkey: false) never authorizes input.
        let genAudioOnly = RemoteConnectionGeneration(rawValue: "gen-mic-audio-only")
        await coordinator.authorize(generation: genAudioOnly)
        try await coordinator.markSignalConnected(generation: genAudioOnly)
        try await coordinator.startMicOnly(generation: genAudioOnly, allowHotkey: false)
        #expect(await coordinator.state == .connected)
        #expect(await coordinator.currentInputEpoch == 0)
        #expect(await input.authorizeMicOnlyCount == 3)
        try await coordinator.markConnectionLost(generation: genAudioOnly)
        try await coordinator.markTransportRecovered(generation: genAudioOnly)
        #expect(await coordinator.state == .connected)
        #expect(await input.authorizeMicOnlyCount == 3)
        await coordinator.disconnect(reason: .normal)
    }
#endif
