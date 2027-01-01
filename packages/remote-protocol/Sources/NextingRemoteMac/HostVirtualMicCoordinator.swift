#if os(macOS)
    import AVFoundation
    import Foundation
    import NextingRemoteProtocol
    import NextingRemoteWebRTC

    /// Output sink abstraction for the host virtual microphone HAL driver
    /// (implemented by `MacVirtualMicAudioOutput` using CoreAudio AUHAL targeting
    /// `ai.nexting.mic.feeder`).
    public protocol HostVirtualMicOutput: Sendable {
        /// Read-only probe of virtual mic installation/availability.
        func probeDriver() -> RemoteMicDriverState
        /// True when any macOS app is actively reading from `Nexting Mic`.
        var consumersActive: Bool { get }
        /// Starts CoreAudio output / device listeners. Must never affect screen/input on failure.
        func start(
            onStateChanged: @escaping @Sendable (RemoteMicDriverState, Bool) -> Void
        ) throws
        /// Enqueues 48 kHz mono Float32 PCM samples. Returns false on I/O failure.
        func writePCM(_ samples: UnsafeBufferPointer<Float>) -> Bool
        /// Clears any buffered audio so output immediately renders 0.0 silence.
        func flushSilence()
        /// Stops output and removes any CoreAudio listeners.
        func stop()
    }

    /// Minimal hotkey injection interface implemented by `HostInputInjector`.
    public protocol HostVirtualMicHotkeyDriver: Sendable {
        @discardableResult
        func applyMicHotkey(
            keyCode: UInt16,
            modifiers: RemoteKeyModifiers,
            isDown: Bool,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool
    }

    extension HostInputInjector: HostVirtualMicHotkeyDriver {}

    /// Thread-safe, zero-actor-hop PCM intake pipe sitting between
    /// `WebRTCRemoteMicSink` (WebRTC audio thread) and `HostVirtualMicOutput`.
    /// Defaults to fail-closed (`gateOpen == false`), uses a fixed 120 ms
    /// `WebRTCAudioBuffer` (5,760 mono 48 kHz samples) to bound latency, and
    /// never logs audio content.
    public final class HostVirtualMicAudioPipe: @unchecked Sendable {
        public static let targetSampleRate: Double = 48_000
        /// 120 ms at 48 kHz mono.
        public static let ringCapacitySamples: Int = 5_760

        private let lock = NSLock()
        private let output: any HostVirtualMicOutput
        private let ring = WebRTCAudioBuffer(capacity: HostVirtualMicAudioPipe.ringCapacitySamples)
        private var scratch: [Float] = []
        private var drainScratch: [Float] = .init(repeating: 0, count: 1_920)
        private var gateOpen = false
        private var ioErrorNotified = false
        private var onIOError: (@Sendable () -> Void)?
        private var _forwardedFrames = 0
        private var _droppedMutedFrames = 0

        public init(output: any HostVirtualMicOutput) {
            self.output = output
            self.ring.reset(enabled: false)
        }

        func setIOErrorHandler(_ handler: (@Sendable () -> Void)?) {
            lock.withLock {
                onIOError = handler
            }
        }

        public var isGateOpen: Bool {
            lock.withLock { gateOpen }
        }

        public var metrics: (forwardedFrames: Int, droppedMutedFrames: Int) {
            lock.withLock { (_forwardedFrames, _droppedMutedFrames) }
        }

        public func setGateOpen(_ open: Bool) {
            lock.withLock {
                gateOpen = open
                if open {
                    ioErrorNotified = false
                    ring.reset(enabled: true)
                } else {
                    ring.reset(enabled: false)
                }
            }
        }

        public func flushSilence() {
            lock.withLock {
                ring.reset(enabled: gateOpen)
            }
            output.flushSilence()
        }

        /// Called directly on the WebRTC audio render thread. Drops audio
        /// immediately whenever the gate is closed.
        public func receive(_ pcmBuffer: AVAudioPCMBuffer) {
            let frameCount = Int(pcmBuffer.frameLength)
            guard frameCount > 0 else { return }

            let ioErrorCallback: (@Sendable () -> Void)? = lock.withLock {
                guard gateOpen else {
                    _droppedMutedFrames += frameCount
                    return nil
                }
                let monoCount = extractMono48kLocked(from: pcmBuffer, frameCount: frameCount)
                guard monoCount > 0 else { return nil }

                // Pass through bounded 120 ms ring so bursts never build unbounded latency.
                let wroteOk = scratch.withUnsafeBufferPointer { ptr -> Bool in
                    let slice = UnsafeBufferPointer(start: ptr.baseAddress, count: monoCount)
                    ring.write(slice)
                    if drainScratch.count < monoCount {
                        drainScratch = [Float](repeating: 0, count: monoCount)
                    }
                    return drainScratch.withUnsafeMutableBufferPointer { dst in
                        let outSlice = UnsafeMutableBufferPointer(start: dst.baseAddress, count: monoCount)
                        ring.read(into: outSlice)
                        return output.writePCM(UnsafeBufferPointer(start: outSlice.baseAddress, count: monoCount))
                    }
                }

                if wroteOk {
                    _forwardedFrames += monoCount
                    return nil
                } else {
                    guard !ioErrorNotified else { return nil }
                    ioErrorNotified = true
                    gateOpen = false
                    ring.reset(enabled: false)
                    return onIOError
                }
            }

            ioErrorCallback?()
        }

        /// Extracts mono 48 kHz Float32 samples into `scratch`. Must be called under `lock`.
        private func extractMono48kLocked(from buffer: AVAudioPCMBuffer, frameCount: Int) -> Int {
            let srcRate = buffer.format.sampleRate
            let channels = max(1, Int(buffer.format.channelCount))
            guard srcRate > 0 else { return 0 }

            // Stage 1: obtain mono Float32 at srcRate in a temporary array or directly.
            var monoSource = [Float](repeating: 0, count: frameCount)
            if let floatChannels = buffer.floatChannelData {
                if channels == 1 {
                    let ch0 = floatChannels[0]
                    for i in 0..<frameCount {
                        let s = ch0[i]
                        monoSource[i] = s.isFinite ? min(max(s, -1.0), 1.0) : 0
                    }
                } else {
                    let inv = 1.0 / Float(channels)
                    for i in 0..<frameCount {
                        var sum: Float = 0
                        for c in 0..<channels {
                            let s = floatChannels[c][i]
                            if s.isFinite { sum += s }
                        }
                        monoSource[i] = min(max(sum * inv, -1.0), 1.0)
                    }
                }
            } else if let int16Channels = buffer.int16ChannelData {
                let scale: Float = 1.0 / 32768.0
                if channels == 1 {
                    let ch0 = int16Channels[0]
                    for i in 0..<frameCount {
                        monoSource[i] = Float(ch0[i]) * scale
                    }
                } else {
                    let inv = scale / Float(channels)
                    for i in 0..<frameCount {
                        var sum: Float = 0
                        for c in 0..<channels {
                            sum += Float(int16Channels[c][i])
                        }
                        monoSource[i] = min(max(sum * inv, -1.0), 1.0)
                    }
                }
            } else {
                return 0
            }

            // Stage 2: copy or linear-resample to 48 kHz.
            if abs(srcRate - Self.targetSampleRate) < 1.0 {
                if scratch.count < frameCount {
                    scratch = [Float](repeating: 0, count: frameCount)
                }
                for i in 0..<frameCount {
                    scratch[i] = monoSource[i]
                }
                return frameCount
            }

            let outCount = max(1, Int((Double(frameCount) * Self.targetSampleRate / srcRate).rounded()))
            if scratch.count < outCount {
                scratch = [Float](repeating: 0, count: outCount)
            }
            let ratio = Double(frameCount - 1) / Double(max(1, outCount - 1))
            for i in 0..<outCount {
                let pos = Double(i) * ratio
                let idx0 = min(Int(pos), frameCount - 1)
                let idx1 = min(idx0 + 1, frameCount - 1)
                let frac = Float(pos - Double(idx0))
                scratch[i] = monoSource[idx0] * (1.0 - frac) + monoSource[idx1] * frac
            }
            return outCount
        }
    }

    /// Supplied only by a screen host with an embedded installer. No remote
    /// filename, script, password or arbitrary command enters this interface.
    public struct HostMicSetup: Sendable {
        public typealias Check = @Sendable () async -> Bool
        let acceptsControl: @Sendable (RemoteConnectionGeneration, UInt64) async -> Bool
        let request: @Sendable (@escaping Check) async -> RemoteMicSetupResult

        public init(
            acceptsControl: @escaping @Sendable (RemoteConnectionGeneration, UInt64) async -> Bool,
            request: @escaping @Sendable (@escaping Check) async -> RemoteMicSetupResult
        ) {
            self.acceptsControl = acceptsControl
            self.request = request
        }
    }

    /// Coordinates the macOS host side of the Remote Virtual Microphone:
    /// - Drives `RemoteMicGatePolicy` state transitions
    /// - Enforces 500 ms keepalive / arming / tail-drain watchdog
    /// - Bridges `HostInputInjector` hotkeys (`preDelayMs`, `postDelayMs`, `hold`/`toggle`)
    /// - Fails closed immediately on screen lock, disconnect, timeout, or driver I/O error
    /// - Fails open relative to screen/input/file transfer: errors only degrade virtual mic
    public actor HostVirtualMicCoordinator {
        public static let defaultTailRestoreGraceSeconds: TimeInterval = 0.180

        public nonisolated let audioPipe: HostVirtualMicAudioPipe

        private let generation: RemoteConnectionGeneration
        private let output: any HostVirtualMicOutput
        private let hotkeyDriver: (any HostVirtualMicHotkeyDriver)?
        private let hasInputScope: Bool
        private let isAccessibilityTrusted: @Sendable () -> Bool
        private let isScreenLocked: @Sendable () -> Bool
        private let currentInputEpoch: @Sendable () async -> UInt64?
        private let sendFrame: @Sendable (Data) async throws -> Void
        private let onGateStateChanged: @Sendable (RemoteMicGateState) async -> Void
        private let onDefaultInputNoticeChanged:
            @Sendable (HostRemoteMicIndicatorPolicy.DefaultInputNotice) async -> Void
        private let isMicOnlySession: Bool
        private let setup: HostMicSetup?
        private var setupTask: Task<Void, Never>?
        private var lastSetupID: UInt64 = 0
        private var lastSetupTime: TimeInterval?
        private let defaultInputController: HostVirtualMicDefaultInputController?
        private let clock: @Sendable () -> TimeInterval
        private let watchdogInterval: Duration
        private let delayStepInterval: Duration
        private let toggleTapDelay: Duration
        private let tailRestoreGraceSeconds: TimeInterval
        private let enableSystemScreenLockMonitor: Bool

        private var policy: RemoteMicGatePolicy
        private var policyRevision: UInt64 = 0
        private var channelOpen = false
        private var outputStarted = false
        private var stopped = false
        private var watchdogTask: Task<Void, Never>?
        private var watchdogSleepInterval: Duration?
        private var pendingTailRestoreDeadline: TimeInterval?
        private var screenLockMonitor: HostScreenLockMonitor?
        private var lastNotifiedGateState: RemoteMicGateState = .muted
        private var lastNotifiedDefaultInputNotice: HostRemoteMicIndicatorPolicy.DefaultInputNotice = .none

        public init(
            generation: RemoteConnectionGeneration,
            output: any HostVirtualMicOutput,
            hotkeyDriver: (any HostVirtualMicHotkeyDriver)? = nil,
            hasInputScope: Bool = true,
            isMicOnlySession: Bool = false,
            setup: HostMicSetup? = nil,
            defaultInputController: HostVirtualMicDefaultInputController? = nil,
            isAccessibilityTrusted: @escaping @Sendable () -> Bool = { HostPermissions().accessibilityTrusted() },
            isScreenLocked: (@Sendable () -> Bool)? = nil,
            currentInputEpoch: @escaping @Sendable () async -> UInt64? = { nil },
            sendFrame: @escaping @Sendable (Data) async throws -> Void = { _ in },
            onGateStateChanged: @escaping @Sendable (RemoteMicGateState) async -> Void = { _ in },
            onDefaultInputNoticeChanged:
                @escaping @Sendable (HostRemoteMicIndicatorPolicy.DefaultInputNotice) async -> Void = { _ in },
            clock: @escaping @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
            watchdogInterval: Duration = .milliseconds(500),
            delayStepInterval: Duration = .milliseconds(20),
            toggleTapDelay: Duration = .milliseconds(30),
            tailRestoreGraceSeconds: TimeInterval = HostVirtualMicCoordinator.defaultTailRestoreGraceSeconds,
            enableSystemScreenLockMonitor: Bool = true
        ) {
            self.generation = generation
            self.output = output
            self.hotkeyDriver = hotkeyDriver
            self.hasInputScope = hasInputScope
            self.isMicOnlySession = isMicOnlySession
            self.setup = hasInputScope && !isMicOnlySession ? setup : nil
            self.defaultInputController = defaultInputController
            let resolvedIsScreenLocked = isScreenLocked ?? { HostScreenLockMonitor.isLocked() }
            self.isAccessibilityTrusted = isAccessibilityTrusted
            self.isScreenLocked = resolvedIsScreenLocked
            self.currentInputEpoch = currentInputEpoch
            self.sendFrame = sendFrame
            self.onGateStateChanged = onGateStateChanged
            self.onDefaultInputNoticeChanged = onDefaultInputNoticeChanged
            self.clock = clock
            self.watchdogInterval = watchdogInterval
            self.delayStepInterval = delayStepInterval
            self.toggleTapDelay = toggleTapDelay
            self.tailRestoreGraceSeconds = max(0, tailRestoreGraceSeconds)
            self.enableSystemScreenLockMonitor = enableSystemScreenLockMonitor

            let initialDriverState = output.probeDriver()
            let initialConsumersActive = output.consumersActive
            let initialSupportsHotkey = hasInputScope && hotkeyDriver != nil && isAccessibilityTrusted()
            let initialHints = defaultInputController?.inspect(
                driverState: initialDriverState,
                consumersActive: initialConsumersActive
            ).hints
            self.policy = RemoteMicGatePolicy(
                driverState: initialDriverState,
                locked: resolvedIsScreenLocked(),
                consumersActive: initialConsumersActive,
                supportsHotkey: initialSupportsHotkey,
                defaultInputHints: initialHints
            )
            self.audioPipe = HostVirtualMicAudioPipe(output: output)
        }

        public nonisolated func receivePCM(_ pcmBuffer: AVAudioPCMBuffer) {
            audioPipe.receive(pcmBuffer)
        }

        public var currentStatus: RemoteMicStatus {
            policy.makeStatus()
        }

        public var currentGateState: RemoteMicGateState {
            policy.gateState
        }

        public func channelOpened() async {
            guard !stopped else { return }
            channelOpen = true
            audioPipe.setIOErrorHandler { [weak self] in
                Task { await self?.handleDriverIOError() }
            }
            if enableSystemScreenLockMonitor && screenLockMonitor == nil {
                screenLockMonitor = HostScreenLockMonitor { [weak self] locked in
                    Task { await self?.handleScreenLockChanged(locked) }
                }
            }
            await refreshEnvironmentSnapshot(allowSend: false)
            guard !stopped else { return }
            if policy.driverState == .ready && !startOutputIfReady() {
                _ = policy.onDriverIOError()
            }
            var pendingNotice: HostRemoteMicIndicatorPolicy.DefaultInputNotice?
            if let defaultInputController {
                defaultInputController.startObserving { [weak self] in
                    Task { await self?.handleDefaultInputChanged() }
                }
                // P1: never switch default input on connect while muted.
                let snapshot = defaultInputController.inspect(
                    driverState: policy.driverState,
                    consumersActive: policy.consumersActive
                )
                policy.setDefaultInputHintsSilently(snapshot.hints)
                pendingNotice = snapshot.notice
            }
            let rev = policyRevision
            await sendMessage(.hello(policy.makeHello(supportsSetup: setup != nil)))
            if let pendingNotice, !stopped, policyRevision == rev {
                await notifyDefaultInputNoticeIfChanged(pendingNotice)
            }
        }

        public func channelClosed() async {
            setupTask?.cancel()
            channelOpen = false
            pendingTailRestoreDeadline = nil
            watchdogTask?.cancel()
            watchdogTask = nil
            watchdogSleepInterval = nil
            let rev = bumpRevision()
            let actions = policy.onTransportLost()
            await executeFailClosedActionsAndRestore(
                actions,
                revision: rev,
                allowSend: false,
                includeManualPin: true
            )
        }

        public func handleTransportInterrupted() async {
            setupTask?.cancel()
            pendingTailRestoreDeadline = nil
            let actions = policy.onTransportLost()
            let needsRestore = defaultInputController != nil
            guard !actions.isEmpty || needsRestore else {
                syncWatchdog()
                return
            }
            let rev = bumpRevision()
            await executeFailClosedActionsAndRestore(
                actions,
                revision: rev,
                allowSend: channelOpen,
                includeManualPin: true
            )
            syncWatchdog()
        }

        /// Local host-initiated mute (e.g. clicking Mute on `HostRemoteMicIndicator`).
        /// Immediately closes the audio gate, flushes silence, releases any held
        /// hotkey, restores auto-switched default input with 0 ms grace, and
        /// notifies the controller with `reason: .hostMuted`.
        public func forceHostMute() async {
            guard !stopped else { return }
            pendingTailRestoreDeadline = nil
            let actions = policy.onHostMuted()
            let needsRestore = defaultInputController?.shouldAutoRestoreAfterTake == true
            guard !actions.isEmpty || needsRestore else {
                syncWatchdog()
                return
            }
            let rev = bumpRevision()
            await executeFailClosedActionsAndRestore(
                actions,
                revision: rev,
                allowSend: channelOpen,
                includeManualPin: false
            )
            syncWatchdog()
        }

        public func receiveControlFrame(_ data: Data) async {
            guard !stopped else { return }
            let message: RemoteMicMessage
            do {
                message = try RemoteMicFrameCodec.decode(data)
            } catch {
                HostDiag.log("remote mic frame decode ignored: \(error)")
                return
            }

            switch message {
            case .gate(let gate):
                await handleGateMessage(gate)
            case .keepalive(let keepalive):
                let actions = policy.handleKeepalive(keepalive, now: clock())
                guard !actions.isEmpty else { return }
                let rev = bumpRevision()
                await executeActions(actions, revision: rev, allowSend: channelOpen)
            case .probe:
                await reportDriver()
            case .setup(let id, let epoch):
                await requestSetup(id: id, epoch: epoch)
            case .hello, .status, .setupResult, .ignored:
                break
            }
        }

        private func reportDriver() async {
            let sent = await refreshEnvironmentSnapshot(allowSend: channelOpen, prepareOutput: true)
            syncWatchdog()
            if !sent { await sendMessage(.status(policy.makeStatus())) }
        }

        private func allowsSetup(epoch: UInt64) async -> Bool {
            guard let setup, await setup.acceptsControl(generation, epoch) else { return false }
            return !Task.isCancelled && channelOpen && !stopped && !policy.locked
                && !isScreenLocked() && isAccessibilityTrusted() && policy.phase == .muted
                && output.probeDriver() == .notInstalled
        }

        private func requestSetup(id: UInt64, epoch: UInt64) async {
            guard let setup, channelOpen, id > lastSetupID else { return }
            lastSetupID = id
            guard setupTask == nil, lastSetupTime.map({ clock() - $0 >= 2 }) ?? true else {
                await sendMessage(.setupResult(requestId: id, result: .busy))
                return
            }
            // Keep the session event loop free for input and teardown during authorization.
            setupTask = Task { [weak self] in
                guard let self else { return }
                await self.runSetup(setup, id: id, epoch: epoch)
            }
        }

        private func runSetup(_ setup: HostMicSetup, id: UInt64, epoch: UInt64) async {
            defer { setupTask = nil }
            let result: RemoteMicSetupResult
            if await allowsSetup(epoch: epoch) {
                lastSetupTime = clock()
                result = await setup.request { [weak self] in
                    await self?.allowsSetup(epoch: epoch) ?? false
                }
            } else {
                result = .failed
            }
            guard !Task.isCancelled, !stopped, channelOpen else { return }
            await reportDriver()
            if !Task.isCancelled { await sendMessage(.setupResult(requestId: id, result: result)) }
        }

        public func handleScreenLockChanged(_ locked: Bool) async {
            if locked { setupTask?.cancel() }
            guard !stopped else { return }
            if locked {
                pendingTailRestoreDeadline = nil
                let actions = policy.onScreenLocked()
                let needsRestore = defaultInputController?.shouldAutoRestoreAfterTake == true
                guard !actions.isEmpty || needsRestore else {
                    syncWatchdog()
                    return
                }
                let rev = bumpRevision()
                await executeFailClosedActionsAndRestore(
                    actions,
                    revision: rev,
                    allowSend: channelOpen,
                    includeManualPin: false
                )
                syncWatchdog()
                return
            }

            let actions = policy.onScreenUnlocked()
            guard !actions.isEmpty else {
                syncWatchdog()
                return
            }
            let rev = bumpRevision()
            await executeActions(actions, revision: rev, allowSend: channelOpen)
            syncWatchdog()
        }

        public func handleInputPermissionChanged(_ trusted: Bool) async {
            if !trusted { setupTask?.cancel() }
            guard !stopped else { return }
            let canUseHotkey = hasInputScope && hotkeyDriver != nil && trusted
            let wasActive = policy.phase != .muted
            let actions =
                canUseHotkey
                ? policy.updateEnvironment(supportsHotkey: true)
                : policy.onInputUnavailable()
            guard !actions.isEmpty else {
                syncWatchdog()
                return
            }
            let rev = bumpRevision()
            if !canUseHotkey && wasActive && policy.phase == .muted {
                await executeFailClosedActionsAndRestore(
                    actions,
                    revision: rev,
                    allowSend: channelOpen,
                    includeManualPin: false
                )
            } else {
                await executeActions(actions, revision: rev, allowSend: channelOpen)
            }
            syncWatchdog()
        }

        public func handleDriverStateChanged(
            driverState: RemoteMicDriverState,
            consumersActive: Bool
        ) async {
            guard !stopped else { return }
            if driverState != .ready {
                outputStarted = false
                pendingTailRestoreDeadline = nil
            }
            var actions = policy.updateEnvironment(
                driverState: driverState,
                consumersActive: consumersActive
            )
            if driverState != .ready {
                let needsRestore = defaultInputController != nil
                if !actions.isEmpty || needsRestore {
                    let rev = bumpRevision()
                    await executeFailClosedActionsAndRestore(
                        actions,
                        revision: rev,
                        allowSend: channelOpen,
                        includeManualPin: true
                    )
                }
                syncWatchdog()
                return
            }

            var pendingNotice: HostRemoteMicIndicatorPolicy.DefaultInputNotice?
            if let defaultInputController {
                let snapshot = defaultInputController.inspect(
                    driverState: policy.driverState,
                    consumersActive: policy.consumersActive
                )
                pendingNotice = snapshot.notice
                let hintsChanged = policy.setDefaultInputHintsSilently(snapshot.hints)
                if hintsChanged {
                    actions = replaceOrAppendStatusAction(actions)
                }
            }
            let rev: UInt64
            if !actions.isEmpty {
                rev = bumpRevision()
                await executeActions(actions, revision: rev, allowSend: channelOpen)
            } else {
                rev = policyRevision
            }
            syncWatchdog()
            if let pendingNotice, !stopped, policyRevision == rev {
                await notifyDefaultInputNoticeIfChanged(pendingNotice)
            }
        }

        /// Re-evaluates default-input hints and HUD notice when CoreAudio
        /// reports a system default-input device change.
        public func handleDefaultInputChanged() async {
            guard !stopped, let defaultInputController else { return }
            let snapshot = defaultInputController.inspect(
                driverState: policy.driverState,
                consumersActive: policy.consumersActive
            )
            if !defaultInputController.shouldAutoRestoreAfterTake {
                pendingTailRestoreDeadline = nil
                syncWatchdog()
            }
            let actions = policy.updateDefaultInputHints(snapshot.hints)
            let rev: UInt64
            if !actions.isEmpty {
                rev = bumpRevision()
                await executeActions(actions, revision: rev, allowSend: channelOpen)
            } else {
                rev = policyRevision
            }
            if !stopped, policyRevision == rev {
                await notifyDefaultInputNoticeIfChanged(snapshot.notice)
            }
        }

        /// Explicit local user click on `"临时切换"` on `HostRemoteMicIndicator`.
        /// Cancels any pending tail-restore grace, writes atomic backup first,
        /// switches macOS default input to `Nexting Mic` pinned until manual
        /// restore or disconnect/quit, updates HUD, and immediately emits `mic.status`.
        public func switchDefaultInputManually() async {
            guard !stopped, let defaultInputController else { return }
            pendingTailRestoreDeadline = nil
            _ = await refreshEnvironmentSnapshot(allowSend: false)
            guard !stopped else { return }
            let snapshot = defaultInputController.switchManually(
                driverState: policy.driverState,
                consumersActive: policy.consumersActive
            )
            let actions = policy.updateDefaultInputHints(snapshot.hints)
            let rev: UInt64
            if !actions.isEmpty {
                rev = bumpRevision()
                await executeActions(actions, revision: rev, allowSend: channelOpen)
            } else {
                rev = policyRevision
                if channelOpen && !stopped {
                    await sendMessage(.status(policy.makeStatus()))
                }
            }
            syncWatchdog()
            if !stopped, policyRevision == rev {
                await notifyDefaultInputNoticeIfChanged(snapshot.notice)
            }
        }

        /// Explicit local user click on `"恢复原麦"` on `HostRemoteMicIndicator`.
        /// Cancels grace, clears manual pin, restores the backed-up input
        /// (without clobbering a 3rd mic), deletes the backup file, updates HUD,
        /// and immediately emits `mic.status`.
        public func restoreDefaultInputManually() async {
            guard !stopped, let defaultInputController else { return }
            pendingTailRestoreDeadline = nil
            let snapshot = defaultInputController.restoreManually(
                driverState: policy.driverState,
                consumersActive: policy.consumersActive
            )
            let actions = policy.updateDefaultInputHints(snapshot.hints)
            let rev: UInt64
            if !actions.isEmpty {
                rev = bumpRevision()
                await executeActions(actions, revision: rev, allowSend: channelOpen)
            } else {
                rev = policyRevision
                if channelOpen && !stopped {
                    await sendMessage(.status(policy.makeStatus()))
                }
            }
            syncWatchdog()
            if !stopped, policyRevision == rev {
                await notifyDefaultInputNoticeIfChanged(snapshot.notice)
            }
        }

        public func handleDriverIOError() async {
            guard !stopped else { return }
            outputStarted = false
            pendingTailRestoreDeadline = nil
            let actions = policy.onDriverIOError()
            let needsRestore = defaultInputController != nil
            guard !actions.isEmpty || needsRestore else {
                syncWatchdog()
                return
            }
            let rev = bumpRevision()
            await executeFailClosedActionsAndRestore(
                actions,
                revision: rev,
                allowSend: channelOpen,
                includeManualPin: true
            )
            syncWatchdog()
        }

        public func stop() async {
            guard !stopped else { return }
            stopped = true
            setupTask?.cancel()
            channelOpen = false
            pendingTailRestoreDeadline = nil
            let rev = bumpRevision()
            watchdogTask?.cancel()
            watchdogTask = nil
            watchdogSleepInterval = nil
            screenLockMonitor?.invalidate()
            screenLockMonitor = nil
            audioPipe.setIOErrorHandler(nil)

            let actions = policy.onTransportLost()
            await executeActions(actions, revision: rev, allowSend: false)
            audioPipe.setGateOpen(false)
            audioPipe.flushSilence()
            output.stop()
            outputStarted = false
            defaultInputController?.stopObserving()
            defaultInputController?.restoreIfNeeded()
            await notifyDefaultInputNoticeIfChanged(.none)
            await notifyGateStateIfChanged(.muted)
        }

        /// Exposed for deterministic unit testing of watchdog and grace deadlines.
        public func tickNow() async {
            guard !stopped else { return }
            let now = clock()
            if policy.phase != .muted {
                let previousPhase = policy.phase
                let actions = policy.tick(now: now)
                if !actions.isEmpty {
                    let isFailClosed = actions.contains(where: Self.isFailClosedStatusAction)
                    let rev = bumpRevision()
                    if isFailClosed {
                        await executeFailClosedActionsAndRestore(
                            actions,
                            revision: rev,
                            allowSend: channelOpen,
                            includeManualPin: false
                        )
                    } else {
                        _ = await executeActions(actions, revision: rev, allowSend: channelOpen)
                        if !stopped,
                            policyRevision == rev,
                            previousPhase != .muted,
                            policy.phase == .muted
                        {
                            await armTailRestoreGraceIfOwned(now: clock())
                        }
                    }
                }
                syncWatchdog()
                return
            }

            if let deadline = pendingTailRestoreDeadline, now + 1e-6 >= deadline {
                pendingTailRestoreDeadline = nil
                await completeTailRestoreGrace(allowSend: channelOpen)
            }
            syncWatchdog()
        }

        private func bumpRevision() -> UInt64 {
            policyRevision &+= 1
            return policyRevision
        }

        private func handleGateMessage(_ gate: RemoteMicGate) async {
            _ = await refreshEnvironmentSnapshot(allowSend: channelOpen)
            syncWatchdog()
            guard !stopped else { return }
            let preEpochRevision = policyRevision
            let epoch = await currentInputEpoch()
            guard !stopped else { return }
            // If environment/lock/transport changed while awaiting currentInputEpoch(),
            // re-sync environment before evaluating the gate request.
            if policyRevision != preEpochRevision {
                _ = await refreshEnvironmentSnapshot(allowSend: channelOpen)
                syncWatchdog()
                guard !stopped else { return }
            }

            let previousPhase = policy.phase
            var hintsChangedBeforeGate = false
            var pendingNotice: HostRemoteMicIndicatorPolicy.DefaultInputNotice?
            if gate.open {
                let isIdempotentSameTake: Bool
                switch policy.phase {
                case .armingHotkey(let existingId, _, _, _, _),
                    .streaming(let existingId, _, _, _):
                    isIdempotentSameTake = (existingId == gate.takeId)
                case .muted, .drainingTail:
                    isIdempotentSameTake = false
                }

                if isIdempotentSameTake {
                    pendingTailRestoreDeadline = nil
                } else if policy.canAcceptOpenGate(gate, currentInputEpoch: epoch) {
                    // Cancel any pending tail-restore grace immediately so rapid
                    // back-to-back PTT takes never flap CoreAudio default input.
                    pendingTailRestoreDeadline = nil
                    if let defaultInputController {
                        let snapshot = defaultInputController.prepareForSpeakStart(
                            driverState: policy.driverState,
                            consumersActive: policy.consumersActive
                        )
                        hintsChangedBeforeGate = policy.setDefaultInputHintsSilently(snapshot.hints)
                        pendingNotice = snapshot.notice
                    }
                }
            }

            var actions = policy.handleGate(gate, currentInputEpoch: epoch, now: clock())
            if hintsChangedBeforeGate, !actions.contains(where: Self.isEmitStatusAction) {
                actions.append(.emitStatus(policy.makeStatus()))
            }
            let forceClosedActiveTake =
                gate.open
                && previousPhase != .muted
                && policy.phase == .muted
                && actions.contains(where: Self.isFailClosedStatusAction)
            let rev: UInt64
            if !actions.isEmpty {
                rev = bumpRevision()
                if forceClosedActiveTake {
                    await executeFailClosedActionsAndRestore(
                        actions,
                        revision: rev,
                        allowSend: channelOpen,
                        includeManualPin: false
                    )
                } else {
                    await executeActions(actions, revision: rev, allowSend: channelOpen)
                }
            } else {
                rev = policyRevision
            }
            if !stopped {
                if !gate.open,
                    policyRevision == rev,
                    previousPhase != .muted,
                    policy.phase == .muted
                {
                    await armTailRestoreGraceIfOwned(now: clock())
                }
                syncWatchdog()
                if let pendingNotice, !forceClosedActiveTake, policyRevision == rev {
                    await notifyDefaultInputNoticeIfChanged(pendingNotice)
                }
            }
        }

        /// Re-reads driver, consumer, accessibility, and screen-lock state and
        /// executes any resulting fail-closed cleanup actions immediately so
        /// audio gates or held hotkeys can never be stranded.
        /// Returns `true` ONLY if a `mic.status` message was actually sent.
        @discardableResult
        private func refreshEnvironmentSnapshot(
            allowSend: Bool, prepareOutput: Bool = false
        ) async -> Bool {
            guard !stopped else { return false }
            let driverState = output.probeDriver()
            let consumers = output.consumersActive
            let supportsHotkey = hasInputScope && hotkeyDriver != nil && isAccessibilityTrusted()
            let lockedNow = isScreenLocked()

            var actions: [RemoteMicGatePolicy.Action] = []
            if driverState != .ready {
                outputStarted = false
            }
            actions.append(
                contentsOf: policy.updateEnvironment(
                    driverState: driverState,
                    consumersActive: consumers,
                    supportsHotkey: supportsHotkey
                )
            )
            if lockedNow && !policy.locked {
                actions.append(contentsOf: policy.onScreenLocked())
            } else if !lockedNow && policy.locked {
                actions.append(contentsOf: policy.onScreenUnlocked())
            }

            // Verify the newly enumerated output before publishing ready, but
            // preserve the existing fail-closed reason on a lock or device loss.
            if prepareOutput, driverState == .ready, !lockedNow, !startOutputIfReady() {
                actions = policy.onDriverIOError()
            }
            if policy.driverState != .ready || lockedNow {
                pendingTailRestoreDeadline = nil
                let includeManualPin = (policy.driverState != .ready)
                let needsRestore =
                    includeManualPin
                    ? (defaultInputController != nil)
                    : (defaultInputController?.shouldAutoRestoreAfterTake == true)
                if !actions.isEmpty || needsRestore {
                    let rev = bumpRevision()
                    return await executeFailClosedActionsAndRestore(
                        actions,
                        revision: rev,
                        allowSend: allowSend,
                        includeManualPin: includeManualPin
                    )
                }
                return false
            }

            var pendingNotice: HostRemoteMicIndicatorPolicy.DefaultInputNotice?
            if let defaultInputController {
                let snapshot = defaultInputController.inspect(
                    driverState: policy.driverState,
                    consumersActive: policy.consumersActive
                )
                pendingNotice = snapshot.notice
                if policy.setDefaultInputHintsSilently(snapshot.hints) {
                    actions = replaceOrAppendStatusAction(actions)
                }
            }

            let rev: UInt64
            let sent: Bool
            if !actions.isEmpty {
                rev = bumpRevision()
                sent = await executeActions(actions, revision: rev, allowSend: allowSend)
            } else {
                rev = policyRevision
                sent = false
            }
            if let pendingNotice, !stopped, policyRevision == rev {
                await notifyDefaultInputNoticeIfChanged(pendingNotice)
            }
            return sent
        }

        private static func isEmitStatusAction(_ action: RemoteMicGatePolicy.Action) -> Bool {
            if case .emitStatus = action { return true }
            return false
        }

        private static func isFailClosedStatusAction(_ action: RemoteMicGatePolicy.Action) -> Bool {
            if case .emitStatus(let status) = action {
                return status.reason != nil
            }
            return false
        }

        private func armTailRestoreGraceIfOwned(now: TimeInterval) async {
            guard !stopped,
                let defaultInputController,
                defaultInputController.shouldAutoRestoreAfterTake
            else {
                return
            }
            if tailRestoreGraceSeconds <= 0 {
                pendingTailRestoreDeadline = nil
                await completeTailRestoreGrace(allowSend: channelOpen)
            } else {
                pendingTailRestoreDeadline = now + tailRestoreGraceSeconds
                syncWatchdog()
            }
        }

        private func completeTailRestoreGrace(allowSend: Bool) async {
            guard !stopped,
                policy.phase == .muted,
                let defaultInputController
            else {
                return
            }
            let snapshot = defaultInputController.restoreAutoSwitchIfOwned(
                driverState: policy.driverState,
                consumersActive: policy.consumersActive
            )
            let actions = policy.updateDefaultInputHints(snapshot.hints)
            let rev: UInt64
            if !actions.isEmpty {
                rev = bumpRevision()
                _ = await executeActions(actions, revision: rev, allowSend: allowSend)
            } else {
                rev = policyRevision
            }
            if !stopped, policyRevision == rev {
                await notifyDefaultInputNoticeIfChanged(snapshot.notice)
            }
        }

        @discardableResult
        private func executeFailClosedActionsAndRestore(
            _ actions: [RemoteMicGatePolicy.Action],
            revision: UInt64,
            allowSend: Bool,
            includeManualPin: Bool
        ) async -> Bool {
            pendingTailRestoreDeadline = nil
            var statusReason: RemoteMicStopReason?
            var hadEmitStatus = false
            var teardownActions: [RemoteMicGatePolicy.Action] = []
            for action in actions {
                if case .emitStatus(let status) = action {
                    hadEmitStatus = true
                    if status.reason != nil {
                        statusReason = status.reason
                    }
                } else {
                    teardownActions.append(action)
                }
            }
            if !teardownActions.isEmpty {
                _ = await executeActions(teardownActions, revision: revision, allowSend: false)
            }
            guard !stopped, policyRevision == revision else { return false }

            var pendingNotice: HostRemoteMicIndicatorPolicy.DefaultInputNotice?
            var hintsChanged = false
            if let defaultInputController {
                let snapshot: HostVirtualMicDefaultInputController.Snapshot
                if includeManualPin {
                    snapshot = defaultInputController.restoreAllAndInspect(
                        driverState: policy.driverState,
                        consumersActive: policy.consumersActive
                    )
                } else {
                    snapshot = defaultInputController.restoreAutoSwitchIfOwned(
                        driverState: policy.driverState,
                        consumersActive: policy.consumersActive
                    )
                }
                hintsChanged = policy.setDefaultInputHintsSilently(snapshot.hints)
                pendingNotice = snapshot.notice
            }

            var sent = false
            if hadEmitStatus || hintsChanged {
                sent = await executeActions(
                    [.emitStatus(policy.makeStatus(reason: statusReason))],
                    revision: revision,
                    allowSend: allowSend
                )
            }
            if let pendingNotice, !stopped, policyRevision == revision {
                await notifyDefaultInputNoticeIfChanged(pendingNotice)
            }
            return sent
        }

        private func replaceOrAppendStatusAction(
            _ actions: [RemoteMicGatePolicy.Action]
        ) -> [RemoteMicGatePolicy.Action] {
            var updated = actions
            if let idx = updated.lastIndex(where: Self.isEmitStatusAction),
                case .emitStatus(let existing) = updated[idx]
            {
                updated[idx] = .emitStatus(policy.makeStatus(reason: existing.reason))
            } else {
                updated.append(.emitStatus(policy.makeStatus()))
            }
            return updated
        }

        @discardableResult
        private func startOutputIfReady() -> Bool {
            if outputStarted { return true }
            guard policy.driverState == .ready else { return false }
            do {
                try output.start { [weak self] driverState, consumersActive in
                    Task {
                        await self?.handleDriverStateChanged(
                            driverState: driverState,
                            consumersActive: consumersActive
                        )
                    }
                }
                outputStarted = true
                return true
            } catch {
                outputStarted = false
                HostDiag.log("remote mic output start failed: \(error)")
                return false
            }
        }

        @discardableResult
        private func executeActions(
            _ actions: [RemoteMicGatePolicy.Action],
            revision: UInt64,
            allowSend: Bool
        ) async -> Bool {
            var sentStatus = false
            for action in actions {
                switch action {
                case .pressHotkey(let spec):
                    guard !stopped, policyRevision == revision else { return sentStatus }
                    let ok = await triggerHotkeyPress(spec)
                    // Actor re-entrancy guard: if screen lock, close, stop, or a newer
                    // gate superseded this batch while pressing, unwind any held hotkey
                    // and abort so `.openAudioGate` / `.emitStatus(streaming)` never run.
                    if stopped || policyRevision != revision {
                        if ok, spec.mode == .hold {
                            _ = try? await hotkeyDriver?.applyMicHotkey(
                                keyCode: spec.keyCode,
                                modifiers: spec.modifiers,
                                isDown: false,
                                generation: generation
                            )
                        }
                        if !policy.isAudioGateOpen {
                            audioPipe.setGateOpen(false)
                            audioPipe.flushSilence()
                        }
                        return sentStatus
                    }
                    if !ok {
                        let fallback = policy.onInputUnavailable()
                        if !fallback.isEmpty {
                            let fallbackRev = bumpRevision()
                            let fallbackSent = await executeFailClosedActionsAndRestore(
                                fallback,
                                revision: fallbackRev,
                                allowSend: allowSend,
                                includeManualPin: false
                            )
                            sentStatus = sentStatus || fallbackSent
                        }
                        return sentStatus
                    }
                case .releaseHotkey(let spec):
                    await triggerHotkeyRelease(spec)
                case .openAudioGate:
                    guard !stopped, policyRevision == revision, policy.isAudioGateOpen else {
                        return sentStatus
                    }
                    if !outputStarted {
                        _ = startOutputIfReady()
                    }
                    if outputStarted {
                        audioPipe.setGateOpen(true)
                    } else {
                        let fallback = policy.onDriverIOError()
                        if !fallback.isEmpty {
                            let fallbackRev = bumpRevision()
                            let fallbackSent = await executeFailClosedActionsAndRestore(
                                fallback,
                                revision: fallbackRev,
                                allowSend: allowSend,
                                includeManualPin: true
                            )
                            sentStatus = sentStatus || fallbackSent
                        }
                        return sentStatus
                    }
                case .closeAudioGate:
                    audioPipe.setGateOpen(false)
                case .flushSilence:
                    audioPipe.flushSilence()
                case .emitStatus(let status):
                    guard !stopped, policyRevision == revision else { return sentStatus }
                    await notifyGateStateIfChanged(status.gateState)
                    if allowSend && !stopped && policyRevision == revision {
                        await sendMessage(.status(status))
                        sentStatus = true
                    }
                }
            }
            if !stopped && policyRevision == revision {
                await notifyGateStateIfChanged(policy.gateState)
            }
            return sentStatus
        }

        private func triggerHotkeyPress(_ spec: RemoteMicHotkeySpec) async -> Bool {
            guard let hotkeyDriver else { return false }
            do {
                let applied = try await hotkeyDriver.applyMicHotkey(
                    keyCode: spec.keyCode,
                    modifiers: spec.modifiers,
                    isDown: true,
                    generation: generation
                )
                guard applied else { return false }
                if spec.mode == .toggle {
                    if toggleTapDelay > .zero {
                        try? await Task.sleep(for: toggleTapDelay)
                    }
                    _ = try? await hotkeyDriver.applyMicHotkey(
                        keyCode: spec.keyCode,
                        modifiers: spec.modifiers,
                        isDown: false,
                        generation: generation
                    )
                }
                return true
            } catch {
                HostDiag.log("remote mic hotkey press failed: \(error)")
                return false
            }
        }

        private func triggerHotkeyRelease(_ spec: RemoteMicHotkeySpec) async {
            guard let hotkeyDriver else { return }
            switch spec.mode {
            case .hold:
                _ = try? await hotkeyDriver.applyMicHotkey(
                    keyCode: spec.keyCode,
                    modifiers: spec.modifiers,
                    isDown: false,
                    generation: generation
                )
            case .toggle:
                _ = try? await hotkeyDriver.applyMicHotkey(
                    keyCode: spec.keyCode,
                    modifiers: spec.modifiers,
                    isDown: true,
                    generation: generation
                )
                if toggleTapDelay > .zero {
                    try? await Task.sleep(for: toggleTapDelay)
                }
                _ = try? await hotkeyDriver.applyMicHotkey(
                    keyCode: spec.keyCode,
                    modifiers: spec.modifiers,
                    isDown: false,
                    generation: generation
                )
            }
        }

        private func ensureWatchdogRunning() {
            guard watchdogTask == nil, !stopped else { return }
            watchdogTask = Task { [weak self] in
                while !Task.isCancelled {
                    guard let self else { return }
                    let sleepDuration = await self.nextWatchdogStep()
                    guard let sleepDuration else { return }
                    do {
                        try await Task.sleep(for: sleepDuration)
                    } catch {
                        return
                    }
                    guard !Task.isCancelled else { return }
                    await self.tickNow()
                }
            }
        }

        private func desiredWatchdogStep() -> Duration? {
            guard !stopped else { return nil }
            switch policy.phase {
            case .muted:
                return pendingTailRestoreDeadline != nil ? delayStepInterval : nil
            case .armingHotkey, .drainingTail:
                return delayStepInterval
            case .streaming:
                return watchdogInterval
            }
        }

        private func nextWatchdogStep() -> Duration? {
            guard let step = desiredWatchdogStep() else {
                watchdogTask = nil
                watchdogSleepInterval = nil
                return nil
            }
            watchdogSleepInterval = step
            return step
        }

        private func syncWatchdog() {
            guard let desired = desiredWatchdogStep() else {
                watchdogTask?.cancel()
                watchdogTask = nil
                watchdogSleepInterval = nil
                return
            }
            if let currentSleep = watchdogSleepInterval, desired < currentSleep {
                watchdogTask?.cancel()
                watchdogTask = nil
                watchdogSleepInterval = nil
            }
            ensureWatchdogRunning()
        }

        private func notifyGateStateIfChanged(_ state: RemoteMicGateState) async {
            if stopped && state != .muted { return }
            guard state != lastNotifiedGateState else { return }
            lastNotifiedGateState = state
            await onGateStateChanged(state)
        }

        private func notifyDefaultInputNoticeIfChanged(
            _ notice: HostRemoteMicIndicatorPolicy.DefaultInputNotice
        ) async {
            if stopped && notice != .none { return }
            guard notice != lastNotifiedDefaultInputNotice else { return }
            lastNotifiedDefaultInputNotice = notice
            await onDefaultInputNoticeChanged(notice)
        }

        private func sendMessage(_ message: RemoteMicMessage) async {
            guard channelOpen, !stopped else { return }
            do {
                let frame = try RemoteMicFrameCodec.encode(message)
                try await sendFrame(frame)
            } catch {
                // Fail-open: never tear down the session on a remote-mic send failure.
                HostDiag.log("remote mic frame send failed: \(error)")
            }
        }
    }
#endif
