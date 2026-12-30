import Foundation

/// Controller-side default-input status banner derived from host `mic.hello` / `mic.status`.
/// Precedence mirrors Desktop (`MicWindow` / `RemoteMicPopover`) and Android Wave 3B.
public enum RemoteMicDefaultInputBanner: String, Equatable, Hashable, Sendable {
    case none
    case autoSwitched
    case busy
    case notDefault
}

/// Controller-side reason why an active Remote Mic take was stopped.
public enum RemoteMicControllerStopReason: Equatable, Hashable, Sendable {
    case userReleased
    case userMuted
    case appBackgrounded
    case appInactive
    case audioInterrupted
    case mediaServicesReset
    case headsetDisconnected
    case voiceTypingStarted
    case channelClosed
    case sessionClosed
    case captureFailed
    case hostStopped(RemoteMicStopReason)
}

/// User-visible fail-closed notice emitted by `RemoteMicControllerPolicy`.
public enum RemoteMicControllerNotice: Equatable, Hashable, Sendable {
    case appBackgrounded
    case audioInterrupted
    case headsetDisconnected
    case captureFailed
    case connectionLost
    case hostStopped(RemoteMicStopReason)
}

/// Active lifecycle phase of the controller's Remote Virtual Microphone.
public enum RemoteMicControllerPhase: Equatable, Hashable, Sendable {
    case unavailable
    case readyMuted
    case streaming(mode: RemoteMicGateMode, takeId: String)

    public var isStreaming: Bool {
        if case .streaming = self { return true }
        return false
    }

    public var activeMode: RemoteMicGateMode? {
        if case .streaming(let mode, _) = self { return mode }
        return nil
    }

    public var activeTakeId: String? {
        if case .streaming(_, let takeId) = self { return takeId }
        return nil
    }
}

/// Side effects requested by `RemoteMicControllerPolicy` for the platform shell to execute.
public enum RemoteMicControllerAction: Equatable, Sendable {
    case startCapture
    case stopCapture
    case sendGate(RemoteMicGate)
    case startKeepalive(takeId: String)
    case stopKeepalive
    case emitNotice(RemoteMicControllerNotice)
}

/// Pure, deterministic controller-side state machine for Remote Virtual Microphone.
///
/// Enforces:
/// - Default muted on connect; zero mic capture until explicit user PTT/Latch trigger.
/// - Stale `activeTakeId` rejection so an older host mute echo cannot kill a newly opened take.
/// - 1000 ms keepalive sequence numbering per streaming take.
/// - Strict fail-closed teardown on background/inactive, audio interruption, headset unplug,
///   voice-typing mutual exclusion, host lock/mute/driver drop, or channel disconnect.
/// - Never auto-reopens after any fail-closed stop.
public struct RemoteMicControllerPolicy: Equatable, Sendable {
    public private(set) var channelOpen = false
    public private(set) var receivedHello = false
    public private(set) var deviceName = RemoteMicCapability.deviceName
    public private(set) var driverState: RemoteMicDriverState = .unavailable
    public private(set) var supportsHotkey = false
    public private(set) var locked = false
    public private(set) var consumersActive = false
    public private(set) var defaultInputIsNextingMic: Bool?
    public private(set) var defaultInputAutoSwitched: Bool?
    public private(set) var defaultInputBusy: Bool?
    public private(set) var phase: RemoteMicControllerPhase = .unavailable
    public private(set) var keepaliveSequence: UInt64 = 0

    public init() {}

    public var isReadyToSpeak: Bool {
        channelOpen && receivedHello && driverState == .ready && !locked
    }

    public var defaultInputBanner: RemoteMicDefaultInputBanner {
        guard channelOpen, receivedHello, driverState == .ready, !locked else {
            return .none
        }
        if defaultInputAutoSwitched == true && defaultInputIsNextingMic == true {
            return .autoSwitched
        }
        // Hide unswitched/busy warnings when a host app already captures from Nexting Mic directly.
        if consumersActive {
            return .none
        }
        if defaultInputBusy == true && defaultInputIsNextingMic == false {
            return .busy
        }
        if defaultInputIsNextingMic == false {
            return .notDefault
        }
        return .none
    }

