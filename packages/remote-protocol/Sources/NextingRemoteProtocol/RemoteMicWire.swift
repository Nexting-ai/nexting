import Foundation

/// Capabilities, identifiers, and framing limits for Linux PC -> macOS
/// Remote Virtual Microphone (`mic.input.v1` + `mic.hotkey.v1`).
///
/// Wire messages travel on the dedicated `remote-mic` ordered reliable
/// WebRTC DataChannel, framed identically to `RemoteFileFrameCodec`:
/// - `0x01` + UTF-8 JSON object (<= 16 KiB total including prefix byte)
/// - `0x02` + reserved for Post-MVP Opus audio segments (safely ignored in v1)
public enum RemoteMicCapability {
    /// Host feature advertised in presence heartbeats and claim features even
    /// when the HAL driver is not yet installed, so controllers render guided
    /// setup instead of hiding the feature.
    public static let v1 = "mic.input.v1"
    /// Host feature indicating support for synchronized host hotkey press/release
    /// paired with `mic.gate` (runtime still requires `"input"` scope, valid
    /// `inputEpoch`, and Accessibility trust).
    public static let hotkeyV1 = "mic.hotkey.v1"
    /// Host feature indicating support for standalone mic-only sessions
    /// (`["mic"]` or `["mic", "input"]`) without screen capture or video.
    public static let micOnlySession = "session.micOnly.v1"
    public static let scope = "mic"
    public static let channelLabel = "remote-mic"

    public static let deviceName = RemoteProductIdentity.microphoneName
    public static let publicDeviceUID = RemoteProductIdentity.microphoneUID
    public static let feederDeviceUID = RemoteProductIdentity.microphoneFeederUID
    public static let sampleRate = 48_000
    public static let channels = 1
    public static let protocolVersion = 1

    public static let controlFrameTag: UInt8 = 0x01
    public static let reservedAudioTag: UInt8 = 0x02
    public static let maxControlFrameBytes = 16 * 1_024

    public static let keepaliveIntervalMilliseconds = 1_000
    public static let keepaliveTimeoutSeconds: TimeInterval = 3.0
    public static let maxPreDelayMilliseconds = 500
    public static let maxPostDelayMilliseconds = 800
    public static let maxKeyCode: UInt16 = 127
    public static let allowedModifiersMask: UInt16 = 0b0011_1111
    public static let maxTakeIdLength = 64

    public static func hostSupportsRemoteMic(hostFeatures: [String]?) -> Bool {
        hostFeatures?.contains(v1) == true
    }

    public static func hostSupportsMicHotkey(hostFeatures: [String]?) -> Bool {
        hostFeatures?.contains(hotkeyV1) == true
    }

    public static func hostSupportsMicOnlySession(hostFeatures: [String]?) -> Bool {
        hostFeatures?.contains(micOnlySession) == true
            && hostSupportsRemoteMic(hostFeatures: hostFeatures)
    }
}

public enum RemoteMicDriverState: String, Codable, Equatable, Hashable, Sendable {
    case ready = "ready"
    case notInstalled = "not_installed"
    case unavailable = "unavailable"
}

public enum RemoteMicGateState: String, Codable, Equatable, Hashable, Sendable {
    case muted = "muted"
    case streaming = "streaming"
}

public enum RemoteMicGateMode: String, Codable, Equatable, Hashable, Sendable {
    case ptt = "ptt"
    case latch = "latch"
}

public enum RemoteMicHotkeyMode: String, Codable, Equatable, Hashable, Sendable {
    case hold = "hold"
    case toggle = "toggle"
}

public enum RemoteMicStopReason: String, Codable, Equatable, Hashable, Sendable {
    case keepaliveTimeout = "keepalive_timeout"
    case screenLocked = "screen_locked"
    case driverNotInstalled = "driver_not_installed"
    case driverIOError = "driver_io_error"
    case inputUnavailable = "input_unavailable"
    case disconnected = "disconnected"
    case hotkeyForbidden = "hotkey_forbidden"
    case hostMuted = "host_muted"
}

public struct RemoteMicHotkeySpec: Equatable, Hashable, Sendable {
    public let keyCode: UInt16
    public let modifiers: RemoteKeyModifiers
    public let mode: RemoteMicHotkeyMode
    public let preDelayMs: Int
    public let postDelayMs: Int

