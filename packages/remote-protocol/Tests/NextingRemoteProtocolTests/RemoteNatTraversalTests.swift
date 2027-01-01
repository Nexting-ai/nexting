import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func sameMappedPortAcrossStunDestinationsIsCone() {
    let profile = RemoteNatClassifier.profile(from: [
        sample(destination: "stun.l.google.com", mappedPort: 54808, localPort: 54808),
        sample(destination: "stun.cloudflare.com", mappedPort: 54808, localPort: 54808),
    ])
    #expect(profile.kind == .cone)
    #expect(profile.mappedPorts == [54808, 54808])
    #expect(profile.step == nil)
}

@Test
func sequentialMappedPortsInQueryOrderAreLinearSymmetric() {
    let profile = RemoteNatClassifier.profile(from: [
        sample(destination: "stun-a.example", mappedPort: 40001),
        sample(destination: "stun-b.example", mappedPort: 40002),
        sample(destination: "stun-c.example", mappedPort: 40003),
    ])
    #expect(profile.kind == .linearSymmetric)
    #expect(profile.step == 1)
    #expect(profile.mappedPorts == [40001, 40002, 40003])
}

@Test
func diagnosisPublicPortsAreRandomSymmetricNotLinear() {
    // Phone local UDP 59107: Google mapped 27171, Cloudflare mapped 51122.
    let profile = RemoteNatClassifier.profile(from: [
        sample(destination: "stun.l.google.com", mappedPort: 27171, localPort: 59107),
        sample(destination: "stun.cloudflare.com", mappedPort: 51122, localPort: 59107),
    ])
    #expect(profile.kind == .randomSymmetric)
    #expect(profile.step == nil)
}

@Test
func singleStunSampleStaysUnknown() {
    let profile = RemoteNatClassifier.profile(from: [
        sample(destination: "stun.l.google.com", mappedPort: 27171),
    ])
    #expect(profile.kind == .unknown)
}

@Test
func unknownNatOpensRandomExtraSockets() {
    #expect(RemoteNatPunchPlanner.extraSocketCount(for: .unknown) == 8)
    #expect(RemoteNatPunchPlanner.extraSocketCount(for: .randomSymmetric) == 8)
    #expect(RemoteNatPunchPlanner.extraSocketCount(for: .cone) == 0)
}

@Test
func unknownRemoteIsPunchedLikeRandomNotASingleStunPort() {
    let local = RemoteNatClassifier.profile(from: [
        sample(destination: "a", mappedPort: 54808, localPort: 54808),
        sample(destination: "b", mappedPort: 54808, localPort: 54808),
    ])
    let remote = RemoteNatClassifier.profile(from: [
        sample(destination: "a", mappedPort: 29779, localPort: 59500),
    ])
    #expect(remote.kind == .unknown)
    let ports = Set(
        RemoteNatPunchPlanner.targets(local: local, remote: remote).map(\.port)
    )
    #expect(ports.contains(29779))
    #expect(ports.contains(29778) || ports.contains(29780))
    #expect(ports.count > 1)
}

@Test
func coneToRandomPlanKeepsStunPortsAndBoundedGuessesNotAPortScan() {
    let local = RemoteNatClassifier.profile(from: [
        sample(destination: "a", mappedPort: 54808, localPort: 54808),
        sample(destination: "b", mappedPort: 54808, localPort: 54808),
    ])
    let remote = RemoteNatClassifier.profile(from: [
        sample(destination: "a", mappedPort: 27171, localPort: 59107),
        sample(destination: "b", mappedPort: 51122, localPort: 59107),
    ])
    let targets = RemoteNatPunchPlanner.targets(
        local: local,
        remote: remote,
        extraRemotePorts: [28000, 29000]
    )
    let ports = Set(targets.map(\.port))
    #expect(ports.contains(27171))
    #expect(ports.contains(51122))
    #expect(ports.contains(28000))
    #expect(ports.contains(29000))
    #expect(targets.count <= RemoteNatPunchPlanner.maximumTargets)
    #expect(targets.allSatisfy { $0.host == "203.0.113.10" })
}

@Test
func linearRemoteAddsPredictedPortsFromObservedStep() {
    let local = RemoteNatClassifier.profile(from: [
        sample(destination: "a", mappedPort: 10000),
        sample(destination: "b", mappedPort: 10000),
    ])
    let remote = RemoteNatClassifier.profile(from: [
        sample(destination: "a", mappedPort: 5000),
        sample(destination: "b", mappedPort: 5002),
    ])
    let ports = RemoteNatPunchPlanner.targets(local: local, remote: remote).map(\.port)
    #expect(ports.contains(5000))
    #expect(ports.contains(5002))
    #expect(ports.contains(5004))
    #expect(ports.contains(5006))
}

