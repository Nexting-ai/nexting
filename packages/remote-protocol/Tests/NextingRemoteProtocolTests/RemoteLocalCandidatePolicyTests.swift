import Testing

@testable import NextingRemoteProtocol

private let srflxCandidate =
    "candidate:I3bchfhDD 1 udp 1694498815 192.0.2.48 60007 typ srflx raddr 10.0.0.8 rport 60007 generation 0"
private let prflxCandidate =
    "candidate:IB+YeWeUj 1 udp 1685987071 192.0.2.50 31496 typ prflx raddr 10.0.0.8 rport 50792 generation 0"
private let hostCandidate =
    "candidate:I7WPfktcN 1 udp 2130706431 192.168.1.10 53756 typ host generation 0"
private let relayCandidate =
    "candidate:ICfxtcgqo 1 udp 41885439 192.0.2.52 49391 typ relay raddr 192.0.2.53 rport 53021 generation 0"

@Test
func cellularRelayOnlyExcludesEveryDirectCandidate() {
    #expect(!RemoteLocalCandidatePolicy.shouldAdvertise(candidate: srflxCandidate, relayOnly: true))
    #expect(!RemoteLocalCandidatePolicy.shouldAdvertise(candidate: prflxCandidate, relayOnly: true))
    #expect(!RemoteLocalCandidatePolicy.shouldAdvertise(candidate: hostCandidate, relayOnly: true))
    #expect(RemoteLocalCandidatePolicy.shouldAdvertise(candidate: relayCandidate, relayOnly: true))
}

@Test
func unsuppressedAdvertisesEverything() {
    for candidate in [srflxCandidate, prflxCandidate, hostCandidate, relayCandidate] {
        #expect(RemoteLocalCandidatePolicy.shouldAdvertise(candidate: candidate, relayOnly: false))
    }
}

@Test
func unclassifiableCandidateCannotBypassRelayOnly() {
    #expect(!RemoteLocalCandidatePolicy.shouldAdvertise(candidate: "candidate:x 1 udp 1 1.2.3.4 9", relayOnly: true))
}

@Test
func descriptionFilteringStripsOnlySuppressedCandidateLines() {
    let sdp = [
        "v=0",
        "o=- 1 1 IN IP4 127.0.0.1",
        "a=candidate:\(srflxCandidate.dropFirst("candidate:".count))",
        "a=ice-ufrag:abcd",
        "a=candidate:\(relayCandidate.dropFirst("candidate:".count))",
        "a=candidate:\(hostCandidate.dropFirst("candidate:".count))",
        "",
    ].joined(separator: "\r\n")
    let filtered = RemoteLocalCandidatePolicy.filteringDescription(sdp, relayOnly: true)
    #expect(!filtered.contains("192.0.2.48"))
    #expect(filtered.contains("192.0.2.52"))
    #expect(!filtered.contains("192.168.1.10"))
    #expect(filtered.contains("a=ice-ufrag:abcd"))
    #expect(filtered.hasPrefix("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n"))
    #expect(filtered.hasSuffix("\r\n"))
    #expect(RemoteLocalCandidatePolicy.filteringDescription(sdp, relayOnly: false) == sdp)
}
