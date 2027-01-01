#if os(macOS)
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    private actor DelayedCaptureSession: HostCaptureSession {
        private(set) var startCount = 0
        private var started = false
        var startDelayNanoseconds: UInt64 = 0

        func start(
            profile: RemoteQualityProfile,
            frameHandler: @escaping HostCapturedFrameHandler,
            eventHandler: @escaping HostCaptureRuntimeEventHandler
        ) async throws -> HostDisplayGeometry {
            if started {
                throw HostCaptureError.alreadyRunning
            }
            started = true
            startCount += 1
            if startDelayNanoseconds > 0 {
                try await Task.sleep(nanoseconds: startDelayNanoseconds)
            }
            return HostDisplayGeometry(
                id: "display-a",
                framePoints: .init(x: 0, y: 0, width: 800, height: 450),
                pixelWidth: 1_600,
                pixelHeight: 900
            )
        }

        func switchDisplay(
            to displayId: String
        ) async throws -> HostDisplayGeometry {
            HostDisplayGeometry(
                id: displayId,
                framePoints: .init(x: 800, y: 0, width: 800, height: 450),
                pixelWidth: 1_600,
                pixelHeight: 900
            )
        }

        func armStallWatchdog() {}

        func stop() async {}

        func setStartDelayNanoseconds(_ value: UInt64) {
            startDelayNanoseconds = value
        }
    }

    private actor CountingInputSession: HostInputSession {
        private(set) var beginCount = 0

        func begin(
            generation: RemoteConnectionGeneration,
            display: HostDisplayGeometry
        ) async {
            beginCount += 1
        }

        func apply(
            _ event: RemoteInputEvent,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool {
            true
        }

        func stop() async {}
    }

    @Test
    func overlappingStartCaptureAndStartStreamingShareOneCaptureSession()
        async throws
    {
        let capture = DelayedCaptureSession()
        await capture.setStartDelayNanoseconds(30_000_000)
        let input = CountingInputSession()
        let coordinator = HostSessionCoordinator(
            capture: capture,
            input: input
        )
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await coordinator.authorize(generation: generation)

        let preIce = Task {
            try await coordinator.startCapture(
                profile: .responsive,
                generation: generation
            )
        }
        var captureEntered = false
        for _ in 0..<1_000 {
            if await capture.startCount == 1 {
                captureEntered = true
                break
            }
            await Task.yield()
        }
        #expect(captureEntered)
        try await coordinator.markSignalConnected(generation: generation)
        try await coordinator.startStreaming(
            profile: .responsive,
            generation: generation
        )
        try await preIce.value

        #expect(await capture.startCount == 1)
        #expect(await input.beginCount == 1)
        #expect(
            try await coordinator.receive(
                .button(sequence: 1, button: .left, isDown: true),
                generation: generation
            )
        )
    }
#endif