@Test
func iceStyleSingleStunPortMissesDestinationDependentMapping() {
    let observed = RemoteNatClassifier.profile(from: [
        sample(destination: "stun.example", mappedPort: 27171, localPort: 59107),
        sample(destination: "stun-b.example", mappedPort: 51122, localPort: 59107),
    ])
    let nat = DestinationDependentNAT(localPort: 59107, peerHost: "198.51.100.1")
    nat.learn(destinationHost: "stun.example", publicPort: 27171)
    nat.learn(destinationHost: "stun-b.example", publicPort: 51122)
    let towardPeer = nat.mapping(to: "198.51.100.1")
    #expect(towardPeer != 27171)
    #expect(towardPeer != 51122)
    #expect(
        !RemoteNatPunchPlanner.iceStyleStunPorts(observed).contains(towardPeer)
    )
}

@Test
func observedMagicSourceBecomesIceCandidate() {
    let candidate = RemoteObservedIceCandidate.udp(host: "192.0.2.56", port: 40000)
    #expect(candidate.candidate.contains("192.0.2.56"))
    #expect(candidate.candidate.contains("40000"))
    #expect(candidate.candidate.contains("typ srflx"))
}

@Test
func punchPacketsRoundTripRequestAndResponse() throws {
    let token = Data((0..<16).map { $0 })
    let request = RemoteNatPunchPacket.encodeRequest(token: token)
    let parsed = try #require(RemoteNatPunchPacket.decode(request))
    #expect(parsed.kind == .request)
    #expect(parsed.token == token)
    let response = RemoteNatPunchPacket.encodeResponse(token: token)
    let parsedResponse = try #require(RemoteNatPunchPacket.decode(response))
    #expect(parsedResponse.kind == .response)
    #expect(parsedResponse.token == token)
}

@Test
func punchPacketsRejectTruncatedOrUnknownMagic() {
    #expect(RemoteNatPunchPacket.decode(Data("NXP1".utf8)) == nil)
    #expect(RemoteNatPunchPacket.decode(Data("XXXX".utf8) + Data(count: 16)) == nil)
}

@Test
func exchangeSendsRequestsToPlannedPortsAndCompletesOnMatchingResponse() {
    let local = RemoteNatClassifier.profile(from: [
        sample(destination: "a", mappedPort: 54808, localPort: 54808),
        sample(destination: "b", mappedPort: 54808, localPort: 54808),
    ])
    let remoteProfile = RemoteNatClassifier.profile(from: [
        sample(destination: "a", mappedPort: 27171, localPort: 59107),
        sample(destination: "b", mappedPort: 51122, localPort: 59107),
    ])
    var exchange = RemoteNatPunchExchange(
        generation: "gen-1",
        profile: local,
        extraMappedPorts: [],
        token: Data((0..<16).map { $0 })
    )
    let outbound = exchange.datagramsToSend(
        remote: .init(
            generation: "gen-1",
            profile: remoteProfile,
            extraMappedPorts: [28000],
            token: "11" + String(repeating: "00", count: 15)
        )
    )
    #expect(outbound.contains { $0.port == 27171 })
    #expect(outbound.contains { $0.port == 28000 })
    #expect(outbound.allSatisfy { $0.host == "203.0.113.10" })
    #expect(
        outbound.allSatisfy {
            RemoteNatPunchPacket.decode($0.data)?.kind == .request
        }
    )

    let request = RemoteNatPunchPacket.encodeRequest(token: Data((1..<17).map { $0 }))
    if case .sendResponse(let host, let port, let data) =
        exchange.handleIncoming(request, host: "198.51.100.8", port: 59107)
    {
        #expect(host == "198.51.100.8")
        #expect(port == 59107)
        #expect(RemoteNatPunchPacket.decode(data)?.kind == .response)
    } else {
        Issue.record("expected a punch response")
    }

    let response = RemoteNatPunchPacket.encodeResponse(token: Data((0..<16).map { $0 }))
    #expect(
        exchange.handleIncoming(response, host: "203.0.113.10", port: 27171)
            == .established(host: "203.0.113.10", port: 27171)
    )
    #expect(exchange.observedHost == "198.51.100.8")
    #expect(exchange.observedPort == 59107)
}

private func sample(
    destination: String,
    mappedPort: UInt16,
    localPort: UInt16 = 40000,
    mappedAddress: String = "203.0.113.10"
) -> RemoteNatMappedSample {
    .init(
        destinationHost: destination,
        mappedAddress: mappedAddress,
        mappedPort: mappedPort,
        localPort: localPort
    )
}

/// One local socket, a new public port for every destination. This is the
/// mapping the 5G diagnosis observed; it is not a claim about a live carrier.
private final class DestinationDependentNAT: @unchecked Sendable {
    private let localPort: UInt16
    private let peerHost: String
    private var table: [String: UInt16] = [:]
    private var nextPort: UInt16 = 60000

    init(localPort: UInt16, peerHost: String) {
        self.localPort = localPort
        self.peerHost = peerHost
    }

    func learn(destinationHost: String, publicPort: UInt16) {
        table[destinationHost] = publicPort
    }

    func mapping(to destinationHost: String) -> UInt16 {
        if let existing = table[destinationHost] { return existing }
        nextPort += 1
        table[destinationHost] = nextPort
        return nextPort
    }
}
