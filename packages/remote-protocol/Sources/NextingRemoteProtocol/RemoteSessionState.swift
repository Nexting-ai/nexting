import Foundation

public struct RemoteSessionState: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let idle = Self(rawValue: "idle")
    public static let authorized = Self(rawValue: "authorized")
    public static let signaling = Self(rawValue: "signaling")
    public static let connected = Self(rawValue: "connected")
    public static let streaming = Self(rawValue: "streaming")
    public static let reconnecting = Self(rawValue: "reconnecting")
    public static let closing = Self(rawValue: "closing")
    public static let closed = Self(rawValue: "closed")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemoteCloseReason: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let normal = Self(rawValue: "normal")
    public static let revoked = Self(rawValue: "revoked")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemoteSessionEvent: Equatable, Sendable {
    public struct Kind: RawRepresentable, Equatable, Hashable, Sendable {
        public let rawValue: String

        public init(rawValue: String) {
            self.rawValue = rawValue
        }

        public static let signalConnected = Self(rawValue: "signal.connected")
        public static let mediaStarted = Self(rawValue: "media.started")
        public static let connectionLost = Self(rawValue: "connection.lost")
        public static let transportRecovered = Self(
            rawValue: "transport.recovered"
        )
        public static let closeRequested = Self(rawValue: "close.requested")
        public static let closed = Self(rawValue: "closed")
    }

    public let kind: Kind
    public let closeReason: RemoteCloseReason?

    public static let signalConnected = Self(kind: .signalConnected, closeReason: nil)
    public static let mediaStarted = Self(kind: .mediaStarted, closeReason: nil)
    public static let connectionLost = Self(kind: .connectionLost, closeReason: nil)
    public static let transportRecovered = Self(
        kind: .transportRecovered,
        closeReason: nil
    )
    public static let closeRequested = Self(kind: .closeRequested, closeReason: nil)

    public static func closed(reason: RemoteCloseReason) -> Self {
        Self(kind: .closed, closeReason: reason)
    }
}

public struct RemoteSessionStateError: Error, Equatable, Sendable {
    public let code: String

    public static let invalidTransition = Self(code: "invalid_session_transition")
}

public struct RemoteSessionMachine: Sendable {
    public private(set) var state: RemoteSessionState
    public private(set) var closeReason: RemoteCloseReason?

    public init(initial: RemoteSessionState = .idle) {
        state = initial
        closeReason = nil
    }

    public mutating func apply(_ event: RemoteSessionEvent) throws {
        let transition = (state.rawValue, event.kind.rawValue)

        switch transition {
        case (RemoteSessionState.authorized.rawValue, RemoteSessionEvent.Kind.signalConnected.rawValue),
             (RemoteSessionState.signaling.rawValue, RemoteSessionEvent.Kind.signalConnected.rawValue),
             (RemoteSessionState.reconnecting.rawValue, RemoteSessionEvent.Kind.signalConnected.rawValue):
            state = .connected
        case (RemoteSessionState.connected.rawValue, RemoteSessionEvent.Kind.mediaStarted.rawValue):
            state = .streaming
        case (RemoteSessionState.connected.rawValue, RemoteSessionEvent.Kind.connectionLost.rawValue),
             (RemoteSessionState.streaming.rawValue, RemoteSessionEvent.Kind.connectionLost.rawValue):
            state = .reconnecting
        case (RemoteSessionState.reconnecting.rawValue, RemoteSessionEvent.Kind.transportRecovered.rawValue):
            state = .streaming
        case (_, RemoteSessionEvent.Kind.closeRequested.rawValue)
            where state != .closed && state != .closing:
            state = .closing
        case (RemoteSessionState.closing.rawValue, RemoteSessionEvent.Kind.closed.rawValue):
            state = .closed
            closeReason = event.closeReason
        default:
            throw RemoteSessionStateError.invalidTransition
        }
    }
}

public enum RemoteSessionStatusKind: Equatable, Sendable {
    case progress
    case live
    case failed
    case ended
    case idle
}

public enum RemoteControllerState: Equatable, Sendable {
    case idle
    case requesting
    case awaitingAuthorization
    case signaling
    case connecting
    case viewing
    case controlling
    case reconnecting
    case ending
    case ended
    case failed(reasonCode: String)

    public var showsProgress: Bool {
        statusKind == .progress
    }

    public var statusKind: RemoteSessionStatusKind {
        switch self {
        case .requesting, .awaitingAuthorization, .signaling, .connecting,
             .reconnecting, .ending:
            .progress
        case .viewing, .controlling:
            .live
        case .failed:
            .failed
        case .ended:
            .ended
        case .idle:
            .idle
        }
    }

    public var allowsInput: Bool {
        self == .controlling
    }
}

public enum RemoteControllerEvent: Equatable, Sendable {
    case request
    case authorizationRequired
    case beginSignaling
    case transportConnecting
    case mediaVisible
    case controlReady
    case controlUnavailable
    case connectionLost
    case transportRecovered
    case retry
    case end
    case didEnd
    case fail(reasonCode: String)
}

public struct RemoteControllerStateError: Error, Equatable, Sendable {
    public let code: String

    public static let invalidTransition = Self(
        code: "invalid_controller_transition"
    )
}

public struct RemoteControllerStateMachine: Sendable {
    public private(set) var state: RemoteControllerState

    public init(initial: RemoteControllerState = .idle) {
        state = initial
    }

    public mutating func apply(_ event: RemoteControllerEvent) throws {
        switch (state, event) {
        case (.idle, .request), (.ended, .request):
            state = .requesting
        case (.requesting, .authorizationRequired):
            state = .awaitingAuthorization
        case (.requesting, .beginSignaling),
             (.awaitingAuthorization, .beginSignaling),
             (.reconnecting, .beginSignaling):
            state = .signaling
        case (.signaling, .transportConnecting):
            state = .connecting
        case (.connecting, .mediaVisible):
            state = .viewing
        case (.viewing, .controlReady):
            state = .controlling
        case (.controlling, .controlUnavailable),
             (.viewing, .controlUnavailable):
            state = .viewing
        case (.viewing, .connectionLost),
             (.controlling, .connectionLost),
             (.connecting, .connectionLost),
             (.signaling, .connectionLost),
             (.requesting, .connectionLost),
             (.awaitingAuthorization, .connectionLost):
            state = .reconnecting
        case (.reconnecting, .transportRecovered):
            state = .viewing
        case (.failed, .retry):
            state = .requesting
        case (.ending, .didEnd):
            state = .ended
        case (_, .end)
            where state != .idle
                && state != .ending
                && state != .ended:
            state = .ending
        case (_, .fail(let reasonCode))
            where state != .ending
                && state != .ended
                && !reasonCode.isEmpty:
            state = .failed(reasonCode: reasonCode)
        default:
            throw RemoteControllerStateError.invalidTransition
        }
    }
}
