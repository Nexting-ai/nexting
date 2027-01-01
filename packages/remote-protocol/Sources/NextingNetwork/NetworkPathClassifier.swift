import Foundation
import NextingRemoteProtocol

/// The path a session's selected ICE pair actually uses. Only real
/// selected-pair evidence produces a value; nothing is guessed.
public enum NetworkPath: String, Codable, Sendable { case lan, direct, tailnet, turn }

public struct NetworkCandidatePair: Equatable, Sendable {
    public let localType: String
    public let remoteType: String
    public let localAddress: String?
    public let remoteAddress: String?

    public init(localType: String, remoteType: String, localAddress: String?, remoteAddress: String?) {
        self.localType = localType
        self.remoteType = remoteType
        self.localAddress = localAddress
        self.remoteAddress = remoteAddress
    }
}

public enum NetworkPathClassifier {
    public static func path(_ pair: NetworkCandidatePair) -> NetworkPath? {
        let types = [pair.localType.lowercased(), pair.remoteType.lowercased()]
        if types.contains("relay") { return .turn }
        guard types.allSatisfy({ ["host", "srflx", "prflx"].contains($0) }) else { return nil }
        if let local = pair.localAddress, isTailnet(local) { return .tailnet }
        if types.allSatisfy({ $0 == "host" }),
           RemoteIcePathPolicy.isPrivateHostPair(localAddress: pair.localAddress, remoteAddress: pair.remoteAddress) {
            return .lan
        }
        return .direct
    }

    /// 100.64.0.0/10 (the CGNAT range Tailscale uses) and Tailscale's IPv6
    /// ULA fd7a:115c:a1e0::/48.
    public static func isTailnet(_ address: String) -> Bool {
        let value = address.lowercased()
        if value.hasPrefix("fd7a:115c:a1e0:") { return true }
        let parts = value.split(separator: ".", omittingEmptySubsequences: false)
        let octets = parts.compactMap { UInt8($0) }
        guard parts.count == 4, octets.count == 4 else { return false }
        return octets[0] == 100 && (64...127).contains(octets[1])
    }
}
