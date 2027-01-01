import Foundation

/// Which locally gathered ICE candidates this endpoint advertises to the peer.
public enum RemoteLocalCandidatePolicy {
    /// Matches native relay-only ICE on cellular, including late callbacks
    /// gathered before an interface change.
    public static func shouldAdvertise(
        candidate: String,
        relayOnly: Bool
    ) -> Bool {
        guard relayOnly else { return true }
        return RemoteIceCandidateAttributes.type(of: candidate) == "relay"
    }

    /// Strip suppressed candidates embedded in a local description. Trickle
    /// candidates are filtered at emission, but the pre-warmed candidate pool
    /// can already have placed srflx candidates into the offer/answer SDP.
    public static func filteringDescription(
        _ sdp: String,
        relayOnly: Bool
    ) -> String {
        guard relayOnly else { return sdp }
        return sdp.components(separatedBy: "\r\n")
            .filter { line in
                guard line.hasPrefix("a=candidate:") else { return true }
                return shouldAdvertise(candidate: line, relayOnly: true)
            }
            .joined(separator: "\r\n")
    }
}
