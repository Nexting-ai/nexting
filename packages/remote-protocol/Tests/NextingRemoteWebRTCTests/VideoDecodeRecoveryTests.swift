import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

@Test func missingVideoRequestsBoundedRefreshOnlyAfterObservedIncomingContent() {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    for second in 0..<20 {
        let decision1 = policy.consume(decodedFrames: 0, receivedBytes: 0, interval: 1, now: start + .seconds(second))
        #expect(decision1 == .none)
    }
    let decision2 = policy.consume(decodedFrames: 30, receivedBytes: 2000, interval: 1, now: start + .seconds(20))
    #expect(decision2 == .none)
    var requests: [Int] = []
    var restarts: [Int] = []
    for second in 21..<40 {
        switch policy.consume(decodedFrames: 0, receivedBytes: 1000, interval: 1, now: start + .seconds(second)) {
        case .requestKeyframe: requests.append(second)
        case .restartTransport: restarts.append(second)
        case .none: break
        }
    }
    #expect(requests == [23, 26, 29])
    #expect(restarts == [30])
    #expect(policy.isStalled)
    let decision3 = policy.consume(decodedFrames: 1, receivedBytes: 1000, interval: 1, now: start + .seconds(40))
    #expect(decision3 == .none)
    #expect(!policy.isStalled)
    let decision4 = policy.consume(decodedFrames: nil, receivedBytes: nil, interval: 10, now: start + .seconds(50))
    #expect(decision4 == .none)
}

@Test func recoveryDoesNotCarryOldPacketDemandAcrossUnknownOrIdleWindows() {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    let decision5 = policy.consume(decodedFrames: 0, receivedBytes: 1000, interval: 1, now: start)
    #expect(decision5 == .none)
    let decision6 = policy.consume(decodedFrames: nil, receivedBytes: nil, interval: nil, now: start + .seconds(1))
    #expect(decision6 == .none)
    let decision7 = policy.consume(decodedFrames: 0, receivedBytes: 0, interval: 1, now: start + .seconds(2))
    #expect(decision7 == .none)
    #expect(!policy.isStalled)
}

@Test func relaySilenceAfterOnePacketDoesNotTriggerRefreshOrRestart() {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    for second in 0..<20 {
        let action = policy.consume(decodedFrames: 0, receivedBytes: second == 0 ? 1_000 : 0,
            interval: 1, path: .relay, receivedFrames: 1, now: start + .seconds(second))
        #expect(action == .none)
        #expect(!policy.isStalled)
    }
}

@Test func relayVideoDecodeFailureDoesNotProveTransportFailure() {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    var requests = 0
    for second in 0..<20 {
        let action = policy.consume(decodedFrames: 0, receivedBytes: 1_000,
            interval: 1, path: .relay, receivedFrames: 1, now: start + .seconds(second))
        if action == .requestKeyframe { requests += 1 }
        #expect(action != .restartTransport)
    }
    #expect(requests == 3)
}

@Test(arguments: [RemoteTransportPath.relay, .tcpFallback])
func relayRecoveryNeedsFreshReceiveWindowsAndResetsOnDecode(path: RemoteTransportPath) {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    var requests: [Int] = []
    for second in 0..<16 {
        let bytes = second == 1 ? 0 : 1_000
        let action = policy.consume(decodedFrames: 0, receivedBytes: bytes,
            interval: 1, path: path, receivedFrames: 1, now: start + .seconds(second))
        if action == .requestKeyframe { requests.append(second) }
        #expect(action != .restartTransport)
    }
    #expect(requests == [4, 7, 10])
    #expect(policy.consume(decodedFrames: 1, receivedBytes: 1_000,
        interval: 1, path: path, receivedFrames: 1, now: start + .seconds(16)) == .none)
    #expect(!policy.isStalled)
    for second in 17...19 {
        let action = policy.consume(decodedFrames: 0, receivedBytes: 1_000,
            interval: 1, path: path, receivedFrames: 1, now: start + .seconds(second))
        #expect(action == (second == 19 ? .requestKeyframe : .none))
    }
}

@Test func relayRecoveryDoesNotLeakEvidenceAcrossAPathChangeOrUnknownSample() {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    for second in 0..<2 {
        #expect(policy.consume(decodedFrames: 0, receivedBytes: 1_000,
            interval: 1, path: .relay, receivedFrames: 1, now: start + .seconds(second)) == .none)
    }
    // Missing path statistics retain the confirmed relay policy, not direct's restart.
    #expect(policy.consume(decodedFrames: 0, receivedBytes: 0,
        interval: 1, now: start + .seconds(2)) == .none)
    #expect(policy.consume(decodedFrames: nil, receivedBytes: nil,
        interval: nil, now: start + .seconds(3)) == .none)
    #expect(policy.consume(decodedFrames: 0, receivedBytes: 1_000,
        interval: 1, path: .lan, now: start + .seconds(4)) == .none)
    #expect(!policy.isStalled)
}

@Test func relayPacketBytesWithoutCompleteFrameEvidenceDoNotRequestExtraKeyframes() {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    for second in 0..<20 {
        #expect(policy.consume(decodedFrames: 0, receivedBytes: 20_000,
            interval: 1, path: .relay, now: start + .seconds(second)) == .none)
        #expect(policy.isStalled == (second >= 2))
    }
}

@Test(arguments: [0, -1])
func relayIncompleteFramesStayWithNativePacketRecovery(receivedFrames: Int) {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    for second in 0..<20 {
        #expect(policy.consume(decodedFrames: 0, receivedBytes: 20_000,
            interval: 1, path: .relay, receivedFrames: receivedFrames,
            now: start + .seconds(second)) == .none)
    }
}

@Test func relayPacketAssemblyStallStillPreservesPresentationRecovery() {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    for second in 0..<3 {
        #expect(policy.consume(decodedFrames: 0, receivedBytes: 20_000,
            interval: 1, path: .relay, receivedFrames: 0, now: start + .seconds(second)) == .none)
    }
    // Packet recovery belongs to native WebRTC, but the existing UI/input
    // safety must still observe that incoming content has not been decoded.
    #expect(policy.isStalled)
}