    /// macOS Carbon virtual key codes for single modifier keys:
    /// 54 (Right Command), 55 (Left Command), 56 (Left Shift), 57 (Caps Lock),
    /// 58 (Left Option), 59 (Left Control), 60 (Right Shift), 61 (Right Option),
    /// 62 (Right Control), 63 (Fn / Globe).
    public static let modifierOnlyKeyCodes: ClosedRange<UInt16> = 54...63

    /// Carbon kVK_ANSI_Q (12) and kVK_Escape (53) used in dangerous system chord checks.
    private static let keyCodeQ: UInt16 = 12
    private static let keyCodeEscape: UInt16 = 53

    public init(
        keyCode: UInt16,
        modifiers: RemoteKeyModifiers = [],
        mode: RemoteMicHotkeyMode = .hold,
        preDelayMs: Int = 0,
        postDelayMs: Int = 0
    ) {
        self.keyCode = keyCode
        self.modifiers = RemoteKeyModifiers(
            rawValue: modifiers.rawValue & RemoteMicCapability.allowedModifiersMask
        )
        self.mode = mode
        self.preDelayMs = Self.clampPreDelay(preDelayMs)
        self.postDelayMs = Self.clampPostDelay(postDelayMs)
    }

    public static func clampPreDelay(_ value: Int) -> Int {
        min(max(value, 0), RemoteMicCapability.maxPreDelayMilliseconds)
    }

    public static func clampPostDelay(_ value: Int) -> Int {
        min(max(value, 0), RemoteMicCapability.maxPostDelayMilliseconds)
    }

    public var isModifierOnlyKey: Bool {
        Self.modifierOnlyKeyCodes.contains(keyCode)
    }

    public var isDangerous: Bool {
        Self.isDangerousHotkey(keyCode: keyCode, modifiers: modifiers)
    }

    /// Rejects destructive macOS system shortcuts so a remote hotkey payload
    /// can never quit apps, log out, lock the screen, or open Force Quit:
    /// - `Cmd+Q`, `Cmd+Shift+Q`, `Ctrl+Cmd+Q` (and any `Command + Q` chord)
    /// - `Cmd+Opt+Esc` (and any `Command + Option + Escape` chord)
    public static func isDangerousHotkey(
        keyCode: UInt16,
        modifiers: RemoteKeyModifiers
    ) -> Bool {
        if keyCode == keyCodeQ && modifiers.contains(.command) {
            return true
        }
        if keyCode == keyCodeEscape && modifiers.contains([.command, .option]) {
            return true
        }
        return false
    }
}

public struct RemoteMicHello: Equatable, Sendable {
    public let deviceName: String
    public let driverState: RemoteMicDriverState
    public let sampleRate: Int
    public let channels: Int
    public let supportsHotkey: Bool
    public let supportsSetup: Bool
    public let locked: Bool
    public let consumersActive: Bool
    public let defaultInputIsNextingMic: Bool?
    public let defaultInputAutoSwitched: Bool?
    public let defaultInputBusy: Bool?

    public init(
        deviceName: String = RemoteMicCapability.deviceName,
        driverState: RemoteMicDriverState,
        sampleRate: Int = RemoteMicCapability.sampleRate,
        channels: Int = RemoteMicCapability.channels,
        supportsHotkey: Bool,
        supportsSetup: Bool = false,
        locked: Bool,
        consumersActive: Bool,
        defaultInputIsNextingMic: Bool? = nil,
        defaultInputAutoSwitched: Bool? = nil,
        defaultInputBusy: Bool? = nil
    ) {
        self.deviceName = deviceName
        self.driverState = driverState
        self.sampleRate = sampleRate
        self.channels = channels
        self.supportsHotkey = supportsHotkey
        self.supportsSetup = supportsSetup
        self.locked = locked
        self.consumersActive = consumersActive
        self.defaultInputIsNextingMic = defaultInputIsNextingMic
        self.defaultInputAutoSwitched = defaultInputAutoSwitched
        self.defaultInputBusy = defaultInputBusy
    }
}

public struct RemoteMicStatus: Equatable, Sendable {
    public let driverState: RemoteMicDriverState
    public let gateState: RemoteMicGateState
    public let activeTakeId: String?
    public let hotkeyHeld: Bool
    public let locked: Bool
    public let consumersActive: Bool
    public let reason: RemoteMicStopReason?
    public let defaultInputIsNextingMic: Bool?
    public let defaultInputAutoSwitched: Bool?
    public let defaultInputBusy: Bool?

