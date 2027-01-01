import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

@Test func relayHealthIgnoresIdleOrBandwidthOnlySamples() {
    var policy = WebRTCRelayHealthPolicy()
    let start = ContinuousClock.now

    let idle = policy.consume(
        path: .relay, availableBitrateBps: 300_000, packetLossFraction: 0.12,
        roundTripTimeMs: 1_500, sendQueueMs: 900, encodedFrames: 0,
        pendingContent: false, now: start
    )
    #expect(idle.action == .none)
    #expect(!idle.degraded)

    let bandwidthOnly = policy.consume(
        path: .relay, availableBitrateBps: 300_000, packetLossFraction: 0,
        roundTripTimeMs: 100, sendQueueMs: 0, encodedFrames: 0,
        pendingContent: true, now: start + .seconds(1)
    )
    #expect(bandwidthOnly.action == .none)
    #expect(!bandwidthOnly.degraded)
}

@Test func relayHealthRequestsRefreshOnlyAfterConsecutiveSenderStarvation() {
    var policy = WebRTCRelayHealthPolicy()
    let start = ContinuousClock.now
    let first = policy.consume(
        path: .relay, availableBitrateBps: 500_000, packetLossFraction: 0.03,
        roundTripTimeMs: 700, sendQueueMs: 220, encodedFrames: 0,
        pendingContent: true, now: start
    )
    #expect(first.action == .none)
    #expect(first.degradedSamples == 1)

    let second = policy.consume(
        path: .relay, availableBitrateBps: 450_000, packetLossFraction: 0.04,
        roundTripTimeMs: 800, sendQueueMs: 240, encodedFrames: 0,
        pendingContent: true, now: start + .seconds(1)
    )
    #expect(second.action == .requestRefresh)
    #expect(second.degradedSamples == 2)
    #expect(second.refreshCount == 1)
}

@Test(arguments: [RemoteTransportPath.relay, .tcpFallback])
func relayHealthNeverRestartsTransportFromEncoderStarvation(path: RemoteTransportPath) {
    var policy = WebRTCRelayHealthPolicy()
    let start = ContinuousClock.now
    var actions: [WebRTCRelayHealthPolicy.Action] = []
    for second in 0..<60 {
        let decision = policy.consume(
            path: path, availableBitrateBps: 400_000,
            packetLossFraction: 0.05, roundTripTimeMs: 900, sendQueueMs: 260,
            encodedFrames: 0, pendingContent: true,
            now: start + .seconds(second)
        )
        actions.append(decision.action)
    }
    #expect(actions.filter { $0 == .requestRefresh }.count == 1)
    #expect(actions.allSatisfy { $0 == .none || $0 == .requestRefresh })
}

@Test func relayHealthClearsAfterEncodedProgressAndPathChanges() {
    var policy = WebRTCRelayHealthPolicy()
    let start = ContinuousClock.now
    for second in 0..<2 {
        _ = policy.consume(
            path: .relay, availableBitrateBps: 400_000, packetLossFraction: 0.05,
            roundTripTimeMs: 700, sendQueueMs: 250, encodedFrames: 0,
            pendingContent: true, now: start + .seconds(second)
        )
    }
    let progress = policy.consume(
        path: .relay, availableBitrateBps: 400_000, packetLossFraction: 0.05,
        roundTripTimeMs: 700, sendQueueMs: 250, encodedFrames: 1,
        pendingContent: true, now: start + .seconds(2)
    )
    #expect(progress.action == .none)
    #expect(progress.degradedSamples == 0)

    let direct = policy.consume(
        path: .lan, availableBitrateBps: 400_000, packetLossFraction: 0.05,
        roundTripTimeMs: 700, sendQueueMs: 250, encodedFrames: 0,
        pendingContent: true, now: start + .seconds(3)
    )
    #expect(direct.action == .none)
    #expect(!direct.degraded)

    _ = policy.consume(
        path: .relay, availableBitrateBps: 400_000, packetLossFraction: 0.05,
        roundTripTimeMs: 700, sendQueueMs: 250, encodedFrames: 0,
        pendingContent: true, now: start + .seconds(4)
    )
    let unknown = policy.consume(
        path: .relay, availableBitrateBps: nil, packetLossFraction: nil,
        roundTripTimeMs: nil, sendQueueMs: nil, encodedFrames: nil,
        pendingContent: true, now: start + .seconds(5)
    )
    #expect(unknown.action == .none)
}
