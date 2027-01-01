import Foundation

/// Pure value-type state machine governing the macOS host remote virtual
/// microphone gate, hotkey choreography, keepalive timeout, and fail-closed
/// safety transitions. Zero locks, zero I/O, deterministic under unit tests.
public struct RemoteMicGatePolicy: Equatable, Sendable {
    public enum Phase: Equatable, Sendable {
        case muted
        case armingHotkey(
            takeId: String,
            mode: RemoteMicGateMode,
            hotkey: RemoteMicHotkeySpec,
            armUntil: TimeInterval,
            lastKeepaliveAt: TimeInterval
        )
        case streaming(
            takeId: String,
            mode: RemoteMicGateMode,
            hotkey: RemoteMicHotkeySpec?,
            lastKeepaliveAt: TimeInterval
        )
        case drainingTail(
            takeId: String,
            hotkey: RemoteMicHotkeySpec?,
            drainUntil: TimeInterval
        )
    }

    public enum Action: Equatable, Sendable {
        case pressHotkey(RemoteMicHotkeySpec)
        case releaseHotkey(RemoteMicHotkeySpec)
        case openAudioGate
        case closeAudioGate
        case flushSilence
        case emitStatus(RemoteMicStatus)
    }

    public private(set) var phase: Phase = .muted
    public private(set) var driverState: RemoteMicDriverState
    public private(set) var locked: Bool
    public private(set) var consumersActive: Bool
    public private(set) var supportsHotkey: Bool
    public private(set) var hotkeyHeld: Bool = false
    public private(set) var activeHotkey: RemoteMicHotkeySpec?
    public private(set) var defaultInputHints: RemoteMicDefaultInputHints?
    public let keepaliveTimeoutSeconds: TimeInterval

    public init(
        driverState: RemoteMicDriverState = .notInstalled,
        locked: Bool = false,
        consumersActive: Bool = false,
        supportsHotkey: Bool = false,
        defaultInputHints: RemoteMicDefaultInputHints? = nil,
        keepaliveTimeoutSeconds: TimeInterval = RemoteMicCapability.keepaliveTimeoutSeconds
    ) {
        self.driverState = driverState
        self.locked = locked
        self.consumersActive = consumersActive
        self.supportsHotkey = supportsHotkey
        self.defaultInputHints = defaultInputHints
        self.keepaliveTimeoutSeconds = keepaliveTimeoutSeconds
    }

    /// True ONLY when decoded remote mic PCM is permitted into the virtual mic feeder.
    public var isAudioGateOpen: Bool {
        if case .streaming = phase { return true }
        return false
    }

    public var gateState: RemoteMicGateState {
        switch phase {
        case .muted:
            return .muted
        case .armingHotkey, .streaming, .drainingTail:
            return .streaming
        }
    }

    public var activeTakeId: String? {
        switch phase {
        case .muted:
            return nil
        case .armingHotkey(let takeId, _, _, _, _):
            return takeId
        case .streaming(let takeId, _, _, _):
            return takeId
        case .drainingTail(let takeId, _, _):
            return takeId
        }
    }

    public func makeHello(supportsSetup: Bool = false) -> RemoteMicHello {
        RemoteMicHello(
            deviceName: RemoteMicCapability.deviceName,
            driverState: driverState,
            sampleRate: RemoteMicCapability.sampleRate,
            channels: RemoteMicCapability.channels,
            supportsHotkey: supportsHotkey,
            supportsSetup: supportsSetup,
            locked: locked,
            consumersActive: consumersActive,
            defaultInputIsNextingMic: defaultInputHints?.defaultInputIsNextingMic,
            defaultInputAutoSwitched: defaultInputHints?.defaultInputAutoSwitched,
            defaultInputBusy: defaultInputHints?.defaultInputBusy
        )
    }