    public init(
        driverState: RemoteMicDriverState,
        gateState: RemoteMicGateState,
        activeTakeId: String? = nil,
        hotkeyHeld: Bool = false,
        locked: Bool = false,
        consumersActive: Bool = false,
        reason: RemoteMicStopReason? = nil,
        defaultInputIsNextingMic: Bool? = nil,
        defaultInputAutoSwitched: Bool? = nil,
        defaultInputBusy: Bool? = nil
    ) {
        self.driverState = driverState
        self.gateState = gateState
        self.activeTakeId = activeTakeId
        self.hotkeyHeld = hotkeyHeld
        self.locked = locked
        self.consumersActive = consumersActive
        self.reason = reason
        self.defaultInputIsNextingMic = defaultInputIsNextingMic
        self.defaultInputAutoSwitched = defaultInputAutoSwitched
        self.defaultInputBusy = defaultInputBusy
    }
}

public struct RemoteMicGate: Equatable, Sendable {
    public let takeId: String
    public let open: Bool
    public let mode: RemoteMicGateMode
    public let inputEpoch: UInt64?
    public let hotkey: RemoteMicHotkeySpec?

    public init(
        takeId: String,
        open: Bool,
        mode: RemoteMicGateMode,
        inputEpoch: UInt64? = nil,
        hotkey: RemoteMicHotkeySpec? = nil
    ) {
        self.takeId = takeId
        self.open = open
        self.mode = mode
        self.inputEpoch = inputEpoch
        self.hotkey = hotkey
    }
}

public struct RemoteMicKeepalive: Equatable, Sendable {
    public let takeId: String
    public let seq: UInt64

    public init(takeId: String, seq: UInt64) {
        self.takeId = takeId
        self.seq = seq
    }
}

/// A setup request can only ask the current Mac to offer its own bundled driver.
/// The driver state is always reported separately by a fresh mic.status.
public enum RemoteMicSetupResult: String, Codable, Sendable {
    case finished, cancelled, failed, busy
}

public enum RemoteMicMessage: Equatable, Sendable {
    case hello(RemoteMicHello)
    case status(RemoteMicStatus)
    case gate(RemoteMicGate)
    case keepalive(RemoteMicKeepalive)
    case probe
    case setup(requestId: UInt64, inputEpoch: UInt64)
    case setupResult(requestId: UInt64, result: RemoteMicSetupResult)
    /// Unknown JSON `type` or reserved `0x02` binary frame. Never fatal.
    case ignored
}

public enum RemoteMicFrameCodec {
    public static let controlTag: UInt8 = RemoteMicCapability.controlFrameTag
    public static let reservedAudioTag: UInt8 = RemoteMicCapability.reservedAudioTag
    public static let maxControlFrameBytes = RemoteMicCapability.maxControlFrameBytes

    public static func encode(_ message: RemoteMicMessage) throws -> Data {
        let payload: Data
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]

        switch message {
        case .hello(let hello):
            guard !hello.deviceName.isEmpty,
                hello.deviceName.utf8.count <= 128,
                hello.sampleRate > 0,
                (1...2).contains(hello.channels)
            else {
                throw RemoteWireError.invalidValue
            }
            payload = try encoder.encode(WireHello(hello))
        case .status(let status):
            if let takeId = status.activeTakeId {
                guard Self.isValidTakeId(takeId) else { throw RemoteWireError.invalidValue }
            }
            payload = try encoder.encode(WireStatus(status))
        case .gate(let gate):
            guard Self.isValidTakeId(gate.takeId) else { throw RemoteWireError.invalidValue }
            if let epoch = gate.inputEpoch, epoch > RemoteInputEpoch.maximumSafeInteger {
                throw RemoteWireError.invalidValue
            }
            if let hotkey = gate.hotkey {
                guard hotkey.keyCode <= RemoteMicCapability.maxKeyCode,
                    (hotkey.modifiers.rawValue & ~RemoteMicCapability.allowedModifiersMask) == 0
                else {
                    throw RemoteWireError.invalidValue
                }
            }
            payload = try encoder.encode(WireGate(gate))
        case .keepalive(let keepalive):
            guard Self.isValidTakeId(keepalive.takeId),
                keepalive.seq <= RemoteInputEpoch.maximumSafeInteger
            else {
                throw RemoteWireError.invalidValue
            }
            payload = try encoder.encode(WireKeepalive(keepalive))
        case .setup(let id, let epoch):
            guard id > 0, id <= RemoteInputEpoch.maximumSafeInteger,
                epoch <= RemoteInputEpoch.maximumSafeInteger else { throw RemoteWireError.invalidValue }
            payload = try encoder.encode(WireSetup(type: "mic.setup", v: 1, requestId: id, inputEpoch: epoch))
        case .setupResult(let id, let result):
            guard id > 0, id <= RemoteInputEpoch.maximumSafeInteger else { throw RemoteWireError.invalidValue }
            payload = try encoder.encode(WireSetupResult(type: "mic.setupResult", v: 1, requestId: id, result: result))
        case .probe:
            payload = try encoder.encode(WireProbe())
        case .ignored:
            throw RemoteWireError.invalidValue
        }

