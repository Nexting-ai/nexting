import Foundation

public enum RemoteDisplayCapability {
    public static let markerSwitchV2 = "display.switch.marker.v2"
}

public enum RemoteControlCapability {
    public static let availabilityV1 = "input.availability.v1"
}

public enum RemoteVideoCapability {
    /// Relative input uses the host capture canvas even when decoded video shrinks.
    public static let adaptiveInputV1 = "video.adaptive-input.v1"
    /// The controller hardware-decodes H.265 received through WebRTC and
    /// reports decoder failure in receiver feedback (`codecFallback`).
    public static let hevcV1 = "video.hevc.v1"
}

public enum RemoteDisplayReportPolicy {
    public static func shouldReport(displayCount: Int) -> Bool {
        displayCount > 0
    }

    /// A catalog refresh must preserve the display capture actually selected.
    /// A disconnected active display is not evidence that capture moved to main.
    public static func message(
        displays: [RemoteDisplayInfo], activeId: String
    ) -> RemoteHostMessage? {
        guard displays.contains(where: { $0.id == activeId }) else { return nil }
        return .displayList(displays: displays, activeId: activeId)
    }
}

public struct RemoteDisplayInfo: Codable, Equatable, Sendable {
    public let id: String
    public let frameX: Double
    public let frameY: Double
    public let frameWidth: Double
    public let frameHeight: Double
    public let pixelWidth: Int
    public let pixelHeight: Int
    public let isMain: Bool

    public init(
        id: String,
        frameX: Double,
        frameY: Double,
        frameWidth: Double,
        frameHeight: Double,
        pixelWidth: Int,
        pixelHeight: Int,
        isMain: Bool
    ) {
        self.id = id
        self.frameX = frameX
        self.frameY = frameY
        self.frameWidth = frameWidth
        self.frameHeight = frameHeight
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
        self.isMain = isMain
    }
}

public enum RemoteHostMessage: Equatable, Sendable {
    case displayList(displays: [RemoteDisplayInfo], activeId: String)
    case displayActive(
        displayId: String,
        frameMarkerToken: UInt32? = nil
    )
    case agentContext(RemoteAgentContext?)
    case cursor(RemoteCursorState)
    /// Invalidates this input epoch. Resumption requires a newer controlReady.
    case controlUnavailable(inputEpoch: UInt64, reason: String)
    case controlReady(inputEpoch: UInt64)
    case autoUnlockResult(requestId: UInt64, outcome: RemoteAutoUnlockOutcome)
    /// Sent only when the controller advertised `RemotePrivacyCapability.v1`.
    case privacyState(RemotePrivacyState)
    /// Sent only when the controller advertised `RemoteAutoUnlockCapability.lockStateV1`.
    case screenLockState(RemoteScreenLockState)

    public var isDisposable: Bool {
        if case .cursor = self { return true }
        return false
    }
}

