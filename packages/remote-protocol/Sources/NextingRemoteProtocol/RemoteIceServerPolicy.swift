import Foundation

/// Gather direct and authenticated relay routes together; native ICE selects
/// a verified pair. The signaling API never transports media itself.
public enum RemoteIceServerPolicy {
    /// A signaling reconnect often returns a later expiry for the same TURN
    /// session. Keep its usable lease instead of discarding live allocations.
    /// Endpoint/scope changes, static credentials and imminent expiry still apply.
    public static func refreshedServers(
        current: [RemoteICEServer], proposed: [RemoteICEServer], now: Date = Date()
    ) -> [RemoteICEServer] {
        connectionServers(proposed).map { server in
            guard let next = restLease(server.username),
                let old = current.first(where: { $0.urls == server.urls }),
                let previous = restLease(old.username),
                previous.scope == next.scope,
                next.expiry > previous.expiry,
                previous.expiry - now.timeIntervalSince1970 > 120
            else { return server }
            return old
        }
    }

    private static func restLease(_ username: String?) -> (expiry: TimeInterval, scope: String)? {
        guard let username else { return nil }
        let parts = username.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, !parts[1].isEmpty,
            let seconds = UInt64(parts[0]), seconds > 0 else { return nil }
        return (TimeInterval(seconds), String(parts[1]))
    }

    public static func connectionServers(_ servers: [RemoteICEServer]) -> [RemoteICEServer] {
        servers.flatMap { server -> [RemoteICEServer] in
            var result = directOnly([server])
            let urls = server.urls.filter {
                let url = $0.lowercased()
                return url.hasPrefix("turn:") || url.hasPrefix("turns:")
            }
            if !urls.isEmpty, let username = server.username, !username.isEmpty,
                let credential = server.credential, !credential.isEmpty {
                result.append(.init(urls: urls, username: username, credential: credential))
            }
            return result
        }
    }

    public static func isDirectPath(_ path: RemoteTransportPath?) -> Bool {
        path == .lan || path == .p2p
    }

    public static func directOnly(
        _ servers: [RemoteICEServer]
    ) -> [RemoteICEServer] {
        servers.compactMap { server in
            let urls = server.urls.filter(isStunURL)
            guard !urls.isEmpty else { return nil }
            return RemoteICEServer(
                urls: urls,
                username: nil,
                credential: nil
            )
        }
    }

    private static func isStunURL(_ url: String) -> Bool {
        let value = url.lowercased()
        return value.hasPrefix("stun:") || value.hasPrefix("stuns:")
    }
}

public enum RemoteIcePathPolicy {
    /// Candidate types alone cannot tell a LAN from two public IPv6 hosts on
    /// different networks. Only private, link-local or mDNS addresses are a
    /// network the two computers share.
    public static func isPrivateHostPair(localAddress: String?, remoteAddress: String?) -> Bool {
        [localAddress, remoteAddress].allSatisfy { isOnLinkAddress($0 ?? "") }
    }

    static func isOnLinkAddress(_ address: String) -> Bool {
        let value = address.lowercased()
        if value.hasSuffix(".local") { return true }
        if RemoteNatPortMapPolicy.isRfc1918(value) || value.hasPrefix("169.254.") { return true }
        guard value.contains(":") else { return false }
        return value.hasPrefix("fe8") || value.hasPrefix("fe9") || value.hasPrefix("fea") || value.hasPrefix("feb")
            || value.hasPrefix("fc") || value.hasPrefix("fd")
    }

    public static func path(
        localCandidateType: String?,
        remoteCandidateType: String?,
        localRelayProtocol: String? = nil,
        remoteRelayProtocol: String? = nil
    ) -> RemoteTransportPath? {
        let types = [localCandidateType, remoteCandidateType]
            .compactMap { $0?.lowercased() }
        if types.contains("relay") {
            // Candidate protocol describes the relay's peer-facing transport.
            // relayProtocol describes this endpoint's connection to TURN.
            let relays = [(localCandidateType, localRelayProtocol),
                          (remoteCandidateType, remoteRelayProtocol)]
            if relays.contains(where: { type, transport in
                type?.lowercased() == "relay"
                    && ["tcp", "tls"].contains(transport?.lowercased() ?? "")
            }) { return .tcpFallback }
            return .relay
        }
        if types.count == 2, types.allSatisfy({ $0 == "host" }) {
            return .lan
        }
        if types.contains(where: {
            $0 == "host" || $0 == "srflx" || $0 == "prflx"
        }) {
            return .p2p
        }
        return nil
    }
}
