import Foundation

public struct RemoteNatMappedSample: Equatable, Sendable {
    public let destinationHost: String
    public let mappedAddress: String
    public let mappedPort: UInt16
    public let localPort: UInt16

    public init(
        destinationHost: String,
        mappedAddress: String,
        mappedPort: UInt16,
        localPort: UInt16
    ) {
        self.destinationHost = destinationHost
        self.mappedAddress = mappedAddress
        self.mappedPort = mappedPort
        self.localPort = localPort
    }
}

public enum RemoteNatKind: String, Codable, Equatable, Sendable {
    case cone
    case linearSymmetric
    case randomSymmetric
    case unknown
}

public struct RemoteNatProfile: Equatable, Codable, Sendable {
    public var kind: RemoteNatKind
    public var mappedAddress: String
    public var mappedPorts: [UInt16]
    public var localPort: UInt16
    public var step: Int?

    public init(
        kind: RemoteNatKind,
        mappedAddress: String,
        mappedPorts: [UInt16],
        localPort: UInt16,
        step: Int? = nil
    ) {
        self.kind = kind
        self.mappedAddress = mappedAddress
        self.mappedPorts = mappedPorts
        self.localPort = localPort
        self.step = step
    }
}

public enum RemoteNatClassifier {
    public static let maximumLinearStep = 16

    public static func profile(from samples: [RemoteNatMappedSample]) -> RemoteNatProfile {
        let usable = samples.filter {
            !$0.mappedAddress.isEmpty
                && $0.mappedPort > 0
                && $0.localPort > 0
                && $0.mappedAddress.utf8.count <= 64
        }
        let mappedPorts = usable.map(\.mappedPort)
        let mappedAddress = usable.first?.mappedAddress ?? ""
        let localPort = usable.first?.localPort ?? 0
        guard usable.count >= 2, Set(usable.map(\.mappedAddress)).count == 1 else {
            return .init(
                kind: .unknown,
                mappedAddress: mappedAddress,
                mappedPorts: mappedPorts,
                localPort: localPort
            )
        }
        if Set(mappedPorts).count == 1 {
            return .init(
                kind: .cone,
                mappedAddress: mappedAddress,
                mappedPorts: mappedPorts,
                localPort: localPort
            )
        }
        let deltas = zip(mappedPorts, mappedPorts.dropFirst()).map { Int($1) - Int($0) }
        if let step = deltas.first,
            (1...maximumLinearStep).contains(abs(step)),
            deltas.allSatisfy({ $0 == step })
        {
            return .init(
                kind: .linearSymmetric,
                mappedAddress: mappedAddress,
                mappedPorts: mappedPorts,
                localPort: localPort,
                step: step
            )
        }
        return .init(
            kind: .randomSymmetric,
            mappedAddress: mappedAddress,
            mappedPorts: mappedPorts,
            localPort: localPort
        )
    }
}

public struct RemoteNatPunchTarget: Equatable, Sendable {
    public var host: String
    public var port: UInt16
    public var reason: String

    public init(host: String, port: UInt16, reason: String) {
        self.host = host
        self.port = port
        self.reason = reason
    }
}

public enum RemoteNatPunchPlanner {
    public static let maximumTargets = 32
    public static let linearPredictions = 8

    public static func extraSocketCount(for kind: RemoteNatKind) -> Int {
        switch kind {
        case .randomSymmetric, .unknown: 8
        case .linearSymmetric: 4
        case .cone: 0
        }
    }

    public static func iceStyleStunPorts(_ profile: RemoteNatProfile) -> [UInt16] {
        Array(Set(profile.mappedPorts)).sorted()
    }

    public static func targets(
        local: RemoteNatProfile,
        remote: RemoteNatProfile,
        extraRemotePorts: [UInt16] = []
    ) -> [RemoteNatPunchTarget] {
        guard !remote.mappedAddress.isEmpty else { return [] }
        var seen = Set<UInt16>()
        var result: [RemoteNatPunchTarget] = []
        func add(_ port: UInt16, reason: String) {
            guard port > 0, seen.insert(port).inserted, result.count < maximumTargets else {
                return
            }
            result.append(
                .init(host: remote.mappedAddress, port: port, reason: reason)
            )
        }
        for port in remote.mappedPorts { add(port, reason: "srflx") }
        for port in extraRemotePorts.prefix(16) { add(port, reason: "extra") }
        if remote.kind == .linearSymmetric, let step = remote.step, step != 0,
            let last = remote.mappedPorts.last
        {
            for index in 1...linearPredictions {
                let predicted = Int(last) + index * step
                if (1...65_535).contains(predicted) {
                    add(UInt16(predicted), reason: "linear-predict")
                }
            }
        }
        if remote.kind == .randomSymmetric || remote.kind == .unknown {
            for port in remote.mappedPorts {
                for offset in [-2, -1, 1, 2] {
                    let predicted = Int(port) + offset
                    if (1...65_535).contains(predicted) {
                        add(UInt16(predicted), reason: "random-near")
                    }
                }
            }
        }
        _ = local
        return result
    }
}

