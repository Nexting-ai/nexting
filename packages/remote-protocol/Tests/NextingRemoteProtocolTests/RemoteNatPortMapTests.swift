import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func natPmpMapRequestEncodesUdpMapOpcode() {
    let request = RemoteNatPmp.mapRequest(internalPort: 52242, lifetimeSeconds: 3_600)
    #expect(request.count == 12)
    #expect(request[0] == 0)
    #expect(request[1] == 1)
    #expect(RemoteNatPmp.parseMapResponse(request) == nil)
    let deletion = RemoteNatPmp.mapRequest(internalPort: 52242, lifetimeSeconds: 0, externalPort: 6000)
    #expect(Array(deletion[4..<12]) == [0xCC, 0x12, 0, 0, 0, 0, 0, 0])
}

@Test
func natPmpParseSuccessMapsTheWebRTCHostPort() throws {
    var response = Data([0x00, 0x81, 0x00, 0x00])
    response.append(contentsOf: [0x00, 0x00, 0x00, 0x0A]) // epoch
    response.append(contentsOf: [0xCC, 0x22]) // internal 52258? 0xCC22 = 52258
    response.append(contentsOf: [0xCC, 0x22])
    response.append(contentsOf: [0x00, 0x00, 0x0E, 0x10]) // 3600
    // Use 52242 = 0xCC12
    response = Data([0x00, 0x81, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0A])
    response.append(contentsOf: [0xCC, 0x12, 0xCC, 0x12, 0x00, 0x00, 0x0E, 0x10])
    let mapped = try #require(RemoteNatPmp.parseMapResponse(response))
    #expect(mapped.internalPort == 52242)
    #expect(mapped.externalPort == 52242)
    #expect(mapped.lifetimeSeconds == 3_600)
}

@Test
func onlyPrivateLanHostUdpPortsAreMappable() {
    #expect(
        RemoteNatPortMapPolicy.shouldMap(
            address: "10.10.41.155", protocolName: "udp", candidateType: "host"
        )
    )
    #expect(
        !RemoteNatPortMapPolicy.shouldMap(
            address: "100.64.0.7", protocolName: "udp", candidateType: "host"
        )
    )
    #expect(
        !RemoteNatPortMapPolicy.shouldMap(
            address: "192.0.2.55", protocolName: "udp", candidateType: "srflx"
        )
    )
    #expect(
        !RemoteNatPortMapPolicy.shouldMap(
            address: "10.10.41.155", protocolName: "tcp", candidateType: "host"
        )
    )
}