        var frame = Data(capacity: 1 + payload.count)
        frame.append(controlTag)
        frame.append(payload)
        guard frame.count <= maxControlFrameBytes else {
            throw RemoteWireError.messageTooLarge
        }
        return frame
    }

    public static func decode(_ data: Data) throws -> RemoteMicMessage {
        guard let tag = data.first else {
            throw RemoteWireError.invalidValue
        }
        if tag == reservedAudioTag {
            return .ignored
        }
        guard tag == controlTag else {
            throw RemoteWireError.invalidValue
        }
        guard data.count <= maxControlFrameBytes else {
            throw RemoteWireError.messageTooLarge
        }

        let body = Data(data.dropFirst())
        let decoder = JSONDecoder()
        let header: WireHeader
        do {
            header = try decoder.decode(WireHeader.self, from: body)
        } catch {
            throw RemoteWireError.invalidValue
        }

        switch header.type {
        case "mic.hello":
            let wire = try decodeBody(WireHello.self, from: body, decoder: decoder)
            guard wire.v == RemoteMicCapability.protocolVersion,
                !wire.deviceName.isEmpty,
                wire.deviceName.utf8.count <= 128,
                wire.sampleRate > 0,
                (1...2).contains(wire.channels)
            else {
                throw RemoteWireError.invalidValue
            }
            return .hello(
                RemoteMicHello(
                    deviceName: wire.deviceName,
                    driverState: wire.driverState,
                    sampleRate: wire.sampleRate,
                    channels: wire.channels,
                    supportsHotkey: wire.supportsHotkey,
                    supportsSetup: wire.supportsSetup == true,
                    locked: wire.locked,
                    consumersActive: wire.consumersActive,
                    defaultInputIsNextingMic: wire.defaultInputIsNextingMic,
                    defaultInputAutoSwitched: wire.defaultInputAutoSwitched,
                    defaultInputBusy: wire.defaultInputBusy
                )
            )
        case "mic.status":
            let wire = try decodeBody(WireStatus.self, from: body, decoder: decoder)
            guard wire.v == RemoteMicCapability.protocolVersion else {
                throw RemoteWireError.invalidValue
            }
            if let takeId = wire.activeTakeId {
                guard Self.isValidTakeId(takeId) else { throw RemoteWireError.invalidValue }
            }
            return .status(
                RemoteMicStatus(
                    driverState: wire.driverState,
                    gateState: wire.gateState,
                    activeTakeId: wire.activeTakeId,
                    hotkeyHeld: wire.hotkeyHeld,
                    locked: wire.locked,
                    consumersActive: wire.consumersActive,
                    reason: wire.reason,
                    defaultInputIsNextingMic: wire.defaultInputIsNextingMic,
                    defaultInputAutoSwitched: wire.defaultInputAutoSwitched,
                    defaultInputBusy: wire.defaultInputBusy
                )
            )
        case "mic.gate":
            let wire = try decodeBody(WireGate.self, from: body, decoder: decoder)
            guard wire.v == RemoteMicCapability.protocolVersion,
                Self.isValidTakeId(wire.takeId)
            else {
                throw RemoteWireError.invalidValue
            }
            if let epoch = wire.inputEpoch, epoch > RemoteInputEpoch.maximumSafeInteger {
                throw RemoteWireError.invalidValue
            }
            let hotkey: RemoteMicHotkeySpec?
            if let wireHotkey = wire.hotkey {
                guard wireHotkey.keyCode <= Int(RemoteMicCapability.maxKeyCode),
                    wireHotkey.keyCode >= 0,
                    wireHotkey.modifiers >= 0,
                    wireHotkey.modifiers <= Int(RemoteMicCapability.allowedModifiersMask)
                else {
                    throw RemoteWireError.invalidValue
                }
                hotkey = RemoteMicHotkeySpec(
                    keyCode: UInt16(wireHotkey.keyCode),
                    modifiers: RemoteKeyModifiers(rawValue: UInt16(wireHotkey.modifiers)),
                    mode: wireHotkey.mode,
                    preDelayMs: wireHotkey.preDelayMs,
                    postDelayMs: wireHotkey.postDelayMs
                )
            } else {
                hotkey = nil
            }
            return .gate(
                RemoteMicGate(
                    takeId: wire.takeId,
                    open: wire.open,
                    mode: wire.mode,
                    inputEpoch: wire.inputEpoch,
                    hotkey: hotkey
                )
            )
        case "mic.keepalive":
            let wire = try decodeBody(WireKeepalive.self, from: body, decoder: decoder)
            guard wire.v == RemoteMicCapability.protocolVersion,
                Self.isValidTakeId(wire.takeId),
                wire.seq <= RemoteInputEpoch.maximumSafeInteger
            else {
                throw RemoteWireError.invalidValue
            }
            return .keepalive(RemoteMicKeepalive(takeId: wire.takeId, seq: wire.seq))
        case "mic.setup":
            let wire = try decodeBody(WireSetup.self, from: body, decoder: decoder)
            guard wire.v == RemoteMicCapability.protocolVersion, wire.requestId > 0,
                wire.requestId <= RemoteInputEpoch.maximumSafeInteger,
                wire.inputEpoch <= RemoteInputEpoch.maximumSafeInteger
            else { throw RemoteWireError.invalidValue }
            return .setup(requestId: wire.requestId, inputEpoch: wire.inputEpoch)
        case "mic.setupResult":
            let wire = try decodeBody(WireSetupResult.self, from: body, decoder: decoder)
            guard wire.v == RemoteMicCapability.protocolVersion, wire.requestId > 0,
                wire.requestId <= RemoteInputEpoch.maximumSafeInteger
            else { throw RemoteWireError.invalidValue }
            return .setupResult(requestId: wire.requestId, result: wire.result)
        case "mic.probe":
            let wire = try decodeBody(WireProbe.self, from: body, decoder: decoder)
            guard wire.v == RemoteMicCapability.protocolVersion else {
                throw RemoteWireError.invalidValue
            }
            return .probe
        default:
            return .ignored
        }
    }

    public static func isValidTakeId(_ takeId: String) -> Bool {
        !takeId.isEmpty
            && takeId.utf8.count <= RemoteMicCapability.maxTakeIdLength
            && !takeId.contains("\u{0}")
    }

    private static func decodeBody<T: Decodable>(
        _ type: T.Type,
        from body: Data,
        decoder: JSONDecoder
    ) throws -> T {
        do {
            return try decoder.decode(type, from: body)
        } catch {
            throw RemoteWireError.invalidValue
        }
    }

    private struct WireHeader: Decodable {
        let type: String
    }

    private struct WireSetup: Codable {
        let type: String
        let v: Int
        let requestId: UInt64
        let inputEpoch: UInt64
    }

    private struct WireSetupResult: Codable {
        let type: String
        let v: Int
        let requestId: UInt64
        let result: RemoteMicSetupResult
    }

    private struct WireHello: Codable {
        let type: String
        let v: Int
        let deviceName: String
        let driverState: RemoteMicDriverState
        let sampleRate: Int
        let channels: Int
        let supportsHotkey: Bool
        let supportsSetup: Bool?
        let locked: Bool
        let consumersActive: Bool
        let defaultInputIsNextingMic: Bool?
        let defaultInputAutoSwitched: Bool?
        let defaultInputBusy: Bool?

        init(_ hello: RemoteMicHello) {
            self.type = "mic.hello"
            self.v = RemoteMicCapability.protocolVersion
            self.deviceName = hello.deviceName
            self.driverState = hello.driverState
            self.sampleRate = hello.sampleRate
            self.channels = hello.channels
            self.supportsHotkey = hello.supportsHotkey
            self.supportsSetup = hello.supportsSetup ? true : nil
            self.locked = hello.locked
            self.consumersActive = hello.consumersActive
            self.defaultInputIsNextingMic = hello.defaultInputIsNextingMic
            self.defaultInputAutoSwitched = hello.defaultInputAutoSwitched
            self.defaultInputBusy = hello.defaultInputBusy
        }
    }

    private struct WireStatus: Codable {
        let type: String
        let v: Int
        let driverState: RemoteMicDriverState
        let gateState: RemoteMicGateState
        let activeTakeId: String?
        let hotkeyHeld: Bool
        let locked: Bool
        let consumersActive: Bool
        let reason: RemoteMicStopReason?
        let defaultInputIsNextingMic: Bool?
        let defaultInputAutoSwitched: Bool?
        let defaultInputBusy: Bool?

        init(_ status: RemoteMicStatus) {
            self.type = "mic.status"
            self.v = RemoteMicCapability.protocolVersion
            self.driverState = status.driverState
            self.gateState = status.gateState
            self.activeTakeId = status.activeTakeId
            self.hotkeyHeld = status.hotkeyHeld
            self.locked = status.locked
            self.consumersActive = status.consumersActive
            self.reason = status.reason
            self.defaultInputIsNextingMic = status.defaultInputIsNextingMic
            self.defaultInputAutoSwitched = status.defaultInputAutoSwitched
            self.defaultInputBusy = status.defaultInputBusy
        }

        enum CodingKeys: String, CodingKey {
            case type, v, driverState, gateState, activeTakeId, hotkeyHeld, locked, consumersActive, reason
            case defaultInputIsNextingMic, defaultInputAutoSwitched, defaultInputBusy
        }

        func encode(to encoder: Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(type, forKey: .type)
            try container.encode(v, forKey: .v)
            try container.encode(driverState, forKey: .driverState)
            try container.encode(gateState, forKey: .gateState)
            // Always emit explicit `null` when nil to match `string | null` wire contract.
            try container.encode(activeTakeId, forKey: .activeTakeId)
            try container.encode(hotkeyHeld, forKey: .hotkeyHeld)
            try container.encode(locked, forKey: .locked)
            try container.encode(consumersActive, forKey: .consumersActive)
            try container.encode(reason, forKey: .reason)
            try container.encodeIfPresent(defaultInputIsNextingMic, forKey: .defaultInputIsNextingMic)
            try container.encodeIfPresent(defaultInputAutoSwitched, forKey: .defaultInputAutoSwitched)
            try container.encodeIfPresent(defaultInputBusy, forKey: .defaultInputBusy)
        }
    }

    private struct WireHotkey: Codable {
        let keyCode: Int
        let modifiers: Int
        let mode: RemoteMicHotkeyMode
        let preDelayMs: Int
        let postDelayMs: Int

        init(_ spec: RemoteMicHotkeySpec) {
            self.keyCode = Int(spec.keyCode)
            self.modifiers = Int(spec.modifiers.rawValue)
            self.mode = spec.mode
            self.preDelayMs = spec.preDelayMs
            self.postDelayMs = spec.postDelayMs
        }
    }

    private struct WireGate: Codable {
        let type: String
        let v: Int
        let takeId: String
        let open: Bool
        let mode: RemoteMicGateMode
        let inputEpoch: UInt64?
        let hotkey: WireHotkey?

        init(_ gate: RemoteMicGate) {
            self.type = "mic.gate"
            self.v = RemoteMicCapability.protocolVersion
            self.takeId = gate.takeId
            self.open = gate.open
            self.mode = gate.mode
            self.inputEpoch = gate.inputEpoch
            self.hotkey = gate.hotkey.map(WireHotkey.init)
        }
    }

    private struct WireKeepalive: Codable {
        let type: String
        let v: Int
        let takeId: String
        let seq: UInt64

        init(_ keepalive: RemoteMicKeepalive) {
            self.type = "mic.keepalive"
            self.v = RemoteMicCapability.protocolVersion
            self.takeId = keepalive.takeId
            self.seq = keepalive.seq
        }
    }

    private struct WireProbe: Codable {
        let type: String
        let v: Int

        init() {
            self.type = "mic.probe"
            self.v = RemoteMicCapability.protocolVersion
        }
    }
}
