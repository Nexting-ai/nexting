import Foundation

/// Local IPC between the computer harness and the remote-host process for
/// Agent screen control (NN-C39–NN-C42). Frames are a 4-byte big-endian
/// length plus UTF-8 JSON. Nothing here is ever written to disk.
public enum AgentControlWireError: Error, Equatable, Sendable {
    case badFrame
    case invalidAction(String)
}

public enum AgentControlFeature {
    public static let v1 = "agent.control.v1"
}

public enum AgentControlFrameLength {
    public static let maximum = 524_288

    public static func encode(_ json: Data) throws -> Data {
        guard (1...maximum).contains(json.count) else { throw AgentControlWireError.badFrame }
        var length = UInt32(json.count).bigEndian
        return Data(bytes: &length, count: 4) + json
    }

    public static func decodeLength(_ header: Data) throws -> Int {
        guard header.count == 4 else { throw AgentControlWireError.badFrame }
        let n = header.reduce(0) { ($0 << 8) | Int($1) }
        guard (1...maximum).contains(n) else { throw AgentControlWireError.badFrame }
        return n
    }
}

public enum AgentControlPhase: String, Codable, Sendable {
    case starting, active, paused, needs_human, ending, ended
}

public enum AgentControlReason: String, Codable, Sendable {
    case person
    case screenLocked = "screen_locked"
    case secureInput = "secure_input"
    case systemDialog = "system_dialog"
    case stoppedBySource = "stopped_by_source"
    case stoppedByTarget = "stopped_by_target"
    case linkDisabled = "link_disabled"
    case accessLost = "access_lost"
    case stopAll = "stop_all"
    case remoteAccessOff = "remote_access_off"
    case permissionLost = "permission_lost"
    case idleTimeout = "idle_timeout"
    case maxDuration = "max_duration"
    case hostRestarted = "host_restarted"
    case signedOut = "signed_out"
    case displayLost = "display_lost"
    case runtimeClosed = "runtime_closed"

    /// Reasons a session can be in `needs_human` for (real system signals).
    public var needsHuman: Bool {
        self == .screenLocked || self == .secureInput || self == .systemDialog
    }

    /// Reasons the IPC `end` op accepts from the harness (NN-C39).
    public static let ipcEndReasons: Set<AgentControlReason> = [
        .stoppedBySource, .stoppedByTarget, .linkDisabled, .accessLost, .stopAll, .runtimeClosed, .signedOut,
    ]

    /// Cloud's NN-C36 close set has no `runtime_closed`: the target's own
    /// runtime ending the session is a target-side stop.
    public var cloudCloseReason: String {
        self == .runtimeClosed ? AgentControlReason.stoppedByTarget.rawValue : rawValue
    }
}

public struct AgentControlParty: Codable, Equatable, Sendable {
    public let deviceId: String
    public let name: String?

    public init(deviceId: String, name: String?) {
        self.deviceId = deviceId
        self.name = name
    }
}

public struct AgentControlInitiator: Codable, Equatable, Sendable {
    public let kind: String
    public let label: String

    public init(kind: String, label: String) {
        self.kind = kind
        self.label = label
    }
}

public struct AgentControlState: Codable, Equatable, Sendable {
    public var sessionId: String
    public var phase: AgentControlPhase
    public var reason: AgentControlReason?
    public var epoch: UInt64
    public var startedAt: Int64
    public var lastRequestAt: Int64
    public var endsAt: Int64
    public var source: AgentControlParty
    public var initiator: AgentControlInitiator
    public var frames: Int
    public var actions: Int

    public init(
        sessionId: String, phase: AgentControlPhase, reason: AgentControlReason?, epoch: UInt64,
        startedAt: Int64, lastRequestAt: Int64, endsAt: Int64, source: AgentControlParty,
        initiator: AgentControlInitiator, frames: Int, actions: Int
    ) {
        self.sessionId = sessionId
        self.phase = phase
        self.reason = reason
        self.epoch = epoch
        self.startedAt = startedAt
        self.lastRequestAt = lastRequestAt
        self.endsAt = endsAt
        self.source = source
        self.initiator = initiator
        self.frames = frames
        self.actions = actions
    }

