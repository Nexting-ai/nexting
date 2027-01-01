import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

#if os(macOS)
private final class MappingProbe: @unchecked Sendable {
    let lock = NSLock()
    var candidates: [RemoteICECandidate] = []
    var requests: [Data] = []
    func publish(_ candidate: RemoteICECandidate) { lock.withLock { candidates.append(candidate) } }
    func reply(_ request: Data) -> Data? {
        lock.withLock {
            requests.append(request)
            if request == RemoteNatPmp.publicAddressRequest { return Data([0,128,0,0,0,0,0,1,8,8,8,8]) }
            guard request.count == 12 else { return nil }
            return Data([0,129,0,0,0,0,0,1,request[4],request[5],23,112,0,0,0,120])
        }
    }
    func snapshot() -> ([RemoteICECandidate], [Data]) { lock.withLock { (candidates, requests) } }
}

@Test func mappedCandidateUsesNativeSocketAndRejectsAnotherPortsReply() {
    let native = RemoteICECandidate(candidate: "candidate:h 1 udp 2122260223 192.168.1.5 5000 typ host ufrag current", sdpMid: "0", sdpMLineIndex: 0)
    let map = RemoteNatPmpMapping(internalPort: 5000, externalPort: 6000, lifetimeSeconds: 120)
    let mapped = RemoteNatPmpClient.mappedCandidate(native, address: "8.8.8.8", mapping: map)
    #expect(mapped?.candidate.contains("8.8.8.8 6000 typ srflx raddr 192.168.1.5 rport 5000 ufrag current") == true)
    #expect(RemoteNatPmpClient.mappedCandidate(native, address: "8.8.8.8", mapping: .init(internalPort: 5001, externalPort: 6000, lifetimeSeconds: 120)) == nil)
    #expect(RemoteNatPmpClient.mappedCandidate(native, address: "100.64.0.1", mapping: map) == nil)
    #expect(RemoteNatPmpClient.mappedCandidate(native, address: "192.168.1.1", mapping: map) == nil)
    #expect(RemoteNatPmp.parsePublicAddressResponse(Data([0,128,0,0,0,0,0,1,192,168,1,1])) == nil)
    #expect(RemoteNatPmp.parsePublicAddressResponse(Data([0,128,0,2,0,0,0,1,8,8,8,8])) == nil)
}

@Test func nativePortMappingPublishesThenDeletesOnlyItsLeaseAndRejectsLateRegistration() async throws {
    let probe = MappingProbe()
    let mapper = RemoteNatPmpClient(exchange: { data, _ in probe.reply(data) }, gateway: { _ in "192.168.1.1" })
    let source = RemoteICECandidate(candidate: "candidate:h 1 udp 2122260223 192.168.1.5 5000 typ host", sdpMid: "0", sdpMLineIndex: 0)
    await mapper.mapHostCandidate(source) { probe.publish($0) }
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while probe.snapshot().0.isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    #expect(probe.snapshot().0.count == 1)
    await mapper.stop()
    let before = probe.snapshot()
    let deletion = RemoteNatPmp.mapRequest(internalPort: 5000, lifetimeSeconds: 0, externalPort: 6000)
    #expect(before.1.last == deletion)
    await mapper.mapHostCandidate(source) { probe.publish($0) }
    await Task.yield()
    #expect(probe.snapshot().1 == before.1)
}

@Test func mappingReusePublishesCurrentIceCredentialsAndRemovalCannotDeleteNewRound() async throws {
    let probe = MappingProbe()
    let mapper = RemoteNatPmpClient(exchange: { data, _ in probe.reply(data) }, gateway: { _ in "192.168.1.1" })
    let first = RemoteICECandidate(candidate: "candidate:h 1 udp 2122260223 192.168.1.5 5000 typ host ufrag first", sdpMid: "0", sdpMLineIndex: 0)
    let next = RemoteICECandidate(candidate: first.candidate.replacingOccurrences(of: "first", with: "next"), sdpMid: "0", sdpMLineIndex: 0)
    await mapper.mapHostCandidate(first) { probe.publish($0) }
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while probe.snapshot().0.isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    await mapper.mapHostCandidate(next) { probe.publish($0) }
    #expect(probe.snapshot().0.last?.candidate.hasSuffix("ufrag next") == true)
    let before = probe.snapshot().1
    await mapper.removeHostCandidate(first)
    #expect(probe.snapshot().1 == before)
    await mapper.removeHostCandidate(next)
    #expect(probe.snapshot().1.last == RemoteNatPmp.mapRequest(internalPort: 5000, lifetimeSeconds: 0, externalPort: 6000))
    let after = probe.snapshot().1
    await mapper.stop()
    #expect(probe.snapshot().1 == after)
}

private actor RenewalClock {
    private var sleeps = 0
    func sleep(_ duration: Duration) async throws {
        sleeps += 1
        try await Task.sleep(for: sleeps == 1 ? .milliseconds(5) : duration)
    }
}

@Test func nativePortLeaseRenewsWithoutRepeatedCandidates() async throws {
    let probe = MappingProbe()
    let clock = RenewalClock()
    let mapper = RemoteNatPmpClient(exchange: { data, _ in probe.reply(data) }, gateway: { _ in "192.168.1.1" }, sleep: { try await clock.sleep($0) })
    let source = RemoteICECandidate(candidate: "candidate:h 1 udp 2122260223 192.168.1.5 5000 typ host", sdpMid: "0", sdpMLineIndex: 0)
    await mapper.mapHostCandidate(source) { probe.publish($0) }
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while probe.snapshot().1.count < 4, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    #expect(probe.snapshot().1.count == 4)
    #expect(probe.snapshot().0.count == 1)
    #expect(probe.snapshot().1.last == RemoteNatPmp.mapRequest(internalPort: 5000, lifetimeSeconds: 120, externalPort: 6000))
    await mapper.stop()
}
#endif