    @discardableResult
    public mutating func channelOpened() -> [RemoteMicControllerAction] {
        var actions: [RemoteMicControllerAction] = []
        if phase.isStreaming {
            actions.append(.stopKeepalive)
            actions.append(.stopCapture)
        }
        channelOpen = true
        receivedHello = false
        driverState = .unavailable
        supportsHotkey = false
        locked = false
        consumersActive = false
        defaultInputIsNextingMic = nil
        defaultInputAutoSwitched = nil
        defaultInputBusy = nil
        keepaliveSequence = 0
        phase = .unavailable
        return actions
    }

    @discardableResult
    public mutating func channelClosed() -> [RemoteMicControllerAction] {
        let wasStreaming = phase.isStreaming
        channelOpen = false
        receivedHello = false
        driverState = .unavailable
        supportsHotkey = false
        locked = false
        consumersActive = false
        defaultInputIsNextingMic = nil
        defaultInputAutoSwitched = nil
        defaultInputBusy = nil
        keepaliveSequence = 0
        phase = .unavailable
        guard wasStreaming else { return [] }
        return [
            .stopKeepalive,
            .stopCapture,
            .emitNotice(.connectionLost),
        ]
    }

    @discardableResult
    public mutating func receive(_ message: RemoteMicMessage) -> [RemoteMicControllerAction] {
        switch message {
        case .hello(let hello):
            return receiveHello(hello)
        case .status(let status):
            return receiveStatus(status)
        case .gate, .keepalive, .probe, .setup, .setupResult, .ignored:
            return []
        }
    }

    @discardableResult
    public mutating func receiveHello(_ hello: RemoteMicHello) -> [RemoteMicControllerAction] {
        guard channelOpen else { return [] }
        receivedHello = true
        deviceName = hello.deviceName
        driverState = hello.driverState
        supportsHotkey = hello.supportsHotkey
        locked = hello.locked
        consumersActive = hello.consumersActive
        defaultInputIsNextingMic = hello.defaultInputIsNextingMic
        defaultInputAutoSwitched = hello.defaultInputAutoSwitched
        defaultInputBusy = hello.defaultInputBusy

        if case .streaming = phase, driverState != .ready || locked {
            let reason: RemoteMicStopReason =
                locked
                ? .screenLocked
                : (driverState == .notInstalled ? .driverNotInstalled : .driverIOError)
            return stopForHostReason(reason)
        }
        if !phase.isStreaming {
            phase = isReadyToSpeak ? .readyMuted : .unavailable
        }
        return []
    }

    @discardableResult
    public mutating func receiveStatus(_ status: RemoteMicStatus) -> [RemoteMicControllerAction] {
        guard channelOpen else { return [] }
        receivedHello = true
        driverState = status.driverState
        locked = status.locked
        consumersActive = status.consumersActive
        if let value = status.defaultInputIsNextingMic { defaultInputIsNextingMic = value }
        if let value = status.defaultInputAutoSwitched { defaultInputAutoSwitched = value }
        if let value = status.defaultInputBusy { defaultInputBusy = value }

        if case .streaming(_, let activeTakeId) = phase {
            let hostBlocked = status.locked || status.driverState != .ready
            if hostBlocked {
                let reason =
                    status.reason
                    ?? (status.locked
                        ? .screenLocked
                        : (status.driverState == .notInstalled ? .driverNotInstalled : .driverIOError))
                return stopForHostReason(reason)
            }
            if status.gateState == .muted {
                // Ignore stale mute confirmations belonging to a previously replaced take.
                if let echoedTake = status.activeTakeId, echoedTake != activeTakeId {
                    return []
                }
                if let reason = status.reason {
                    return stopForHostReason(reason)
                }
                // Host transitioned to muted without an explicit stop reason (e.g. host muted/cancelled).
                keepaliveSequence = 0
                phase = isReadyToSpeak ? .readyMuted : .unavailable
                return [
                    .stopKeepalive,
                    .stopCapture,
                    .emitNotice(.hostStopped(.hostMuted)),
                ]
            }
            return []
        }

        phase = isReadyToSpeak ? .readyMuted : .unavailable
        return []
    }