    private enum CodingKeys: String, CodingKey {
        case sessionId, phase, reason, epoch, startedAt, lastRequestAt, endsAt, source, initiator, frames, actions
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(sessionId, forKey: .sessionId)
        try c.encode(phase, forKey: .phase)
        // NN-C42 writes `reason: null` explicitly.
        try c.encode(reason, forKey: .reason)
        try c.encode(epoch, forKey: .epoch)
        try c.encode(startedAt, forKey: .startedAt)
        try c.encode(lastRequestAt, forKey: .lastRequestAt)
        try c.encode(endsAt, forKey: .endsAt)
        try c.encode(source, forKey: .source)
        try c.encode(initiator, forKey: .initiator)
        try c.encode(frames, forKey: .frames)
        try c.encode(actions, forKey: .actions)
    }
}

public struct AgentControlPoint: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

public enum AgentControlButton: String, Codable, Sendable { case left, right, middle }
public enum AgentControlModifier: String, Codable, Sendable { case command, shift, option, control }

public enum AgentControlAction: Codable, Equatable, Sendable {
    case click(x: Double, y: Double, button: AgentControlButton, count: Int, note: String?)
    case drag(from: AgentControlPoint, to: AgentControlPoint, note: String?)
    case scroll(x: Double, y: Double, dx: Double, dy: Double)
    case type(text: String, note: String?)
    case key(key: String, modifiers: [AgentControlModifier], note: String?)
    case move(x: Double, y: Double)
    case wait(ms: Int)

    private enum Keys: String, CodingKey { case kind, x, y, button, count, note, from, to, dx, dy, text, key, modifiers, ms }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let note = try c.decodeIfPresent(String.self, forKey: .note)
        switch try c.decode(String.self, forKey: .kind) {
        case "click":
            self = .click(
                x: try c.decode(Double.self, forKey: .x), y: try c.decode(Double.self, forKey: .y),
                button: try c.decodeIfPresent(AgentControlButton.self, forKey: .button) ?? .left,
                count: try c.decodeIfPresent(Int.self, forKey: .count) ?? 1, note: note)
        case "drag":
            self = .drag(
                from: try c.decode(AgentControlPoint.self, forKey: .from),
                to: try c.decode(AgentControlPoint.self, forKey: .to), note: note)
        case "scroll":
            self = .scroll(
                x: try c.decode(Double.self, forKey: .x), y: try c.decode(Double.self, forKey: .y),
                dx: try c.decodeIfPresent(Double.self, forKey: .dx) ?? 0,
                dy: try c.decodeIfPresent(Double.self, forKey: .dy) ?? 0)
        case "type":
            self = .type(text: try c.decode(String.self, forKey: .text), note: note)
        case "key":
            self = .key(
                key: try c.decode(String.self, forKey: .key),
                modifiers: try c.decodeIfPresent([AgentControlModifier].self, forKey: .modifiers) ?? [], note: note)
        case "move":
            self = .move(x: try c.decode(Double.self, forKey: .x), y: try c.decode(Double.self, forKey: .y))
        case "wait":
            self = .wait(ms: try c.decode(Int.self, forKey: .ms))
        case let other:
            throw AgentControlWireError.invalidAction(other)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .click(x, y, button, count, note):
            try c.encode("click", forKey: .kind)
            try c.encode(x, forKey: .x)
            try c.encode(y, forKey: .y)
            try c.encode(button, forKey: .button)
            try c.encode(count, forKey: .count)
            try c.encodeIfPresent(note, forKey: .note)
        case let .drag(from, to, note):
            try c.encode("drag", forKey: .kind)
            try c.encode(from, forKey: .from)
            try c.encode(to, forKey: .to)
            try c.encodeIfPresent(note, forKey: .note)
        case let .scroll(x, y, dx, dy):
            try c.encode("scroll", forKey: .kind)
            try c.encode(x, forKey: .x)
            try c.encode(y, forKey: .y)
            try c.encode(dx, forKey: .dx)
            try c.encode(dy, forKey: .dy)
        case let .type(text, note):
            try c.encode("type", forKey: .kind)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(note, forKey: .note)
        case let .key(key, modifiers, note):
            try c.encode("key", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(modifiers, forKey: .modifiers)
            try c.encodeIfPresent(note, forKey: .note)
        case let .move(x, y):
            try c.encode("move", forKey: .kind)
            try c.encode(x, forKey: .x)
            try c.encode(y, forKey: .y)
        case let .wait(ms):
            try c.encode("wait", forKey: .kind)
            try c.encode(ms, forKey: .ms)
        }
    }

