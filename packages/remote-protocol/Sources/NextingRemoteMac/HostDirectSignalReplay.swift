import NextingRemoteProtocol

/// A bounded snapshot of the current handshake, replayed after signaling loss.
/// A new offer replaces the old round; replaying an identical offer preserves it.
public struct HostDirectSignalReplay: Sendable {
    private var description: RemoteSessionDescription?
    private var candidates: [RemoteICECandidate] = []

    public init() {}

    public var currentOffer: RemoteSessionDescription? { description }

    public mutating func record(_ message: RemoteSignalMessage) {
        switch message {
        case .description(let value):
            if description != value { candidates.removeAll(keepingCapacity: true) }
            description = value
        case .candidate(let value):
            guard !candidates.contains(value), candidates.count < 256 else { return }
            candidates.append(value)
        default: break
        }
    }

    public var messages: [RemoteSignalMessage] {
        guard let description else { return [] }
        return [.description(description)] + candidates.map { .candidate($0) }
    }
}
