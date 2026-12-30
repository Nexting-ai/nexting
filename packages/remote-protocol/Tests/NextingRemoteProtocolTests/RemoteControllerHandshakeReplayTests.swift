import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test func controllerHandshakeReplayRetainsCompletedWritesButReplacesOldRound() throws {
    var replay = RemoteControllerHandshakeReplay()
    let answer = RemoteSessionDescription(type: .answer, sdp: "v=0\r\na=first\r\n")
    let candidate = RemoteICECandidate(candidate: "candidate:1 1 udp 1 127.0.0.1 9000 typ host", sdpMid: "0", sdpMLineIndex: 0)
    try replay.record(.description(answer))
    try replay.record(.candidate(candidate))
    try replay.record(.description(answer))
    try replay.record(.candidate(candidate))
    #expect(try replay.messages.map(RemoteSignalCodec.decode) == [.description(answer), .candidate(candidate)])
    let replacement = RemoteSessionDescription(type: .answer, sdp: "v=0\r\na=second\r\n")
    try replay.record(.description(replacement))
    #expect(try replay.messages.map(RemoteSignalCodec.decode) == [.description(replacement)])
    try replay.record(.restartRequest(reason: "ice_failed"))
    #expect(replay.messages.count == 1)
    replay = RemoteControllerHandshakeReplay()
    #expect(replay.messages.isEmpty)
}

@Test func controllerHandshakeReplayBoundsRetainedCandidates() throws {
    var replay = RemoteControllerHandshakeReplay()
    try replay.record(.description(.init(type: .answer, sdp: "v=0\r\n")))
    for n in 1...63 {
        try replay.record(.candidate(.init(candidate: "candidate:\(n) 1 udp 1 127.0.0.1 9000 typ host", sdpMid: "0", sdpMLineIndex: 0)))
    }
    // Retention pressure is not a wire error: the caller may still send live.
    #expect(try !replay.record(.candidate(.init(candidate: "candidate:64 1 udp 1 127.0.0.1 9000 typ host", sdpMid: "0", sdpMLineIndex: 0))))
    #expect(replay.messages.count == 64)
}