    public func makeStatus(reason: RemoteMicStopReason? = nil) -> RemoteMicStatus {
        RemoteMicStatus(
            driverState: driverState,
            gateState: gateState,
            activeTakeId: activeTakeId,
            hotkeyHeld: hotkeyHeld,
            locked: locked,
            consumersActive: consumersActive,
            reason: reason,
            defaultInputIsNextingMic: defaultInputHints?.defaultInputIsNextingMic,
            defaultInputAutoSwitched: defaultInputHints?.defaultInputAutoSwitched,
            defaultInputBusy: defaultInputHints?.defaultInputBusy
        )
    }

    /// Pure pre-check matching `handleOpenGate` rejection rules so callers can
    /// defer screen-mode automatic default-input switching until an open take
    /// is genuinely accepted.
    public func canAcceptOpenGate(
        _ gate: RemoteMicGate,
        currentInputEpoch: UInt64?
    ) -> Bool {
        guard gate.open, !locked, driverState == .ready else {
            return false
        }
        if let hotkey = gate.hotkey {
            if hotkey.isDangerous || !supportsHotkey {
                return false
            }
            if let expectedEpoch = currentInputEpoch, gate.inputEpoch != expectedEpoch {
                return false
            }
        }
        return true
    }

    @discardableResult
    public mutating func setDefaultInputHintsSilently(_ hints: RemoteMicDefaultInputHints?) -> Bool {
        guard hints != defaultInputHints else { return false }
        defaultInputHints = hints
        return true
    }

    public mutating func updateDefaultInputHints(_ hints: RemoteMicDefaultInputHints?) -> [Action] {
        guard setDefaultInputHintsSilently(hints) else { return [] }
        return [.emitStatus(makeStatus())]
    }

    public mutating func handleGate(
        _ gate: RemoteMicGate,
        currentInputEpoch: UInt64?,
        now: TimeInterval
    ) -> [Action] {
        if gate.open {
            return handleOpenGate(gate, currentInputEpoch: currentInputEpoch, now: now)
        } else {
            return handleCloseGate(gate, now: now)
        }
    }

    public mutating func handleKeepalive(
        _ keepalive: RemoteMicKeepalive,
        now: TimeInterval
    ) -> [Action] {
        switch phase {
        case .armingHotkey(let takeId, let mode, let hotkey, let armUntil, _):
            guard takeId == keepalive.takeId else { return [] }
            phase = .armingHotkey(
                takeId: takeId,
                mode: mode,
                hotkey: hotkey,
                armUntil: armUntil,
                lastKeepaliveAt: now
            )
            return []
        case .streaming(let takeId, let mode, let hotkey, _):
            guard takeId == keepalive.takeId else { return [] }
            phase = .streaming(
                takeId: takeId,
                mode: mode,
                hotkey: hotkey,
                lastKeepaliveAt: now
            )
            return []
        case .muted, .drainingTail:
            return []
        }
    }

    public mutating func tick(now: TimeInterval) -> [Action] {
        switch phase {
        case .muted:
            return []
        case .armingHotkey(let takeId, let mode, let hotkey, let armUntil, let lastKeepaliveAt):
            if now - lastKeepaliveAt >= keepaliveTimeoutSeconds {
                return forceClose(reason: .keepaliveTimeout)
            }
            if now >= armUntil {
                phase = .streaming(
                    takeId: takeId,
                    mode: mode,
                    hotkey: hotkey,
                    lastKeepaliveAt: lastKeepaliveAt
                )
                return [.openAudioGate, .emitStatus(makeStatus())]
            }
            return []
        case .streaming(_, _, _, let lastKeepaliveAt):
            if now - lastKeepaliveAt >= keepaliveTimeoutSeconds {
                return forceClose(reason: .keepaliveTimeout)
            }
            return []
        case .drainingTail(_, let hotkey, let drainUntil):
            guard now >= drainUntil else { return [] }
            phase = .muted
            hotkeyHeld = false
            activeHotkey = nil
            var actions: [Action] = []
            if let hotkey {
                actions.append(.releaseHotkey(hotkey))
            }
            actions.append(.emitStatus(makeStatus()))
            return actions
        }
    }

