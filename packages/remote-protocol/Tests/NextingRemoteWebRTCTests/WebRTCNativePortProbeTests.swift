import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private func mapped(_ port: Int, address: String = "198.51.100.7", base: Int = 5000,
                    type: String = "srflx", transport: String = "udp", ufrag: String = "round") -> RemoteICECandidate {
    .init(candidate: "candidate:original 1 \(transport) 1686052607 \(address) \(port) typ \(type) raddr 192.168.1.9 rport \(base) ufrag \(ufrag)",
          sdpMid: "0", sdpMLineIndex: 0)
}

private func drain(_ probe: inout WebRTCNativePortProbe) -> [RemoteICECandidate] {
    var result: [RemoteICECandidate] = []
    while let candidate = probe.next() { result.append(candidate) }
    return result
}

@Test func differingMappingsSupplyNativeEndpointHypotheses() {
    var probe = WebRTCNativePortProbe()
    probe.observe(mapped(40000))
    #expect(probe.next() == nil)
    probe.observe(mapped(40002))
    let candidates = drain(&probe)
    let ports = candidates.map { Int($0.candidate.split(separator: " ")[5])! }
    #expect(ports.contains(40004))
    #expect(!ports.contains(40000) && !ports.contains(40002))
    #expect(Set(ports).count == ports.count)
    #expect(candidates.allSatisfy { $0.sdpMid == "0" && $0.sdpMLineIndex == 0 })
    #expect(candidates.allSatisfy { Int($0.candidate.split(separator: " ")[3])! < 1686052607 })
}

@Test func repeatedMappingDoesNotCreatePortGuesses() {
    var probe = WebRTCNativePortProbe()
    for _ in 0..<100 { probe.observe(mapped(40000)) }
    #expect(probe.next() == nil)
}

@Test func differentSocketsAndIceRoundsAreNotMixed() {
    var probe = WebRTCNativePortProbe()
    probe.observe(mapped(40000))
    probe.observe(mapped(40002, base: 5001))
    probe.observe(mapped(40004, ufrag: "another-round"))
    #expect(probe.next() == nil)
}

@Test func mappingResponseOrderDoesNotDeterminePredictionDirection() {
    var forward = WebRTCNativePortProbe(), reverse = WebRTCNativePortProbe()
    [40000, 40002].forEach { forward.observe(mapped($0)) }
    [40002, 40000].forEach { reverse.observe(mapped($0)) }
    let ports: ([RemoteICECandidate]) -> Set<String> = { Set($0.map { String($0.candidate.split(separator: " ")[5]) }) }
    let forwardPorts = ports(drain(&forward))
    #expect(!forwardPorts.isEmpty)
    #expect(forwardPorts == ports(drain(&reverse)))
}

@Test func actualCandidatesSupersedeQueuedGuessesAfterTheMappingCap() {
    var probe = WebRTCNativePortProbe()
    (40000...40007).forEach { probe.observe(mapped($0)) }
    probe.observe(mapped(40008))
    let ports = drain(&probe).map { Int($0.candidate.split(separator: " ")[5])! }
    #expect(!ports.contains(40008))
}

@Test func portHypothesesAreBoundedAndNotReplayed() {
    var probe = WebRTCNativePortProbe()
    var candidates: [RemoteICECandidate] = []
    for port in stride(from: 40000, to: 42000, by: 2) {
        probe.observe(mapped(port)); candidates += drain(&probe)
    }
    #expect(!candidates.isEmpty)
    #expect(candidates.count <= 32)
    #expect(Set(candidates.map(\.candidate)).count == candidates.count)
    probe.observe(mapped(40000)); probe.observe(mapped(40002))
    #expect(probe.next() == nil)
}

@Test func onlyUsableUdpMappedEndpointsAreExpanded() {
    for address in ["127.0.0.1", "0.0.0.0", "169.254.1.2", "224.0.0.1", "255.255.255.255", "::1", "stun.example.test"] {
        var probe = WebRTCNativePortProbe()
        probe.observe(mapped(40000, address: address)); probe.observe(mapped(40002, address: address))
        #expect(probe.next() == nil)
    }
    for type in ["host", "relay", "prflx"] {
        var probe = WebRTCNativePortProbe()
        probe.observe(mapped(40000, type: type)); probe.observe(mapped(40002, type: type))
        #expect(probe.next() == nil)
    }
    var tcp = WebRTCNativePortProbe()
    tcp.observe(mapped(40000, transport: "tcp")); tcp.observe(mapped(40002, transport: "tcp"))
    #expect(tcp.next() == nil)
}

@Test func predictedPortsNeverWrapOrTargetPrivilegedPorts() {
    for ports in [[1024, 1026], [65533, 65535]] {
        var probe = WebRTCNativePortProbe()
        ports.forEach { probe.observe(mapped($0)) }
        let candidates = drain(&probe)
        #expect(!candidates.isEmpty)
        #expect(candidates.allSatisfy { (1024...65535).contains(Int($0.candidate.split(separator: " ")[5])!) })
    }
}