public struct RemoteNatPunchPacket: Equatable, Sendable {
    public enum Kind: Equatable, Sendable {
        case request
        case response
    }

    public var kind: Kind
    public var token: Data

    public static let tokenLength = 16
    private static let requestMagic = Data("NXP1".utf8)
    private static let responseMagic = Data("NXR1".utf8)

    public static func encodeRequest(token: Data) -> Data {
        encode(magic: requestMagic, token: token)
    }

    public static func encodeResponse(token: Data) -> Data {
        encode(magic: responseMagic, token: token)
    }

    public static func decode(_ data: Data) -> RemoteNatPunchPacket? {
        guard data.count == 4 + tokenLength else { return nil }
        let magic = data.prefix(4)
        let token = data.suffix(tokenLength)
        if magic == requestMagic {
            return .init(kind: .request, token: Data(token))
        }
        if magic == responseMagic {
            return .init(kind: .response, token: Data(token))
        }
        return nil
    }

    private static func encode(magic: Data, token: Data) -> Data {
        let clipped = token.count == tokenLength ? token : Data(count: tokenLength)
        var data = Data()
        data.append(magic)
        data.append(clipped)
        return data
    }
}

public struct RemoteNatPunchPayload: Equatable, Codable, Sendable {
    public var generation: String
    public var profile: RemoteNatProfile
    public var extraMappedPorts: [UInt16]
    public var token: String
    public var observedHost: String?
    public var observedPort: UInt16?

    public init(
        generation: String,
        profile: RemoteNatProfile,
        extraMappedPorts: [UInt16],
        token: String,
        observedHost: String? = nil,
        observedPort: UInt16? = nil
    ) {
        self.generation = generation
        self.profile = profile
        self.extraMappedPorts = extraMappedPorts
        self.token = token
        self.observedHost = observedHost
        self.observedPort = observedPort
    }
}

public enum RemoteObservedIceCandidate {
    public static func udp(host: String, port: UInt16) -> RemoteICECandidate {
        .init(
            candidate:
                "candidate:obs 1 UDP 1677729535 \(host) \(port) typ srflx raddr 0.0.0.0 rport 0",
            sdpMid: "0",
            sdpMLineIndex: 0
        )
    }

    public static func udpPort(from candidate: String) -> UInt16? {
        let parts = candidate.split(whereSeparator: \.isWhitespace)
        guard parts.count >= 6,
            parts[2].uppercased() == "UDP",
            let port = UInt16(parts[5]),
            port > 0
        else {
            return nil
        }
        return port
    }
}

public enum RemoteNatPunchEvent: Equatable, Sendable {
    case sendResponse(host: String, port: UInt16, data: Data)
    case established(host: String, port: UInt16)
    case ignore
}

public struct RemoteNatPunchDatagram: Equatable, Sendable {
    public var host: String
    public var port: UInt16
    public var data: Data

    public init(host: String, port: UInt16, data: Data) {
        self.host = host
        self.port = port
        self.data = data
    }
}

public struct RemoteNatPunchExchange: Equatable, Sendable {
    public var generation: String
    public var profile: RemoteNatProfile
    public var extraMappedPorts: [UInt16]
    public var token: Data
    public private(set) var established: RemoteNatPunchDatagram?
    public private(set) var observedHost: String?
    public private(set) var observedPort: UInt16?

    public init(
        generation: String,
        profile: RemoteNatProfile,
        extraMappedPorts: [UInt16],
        token: Data
    ) {
        self.generation = generation
        self.profile = profile
        self.extraMappedPorts = extraMappedPorts
        self.token = token
    }

    public func payload() -> RemoteNatPunchPayload {
        .init(
            generation: generation,
            profile: profile,
            extraMappedPorts: extraMappedPorts,
            token: Self.hex(token),
            observedHost: observedHost,
            observedPort: observedPort
        )
    }

    public func datagramsToSend(remote: RemoteNatPunchPayload) -> [RemoteNatPunchDatagram] {
        guard remote.generation == generation else { return [] }
        let request = RemoteNatPunchPacket.encodeRequest(token: token)
        var extras = remote.extraMappedPorts
        if let observed = remote.observedPort { extras.append(observed) }
        return RemoteNatPunchPlanner.targets(
            local: profile,
            remote: remote.profile,
            extraRemotePorts: extras
        ).map {
            .init(host: $0.host, port: $0.port, data: request)
        }
    }

    public mutating func handleIncoming(
        _ data: Data,
        host: String,
        port: UInt16
    ) -> RemoteNatPunchEvent {
        guard let packet = RemoteNatPunchPacket.decode(data) else { return .ignore }
        switch packet.kind {
        case .request:
            observedHost = host
            observedPort = port
            return .sendResponse(
                host: host,
                port: port,
                data: RemoteNatPunchPacket.encodeResponse(token: packet.token)
            )
        case .response:
            guard packet.token == token else { return .ignore }
            let path = RemoteNatPunchDatagram(host: host, port: port, data: data)
            established = path
            return .established(host: host, port: port)
        }
    }

    public static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }
}
