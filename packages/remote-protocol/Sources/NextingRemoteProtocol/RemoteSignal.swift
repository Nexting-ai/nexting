import Foundation

public struct RemoteWireError: Error, Equatable, Sendable {
    public let code: String

    public static let invalidValue = Self(code: "invalid_wire_value")
    public static let messageTooLarge = Self(code: "wire_message_too_large")
}

public struct RemoteSDPType:
    RawRepresentable, Codable, Equatable, Hashable, Sendable
{
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let offer = Self(rawValue: "offer")
    public static let answer = Self(rawValue: "answer")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemoteSessionDescription: Codable, Equatable, Sendable {
    public let type: RemoteSDPType
    public let sdp: String

    public init(type: RemoteSDPType, sdp: String) {
        self.type = type
        self.sdp = sdp
    }
}

public struct RemoteICECandidate: Codable, Equatable, Sendable {
    public let candidate: String
    public let sdpMid: String?
    public let sdpMLineIndex: Int?

    public init(
        candidate: String,
        sdpMid: String?,
        sdpMLineIndex: Int?
    ) {
        self.candidate = candidate
        self.sdpMid = sdpMid
        self.sdpMLineIndex = sdpMLineIndex
    }
}

public struct RemoteICEServer: Codable, Equatable, Sendable {
    public let urls: [String]
    public let username: String?
    public let credential: String?

    public init(
        urls: [String],
        username: String?,
        credential: String?
    ) {
        self.urls = urls
        self.username = username
        self.credential = credential
    }
}

public struct RemoteSignalPath: Codable, Equatable, Sendable {
    public let path: RemoteTransportPath
    public let region: String?

    public init(path: RemoteTransportPath, region: String? = nil) {
        self.path = path
        self.region = region
    }
}

/// Nexting Network (peer-to-peer data channel) only: the sender's device key
/// signs its DTLS fingerprint for one session and role. Remote desktop never
/// sends or consumes it; its peers treat it as an ignored frame.
public struct RemoteNetworkIdentity: Codable, Equatable, Sendable {
    public let keyId: String
    public let fingerprint: String
    public let signature: String

    public init(keyId: String, fingerprint: String, signature: String) {
        self.keyId = keyId
        self.fingerprint = fingerprint
        self.signature = signature
    }
}

public enum RemoteSignalMessage: Equatable, Sendable {
    case description(RemoteSessionDescription)
    case candidate(RemoteICECandidate)
    case iceServers([RemoteICEServer])
    case path(RemoteSignalPath)
    case controlReady(inputEpoch: UInt64)
    case close(reason: String)
    case natPunch(RemoteNatPunchPayload)
    /// Controller → host: asks the host to restart ICE (or re-offer an
    /// in-flight restart) because the controller's media path died, e.g. a
    /// WiFi↔cellular switch invalidated every candidate and the TURN
    /// channel's source binding. The host is always the offerer, so only it
    /// can drive the restart. Older decoders map this to `.ignored`.
    case restartRequest(reason: String?)
    /// Controller → host: the control transport is up but no controlReady
    /// arrived, so pull one instead of waiting out a rebuild watchdog. The
    /// host re-sends its current readiness. Older decoders map this to
    /// `.ignored`.
    case controlReadyRequest
    /// Cloud → this socket: the persistent room is authenticated.
    case roomReady
    /// Bind this room socket to a media session. Host omits hostId.
    case join(sessionId: String, generation: String, hostId: String?)
    case leave(sessionId: String)
    /// Cloud → host: a controller created a session for this computer.
    case sessionOffered(sessionId: String, hostId: String)
    /// Nexting Network only (NN-C20); remote desktop ignores it.
    case identity(RemoteNetworkIdentity)
    case ignored
}

extension RemoteSignalMessage: Codable {
    private enum Kind: String, Codable {
        case description
        case candidate
        case iceServers
        case path
        case controlReady
        case close
        case natPunch
        case restartRequest
        case controlReadyRequest
        case roomReady
        case join
        case leave
        case session_offered
        case identity
    }

    private enum CodingKeys: String, CodingKey {
        case protocolVersion
        case type
        case descriptionType
        case sdp
        case candidate
        case sdpMid
        case sdpMLineIndex
        case iceServers
        case path
        case region
        case inputEpoch
        case reason
        case natPunch
        case sessionId
        case generation
        case hostId
        case keyId
        case fingerprint
        case signature
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let version =
            try container.decodeIfPresent(
                RemoteProtocolVersion.self,
                forKey: .protocolVersion
            ) ?? RemoteProtocolVersion(major: 1, minor: 0)
        try version.validate(supportedMajor: 1)

        let rawType = try container.decode(String.self, forKey: .type)
        guard let kind = Kind(rawValue: rawType) else {
            self = .ignored
            return
        }
        switch kind {
        case .description:
            self = try .description(
                .init(
                    type: container.decode(
                        RemoteSDPType.self,
                        forKey: .descriptionType
                    ),
                    sdp: container.decode(String.self, forKey: .sdp)
                )
            )
        case .candidate:
            self = try .candidate(
                .init(
                    candidate: container.decode(
                        String.self,
                        forKey: .candidate
                    ),
                    sdpMid: container.decodeIfPresent(
                        String.self,
                        forKey: .sdpMid
                    ),
                    sdpMLineIndex: container.decodeIfPresent(
                        Int.self,
                        forKey: .sdpMLineIndex
                    )
                )
            )
        case .iceServers:
            self = try .iceServers(
                container.decode([RemoteICEServer].self, forKey: .iceServers)
            )
        case .path:
            self = try .path(
                .init(
                    path: container.decode(
                        RemoteTransportPath.self,
                        forKey: .path
                    ),
                    region: container.decodeIfPresent(
                        String.self,
                        forKey: .region
                    )
                )
            )
        case .close:
            self = try .close(
                reason: container.decode(String.self, forKey: .reason)
            )
        case .controlReady:
            self = try .controlReady(
                inputEpoch: container.decodeIfPresent(
                    UInt64.self,
                    forKey: .inputEpoch
                ) ?? 0
            )
        case .natPunch:
            self = try .natPunch(
                container.decode(RemoteNatPunchPayload.self, forKey: .natPunch)
            )
        case .restartRequest:
            self = .restartRequest(
                reason: try container.decodeIfPresent(
                    String.self,
                    forKey: .reason
                )
            )
        case .controlReadyRequest:
            self = .controlReadyRequest
        case .roomReady:
            self = .roomReady
        case .join:
            let sessionId = try container.decode(String.self, forKey: .sessionId)
            let generation = try container.decode(String.self, forKey: .generation)
            self = .join(
                sessionId: sessionId,
                generation: generation,
                hostId: try container.decodeIfPresent(String.self, forKey: .hostId)
            )
        case .leave:
            self = .leave(
                sessionId: try container.decode(String.self, forKey: .sessionId)
            )
        case .session_offered:
            self = .sessionOffered(
                sessionId: try container.decode(String.self, forKey: .sessionId),
                hostId: try container.decode(String.self, forKey: .hostId)
            )
        case .identity:
            self = .identity(
                RemoteNetworkIdentity(
                    keyId: try container.decode(String.self, forKey: .keyId),
                    fingerprint: try container.decode(String.self, forKey: .fingerprint),
                    signature: try container.decode(String.self, forKey: .signature)
                )
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(
            RemoteProtocolVersion(major: 1, minor: 0),
            forKey: .protocolVersion
        )
        switch self {
        case .description(let description):
            try container.encode(Kind.description, forKey: .type)
            try container.encode(
                description.type,
                forKey: .descriptionType
            )
            try container.encode(description.sdp, forKey: .sdp)
        case .candidate(let candidate):
            try container.encode(Kind.candidate, forKey: .type)
            try container.encode(candidate.candidate, forKey: .candidate)
            try container.encodeIfPresent(candidate.sdpMid, forKey: .sdpMid)
            try container.encodeIfPresent(
                candidate.sdpMLineIndex,
                forKey: .sdpMLineIndex
            )
        case .iceServers(let servers):
            try container.encode(Kind.iceServers, forKey: .type)
            try container.encode(servers, forKey: .iceServers)
        case .path(let path):
            try container.encode(Kind.path, forKey: .type)
            try container.encode(path.path, forKey: .path)
            try container.encodeIfPresent(path.region, forKey: .region)
        case .close(let reason):
            try container.encode(Kind.close, forKey: .type)
            try container.encode(reason, forKey: .reason)
        case .controlReady(let inputEpoch):
            try container.encode(Kind.controlReady, forKey: .type)
            try container.encode(inputEpoch, forKey: .inputEpoch)
        case .natPunch(let payload):
            try container.encode(Kind.natPunch, forKey: .type)
            try container.encode(payload, forKey: .natPunch)
        case .restartRequest(let reason):
            try container.encode(Kind.restartRequest, forKey: .type)
            try container.encodeIfPresent(reason, forKey: .reason)
        case .controlReadyRequest:
            try container.encode(Kind.controlReadyRequest, forKey: .type)
        case .roomReady:
            try container.encode(Kind.roomReady, forKey: .type)
        case .join(let sessionId, let generation, let hostId):
            try container.encode(Kind.join, forKey: .type)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(generation, forKey: .generation)
            try container.encodeIfPresent(hostId, forKey: .hostId)
        case .leave(let sessionId):
            try container.encode(Kind.leave, forKey: .type)
            try container.encode(sessionId, forKey: .sessionId)
        case .sessionOffered(let sessionId, let hostId):
            try container.encode(Kind.session_offered, forKey: .type)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(hostId, forKey: .hostId)
        case .identity(let identity):
            try container.encode(Kind.identity, forKey: .type)
            try container.encode(identity.keyId, forKey: .keyId)
            try container.encode(identity.fingerprint, forKey: .fingerprint)
            try container.encode(identity.signature, forKey: .signature)
        case .ignored:
            throw RemoteWireError.invalidValue
        }
    }
}

public enum RemoteSignalCodec {
    public static let maximumDescriptionBytes = 1_048_576
    public static let maximumCandidateBytes = 16_384
    public static let maximumControlBytes = 65_536
    private static let maximumWireBytes = maximumDescriptionBytes + 1_024

    public static func encode(_ message: RemoteSignalMessage) throws -> Data {
        try validate(message)
        let encoder = JSONEncoder()
        // Replay/outbox identity must not depend on randomized JSON key order.
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(message)
        guard data.count <= wireLimit(for: message) else {
            throw RemoteWireError.messageTooLarge
        }
        return data
    }

    public static func decode(_ data: Data) throws -> RemoteSignalMessage {
        guard data.count <= maximumWireBytes else {
            throw RemoteWireError.messageTooLarge
        }
        let message = try JSONDecoder().decode(
            RemoteSignalMessage.self,
            from: data
        )
        try validate(message)
        guard data.count <= wireLimit(for: message) else {
            throw RemoteWireError.messageTooLarge
        }
        return message
    }

    private static func wireLimit(for message: RemoteSignalMessage) -> Int {
        switch message {
        case .description:
            maximumDescriptionBytes + 512
        case .candidate:
            maximumCandidateBytes + 512
        case .iceServers, .path, .close, .controlReady, .natPunch,
            .restartRequest, .controlReadyRequest, .roomReady, .join, .leave,
            .sessionOffered, .identity, .ignored:
            maximumControlBytes
        }
    }

    private static func validate(_ message: RemoteSignalMessage) throws {
        switch message {
        case .description(let description):
            guard description.type == .offer || description.type == .answer,
                !description.sdp.isEmpty,
                description.sdp.utf8.count <= maximumDescriptionBytes
            else {
                throw description.sdp.utf8.count > maximumDescriptionBytes
                    ? RemoteWireError.messageTooLarge
                    : RemoteWireError.invalidValue
            }
        case .candidate(let candidate):
            guard !candidate.candidate.isEmpty,
                candidate.candidate.utf8.count <= maximumCandidateBytes,
                candidate.sdpMid?.utf8.count ?? 0 <= 256,
                candidate.sdpMLineIndex.map({ (0...65_535).contains($0) })
                    ?? true
            else {
                throw candidate.candidate.utf8.count > maximumCandidateBytes
                    ? RemoteWireError.messageTooLarge
                    : RemoteWireError.invalidValue
            }
        case .iceServers(let servers):
            guard !servers.isEmpty, servers.count <= 16 else {
                throw RemoteWireError.invalidValue
            }
            for server in servers {
                guard !server.urls.isEmpty,
                    server.urls.count <= 8,
                    server.urls.allSatisfy(Self.isICEURL),
                    server.username?.utf8.count ?? 0 <= 512,
                    server.credential?.utf8.count ?? 0 <= 1_024
                else {
                    throw RemoteWireError.invalidValue
                }
            }
        case .path(let path):
            guard [.lan, .p2p, .relay, .tcpFallback].contains(path.path),
                path.region?.utf8.count ?? 0 <= 64
            else {
                throw RemoteWireError.invalidValue
            }
        case .close(let reason):
            guard !reason.isEmpty, reason.utf8.count <= 64 else {
                throw RemoteWireError.invalidValue
            }
        case .controlReady(let inputEpoch):
            guard inputEpoch <= RemoteInputEpoch.maximumSafeInteger else {
                throw RemoteWireError.invalidValue
            }
        case .natPunch(let payload):
            try Self.validate(payload)
        case .restartRequest(let reason):
            guard reason?.utf8.count ?? 0 <= 64,
                reason.map({ !$0.isEmpty }) ?? true
            else {
                throw RemoteWireError.invalidValue
            }
        case .controlReadyRequest, .roomReady:
            break
        case .join(let sessionId, let generation, let hostId):
            guard !sessionId.isEmpty, sessionId.utf8.count <= 128,
                !generation.isEmpty, generation.utf8.count <= 64,
                hostId.map({ !$0.isEmpty && $0.utf8.count <= 128 }) ?? true
            else {
                throw RemoteWireError.invalidValue
            }
        case .leave(let sessionId):
            guard !sessionId.isEmpty, sessionId.utf8.count <= 128 else {
                throw RemoteWireError.invalidValue
            }
        case .sessionOffered(let sessionId, let hostId):
            guard !sessionId.isEmpty, sessionId.utf8.count <= 128,
                !hostId.isEmpty, hostId.utf8.count <= 128
            else {
                throw RemoteWireError.invalidValue
            }
        case .identity(let identity):
            for value in [identity.keyId, identity.fingerprint, identity.signature] {
                guard !value.isEmpty, value.utf8.count <= 256 else {
                    throw RemoteWireError.invalidValue
                }
            }
        case .ignored:
            break
        }
    }

    private static func validate(_ payload: RemoteNatPunchPayload) throws {
        let hex = Set("0123456789abcdefABCDEF")
        guard !payload.generation.isEmpty,
            payload.generation.utf8.count <= 128,
            payload.profile.mappedAddress.utf8.count <= 64,
            payload.profile.mappedPorts.count <= 8,
            payload.profile.mappedPorts.allSatisfy({ $0 > 0 }),
            payload.profile.localPort > 0,
            payload.extraMappedPorts.count <= 16,
            payload.extraMappedPorts.allSatisfy({ $0 > 0 }),
            payload.token.count == 32,
            payload.token.unicodeScalars.allSatisfy({ hex.contains(Character($0)) })
        else {
            throw RemoteWireError.invalidValue
        }
        if let host = payload.observedHost, let port = payload.observedPort {
            guard host.utf8.count <= 64, !host.isEmpty, port > 0 else {
                throw RemoteWireError.invalidValue
            }
        } else if payload.observedHost != nil || payload.observedPort != nil {
            throw RemoteWireError.invalidValue
        }
    }

    private static func isICEURL(_ value: String) -> Bool {
        value.hasPrefix("stun:")
            || value.hasPrefix("stuns:")
            || value.hasPrefix("turn:")
            || value.hasPrefix("turns:")
    }
}