extension RemoteHostMessage: Codable {
    private enum Kind: String, Codable {
        case agentContext
        case displayList
        case displayActive
        case cursor
        case controlUnavailable
        case controlReady
        case autoUnlockResult
        case privacyState
        case screenLockState
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case context
        case displays
        case activeId
        case displayId
        case frameMarkerToken
        case cursor
        case inputEpoch
        case reason
        case requestId
        case outcome
        case privacy
        case lockState
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(Kind.self, forKey: .type) {
        case .agentContext:
            self = .agentContext(try container.decodeIfPresent(RemoteAgentContext.self, forKey: .context))
        case .displayList:
            self = try .displayList(
                displays: container.decode(
                    [RemoteDisplayInfo].self,
                    forKey: .displays
                ),
                activeId: container.decode(String.self, forKey: .activeId)
            )
        case .displayActive:
            self = try .displayActive(
                displayId: container.decode(String.self, forKey: .displayId),
                frameMarkerToken: container.decodeIfPresent(
                    UInt32.self,
                    forKey: .frameMarkerToken
                )
            )
        case .cursor:
            self = try .cursor(
                container.decode(RemoteCursorState.self, forKey: .cursor)
            )
        case .controlUnavailable:
            self = try .controlUnavailable(
                inputEpoch: container.decode(UInt64.self, forKey: .inputEpoch),
                reason: container.decode(String.self, forKey: .reason)
            )
        case .controlReady:
            self = try .controlReady(
                inputEpoch: container.decode(UInt64.self, forKey: .inputEpoch)
            )
        case .autoUnlockResult:
            self = try .autoUnlockResult(
                requestId: container.decode(UInt64.self, forKey: .requestId),
                outcome: container.decode(RemoteAutoUnlockOutcome.self, forKey: .outcome)
            )
        case .privacyState:
            self = try .privacyState(
                container.decode(RemotePrivacyState.self, forKey: .privacy)
            )
        case .screenLockState:
            self = try .screenLockState(
                container.decode(RemoteScreenLockState.self, forKey: .lockState)
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .agentContext(let context):
            try container.encode(Kind.agentContext, forKey: .type)
            try container.encodeIfPresent(context, forKey: .context)
        case .displayList(let displays, let activeId):
            try container.encode(Kind.displayList, forKey: .type)
            try container.encode(displays, forKey: .displays)
            try container.encode(activeId, forKey: .activeId)
        case .displayActive(let displayId, let frameMarkerToken):
            try container.encode(Kind.displayActive, forKey: .type)
            try container.encode(displayId, forKey: .displayId)
            try container.encodeIfPresent(
                frameMarkerToken,
                forKey: .frameMarkerToken
            )
        case .cursor(let cursor):
            try container.encode(Kind.cursor, forKey: .type)
            try container.encode(cursor, forKey: .cursor)
        case .controlUnavailable(let inputEpoch, let reason):
            try container.encode(Kind.controlUnavailable, forKey: .type)
            try container.encode(inputEpoch, forKey: .inputEpoch)
            try container.encode(reason, forKey: .reason)
        case .controlReady(let inputEpoch):
            try container.encode(Kind.controlReady, forKey: .type)
            try container.encode(inputEpoch, forKey: .inputEpoch)
        case .autoUnlockResult(let requestId, let outcome):
            try container.encode(Kind.autoUnlockResult, forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(outcome, forKey: .outcome)
        case .privacyState(let state):
            try container.encode(Kind.privacyState, forKey: .type)
            try container.encode(state, forKey: .privacy)
        case .screenLockState(let state):
            try container.encode(Kind.screenLockState, forKey: .type)
            try container.encode(state, forKey: .lockState)
        }
    }
}

public enum RemoteHostMessageCodec {
    public static let maximumBytes = 16_384
    public static let maximumDisplays = 16

    public static func encode(_ message: RemoteHostMessage) throws -> Data {
        try validate(message)
        let data = try JSONEncoder().encode(message)
        guard data.count <= maximumBytes else {
            throw RemoteWireError.messageTooLarge
        }
        return data
    }

    public static func decode(_ data: Data) throws -> RemoteHostMessage {
        guard data.count <= maximumBytes else {
            throw RemoteWireError.messageTooLarge
        }
        let message = try JSONDecoder().decode(RemoteHostMessage.self, from: data)
        try validate(message)
        return message
    }

    private static func validate(_ message: RemoteHostMessage) throws {
        switch message {
        case .agentContext(let context):
            try context?.validate()
        case .displayList(let displays, let activeId):
            guard
                !displays.isEmpty,
                displays.count <= maximumDisplays,
                isValidDisplayId(activeId),
                displays.contains(where: { $0.id == activeId }),
                displays.allSatisfy(isValidDisplay)
            else {
                throw RemoteWireError.invalidValue
            }
        case .displayActive(let displayId, _):
            guard isValidDisplayId(displayId) else {
                throw RemoteWireError.invalidValue
            }
        case .cursor(let cursor):
            try cursor.validate()
        case .controlUnavailable(let inputEpoch, let reason):
            guard inputEpoch <= RemoteInputEpoch.maximumSafeInteger,
                !reason.isEmpty, reason.utf8.count <= 64
            else {
                throw RemoteWireError.invalidValue
            }
        case .controlReady(let inputEpoch):
            guard inputEpoch <= RemoteInputEpoch.maximumSafeInteger else {
                throw RemoteWireError.invalidValue
            }
        case .autoUnlockResult(let requestId, _):
            guard requestId <= RemoteInputEpoch.maximumSafeInteger else {
                throw RemoteWireError.invalidValue
            }
        case .privacyState(let state):
            try state.validate()
        case .screenLockState:
            break
        }
    }

    private static func isValidDisplay(_ display: RemoteDisplayInfo) -> Bool {
        isValidDisplayId(display.id)
            && [display.frameX, display.frameY,
                display.frameWidth, display.frameHeight]
                .allSatisfy(\.isFinite)
            && display.frameWidth > 0
            && display.frameHeight > 0
            && (1...16_384).contains(display.pixelWidth)
            && (1...16_384).contains(display.pixelHeight)
    }

    private static func isValidDisplayId(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 64
    }
}
