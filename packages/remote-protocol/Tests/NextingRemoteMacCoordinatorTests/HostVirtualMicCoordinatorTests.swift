#if os(macOS)
    import AVFoundation
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    private final class MockVirtualMicOutput: HostVirtualMicOutput, @unchecked Sendable {
        private let lock = NSLock()
        private var _driverState: RemoteMicDriverState
        private var _consumersActive: Bool
        private var _startCount = 0
        private var _stopCount = 0
        private var _flushCount = 0
        private var _writtenSamples = 0
        private var _failStart = false
        private var _failWrite = false
        private var stateCallback: (@Sendable (RemoteMicDriverState, Bool) -> Void)?

        init(
            driverState: RemoteMicDriverState = .ready,
            consumersActive: Bool = false
        ) {
            _driverState = driverState
            _consumersActive = consumersActive
        }

        func setDriverState(_ state: RemoteMicDriverState, consumers: Bool? = nil) {
            let cb: (@Sendable (RemoteMicDriverState, Bool) -> Void)? = lock.withLock {
                _driverState = state
                if let consumers { _consumersActive = consumers }
                return stateCallback
            }
            cb?(state, lock.withLock { _consumersActive })
        }

        func setFailStart(_ value: Bool) { lock.withLock { _failStart = value } }
        func setFailWrite(_ value: Bool) { lock.withLock { _failWrite = value } }

        func probeDriver() -> RemoteMicDriverState { lock.withLock { _driverState } }
        var consumersActive: Bool { lock.withLock { _consumersActive } }
        var startCount: Int { lock.withLock { _startCount } }
        var stopCount: Int { lock.withLock { _stopCount } }
        var flushCount: Int { lock.withLock { _flushCount } }
        var writtenSamples: Int { lock.withLock { _writtenSamples } }

        func start(onStateChanged: @escaping @Sendable (RemoteMicDriverState, Bool) -> Void) throws {
            try lock.withLock {
                if _failStart {
                    throw NSError(domain: "MockVirtualMicOutput", code: -1)
                }
                _startCount += 1
                stateCallback = onStateChanged
            }
        }

        func writePCM(_ samples: UnsafeBufferPointer<Float>) -> Bool {
            lock.withLock {
                if _failWrite { return false }
                _writtenSamples += samples.count
                return true
            }
        }

        func flushSilence() {
            lock.withLock { _flushCount += 1 }
        }

        func stop() {
            lock.withLock {
                _stopCount += 1
                stateCallback = nil
            }
        }
    }

    private actor RecordingMicHotkeyDriver: HostVirtualMicHotkeyDriver {
        struct Event: Equatable {
            let keyCode: UInt16
            let modifiers: RemoteKeyModifiers
            let isDown: Bool
        }

        private(set) var events: [Event] = []

        func applyMicHotkey(
            keyCode: UInt16,
            modifiers: RemoteKeyModifiers,
            isDown: Bool,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool {
            events.append(.init(keyCode: keyCode, modifiers: modifiers, isDown: isDown))
            return true
        }
    }

    private final class MutableClock: @unchecked Sendable {
        private let lock = NSLock()
        private var current: TimeInterval
        init(_ initial: TimeInterval = 100.0) { current = initial }
        func now() -> TimeInterval { lock.withLock { current } }
        func advance(by delta: TimeInterval) { lock.withLock { current += delta } }
    }

    private final class SentFramesBox: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [RemoteMicMessage] = []
        private var gateStates: [RemoteMicGateState] = []

        func recordFrame(_ data: Data) throws {
            let decoded = try RemoteMicFrameCodec.decode(data)
            lock.withLock { messages.append(decoded) }
        }

        func recordGateState(_ state: RemoteMicGateState) {
            lock.withLock { gateStates.append(state) }
        }

        var decodedMessages: [RemoteMicMessage] { lock.withLock { messages } }
        var observedGateStates: [RemoteMicGateState] { lock.withLock { gateStates } }
    }

    private func makeToneBuffer(frames: Int = 480) -> AVAudioPCMBuffer {
        let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))!
        buffer.frameLength = AVAudioFrameCount(frames)
        if let ch0 = buffer.floatChannelData?[0] {
            for i in 0..<frames {
                ch0[i] = Float(0.2 * sin(2 * .pi * 440 * Double(i) / 48_000))
            }
        }
        return buffer
    }

    private final class MutableFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var value: Bool
        init(_ initial: Bool) { value = initial }
        func get() -> Bool { lock.withLock { value } }
        func set(_ newValue: Bool) { lock.withLock { value = newValue } }
    }

    /// Hotkey driver that suspends on the first press until explicitly resumed,
    /// allowing deterministic actor re-entrancy testing during `triggerHotkeyPress`.
    private actor SuspendingMicHotkeyDriver: HostVirtualMicHotkeyDriver {
        struct Event: Equatable {
            let keyCode: UInt16
            let modifiers: RemoteKeyModifiers
            let isDown: Bool
        }

        private(set) var events: [Event] = []
        private var armed = true
        private var enteredContinuation: CheckedContinuation<Void, Never>?
        private var releaseContinuation: CheckedContinuation<Void, Never>?
        private var pressEntered = false
        private var pressReleased = false

        func waitUntilPressSuspended() async {
            if pressEntered { return }
            await withCheckedContinuation { continuation in
                enteredContinuation = continuation
            }
        }

        func resumePress() {
            pressReleased = true
            releaseContinuation?.resume()
            releaseContinuation = nil
        }

        func applyMicHotkey(
            keyCode: UInt16,
            modifiers: RemoteKeyModifiers,
            isDown: Bool,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool {
            if isDown && armed {
                armed = false
                pressEntered = true
                enteredContinuation?.resume()
                enteredContinuation = nil
                if !pressReleased {
                    await withCheckedContinuation { continuation in
                        releaseContinuation = continuation
                    }
                }
            }
            events.append(.init(keyCode: keyCode, modifiers: modifiers, isDown: isDown))
            return true
        }
    }

    struct HostVirtualMicCoordinatorTests {
        @Test func setupRequiresLiveScreenControlAndOnlyReportsProbedReadiness() async throws {
            for scenario in ["ready", "missingInput", "micOnly", "locked", "untrusted", "stale",
                             "cancelled", "notEnumerated", "startFailed", "success"] {
                let output = MockVirtualMicOutput(driverState: scenario == "ready" ? .ready : .notInstalled)
                let box = SentFramesBox()
                let requested = MutableFlag(false)
                let host = HostVirtualMicCoordinator(
                    generation: .init(rawValue: "host-1"), output: output,
                    hasInputScope: scenario != "missingInput", isMicOnlySession: scenario == "micOnly",
                    setup: HostMicSetup(
                        acceptsControl: { generation, epoch in
                            generation.rawValue == "host-1" && epoch == 7
                        },
                        request: { check in
                            requested.set(true)
                            guard await check(), scenario != "cancelled" else { return .cancelled }
                            output.setFailStart(scenario == "startFailed")
                            if scenario != "notEnumerated" { output.setDriverState(.ready) }
                            return .finished
                        }),
                    isAccessibilityTrusted: { scenario != "untrusted" },
                    isScreenLocked: { scenario == "locked" },
                    sendFrame: { try box.recordFrame($0) },
                    enableSystemScreenLockMonitor: false
                )
                await host.channelOpened()
                let supported = scenario != "missingInput" && scenario != "micOnly"
                guard case .hello(let hello) = box.decodedMessages.first else {
                    Issue.record("Expected hello"); return
                }
                #expect(hello.supportsSetup == supported)
                let frame = try RemoteMicFrameCodec.encode(.setup(requestId: 1, inputEpoch: scenario == "stale" ? 6 : 7))
                await host.receiveControlFrame(frame)
                if supported {
                    for _ in 0..<100 {
                        if case .setupResult = box.decodedMessages.last { break }
                        try await Task.sleep(for: .milliseconds(5))
                    }
                    guard case .setupResult(let id, let result) = box.decodedMessages.last else {
                        Issue.record("Missing result for \(scenario)"); return
                    }
                    #expect(id == 1)
                    if scenario == "cancelled" { #expect(result == .cancelled) }
                }
                #expect(requested.get() == ["success", "cancelled", "notEnumerated", "startFailed"].contains(scenario))
                let status = await host.currentStatus
                #expect((status.driverState == .ready) == (scenario == "success" || scenario == "ready"))
                #expect(status.gateState == .muted)
                requested.set(false)
                await host.receiveControlFrame(frame)
                #expect(!requested.get())
                await host.stop()
            }
        }

        @Test func setupCannotOutliveItsChannelOrRunTwice() async throws {
            let box = SentFramesBox()
            let started = MutableFlag(false)
            let ended = MutableFlag(false)
            let host = HostVirtualMicCoordinator(
                generation: .init(rawValue: "setup"), output: MockVirtualMicOutput(driverState: .notInstalled),
                setup: HostMicSetup(acceptsControl: { _, _ in true }, request: { check in
                    started.set(true)
                    try? await Task.sleep(for: .seconds(5))
                    #expect(await check() == false)
                    ended.set(true)
                    return .cancelled
                }),
                isAccessibilityTrusted: { true }, isScreenLocked: { false },
                sendFrame: { try box.recordFrame($0) }, enableSystemScreenLockMonitor: false)
            await host.channelOpened()
            await host.receiveControlFrame(try RemoteMicFrameCodec.encode(.setup(requestId: 1, inputEpoch: 7)))
            for _ in 0..<100 where !started.get() { try await Task.sleep(for: .milliseconds(5)) }
            #expect(started.get())
            await host.receiveControlFrame(try RemoteMicFrameCodec.encode(.setup(requestId: 2, inputEpoch: 7)))
            #expect(box.decodedMessages.last == .setupResult(requestId: 2, result: .busy))
            await host.channelClosed()
            for _ in 0..<100 where !ended.get() { try await Task.sleep(for: .milliseconds(5)) }
            #expect(ended.get())
            #expect(!box.decodedMessages.contains(.setupResult(requestId: 1, result: .cancelled)))
            await host.stop()
        }

        @Test
        func helloGateAudioPipeAndKeepaliveTimeoutWorkEndToEnd() async throws {
            let output = MockVirtualMicOutput(driverState: .ready, consumersActive: true)
            let hotkeys = RecordingMicHotkeyDriver()
            let clock = MutableClock(100.0)
            let box = SentFramesBox()

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-1"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 7 },
                sendFrame: { data in try box.recordFrame(data) },
                onGateStateChanged: { state in box.recordGateState(state) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            // 1. Opening channel sends mic.hello
            await coordinator.channelOpened()
            #expect(
                box.decodedMessages.first
                    == .hello(
                        RemoteMicHello(
                            deviceName: RemoteProductIdentity.microphoneName,
                            driverState: .ready,
                            sampleRate: 48_000,
                            channels: 1,
                            supportsHotkey: true,
                            locked: false,
                            consumersActive: true
                        )
                    )
            )

            // 2. While muted, incoming PCM is dropped and never written to output
            coordinator.receivePCM(makeToneBuffer(frames: 480))
            #expect(output.writtenSamples == 0)
            #expect(coordinator.audioPipe.metrics.droppedMutedFrames == 480)

            // 3. Open gate with Right Option (61) and 100ms preDelay
            let hotkey = RemoteMicHotkeySpec(
                keyCode: 61,
                modifiers: .option,
                mode: .hold,
                preDelayMs: 100,
                postDelayMs: 150
            )
            let openFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-a", open: true, mode: .ptt, inputEpoch: 7, hotkey: hotkey))
            )
            await coordinator.receiveControlFrame(openFrame)
            #expect(await hotkeys.events == [.init(keyCode: 61, modifiers: .option, isDown: true)])
            // Audio gate still closed during preDelay
            coordinator.receivePCM(makeToneBuffer(frames: 480))
            #expect(output.writtenSamples == 0)

            // Advance past preDelay -> audio gate opens
            clock.advance(by: 0.12)
            await coordinator.tickNow()
            coordinator.receivePCM(makeToneBuffer(frames: 480))
            #expect(output.writtenSamples == 480)
            #expect(box.observedGateStates.last == .streaming)

            // 4. Keepalive timeout after 3.0s -> immediate fail-closed, silence flush, hotkey released
            clock.advance(by: 3.1)
            await coordinator.tickNow()
            #expect(output.flushCount >= 1)
            #expect(
                await hotkeys.events == [
                    .init(keyCode: 61, modifiers: .option, isDown: true),
                    .init(keyCode: 61, modifiers: .option, isDown: false),
                ]
            )
            #expect(box.observedGateStates.last == .muted)
            if case .status(let lastStatus) = box.decodedMessages.last {
                #expect(lastStatus.gateState == .muted)
                #expect(lastStatus.reason == .keepaliveTimeout)
                #expect(!lastStatus.hotkeyHeld)
            } else {
                Issue.record("Expected trailing keepalive_timeout status")
            }

            await coordinator.stop()
            #expect(output.stopCount == 1)
        }

        @Test
        func toggleHotkeyAndScreenLockFailClosed() async throws {
            let output = MockVirtualMicOutput(driverState: .ready)
            let hotkeys = RecordingMicHotkeyDriver()
            let clock = MutableClock(200.0)
            let box = SentFramesBox()

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-2"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 2 },
                sendFrame: { data in try box.recordFrame(data) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            let toggleSpec = RemoteMicHotkeySpec(
                keyCode: 63,
                modifiers: .function,
                mode: .toggle,
                preDelayMs: 0,
                postDelayMs: 0
            )
            let openFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-toggle", open: true, mode: .latch, inputEpoch: 2, hotkey: toggleSpec))
            )
            await coordinator.receiveControlFrame(openFrame)
            // Toggle press taps key down + up
            #expect(
                await hotkeys.events == [
                    .init(keyCode: 63, modifiers: .function, isDown: true),
                    .init(keyCode: 63, modifiers: .function, isDown: false),
                ]
            )

            // Screen lock immediately fails closed and taps toggle off
            await coordinator.handleScreenLockChanged(true)
            #expect(await coordinator.currentGateState == .muted)
            #expect(
                await hotkeys.events == [
                    .init(keyCode: 63, modifiers: .function, isDown: true),
                    .init(keyCode: 63, modifiers: .function, isDown: false),
                    .init(keyCode: 63, modifiers: .function, isDown: true),
                    .init(keyCode: 63, modifiers: .function, isDown: false),
                ]
            )
            if case .status(let lockStatus) = box.decodedMessages.last {
                #expect(lockStatus.locked)
                #expect(lockStatus.reason == .screenLocked)
            } else {
                Issue.record("Expected screen_locked status")
            }

            await coordinator.stop()
        }

        @Test
        func probeRefreshesDriverStateAndIOErrorFailsOpen() async throws {
            let output = MockVirtualMicOutput(driverState: .notInstalled)
            let clock = MutableClock(300.0)
            let box = SentFramesBox()

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-3"),
                output: output,
                hasInputScope: false,
                isAccessibilityTrusted: { false },
                isScreenLocked: { false },
                sendFrame: { data in try box.recordFrame(data) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            // Driver installed later -> controller sends mic.probe
            output.setDriverState(.ready, consumers: false)
            let probeFrame = try RemoteMicFrameCodec.encode(.probe)
            await coordinator.receiveControlFrame(probeFrame)
            if case .status(let status) = box.decodedMessages.last {
                #expect(status.driverState == .ready)
                #expect(status.gateState == .muted)
            } else {
                Issue.record("Expected mic.status after probe")
            }

            // Open gate then trigger write failure -> degrades to driver_io_error without crashing
            let openFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-io", open: true, mode: .ptt))
            )
            await coordinator.receiveControlFrame(openFrame)
            #expect(await coordinator.currentGateState == .streaming)

            output.setFailWrite(true)
            coordinator.receivePCM(makeToneBuffer(frames: 480))
            // Allow async error handler task to propagate
            try await Task.sleep(for: .milliseconds(50))
            #expect(await coordinator.currentGateState == .muted)
            #expect(!coordinator.audioPipe.isGateOpen)
            if case .status(let errStatus) = box.decodedMessages.last {
                #expect(errStatus.reason == .driverIOError)
                #expect(errStatus.driverState == .unavailable)
            } else {
                Issue.record("Expected driver_io_error status")
            }

            await coordinator.stop()
        }

        @Test
        func environmentFlipWhileStreamingExecutesCleanupBeforeProbeOrClose() async throws {
            let output = MockVirtualMicOutput(driverState: .ready, consumersActive: true)
            let hotkeys = RecordingMicHotkeyDriver()
            let clock = MutableClock(400.0)
            let box = SentFramesBox()
            let lockedFlag = MutableFlag(false)

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-env-flip"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isAccessibilityTrusted: { true },
                isScreenLocked: { lockedFlag.get() },
                currentInputEpoch: { 3 },
                sendFrame: { data in try box.recordFrame(data) },
                onGateStateChanged: { state in box.recordGateState(state) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            let hotkey = RemoteMicHotkeySpec(
                keyCode: 61,
                modifiers: .option,
                mode: .hold,
                preDelayMs: 0,
                postDelayMs: 200
            )
            let openFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-env", open: true, mode: .ptt, inputEpoch: 3, hotkey: hotkey))
            )
            await coordinator.receiveControlFrame(openFrame)
            #expect(coordinator.audioPipe.isGateOpen)
            #expect(await hotkeys.events == [.init(keyCode: 61, modifiers: .option, isDown: true)])

            // Screen locks out-of-band before mic.gate(open: false) arrives.
            lockedFlag.set(true)
            let closeFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-env", open: false, mode: .ptt))
            )
            await coordinator.receiveControlFrame(closeFrame)

            // Cleanup MUST have closed the audio gate, flushed silence, and released the held hotkey!
            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(output.flushCount >= 1)
            #expect(
                await hotkeys.events == [
                    .init(keyCode: 61, modifiers: .option, isDown: true),
                    .init(keyCode: 61, modifiers: .option, isDown: false),
                ]
            )
            #expect(box.observedGateStates.last == .muted)
            coordinator.receivePCM(makeToneBuffer(frames: 480))
            #expect(output.writtenSamples == 0)

            // Unlock and start a second take, then make driver disappear before mic.probe arrives.
            lockedFlag.set(false)
            await coordinator.handleScreenLockChanged(false)
            let openFrame2 = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-env-2", open: true, mode: .ptt, inputEpoch: 3, hotkey: hotkey))
            )
            await coordinator.receiveControlFrame(openFrame2)
            #expect(coordinator.audioPipe.isGateOpen)

            output.setDriverState(.notInstalled, consumers: false)
            let probeFrame = try RemoteMicFrameCodec.encode(.probe)
            await coordinator.receiveControlFrame(probeFrame)
            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(await hotkeys.events.last == .init(keyCode: 61, modifiers: .option, isDown: false))
            if case .status(let lastStatus) = box.decodedMessages.last {
                #expect(lastStatus.driverState == .notInstalled)
                #expect(lastStatus.gateState == .muted)
                #expect(!lastStatus.hotkeyHeld)
            } else {
                Issue.record("Expected muted status after driver drop + probe")
            }

            await coordinator.stop()
        }

        @Test
        func reentrantScreenLockDuringHotkeyPressNeverReopensAudioGateOrStrandsHotkey() async throws {
            let output = MockVirtualMicOutput(driverState: .ready, consumersActive: true)
            let hotkeys = SuspendingMicHotkeyDriver()
            let clock = MutableClock(500.0)
            let box = SentFramesBox()

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-reenter-lock"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 4 },
                sendFrame: { data in try box.recordFrame(data) },
                onGateStateChanged: { state in box.recordGateState(state) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            let hotkey = RemoteMicHotkeySpec(
                keyCode: 61,
                modifiers: .option,
                mode: .hold,
                preDelayMs: 0,
                postDelayMs: 0
            )
            let openFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-race", open: true, mode: .ptt, inputEpoch: 4, hotkey: hotkey))
            )

            let openTask = Task {
                await coordinator.receiveControlFrame(openFrame)
            }

            // Wait until executeActions suspends inside triggerHotkeyPress
            await hotkeys.waitUntilPressSuspended()

            // Screen locks concurrently while triggerHotkeyPress is suspended
            await coordinator.handleScreenLockChanged(true)

            // Resume the in-flight hotkey press and let the stale open task finish
            await hotkeys.resumePress()
            await openTask.value

            // Audio gate must stay CLOSED, PCM dropped, hotkey released, and wire status muted/screen_locked
            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(await coordinator.currentGateState == .muted)
            coordinator.receivePCM(makeToneBuffer(frames: 480))
            #expect(output.writtenSamples == 0)
            #expect(await hotkeys.events.last == .init(keyCode: 61, modifiers: .option, isDown: false))
            if case .status(let lastStatus) = box.decodedMessages.last {
                #expect(lastStatus.gateState == .muted)
                #expect(lastStatus.reason == .screenLocked)
                #expect(!lastStatus.hotkeyHeld)
            } else {
                Issue.record("Expected trailing muted/screen_locked status")
            }

            await coordinator.stop()
        }

        @Test
        func reentrantStopDuringHotkeyPressNeverReopensAudioGateOrStrandsHotkey() async throws {
            let output = MockVirtualMicOutput(driverState: .ready)
            let hotkeys = SuspendingMicHotkeyDriver()
            let clock = MutableClock(600.0)

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-reenter-stop"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 1 },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            let hotkey = RemoteMicHotkeySpec(keyCode: 63, modifiers: .function, mode: .hold)
            let openFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-stop-race", open: true, mode: .ptt, inputEpoch: 1, hotkey: hotkey))
            )

            let openTask = Task {
                await coordinator.receiveControlFrame(openFrame)
            }
            await hotkeys.waitUntilPressSuspended()
            await coordinator.stop()
            await hotkeys.resumePress()
            await openTask.value

            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(await coordinator.currentGateState == .muted)
            #expect(await hotkeys.events.last == .init(keyCode: 63, modifiers: .function, isDown: false))
        }

        @Test
        func outputStartFailureReleasesHotkeyAndEmitsDriverIOError() async throws {
            let output = MockVirtualMicOutput(driverState: .notInstalled)
            let hotkeys = RecordingMicHotkeyDriver()
            let clock = MutableClock(700.0)
            let box = SentFramesBox()

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-start-fail"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 9 },
                sendFrame: { data in try box.recordFrame(data) },
                onGateStateChanged: { state in box.recordGateState(state) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            // Driver becomes ready, but starting AUHAL output fails when gate opens.
            output.setDriverState(.ready, consumers: true)
            output.setFailStart(true)
            await coordinator.receiveControlFrame(try RemoteMicFrameCodec.encode(.probe))

            let hotkey = RemoteMicHotkeySpec(
                keyCode: 61,
                modifiers: .option,
                mode: .hold,
                preDelayMs: 0,
                postDelayMs: 0
            )
            let openFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-start-fail", open: true, mode: .ptt, inputEpoch: 9, hotkey: hotkey))
            )
            await coordinator.receiveControlFrame(openFrame)

            // Hotkey pressed then immediately released; audio gate closed; driver_io_error emitted.
            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(await coordinator.currentGateState == .muted)
            #expect(
                await hotkeys.events == [
                    .init(keyCode: 61, modifiers: .option, isDown: true),
                    .init(keyCode: 61, modifiers: .option, isDown: false),
                ]
            )
            if case .status(let lastStatus) = box.decodedMessages.last {
                #expect(lastStatus.driverState == .unavailable)
                #expect(lastStatus.gateState == .muted)
                #expect(lastStatus.reason == .driverIOError)
                #expect(!lastStatus.hotkeyHeld)
            } else {
                Issue.record("Expected driver_io_error status when output.start throws")
            }

            await coordinator.stop()
        }

        @Test
        func concurrentNoOpDriverCallbackDuringProbeStillEmitsStatus() async throws {
            let output = MockVirtualMicOutput(driverState: .ready, consumersActive: true)
            let hotkeys = RecordingMicHotkeyDriver()
            let clock = MutableClock(800.0)
            let box = SentFramesBox()

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-probe-noop"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 5 },
                sendFrame: { data in try box.recordFrame(data) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            let hotkey = RemoteMicHotkeySpec(keyCode: 61, modifiers: .option, mode: .hold)
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(
                    .gate(.init(takeId: "take-noop", open: true, mode: .ptt, inputEpoch: 5, hotkey: hotkey))
                )
            )
            #expect(coordinator.audioPipe.isGateOpen)

            // Drop driver out-of-band (which also triggers the async callback) and immediately send mic.probe.
            let countBefore = box.decodedMessages.count
            output.setDriverState(.notInstalled, consumers: false)
            await coordinator.receiveControlFrame(try RemoteMicFrameCodec.encode(.probe))
            try await Task.sleep(for: .milliseconds(20))

            let newMessages = box.decodedMessages.dropFirst(countBefore)
            #expect(
                newMessages.contains { msg in
                    if case .status(let st) = msg {
                        return st.driverState == .notInstalled && st.gateState == .muted && !st.hotkeyHeld
                    }
                    return false
                }
            )
            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(await hotkeys.events.last == .init(keyCode: 61, modifiers: .option, isDown: false))

            await coordinator.stop()
        }

        @Test
        func forceHostMuteClosesGateReleasesHotkeyAndEmitsHostMuted() async throws {
            let output = MockVirtualMicOutput(driverState: .ready, consumersActive: true)
            let hotkeys = RecordingMicHotkeyDriver()
            let clock = MutableClock(900.0)
            let box = SentFramesBox()

            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-host-mute"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 1 },
                sendFrame: { data in try box.recordFrame(data) },
                onGateStateChanged: { state in box.recordGateState(state) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            let hotkey = RemoteMicHotkeySpec(
                keyCode: 61,
                modifiers: .option,
                mode: .hold,
                preDelayMs: 0,
                postDelayMs: 250
            )
            let openFrame = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-host-mute", open: true, mode: .latch, inputEpoch: 1, hotkey: hotkey))
            )
            await coordinator.receiveControlFrame(openFrame)
            #expect(coordinator.audioPipe.isGateOpen)
            coordinator.receivePCM(makeToneBuffer(frames: 480))
            #expect(output.writtenSamples == 480)

            // Local Mac user clicks Mute on HostRemoteMicIndicator.
            await coordinator.forceHostMute()
            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(await coordinator.currentGateState == .muted)
            #expect(output.flushCount >= 1)
            #expect(box.observedGateStates.last == .muted)
            #expect(
                await hotkeys.events == [
                    .init(keyCode: 61, modifiers: .option, isDown: true),
                    .init(keyCode: 61, modifiers: .option, isDown: false),
                ]
            )
            if case .status(let status) = box.decodedMessages.last {
                #expect(status.gateState == .muted)
                #expect(status.activeTakeId == nil)
                #expect(!status.hotkeyHeld)
                #expect(status.reason == .hostMuted)
            } else {
                Issue.record("Expected trailing host_muted status")
            }

            // Subsequent PCM is dropped while muted.
            coordinator.receivePCM(makeToneBuffer(frames: 480))
            #expect(output.writtenSamples == 480)

            await coordinator.stop()
        }
    }
#endif
