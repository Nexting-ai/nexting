import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func stunBindingRequestCarriesMagicCookieAndTransaction() {
    let tid = Data((0..<12).map { $0 })
    let request = RemoteStunBinding.request(transactionId: tid)
    #expect(request.count == 20)
    #expect(request[0] == 0x00)
    #expect(request[1] == 0x01)
    #expect(Array(request[4..<8]) == [0x21, 0x12, 0xa4, 0x42])
    #expect(request.suffix(12) == tid)
}

@Test
func stunBindingParsesXorMappedIPv4() {
    let tid = Data(repeating: 0x11, count: 12)
    var response = Data([0x01, 0x01, 0x00, 0x0c, 0x21, 0x12, 0xa4, 0x42])
    response.append(tid)
    // XOR-MAPPED-ADDRESS, IPv4 203.0.113.10:27171
    let port: UInt16 = 27171
    let xPort = port ^ 0x2112
    let ip: [UInt8] = [203, 0, 113, 10]
    let cookie: [UInt8] = [0x21, 0x12, 0xa4, 0x42]
    response.append(contentsOf: [0x00, 0x20, 0x00, 0x08, 0x00, 0x01])
    response.append(contentsOf: withUnsafeBytes(of: xPort.bigEndian, Array.init))
    response.append(contentsOf: zip(ip, cookie).map { $0 ^ $1 })

    let mapped = RemoteStunBinding.mappedAddress(from: response, transactionId: tid)
    #expect(mapped?.address == "203.0.113.10")
    #expect(mapped?.port == 27171)
}

@Test
func stunUdpEndpointsIgnoreTurnsAndMalformedUrls() {
    #expect(RemoteStunBinding.udpEndpoint(from: "stun:stun.cloudflare.com:3478")?.port == 3478)
    #expect(RemoteStunBinding.udpEndpoint(from: "stuns:stun.example.com:443") == nil)
    #expect(RemoteStunBinding.udpEndpoint(from: "turn:turn.example.test:3478") == nil)
}

@Test
func stunBindingRejectsMismatchedTransaction() {
    let requestTid = Data(repeating: 0x11, count: 12)
    let otherTid = Data(repeating: 0x22, count: 12)
    var response = Data([0x01, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42])
    response.append(otherTid)
    #expect(RemoteStunBinding.mappedAddress(from: response, transactionId: requestTid) == nil)
}