    @discardableResult
    public mutating func beginSpeaking(
        mode: RemoteMicGateMode,
        takeId: String
    ) -> [RemoteMicControllerAction] {
        guard isReadyToSpeak,
            !takeId.isEmpty,
            takeId.utf8.count <= RemoteMicCapability.maxTakeIdLength
        else {
            return []
        }

        var actions: [RemoteMicControllerAction] = []
        if case .streaming(let currentMode, let currentTakeId) = phase {
            if currentMode == mode {
                return []
            }
            actions.append(.stopKeepalive)
            actions.append(
                .sendGate(
                    RemoteMicGate(
                        takeId: currentTakeId,
                        open: false,
                        mode: currentMode
                    )
                )
            )
            keepaliveSequence = 0
            phase = .streaming(mode: mode, takeId: takeId)
            actions.append(
                .sendGate(
                    RemoteMicGate(
                        takeId: takeId,
                        open: true,
                        mode: mode
                    )
                )
            )
            actions.append(.startKeepalive(takeId: takeId))
            return actions
        }

        keepaliveSequence = 0
        phase = .streaming(mode: mode, takeId: takeId)
        actions.append(.startCapture)
        actions.append(
            .sendGate(
                RemoteMicGate(
                    takeId: takeId,
                    open: true,
                    mode: mode
                )
            )
        )
        actions.append(.startKeepalive(takeId: takeId))
        return actions
    }

    @discardableResult
    public mutating func stopSpeaking(
        reason: RemoteMicControllerStopReason
    ) -> [RemoteMicControllerAction] {
        guard case .streaming(let mode, let takeId) = phase else {
            return []
        }
        keepaliveSequence = 0
        phase = isReadyToSpeak ? .readyMuted : .unavailable

        var actions: [RemoteMicControllerAction] = [.stopKeepalive]
        switch reason {
        case .channelClosed, .sessionClosed:
            break
        default:
            if channelOpen {
                actions.append(
                    .sendGate(
                        RemoteMicGate(
                            takeId: takeId,
                            open: false,
                            mode: mode
                        )
                    )
                )
            }
        }
        actions.append(.stopCapture)
        if let notice = Self.notice(for: reason) {
            actions.append(.emitNotice(notice))
        }
        return actions
    }

    @discardableResult
    public mutating func captureStartFailed() -> [RemoteMicControllerAction] {
        stopSpeaking(reason: .captureFailed)
    }

    public mutating func nextKeepalive(for takeId: String) -> RemoteMicKeepalive? {
        guard case .streaming(_, let activeTakeId) = phase,
            activeTakeId == takeId,
            channelOpen
        else {
            return nil
        }
        keepaliveSequence += 1
        return RemoteMicKeepalive(takeId: activeTakeId, seq: keepaliveSequence)
    }

    private mutating func stopForHostReason(
        _ reason: RemoteMicStopReason
    ) -> [RemoteMicControllerAction] {
        keepaliveSequence = 0
        phase = isReadyToSpeak ? .readyMuted : .unavailable
        return [
            .stopKeepalive,
            .stopCapture,
            .emitNotice(.hostStopped(reason)),
        ]
    }

    private static func notice(
        for reason: RemoteMicControllerStopReason
    ) -> RemoteMicControllerNotice? {
        switch reason {
        case .userReleased, .userMuted, .voiceTypingStarted, .sessionClosed:
            return nil
        case .appBackgrounded, .appInactive:
            return .appBackgrounded
        case .audioInterrupted, .mediaServicesReset:
            return .audioInterrupted
        case .headsetDisconnected:
            return .headsetDisconnected
        case .captureFailed:
            return .captureFailed
        case .channelClosed:
            return .connectionLost
        case .hostStopped(let stopReason):
            return .hostStopped(stopReason)
        }
    }
}
