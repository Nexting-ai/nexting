import Foundation
import Testing
@testable import NextingRemoteWebRTC

private func number(_ value: UInt64) -> Data {
    var rest = value; var result = Data()
    repeat { let part = UInt8(rest & 127); rest >>= 7; result.append(part | (rest > 0 ? 128 : 0)) } while rest > 0
    return result
}
private func integer(_ key: UInt64, _ value: UInt64) -> Data { number(key << 3) + number(value) }
private func bytes(_ key: UInt64, _ value: Data) -> Data { number((key << 3) | 2) + number(UInt64(value.count)) + value }
private func event(_ type: UInt64, _ body: Data = Data()) -> Data { bytes(1, integer(1, 1000000) + integer(2,type) + body) }
@Test func nativePacketSanitizerPreservesIdentityAndClockBounds() throws {
    let header = Data([0x80,0xe0,0,17,0,1,0x5f,0x90,0,0,0x30,0x39])
    let rtp = integer(1,1) + integer(3,1200) + bytes(4,header)
    let raw = event(1) + event(3,bytes(3,rtp)) + event(2)
    var output: [(String,Double,[String:Double])] = []
    try NativePacketLog.decode(raw,startLower:10,startUpper:10.01) { output.append(($0,$1,$2)) }
    #expect(output.count == 3)
    #expect(output[0].2["clockLower"] == 9)
    #expect(output[1].0 == "nativeRtpReceive")
    #expect(output[1].2["rtp"] == 90000)
    #expect(output[1].2["ssrc"] == 12345)
    #expect(output[1].2["sequence"] == 17)
    #expect(output[1].2.count == 6)
}
@Test func nativePacketSanitizerRejectsTruncationAndMissingTail() {
    #expect(throws: (any Error).self) { try NativePacketLog.decode(event(1),startLower:0,startUpper:0) { _,_,_ in } }
    #expect(throws: (any Error).self) { try NativePacketLog.decode(Data([10,255]),startLower:0,startUpper:0) { _,_,_ in } }
    #expect(throws: (any Error).self) { try NativePacketLog.decode(event(1)+event(1)+event(2),startLower:0,startUpper:0) { _,_,_ in } }
}