    public mutating func onScreenLocked() -> [Action] {
        let wasLocked = locked
        locked = true
        if phase != .muted {
            return forceClose(reason: .screenLocked)
        }
        return wasLocked ? [] : [.emitStatus(makeStatus(reason: .screenLocked))]
    }

    public mutating func onScreenUnlocked() -> [Action] {
        guard locked else { return [] }
        locked = false
        // Fail-closed: unlocking never auto-reopens the mic gate.
        return [.emitStatus(makeStatus())]
    }

    public mutating func onTransportLost() -> [Action] {
        guard phase != .muted else { return [] }
        return forceClose(reason: .disconnected)
    }

    /// Host-side local mute (e.g. clicking Mute on the macOS live mic pill):
    /// immediately closes audio gate, flushes silence, releases any held hotkey,
    /// and notifies the controller with `reason: .hostMuted`.
    public mutating func onHostMuted() -> [Action] {
        guard phase != .muted else { return [] }
        return forceClose(reason: .hostMuted)
    }

    public mutating func onInputUnavailable() -> [Action] {
        let hadSupport = supportsHotkey
        supportsHotkey = false
        if activeHotkey != nil || hotkeyHeld {
            return forceClose(reason: .inputUnavailable)
        }
        return hadSupport ? [.emitStatus(makeStatus())] : []
    }

    public mutating func onDriverIOError() -> [Action] {
        driverState = .unavailable
        if phase != .muted {
            return forceClose(reason: .driverIOError)
        }
        return [.emitStatus(makeStatus(reason: .driverIOError))]
    }

    public mutating func updateEnvironment(
        driverState newDriverState: RemoteMicDriverState? = nil,
        consumersActive newConsumersActive: Bool? = nil,
        supportsHotkey newSupportsHotkey: Bool? = nil
    ) -> [Action] {
        var changed = false
        var driverDroppedTo: RemoteMicDriverState?
        var hotkeyDropped = false
        if let newConsumersActive, newConsumersActive != consumersActive {
            consumersActive = newConsumersActive
            changed = true
        }
        if let newSupportsHotkey, newSupportsHotkey != supportsHotkey {
            supportsHotkey = newSupportsHotkey
            changed = true
            if !newSupportsHotkey && (activeHotkey != nil || hotkeyHeld) {
                hotkeyDropped = true
            }
        }
        if let newDriverState, newDriverState != driverState {
            driverState = newDriverState
            changed = true
            if newDriverState != .ready && phase != .muted {
                driverDroppedTo = newDriverState
            }
        }
        if let dropped = driverDroppedTo {
            let reason: RemoteMicStopReason =
                dropped == .notInstalled
                ? .driverNotInstalled
                : .driverIOError
            return forceClose(reason: reason)
        }
        if hotkeyDropped {
            return forceClose(reason: .inputUnavailable)
        }
        return changed ? [.emitStatus(makeStatus())] : []
    }

