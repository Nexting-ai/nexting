import Foundation

public struct RemoteProtocolVersion: Codable, Equatable, Sendable {
    public let major: Int
    public let minor: Int

    public init(major: Int, minor: Int) {
        self.major = major
        self.minor = minor
    }

    public func validate(supportedMajor: Int) throws {
        guard major == supportedMajor else {
            throw RemoteProtocolError.unsupportedMajor(major)
        }
    }
}

public struct RemoteRole: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let host = Self(rawValue: "host")
    public static let controller = Self(rawValue: "controller")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemoteCapability: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let videoH264 = Self(rawValue: "video.h264")
    public static let relativePointer = Self(rawValue: "input.relativePointer")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemoteHello: Codable, Equatable, Sendable {
    public let version: RemoteProtocolVersion
    public let role: RemoteRole
    public let capabilities: Set<RemoteCapability>

    public init(
        version: RemoteProtocolVersion,
        role: RemoteRole,
        capabilities: Set<RemoteCapability>
    ) {
        self.version = version
        self.role = role
        self.capabilities = capabilities
    }

    public func validate(supportedMajor: Int) throws {
        try version.validate(supportedMajor: supportedMajor)
    }
}

public struct RemoteProtocolError: Error, Equatable, Sendable {
    public let code: String
    public let integerDetail: Int?

    public static func unsupportedMajor(_ major: Int) -> Self {
        Self(code: "unsupported_protocol_major", integerDetail: major)
    }
}

public struct RemoteMessageEnvelope<Payload>: Codable, Equatable, Sendable
where Payload: Codable & Equatable & Sendable {
    public let protocolVersion: RemoteProtocolVersion
    public let sessionId: String
    public let messageId: String
    public let sentAtNs: UInt64
    public let payload: Payload

    public init(
        protocolVersion: RemoteProtocolVersion,
        sessionId: String,
        messageId: String,
        sentAtNs: UInt64,
        payload: Payload
    ) {
        self.protocolVersion = protocolVersion
        self.sessionId = sessionId
        self.messageId = messageId
        self.sentAtNs = sentAtNs
        self.payload = payload
    }
}
