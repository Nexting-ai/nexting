#if os(macOS)
    import Darwin
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    private final class MockDefaultInputAudioSystem: HostDefaultInputDeviceSystem, @unchecked Sendable {
        private let lock = NSLock()
        private var currentDefault: HostAudioInputDevice?
        private var presentDevices: [String: String]
        private var runningUIDs: Set<String>
        private var setCalls: [String] = []
        private var observer: (@Sendable () -> Void)?
        var failSetDefault = false
        var onBeforeSetDefault: (@Sendable (String) -> Void)?

        init(
            currentDefault: HostAudioInputDevice? = HostAudioInputDevice(
                uid: "BuiltInMicrophoneDevice",
                name: "MacBook Pro Microphone"
            ),
            presentDevices: [String: String] = [
                "BuiltInMicrophoneDevice": "MacBook Pro Microphone",
                RemoteMicCapability.publicDeviceUID: RemoteMicCapability.deviceName,
            ],
            runningUIDs: Set<String> = []
        ) {
            self.currentDefault = currentDefault
            self.presentDevices = presentDevices
            self.runningUIDs = runningUIDs
        }

        func defaultInputDevice() -> HostAudioInputDevice? {
            lock.withLock { currentDefault }
        }

        func deviceName(forUID uid: String) -> String? {
            lock.withLock { presentDevices[uid] }
        }

        func isDevicePresent(uid: String) -> Bool {
            lock.withLock { presentDevices[uid] != nil }
        }

        func isDeviceRunningSomewhere(uid: String) -> Bool {
            lock.withLock { runningUIDs.contains(uid) }
        }

        @discardableResult
        func setDefaultInputDevice(uid: String) -> Bool {
            let hook = lock.withLock { onBeforeSetDefault }
            hook?(uid)
            return lock.withLock {
                setCalls.append(uid)
                guard !failSetDefault, let name = presentDevices[uid] else { return false }
                currentDefault = HostAudioInputDevice(uid: uid, name: name)
                return true
            }
        }

        func observeDefaultInputChanged(_ handler: @escaping @Sendable () -> Void) -> @Sendable () -> Void {
            lock.withLock { observer = handler }
            return { [weak self] in
                self?.lock.withLock { self?.observer = nil }
            }
        }

        func simulateExternalSwitch(to device: HostAudioInputDevice) {
            let handler: (@Sendable () -> Void)? = lock.withLock {
                presentDevices[device.uid] = device.name ?? device.uid
                currentDefault = device
                return observer
            }
            handler?()
        }

        func removeDevice(uid: String) {
            lock.withLock {
                _ = presentDevices.removeValue(forKey: uid)
            }
        }

        func setRunning(uid: String, running: Bool) {
            lock.withLock {
                if running {
                    runningUIDs.insert(uid)
                } else {
                    runningUIDs.remove(uid)
                }
            }
        }

        var recordedSetCalls: [String] { lock.withLock { setCalls } }
        var hasObserver: Bool { lock.withLock { observer != nil } }
    }

    private final class StubMicOutput: HostVirtualMicOutput, @unchecked Sendable {
        private let lock = NSLock()
        private var state: RemoteMicDriverState
        private var consumers: Bool
        private var cb: (@Sendable (RemoteMicDriverState, Bool) -> Void)?

        init(driverState: RemoteMicDriverState = .ready, consumersActive: Bool = false) {
            self.state = driverState
            self.consumers = consumersActive
        }

        func probeDriver() -> RemoteMicDriverState { lock.withLock { state } }
        var consumersActive: Bool { lock.withLock { consumers } }
        func start(onStateChanged: @escaping @Sendable (RemoteMicDriverState, Bool) -> Void) throws {
            lock.withLock { cb = onStateChanged }
        }
        func writePCM(_ samples: UnsafeBufferPointer<Float>) -> Bool { true }
        func flushSilence() {}
        func stop() { lock.withLock { cb = nil } }

        func update(driverState: RemoteMicDriverState, consumersActive: Bool) {
            let handler: (@Sendable (RemoteMicDriverState, Bool) -> Void)? = lock.withLock {
                state = driverState
                consumers = consumersActive
                return cb
            }
            handler?(driverState, consumersActive)
        }
    }

    private final class RecorderBox: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [RemoteMicMessage] = []
        private var notices: [HostRemoteMicIndicatorPolicy.DefaultInputNotice] = []

        func recordFrame(_ data: Data) throws {
            let decoded = try RemoteMicFrameCodec.decode(data)
            lock.withLock { messages.append(decoded) }
        }

        func recordNotice(_ notice: HostRemoteMicIndicatorPolicy.DefaultInputNotice) {
            lock.withLock { notices.append(notice) }
        }

        var decodedMessages: [RemoteMicMessage] { lock.withLock { messages } }
        var observedNotices: [HostRemoteMicIndicatorPolicy.DefaultInputNotice] { lock.withLock { notices } }
    }

    private final class AtomicBoolBox: @unchecked Sendable {
        private let lock = NSLock()
        private var value: Bool
        init(_ initial: Bool) { value = initial }
        func get() -> Bool { lock.withLock { value } }
        func set(_ newValue: Bool) { lock.withLock { value = newValue } }
    }

    private actor RecordingHotkeyDriver: HostVirtualMicHotkeyDriver {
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

    /// Suspends once when a target notice arrives, enabling deterministic actor
    /// re-entrancy testing of interleaved `stop()` and `gate(open: false)`.
    private actor SuspendingNoticeRelay {
        private var target: HostRemoteMicIndicatorPolicy.DefaultInputNotice?
        private var entered = false
        private var released = false
        private var enteredCont: CheckedContinuation<Void, Never>?
        private var releaseCont: CheckedContinuation<Void, Never>?
        private(set) var notices: [HostRemoteMicIndicatorPolicy.DefaultInputNotice] = []
        private(set) var gateStates: [RemoteMicGateState] = []

        func arm(suspendOn notice: HostRemoteMicIndicatorPolicy.DefaultInputNotice) {
            target = notice
            entered = false
            released = false
            enteredCont = nil
            releaseCont = nil
        }

        func receiveNotice(_ notice: HostRemoteMicIndicatorPolicy.DefaultInputNotice) async {
            notices.append(notice)
            if target == notice {
                target = nil
                entered = true
                enteredCont?.resume()
                enteredCont = nil
                if !released {
                    await withCheckedContinuation { cont in
                        releaseCont = cont
                    }
                }
            }
        }

        func receiveGateState(_ state: RemoteMicGateState) {
            gateStates.append(state)
        }

        func waitUntilSuspended() async {
            if entered { return }
            await withCheckedContinuation { cont in
                enteredCont = cont
            }
        }

        func resume() {
            released = true
            releaseCont?.resume()
            releaseCont = nil
        }
    }

    private final class MutableTestClock: @unchecked Sendable {
        private let lock = NSLock()
        private var current: TimeInterval
        init(_ initial: TimeInterval = 100.0) { current = initial }
        func now() -> TimeInterval { lock.withLock { current } }
        func advance(by delta: TimeInterval) { lock.withLock { current += delta } }
    }

    struct HostVirtualMicDefaultInputTests {
        private func makeTempStore() throws -> (URL, HostVirtualMicStateStore) {
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("nexting-vmic-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let store = HostVirtualMicStateStore(home: dir)
            return (dir, store)
        }

        @Test func atomicStoreEnforcesPermissionsDefaultsAndSymlinkSafety() throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            // Absent config -> defaults to autoSwitchDefaultInput = true
            #expect(store.loadConfig() == RemoteMicVirtualMicConfig(version: 1, autoSwitchDefaultInput: true))
            #expect(store.loadBackup() == nil)

            // Save config -> 0o700 dir, 0o600 file
            try store.saveConfig(RemoteMicVirtualMicConfig(autoSwitchDefaultInput: false))
            #expect(store.loadConfig().autoSwitchDefaultInput == false)

            var dirStat = stat()
            #expect(stat(store.directoryURL.path, &dirStat) == 0)
            #expect((dirStat.st_mode & 0o777) == 0o700)

            var cfgStat = stat()
            #expect(stat(store.configURL.path, &cfgStat) == 0)
            #expect((cfgStat.st_mode & 0o777) == 0o600)

            // Save backup -> 0o600 file and exact fields round-trip
            let backup = RemoteMicDefaultInputBackup(
                previousDefaultInputUID: "BuiltInMicrophoneDevice",
                previousDefaultInputName: "MacBook Pro Microphone",
                switchedAt: "2026-12-17T12:00:00Z",
                sessionId: "sess-atomic",
                hostPid: 7_777
            )
            try store.saveBackup(backup)
            #expect(store.loadBackup() == backup)

            var bakStat = stat()
            #expect(stat(store.backupURL.path, &bakStat) == 0)
            #expect((bakStat.st_mode & 0o777) == 0o600)

            // Corrupt JSON falls back to default config cleanly
            try Data("not-json".utf8).write(to: store.configURL, options: .atomic)
            #expect(store.loadConfig().autoSwitchDefaultInput == true)

            // Symlink at backup path is rejected on read (O_NOFOLLOW)
            store.deleteBackup()
            #expect(store.loadBackup() == nil)
            let target = root.appendingPathComponent("elsewhere.json")
            try JSONEncoder().encode(backup).write(to: target)
            try FileManager.default.createSymbolicLink(at: store.backupURL, withDestinationURL: target)
            #expect(store.loadBackup() == nil)
        }

        /// (a) Connected & muted MUST NOT switch default input (both micOnly & screen);
        /// (b) Speak start switches unconditionally even when `isDeviceRunningSomewhere == true`;
        /// (c) `postDelay` + 180 ms tail-restore grace restores automatically, and subsequent takes switch again.
        @Test func connectedMutedDoesNotSwitchAndPerTakeSwitchesUnconditionallyThenRestoresAfterPostDelayAndGrace()
            async throws
        {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            // Simulate combined Apple Virtual Sound Device / Sound Settings level meter reporting running=true!
            let audio = MockDefaultInputAudioSystem(runningUIDs: ["BuiltInMicrophoneDevice"])
            let output = StubMicOutput(driverState: .ready, consumersActive: false)
            let hotkeys = RecordingHotkeyDriver()
            let box = RecorderBox()
            let clock = MutableTestClock(100.0)

            // Verify atomic backup file is ALREADY on disk before setDefaultInputDevice runs!
            let sawPersistedBackup = AtomicBoolBox(false)
            audio.onBeforeSetDefault = { uid in
                if uid == RemoteMicCapability.publicDeviceUID {
                    let loaded = store.loadBackup()
                    sawPersistedBackup.set(
                        loaded?.previousDefaultInputUID == "BuiltInMicrophoneDevice"
                            && loaded?.previousDefaultInputName == "MacBook Pro Microphone"
                            && loaded?.sessionId == "sess-per-take"
                            && loaded?.hostPid == 9_001
                    )
                }
            }

            let controller = HostVirtualMicDefaultInputController(
                sessionId: "sess-per-take",
                hostPid: 9_001,
                store: store,
                audio: audio,
                nowISO8601: { "2026-12-18T05:00:00Z" }
            )
            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-per-take"),
                output: output,
                hotkeyDriver: hotkeys,
                hasInputScope: true,
                isMicOnlySession: true,
                defaultInputController: controller,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 1 },
                sendFrame: { data in try box.recordFrame(data) },
                onDefaultInputNoticeChanged: { notice in box.recordNotice(notice) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                tailRestoreGraceSeconds: 0.180,
                enableSystemScreenLockMonitor: false
            )

            // 1. Connected & muted (even in micOnly) MUST NOT switch default input!
            await coordinator.channelOpened()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(audio.recordedSetCalls.isEmpty)
            #expect(store.loadBackup() == nil)
            #expect(box.observedNotices.last == .notSystemInput)
            if case .hello(let hello) = box.decodedMessages.first {
                #expect(hello.defaultInputIsNextingMic == false)
                #expect(hello.defaultInputAutoSwitched == false)
                #expect(hello.defaultInputBusy == false)
            } else {
                Issue.record("Expected mic.hello with idle default-input hints")
            }

            // 2. Speak start (with hotkey preDelay=100ms, postDelay=150ms) -> switches UNCONDITIONALLY despite runningUIDs!
            let hotkey = RemoteMicHotkeySpec(
                keyCode: 61,
                modifiers: .option,
                mode: .hold,
                preDelayMs: 100,
                postDelayMs: 150
            )
            let open1 = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-1", open: true, mode: .ptt, inputEpoch: 1, hotkey: hotkey))
            )
            await coordinator.receiveControlFrame(open1)
            #expect(sawPersistedBackup.get())
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(store.loadBackup()?.previousDefaultInputUID == "BuiltInMicrophoneDevice")
            #expect(box.observedNotices.last == .temporarySwitched)
            // Hotkey pressed right after switch; preDelay still arming
            #expect(await hotkeys.events == [.init(keyCode: 61, modifiers: .option, isDown: true)])
            #expect(!coordinator.audioPipe.isGateOpen)

            // Complete preDelay -> audio gate opens
            clock.advance(by: 0.100)
            await coordinator.tickNow()
            #expect(coordinator.audioPipe.isGateOpen)
            if case .status(let status) = box.decodedMessages.last {
                #expect(status.gateState == .streaming)
                #expect(status.defaultInputIsNextingMic == true)
                #expect(status.defaultInputAutoSwitched == true)
                #expect(status.defaultInputBusy == false)
            } else {
                Issue.record("Expected streaming mic.status with auto-switched hints")
            }

            // 3. Speak end -> postDelay (150 ms) keeps Nexting Mic active and hotkey held
            let close1 = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-1", open: false, mode: .ptt))
            )
            await coordinator.receiveControlFrame(close1)
            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(await hotkeys.events.count == 1)

            // Advance 150 ms -> postDelay finishes, hotkey releases, 180 ms grace starts (still Nexting Mic!)
            clock.advance(by: 0.150)
            await coordinator.tickNow()
            #expect(await coordinator.currentGateState == .muted)
            #expect(await hotkeys.events.count == 2)
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)

            // Advance 100 ms into 180 ms grace -> STILL Nexting Mic (has not expired yet!)
            clock.advance(by: 0.100)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)

            // Advance remaining 80 ms -> 180 ms grace expires -> restores original default input automatically!
            clock.advance(by: 0.080)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
            #expect(box.observedNotices.last == .notSystemInput)
            if case .status(let status) = box.decodedMessages.last {
                #expect(status.defaultInputIsNextingMic == false)
                #expect(status.defaultInputAutoSwitched == false)
                #expect(status.defaultInputBusy == false)
            } else {
                Issue.record("Expected restored mic.status after grace")
            }

            // 4. Take 2 (latch mode, no hotkey) -> switches AGAIN (never permanently latched!) and restores after grace
            let open2 = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-2", open: true, mode: .latch))
            )
            await coordinator.receiveControlFrame(open2)
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(store.loadBackup()?.previousDefaultInputUID == "BuiltInMicrophoneDevice")

            let close2 = try RemoteMicFrameCodec.encode(
                .gate(.init(takeId: "take-2", open: false, mode: .latch))
            )
            await coordinator.receiveControlFrame(close2)
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            clock.advance(by: 0.180)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)

            await coordinator.stop()
        }

        /// (d) Rapid back-to-back PTT inside 180 ms grace cancels restore timer without CoreAudio flap!
        @Test func rapidBackToBackPTTCancelsGraceWithoutCoreAudioFlap() async throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            let audio = MockDefaultInputAudioSystem()
            let output = StubMicOutput(driverState: .ready, consumersActive: false)
            let clock = MutableTestClock(200.0)

            let controller = HostVirtualMicDefaultInputController(
                sessionId: "sess-rapid-ptt",
                hostPid: 9_002,
                store: store,
                audio: audio,
                nowISO8601: { "2026-12-18T05:00:00Z" }
            )
            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-rapid-ptt"),
                output: output,
                hasInputScope: false,
                isMicOnlySession: true,
                defaultInputController: controller,
                isAccessibilityTrusted: { false },
                isScreenLocked: { false },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                tailRestoreGraceSeconds: 0.180,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            #expect(audio.recordedSetCalls.isEmpty)

            // Take 1 open & close
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t1", open: true, mode: .ptt)))
            )
            #expect(audio.recordedSetCalls == [RemoteMicCapability.publicDeviceUID])

            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t1", open: false, mode: .ptt)))
            )

            // 90 ms later (mid-grace!), user starts Take 2 -> grace MUST be cancelled with ZERO CoreAudio flap!
            clock.advance(by: 0.090)
            await coordinator.tickNow()
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t2", open: true, mode: .ptt)))
            )
            // Even advancing past Take 1's original grace deadline must NOT restore while Take 2 is active
            clock.advance(by: 0.150)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(audio.recordedSetCalls == [RemoteMicCapability.publicDeviceUID])

            // Take 2 closes -> fresh 180 ms grace -> restores once!
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t2", open: false, mode: .ptt)))
            )
            clock.advance(by: 0.179)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)

            clock.advance(by: 0.002)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(
                audio.recordedSetCalls == [
                    RemoteMicCapability.publicDeviceUID,
                    "BuiltInMicrophoneDevice",
                ]
            )
            #expect(store.loadBackup() == nil)

            await coordinator.stop()
        }

        /// (e) Manual pin ("Switch Temporarily") stays pinned across takes & host mute until manual "Restore Mic" or disconnect;
        /// manual "Restore Mic" cancels grace, restores immediately, and does NOT block future auto-switch takes.
        @Test func manualPinStaysPinnedAcrossTakesAndManualRestoreRestoresImmediately() async throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            let audio = MockDefaultInputAudioSystem(runningUIDs: ["BuiltInMicrophoneDevice"])
            let output = StubMicOutput(driverState: .ready, consumersActive: false)
            let box = RecorderBox()
            let clock = MutableTestClock(300.0)

            let controller = HostVirtualMicDefaultInputController(
                sessionId: "sess-manual-pin",
                hostPid: 9_003,
                store: store,
                audio: audio,
                nowISO8601: { "2026-12-18T05:00:00Z" }
            )
            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-manual-pin"),
                output: output,
                hasInputScope: false,
                isMicOnlySession: true,
                defaultInputController: controller,
                isAccessibilityTrusted: { false },
                isScreenLocked: { false },
                sendFrame: { data in try box.recordFrame(data) },
                onDefaultInputNoticeChanged: { notice in box.recordNotice(notice) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                tailRestoreGraceSeconds: 0.180,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")

            // Explicit manual pin ("临时切换")
            await coordinator.switchDefaultInputManually()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(controller.isManuallyPinned)
            #expect(store.loadBackup()?.previousDefaultInputUID == "BuiltInMicrophoneDevice")
            #expect(box.observedNotices.last == .temporarySwitched)

            // Speak & release + pass 180 ms grace -> MUST stay pinned!
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "pinned-1", open: true, mode: .ptt)))
            )
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "pinned-1", open: false, mode: .ptt)))
            )
            clock.advance(by: 1.0)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(controller.isManuallyPinned)

            // Host Mute while manually pinned -> stops audio gate, keeps manual pin until explicit Restore or disconnect!
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "pinned-2", open: true, mode: .latch)))
            )
            await coordinator.forceHostMute()
            #expect(await coordinator.currentGateState == .muted)
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(controller.isManuallyPinned)

            // Explicit manual "恢复原麦" -> restores immediately and clears manual pin
            await coordinator.restoreDefaultInputManually()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(!controller.isManuallyPinned)
            #expect(store.loadBackup() == nil)
            #expect(box.observedNotices.last == .notSystemInput)

            // Subsequent speak take still auto-switches & restores cleanly (not permanently disabled by manual restore!)
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "after-restore", open: true, mode: .ptt)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(controller.shouldAutoRestoreAfterTake)
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "after-restore", open: false, mode: .ptt)))
            )
            // Manual "恢复原麦" mid-grace restores immediately (0 ms) and cancels grace
            await coordinator.restoreDefaultInputManually()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)

            // Re-pin manually -> disconnect (`stop()`) MUST restore!
            await coordinator.switchDefaultInputManually()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            await coordinator.stop()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
        }

        /// Screen mode + rejected open gate + transient switch failure retry + user-already-selected Nexting Mic non-ownership.
        @Test func screenModeAndTransientFailureRetryAndExistingNextingMicOwnership() async throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            let audio = MockDefaultInputAudioSystem()
            let output = StubMicOutput(driverState: .ready, consumersActive: false)
            let box = RecorderBox()
            let isLocked = AtomicBoolBox(true)
            let clock = MutableTestClock(400.0)

            let controller = HostVirtualMicDefaultInputController(
                sessionId: "sess-screen",
                hostPid: 9_004,
                store: store,
                audio: audio,
                nowISO8601: { "2026-12-18T05:00:00Z" }
            )
            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-screen"),
                output: output,
                hasInputScope: false,
                isMicOnlySession: false,
                defaultInputController: controller,
                isAccessibilityTrusted: { false },
                isScreenLocked: { isLocked.get() },
                sendFrame: { data in try box.recordFrame(data) },
                onDefaultInputNoticeChanged: { notice in box.recordNotice(notice) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                tailRestoreGraceSeconds: 0.180,
                enableSystemScreenLockMonitor: false
            )

            // 1. Screen connect alone MUST NOT touch default input
            await coordinator.channelOpened()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(audio.recordedSetCalls.isEmpty)

            // 2. Rejected gate open (screen locked) MUST NOT touch default input
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-locked", open: true, mode: .ptt)))
            )
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(audio.recordedSetCalls.isEmpty)

            // 3. Unlock + transient switch failure -> fails soft (streams!), does NOT permanently latch
            isLocked.set(false)
            await coordinator.handleScreenLockChanged(false)
            audio.failSetDefault = true
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-fail", open: true, mode: .ptt)))
            )
            #expect(await coordinator.currentGateState == .streaming)
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-fail", open: false, mode: .ptt)))
            )

            // 4. Next take succeeds (retries cleanly!) and auto-restores after 180 ms grace
            audio.failSetDefault = false
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-retry", open: true, mode: .ptt)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(store.loadBackup()?.previousDefaultInputUID == "BuiltInMicrophoneDevice")
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-retry", open: false, mode: .ptt)))
            )
            clock.advance(by: 0.180)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)

            // 5. User already selected Nexting Mic manually before take -> MUST NOT claim ownership or restore away!
            audio.simulateExternalSwitch(
                to: HostAudioInputDevice(
                    uid: RemoteMicCapability.publicDeviceUID,
                    name: RemoteMicCapability.deviceName
                )
            )
            try await Task.sleep(for: .milliseconds(20))
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-user-nexting", open: true, mode: .ptt)))
            )
            #expect(!controller.shouldAutoRestoreAfterTake)
            #expect(store.loadBackup() == nil)
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-user-nexting", open: false, mode: .ptt)))
            )
            clock.advance(by: 1.0)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            await coordinator.stop()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
        }

        /// (f) 3rd-mic non-clobber: external switch to AirPods mid-take or mid-grace NEVER clobbers AirPods!
        @Test func manualThirdMicSwitchIsNeverClobberedOnGraceOrDisconnect() async throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            let audio = MockDefaultInputAudioSystem()
            let output = StubMicOutput(driverState: .ready, consumersActive: false)
            let box = RecorderBox()
            let clock = MutableTestClock(500.0)

            let controller = HostVirtualMicDefaultInputController(
                sessionId: "sess-third-mic",
                hostPid: 9_005,
                store: store,
                audio: audio,
                nowISO8601: { "2026-12-18T05:00:00Z" }
            )
            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-third-mic"),
                output: output,
                hasInputScope: false,
                isMicOnlySession: true,
                defaultInputController: controller,
                isAccessibilityTrusted: { false },
                isScreenLocked: { false },
                sendFrame: { data in try box.recordFrame(data) },
                onDefaultInputNoticeChanged: { notice in box.recordNotice(notice) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                tailRestoreGraceSeconds: 0.180,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-3rd", open: true, mode: .latch)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(store.loadBackup() != nil)

            // User switches to AirPods mid-take -> CoreAudio listener drops ownership & backup
            audio.simulateExternalSwitch(to: HostAudioInputDevice(uid: "AirPods-UID", name: "AirPods Pro"))
            try await Task.sleep(for: .milliseconds(30))

            #expect(store.loadBackup() == nil)
            #expect(box.observedNotices.last == .notSystemInput)
            if case .status(let status) = box.decodedMessages.last {
                #expect(status.defaultInputIsNextingMic == false)
                #expect(status.defaultInputAutoSwitched == false)
            } else {
                Issue.record("Expected updated mic.status after external switch to 3rd mic")
            }

            // Speak end + grace expiry + disconnect MUST NOT clobber AirPods!
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-3rd", open: false, mode: .latch)))
            )
            clock.advance(by: 1.0)
            await coordinator.tickNow()
            await coordinator.stop()
            #expect(audio.defaultInputDevice()?.uid == "AirPods-UID")
            #expect(audio.recordedSetCalls == [RemoteMicCapability.publicDeviceUID])
        }

        /// (g) Immediate 0 ms fail-closed restore on host_muted, screen_locked, keepalive_timeout,
        /// transport interruption, and channelClosed (both while streaming AND mid-grace!).
        @Test func immediateZeroMsFailClosedRestoreOnHostMutedScreenLockedKeepaliveAndTransportLoss() async throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            let audio = MockDefaultInputAudioSystem()
            let output = StubMicOutput(driverState: .ready, consumersActive: false)
            let box = RecorderBox()
            let isLocked = AtomicBoolBox(false)
            let clock = MutableTestClock(600.0)

            let controller = HostVirtualMicDefaultInputController(
                sessionId: "sess-fail-closed",
                hostPid: 9_006,
                store: store,
                audio: audio,
                nowISO8601: { "2026-12-18T05:00:00Z" }
            )
            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-fail-closed"),
                output: output,
                hasInputScope: false,
                isMicOnlySession: true,
                defaultInputController: controller,
                isAccessibilityTrusted: { false },
                isScreenLocked: { isLocked.get() },
                sendFrame: { data in try box.recordFrame(data) },
                onDefaultInputNoticeChanged: { notice in box.recordNotice(notice) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                tailRestoreGraceSeconds: 0.180,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()

            // 1. host_muted -> 0 ms immediate restore (no clock advance needed!)
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "fc-host-mute", open: true, mode: .latch)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            await coordinator.forceHostMute()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
            if case .status(let status) = box.decodedMessages.last {
                #expect(status.reason == .hostMuted)
                #expect(status.defaultInputIsNextingMic == false)
                #expect(status.defaultInputAutoSwitched == false)
            } else {
                Issue.record("Expected hostMuted status with restored hints")
            }

            // 2. screen_locked -> 0 ms immediate restore
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "fc-lock", open: true, mode: .latch)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            isLocked.set(true)
            await coordinator.handleScreenLockChanged(true)
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
            isLocked.set(false)
            await coordinator.handleScreenLockChanged(false)

            // 3. keepalive_timeout -> 0 ms immediate restore (NOT delayed an extra 180 ms!)
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "fc-keepalive", open: true, mode: .ptt)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            clock.advance(by: RemoteMicCapability.keepaliveTimeoutSeconds + 0.1)
            await coordinator.tickNow()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
            if case .status(let status) = box.decodedMessages.last {
                #expect(status.reason == .keepaliveTimeout)
                #expect(status.defaultInputIsNextingMic == false)
                #expect(status.defaultInputAutoSwitched == false)
            } else {
                Issue.record("Expected keepaliveTimeout status with restored hints")
            }

            // 4. screen_locked arriving MID-GRACE cancels grace & restores immediately at 0 ms!
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "fc-mid-grace", open: true, mode: .ptt)))
            )
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "fc-mid-grace", open: false, mode: .ptt)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            isLocked.set(true)
            await coordinator.handleScreenLockChanged(true)
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
            isLocked.set(false)
            await coordinator.handleScreenLockChanged(false)

            // 5. transport interrupted (even when manually pinned!) -> 0 ms immediate restore
            await coordinator.switchDefaultInputManually()
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            await coordinator.handleTransportInterrupted()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)

            // 6. channelClosed -> 0 ms immediate restore
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "fc-close", open: true, mode: .ptt)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            await coordinator.channelClosed()
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)

            await coordinator.stop()
        }

        /// Defect 2 regression: rejected `gate.open = true` (dangerous hotkey / invalid epoch)
        /// that force-closes an active streaming take MUST immediately restore auto-switched
        /// default input at 0 ms and emit updated hints with the rejection reason.
        @Test func rejectedOpenGateForceClosingActiveTakeRestoresDefaultInputImmediately() async throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            let audio = MockDefaultInputAudioSystem()
            let output = StubMicOutput(driverState: .ready, consumersActive: false)
            let box = RecorderBox()
            let clock = MutableTestClock(650.0)

            let controller = HostVirtualMicDefaultInputController(
                sessionId: "sess-reject-active",
                hostPid: 9_008,
                store: store,
                audio: audio,
                nowISO8601: { "2026-12-18T05:00:00Z" }
            )
            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-reject-active"),
                output: output,
                hasInputScope: true,
                isMicOnlySession: true,
                defaultInputController: controller,
                isAccessibilityTrusted: { true },
                isScreenLocked: { false },
                currentInputEpoch: { 1 },
                sendFrame: { data in try box.recordFrame(data) },
                onDefaultInputNoticeChanged: { notice in box.recordNotice(notice) },
                clock: { clock.now() },
                watchdogInterval: .seconds(60),
                delayStepInterval: .seconds(60),
                toggleTapDelay: .zero,
                tailRestoreGraceSeconds: 0.180,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "t-good", open: true, mode: .latch)))
            )
            #expect(await coordinator.currentGateState == .streaming)
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)

            // Send a rejected open gate (dangerous ⌘Q hotkey) while streaming -> force-closes & restores at 0 ms!
            let dangerousHotkey = RemoteMicHotkeySpec(keyCode: 12, modifiers: .command, mode: .hold)
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(
                    .gate(.init(takeId: "t-bad", open: true, mode: .ptt, inputEpoch: 1, hotkey: dangerousHotkey))
                )
            )
            #expect(await coordinator.currentGateState == .muted)
            #expect(!coordinator.audioPipe.isGateOpen)
            #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
            #expect(box.observedNotices.last == .notSystemInput)
            if case .status(let status) = box.decodedMessages.last {
                #expect(status.reason == .hotkeyForbidden)
                #expect(status.defaultInputIsNextingMic == false)
                #expect(status.defaultInputAutoSwitched == false)
            } else {
                Issue.record("Expected hotkeyForbidden status with restored hints")
            }

            await coordinator.stop()
        }

        /// Defect 1 regression: when `.streaming` has ALREADY entered its 500 ms `watchdogInterval`
        /// sleep, releasing PTT MUST cancel the long sleep and switch to `delayStepInterval` so
        /// grace auto-restore fires well under 200 ms (never delayed to ~500 ms).
        @Test func realWatchdogTaskAutoRestoresAfterGraceWithoutWaitingForStreamingWatchdogInterval() async throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            let audio = MockDefaultInputAudioSystem()
            let output = StubMicOutput(driverState: .ready, consumersActive: false)
            let controller = HostVirtualMicDefaultInputController(
                sessionId: "sess-real-watchdog",
                hostPid: 9_007,
                store: store,
                audio: audio,
                nowISO8601: { "2026-12-18T05:00:00Z" }
            )
            let coordinator = HostVirtualMicCoordinator(
                generation: .init(rawValue: "sess-real-watchdog"),
                output: output,
                hasInputScope: false,
                isMicOnlySession: true,
                defaultInputController: controller,
                isAccessibilityTrusted: { false },
                isScreenLocked: { false },
                watchdogInterval: .milliseconds(500),
                delayStepInterval: .milliseconds(10),
                toggleTapDelay: .zero,
                tailRestoreGraceSeconds: 0.050,
                enableSystemScreenLockMonitor: false
            )

            await coordinator.channelOpened()
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "wd-1", open: true, mode: .ptt)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)

            // Let streaming watchdogTask definitely enter its 500 ms sleep!
            try await Task.sleep(for: .milliseconds(60))

            let closedAt = ContinuousClock.now
            await coordinator.receiveControlFrame(
                try RemoteMicFrameCodec.encode(.gate(.init(takeId: "wd-1", open: false, mode: .ptt)))
            )
            #expect(audio.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)

            var restoredElapsed: Duration?
            for _ in 0..<40 {
                if audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice" {
                    restoredElapsed = closedAt.duration(to: .now)
                    break
                }
                try await Task.sleep(for: .milliseconds(10))
            }
            let elapsed = try #require(restoredElapsed)
            // Must complete well under 250 ms (never stalled by the 500 ms streaming watchdogInterval!)
            #expect(elapsed < .milliseconds(250))
            #expect(store.loadBackup() == nil)

            await coordinator.stop()
        }

        @Test func startupCrashRecoveryAndExitFallbackHonorLivenessAndNonClobber() throws {
            let (root, store) = try makeTempStore()
            defer { try? FileManager.default.removeItem(at: root) }

            let backup = RemoteMicDefaultInputBackup(
                previousDefaultInputUID: "BuiltInMicrophoneDevice",
                previousDefaultInputName: "MacBook Pro Microphone",
                switchedAt: "2026-12-17T12:00:00Z",
                sessionId: "sess-crash",
                hostPid: 4_321
            )

            // 1. Owner host PID is alive -> do NOT disturb active session
            try store.saveBackup(backup)
            let audioAlive = MockDefaultInputAudioSystem(
                currentDefault: HostAudioInputDevice(
                    uid: RemoteMicCapability.publicDeviceUID,
                    name: RemoteMicCapability.deviceName
                )
            )
            let aliveOutcome = HostVirtualMicDefaultInputRecovery.recoverStaleBackupIfNeeded(
                store: store,
                audio: audioAlive,
                isOwnerProcessAlive: { $0 == 4_321 }
            )
            #expect(aliveOutcome == .ownerStillAlive)
            #expect(audioAlive.defaultInputDevice()?.uid == RemoteMicCapability.publicDeviceUID)
            #expect(store.loadBackup() == backup)

            // 2. Owner host PID is dead -> restore previous default input & delete backup
            let deadOutcome = HostVirtualMicDefaultInputRecovery.recoverStaleBackupIfNeeded(
                store: store,
                audio: audioAlive,
                isOwnerProcessAlive: { _ in false }
            )
            #expect(deadOutcome == .restored(uid: "BuiltInMicrophoneDevice"))
            #expect(audioAlive.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)

            // 3. Dead host, but user already switched to 3rd mic -> delete backup without clobbering
            try store.saveBackup(backup)
            let audioThird = MockDefaultInputAudioSystem(
                currentDefault: HostAudioInputDevice(uid: "USB-Headset", name: "USB Headset"),
                presentDevices: [
                    "BuiltInMicrophoneDevice": "MacBook Pro Microphone",
                    "USB-Headset": "USB Headset",
                    RemoteMicCapability.publicDeviceUID: RemoteMicCapability.deviceName,
                ]
            )
            let thirdOutcome = HostVirtualMicDefaultInputRecovery.recoverStaleBackupIfNeeded(
                store: store,
                audio: audioThird,
                isOwnerProcessAlive: { _ in false }
            )
            #expect(thirdOutcome == .skippedDifferentDefault)
            #expect(audioThird.defaultInputDevice()?.uid == "USB-Headset")
            #expect(audioThird.recordedSetCalls.isEmpty)
            #expect(store.loadBackup() == nil)

            // 4. Dead host, previous USB device unplugged -> clean up backup safely
            try store.saveBackup(backup)
            let audioMissing = MockDefaultInputAudioSystem(
                currentDefault: HostAudioInputDevice(
                    uid: RemoteMicCapability.publicDeviceUID,
                    name: RemoteMicCapability.deviceName
                ),
                presentDevices: [RemoteMicCapability.publicDeviceUID: RemoteMicCapability.deviceName]
            )
            let missingOutcome = HostVirtualMicDefaultInputRecovery.recoverStaleBackupIfNeeded(
                store: store,
                audio: audioMissing,
                isOwnerProcessAlive: { _ in false }
            )
            #expect(missingOutcome == .previousDeviceMissing)
            #expect(audioMissing.recordedSetCalls.isEmpty)
            #expect(store.loadBackup() == nil)

            // 5. Graceful exit fallback only restores backups owned by matching hostPid
            try store.saveBackup(backup)
            let audioExit = MockDefaultInputAudioSystem(
                currentDefault: HostAudioInputDevice(
                    uid: RemoteMicCapability.publicDeviceUID,
                    name: RemoteMicCapability.deviceName
                )
            )
            #expect(
                HostVirtualMicDefaultInputRecovery.restoreOwnedBackupOnExit(
                    hostPid: 9_999,
                    store: store,
                    audio: audioExit
                ) == .noBackup
            )
            #expect(store.loadBackup() == backup)
            #expect(
                HostVirtualMicDefaultInputRecovery.restoreOwnedBackupOnExit(
                    hostPid: 4_321,
                    store: store,
                    audio: audioExit
                ) == .restored(uid: "BuiltInMicrophoneDevice")
            )
            #expect(audioExit.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
            #expect(store.loadBackup() == nil)
        }

        @Test func reentrantStopAndGateCloseDuringNoticeCallbackNeverLeaveGateOrHotkeyOpen() async throws {
            // Case A: stop() races while onDefaultInputNoticeChanged suspends inside
            // refreshEnvironmentSnapshot() before handleGateMessage evaluates open=true.
            do {
                let (root, store) = try makeTempStore()
                defer { try? FileManager.default.removeItem(at: root) }

                let audio = MockDefaultInputAudioSystem()
                let output = StubMicOutput(driverState: .notInstalled, consumersActive: false)
                let hotkeys = RecordingHotkeyDriver()
                let relay = SuspendingNoticeRelay()

                let controller = HostVirtualMicDefaultInputController(
                    sessionId: "sess-reenter-stop-notice",
                    hostPid: 9_101,
                    store: store,
                    audio: audio,
                    nowISO8601: { "2026-12-17T12:00:00Z" }
                )
                let coordinator = HostVirtualMicCoordinator(
                    generation: .init(rawValue: "sess-reenter-stop-notice"),
                    output: output,
                    hotkeyDriver: hotkeys,
                    hasInputScope: true,
                    isMicOnlySession: false,
                    defaultInputController: controller,
                    isAccessibilityTrusted: { true },
                    isScreenLocked: { false },
                    currentInputEpoch: { 1 },
                    onGateStateChanged: { state in await relay.receiveGateState(state) },
                    onDefaultInputNoticeChanged: { notice in await relay.receiveNotice(notice) },
                    watchdogInterval: .seconds(60),
                    delayStepInterval: .seconds(60),
                    toggleTapDelay: .zero,
                    enableSystemScreenLockMonitor: false
                )

                await coordinator.channelOpened()
                // Driver becomes ready -> refreshEnvironmentSnapshot during open gate will notify .notSystemInput
                output.update(driverState: .ready, consumersActive: false)
                await relay.arm(suspendOn: .notSystemInput)

                let hotkey = RemoteMicHotkeySpec(keyCode: 61, modifiers: .option, mode: .hold)
                let openFrame = try RemoteMicFrameCodec.encode(
                    .gate(.init(takeId: "take-stop-race", open: true, mode: .ptt, inputEpoch: 1, hotkey: hotkey))
                )
                let openTask = Task {
                    await coordinator.receiveControlFrame(openFrame)
                }

                await relay.waitUntilSuspended()
                await coordinator.stop()
                await relay.resume()
                await openTask.value

                #expect(!coordinator.audioPipe.isGateOpen)
                #expect(await coordinator.currentGateState == .muted)
                #expect(await hotkeys.events.isEmpty)
                #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
                #expect(store.loadBackup() == nil)
                #expect(!(await relay.gateStates.contains(.streaming)))
                #expect(await relay.notices.last == HostRemoteMicIndicatorPolicy.DefaultInputNotice.none)
            }

            // Case B: fast PTT release (gate.open = false) and subsequent stop() race while
            // onDefaultInputNoticeChanged(.temporarySwitched) is suspended on first screen-mode take.
            do {
                let (root, store) = try makeTempStore()
                defer { try? FileManager.default.removeItem(at: root) }

                let audio = MockDefaultInputAudioSystem()
                let output = StubMicOutput(driverState: .ready, consumersActive: false)
                let hotkeys = RecordingHotkeyDriver()
                let relay = SuspendingNoticeRelay()

                let controller = HostVirtualMicDefaultInputController(
                    sessionId: "sess-reenter-close-notice",
                    hostPid: 9_102,
                    store: store,
                    audio: audio,
                    nowISO8601: { "2026-12-17T12:00:00Z" }
                )
                let coordinator = HostVirtualMicCoordinator(
                    generation: .init(rawValue: "sess-reenter-close-notice"),
                    output: output,
                    hotkeyDriver: hotkeys,
                    hasInputScope: true,
                    isMicOnlySession: false,
                    defaultInputController: controller,
                    isAccessibilityTrusted: { true },
                    isScreenLocked: { false },
                    currentInputEpoch: { 2 },
                    onGateStateChanged: { state in await relay.receiveGateState(state) },
                    onDefaultInputNoticeChanged: { notice in await relay.receiveNotice(notice) },
                    watchdogInterval: .seconds(60),
                    delayStepInterval: .seconds(60),
                    toggleTapDelay: .zero,
                    enableSystemScreenLockMonitor: false
                )

                await coordinator.channelOpened()
                await relay.arm(suspendOn: .temporarySwitched)

                let hotkey = RemoteMicHotkeySpec(keyCode: 61, modifiers: .option, mode: .hold)
                let openFrame = try RemoteMicFrameCodec.encode(
                    .gate(.init(takeId: "take-fast-ptt", open: true, mode: .ptt, inputEpoch: 2, hotkey: hotkey))
                )
                let closeFrame = try RemoteMicFrameCodec.encode(
                    .gate(.init(takeId: "take-fast-ptt", open: false, mode: .ptt))
                )

                let openTask = Task {
                    await coordinator.receiveControlFrame(openFrame)
                }
                await relay.waitUntilSuspended()
                // Fast PTT release arrives while HUD notice sync is still suspended
                await coordinator.receiveControlFrame(closeFrame)
                await relay.resume()
                await openTask.value

                #expect(!coordinator.audioPipe.isGateOpen)
                #expect(await coordinator.currentGateState == .muted)
                #expect(
                    await hotkeys.events == [
                        .init(keyCode: 61, modifiers: .option, isDown: true),
                        .init(keyCode: 61, modifiers: .option, isDown: false),
                    ]
                )
                #expect(await relay.gateStates.last == .muted)

                await coordinator.stop()
                #expect(audio.defaultInputDevice()?.uid == "BuiltInMicrophoneDevice")
                #expect(store.loadBackup() == nil)
                #expect(await relay.notices.last == HostRemoteMicIndicatorPolicy.DefaultInputNotice.none)
            }
        }
    }
#endif