    private mutating func handleOpenGate(
        _ gate: RemoteMicGate,
        currentInputEpoch: UInt64?,
        now: TimeInterval
    ) -> [Action] {
        if locked {
            return rejectOrClose(reason: .screenLocked)
        }
        if driverState != .ready {
            let reason: RemoteMicStopReason =
                driverState == .notInstalled
                ? .driverNotInstalled
                : .driverIOError
            return rejectOrClose(reason: reason)
        }
        if let hotkey = gate.hotkey {
            if hotkey.isDangerous {
                return rejectOrClose(reason: .hotkeyForbidden)
            }
            if !supportsHotkey {
                return rejectOrClose(reason: .inputUnavailable)
            }
            if let expectedEpoch = currentInputEpoch, gate.inputEpoch != expectedEpoch {
                return rejectOrClose(reason: .inputUnavailable)
            }
        }

        // Idempotent refresh if the same takeId is already arming or streaming.
        switch phase {
        case .armingHotkey(let existingId, let mode, let hotkey, let armUntil, _) where existingId == gate.takeId:
            phase = .armingHotkey(
                takeId: existingId,
                mode: mode,
                hotkey: hotkey,
                armUntil: armUntil,
                lastKeepaliveAt: now
            )
            return []
        case .streaming(let existingId, let mode, let hotkey, _) where existingId == gate.takeId:
            phase = .streaming(
                takeId: existingId,
                mode: mode,
                hotkey: hotkey,
                lastKeepaliveAt: now
            )
            return []
        default:
            break
        }

        var actions: [Action] = []
        if phase != .muted {
            actions.append(contentsOf: cleanupPreviousTake())
        }

        if let hotkey = gate.hotkey {
            activeHotkey = hotkey
            hotkeyHeld = (hotkey.mode == .hold)
            actions.append(.pressHotkey(hotkey))
            if hotkey.preDelayMs > 0 {
                let armUntil = now + Double(hotkey.preDelayMs) / 1000.0
                phase = .armingHotkey(
                    takeId: gate.takeId,
                    mode: gate.mode,
                    hotkey: hotkey,
                    armUntil: armUntil,
                    lastKeepaliveAt: now
                )
                return actions
            }
            phase = .streaming(
                takeId: gate.takeId,
                mode: gate.mode,
                hotkey: hotkey,
                lastKeepaliveAt: now
            )
            actions.append(.openAudioGate)
            actions.append(.emitStatus(makeStatus()))
            return actions
        }

        phase = .streaming(
            takeId: gate.takeId,
            mode: gate.mode,
            hotkey: nil,
            lastKeepaliveAt: now
        )
        actions.append(.openAudioGate)
        actions.append(.emitStatus(makeStatus()))
        return actions
    }

    private mutating func handleCloseGate(
        _ gate: RemoteMicGate,
        now: TimeInterval
    ) -> [Action] {
        switch phase {
        case .muted, .drainingTail:
            return []
        case .armingHotkey(let takeId, _, let hotkey, _, _):
            guard takeId == gate.takeId else { return [] }
            phase = .muted
            hotkeyHeld = false
            activeHotkey = nil
            return [.flushSilence, .releaseHotkey(hotkey), .emitStatus(makeStatus())]
        case .streaming(let takeId, _, let hotkey, _):
            guard takeId == gate.takeId else { return [] }
            if let hotkey, hotkey.postDelayMs > 0 {
                let drainUntil = now + Double(hotkey.postDelayMs) / 1000.0
                phase = .drainingTail(
                    takeId: takeId,
                    hotkey: hotkey,
                    drainUntil: drainUntil
                )
                return [.closeAudioGate, .flushSilence]
            }
            phase = .muted
            hotkeyHeld = false
            activeHotkey = nil
            var actions: [Action] = [.closeAudioGate, .flushSilence]
            if let hotkey {
                actions.append(.releaseHotkey(hotkey))
            }
            actions.append(.emitStatus(makeStatus()))
            return actions
        }
    }

    private mutating func rejectOrClose(reason: RemoteMicStopReason) -> [Action] {
        if phase != .muted {
            return forceClose(reason: reason)
        }
        return [.emitStatus(makeStatus(reason: reason))]
    }

    private mutating func forceClose(reason: RemoteMicStopReason) -> [Action] {
        var actions = cleanupPreviousTake()
        actions.append(.emitStatus(makeStatus(reason: reason)))
        return actions
    }

    private mutating func cleanupPreviousTake() -> [Action] {
        let wasStreaming: Bool
        let previousHotkey: RemoteMicHotkeySpec?
        switch phase {
        case .muted:
            return []
        case .armingHotkey(_, _, let hotkey, _, _):
            wasStreaming = false
            previousHotkey = hotkey
        case .streaming(_, _, let hotkey, _):
            wasStreaming = true
            previousHotkey = hotkey
        case .drainingTail(_, let hotkey, _):
            wasStreaming = false
            previousHotkey = hotkey
        }

        phase = .muted
        hotkeyHeld = false
        activeHotkey = nil

        var actions: [Action] = []
        if wasStreaming {
            actions.append(.closeAudioGate)
        }
        actions.append(.flushSilence)
        if let previousHotkey {
            actions.append(.releaseHotkey(previousHotkey))
        }
        return actions
    }
}