    public static let maximumActions = 20
    public static let maximumTypedCharacters = 2_000
    public static let maximumWaitMilliseconds = 3_000

    public static let namedKeys: Set<String> = Set([
        "return", "tab", "escape", "space", "delete", "forwardDelete", "up", "down", "left", "right",
        "home", "end", "pageUp", "pageDown",
    ] + (1...12).map { "f\($0)" })

    /// Shortcuts that end an app, the login session or the screen for the person.
    /// Only a person quits, force quits, logs out or locks.
    ///
    /// These are all of the macOS system combinations the accepted key names can
    /// spell. Restart, shut down, sleep and display sleep need the power or eject
    /// key, and the other lock and sleep paths need the fn/globe key or Touch ID;
    /// none of those keys can be named here, so they cannot be sent at all.
    /// - `q` with command, whatever else is held: quit (command), log out
    ///   (shift+command), log out without asking (option+shift+command), lock
    ///   the screen (control+command).
    /// - `escape` with command+option, whatever else is held: the Force Quit
    ///   window, and with shift the force quit of the front app.
    ///
    /// Closing and deleting (command+w, shift+command+w, command+delete) stay
    /// allowed: the harness gives the person a countdown for those.
    public static func isForbiddenShortcut(key: String, modifiers: [AgentControlModifier]) -> Bool {
        guard modifiers.contains(.command) else { return false }
        switch key.lowercased() {
        case "q": return true
        case "escape": return modifiers.contains(.option)
        default: return false
        }
    }

    public static func validate(actions: [AgentControlAction]) throws {
        guard (1...maximumActions).contains(actions.count) else { throw AgentControlWireError.invalidAction("count") }
        var typed = 0
        var waited = 0
        for action in actions {
            switch action {
            case let .type(text, _):
                guard !text.isEmpty else { throw AgentControlWireError.invalidAction("text") }
                typed += text.count
            case let .wait(ms):
                guard ms >= 0 else { throw AgentControlWireError.invalidAction("wait") }
                waited += ms
            case let .key(key, modifiers, _):
                if isForbiddenShortcut(key: key, modifiers: modifiers) {
                    throw AgentControlWireError.invalidAction("forbidden_shortcut")
                }
                guard namedKeys.contains(key) || key.count == 1 else { throw AgentControlWireError.invalidAction("key") }
            case let .click(x, y, _, count, _):
                // Quartz double click is the platform ceiling the injector accepts.
                guard (1...2).contains(count) else { throw AgentControlWireError.invalidAction("count") }
                try finite(x, y)
            case let .drag(from, to, _):
                try finite(from.x, from.y, to.x, to.y)
            case let .scroll(x, y, dx, dy):
                try finite(x, y, dx, dy)
            case let .move(x, y):
                try finite(x, y)
            }
        }
        guard typed <= maximumTypedCharacters else { throw AgentControlWireError.invalidAction("text") }
        guard waited <= maximumWaitMilliseconds else { throw AgentControlWireError.invalidAction("wait") }
    }

    private static func finite(_ values: Double...) throws {
        guard values.allSatisfy(\.isFinite) else { throw AgentControlWireError.invalidAction("coordinate") }
    }
}
