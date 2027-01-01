import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

@Test func lowBandwidthEstimateCannotLowerSelectedCadenceOrShrinkPixels() {
    var policy = WebRTCAdaptiveVideoPolicy()
    var now = ContinuousClock.now
    for second in 0..<40 {
        _ = policy.consume(
            availableBitrate: 32_000, loss: 0.2, cpuLimited: true,
            activeFrames: 5, profile: .balanced, receiverPressure: .limited,
            receiverThermalLimited: true, thermalLimited: true,
            qualityKnown: true, canProbe: false, bandwidthStarved: true,
            now: now + .seconds(second)
        )
    }
    #expect(policy.tier == .normal)
    #expect(policy.tier.framesPerSecond(profile: .balanced) == 30)
    #expect(policy.tier.framesPerSecond(profile: .sharp) == 60)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func conservativeRecoveryDoesNotInstallAFiveFrameOrThumbnailMode() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let now = ContinuousClock.now
    #expect(policy.beginConservativeRecovery(resolutionScale: 8, now: now) == .normal)
    #expect(policy.tier.framesPerSecond(profile: .balanced) == 30)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func startupHandoffDoesNotKeepA1280UnknownPathCeiling() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let now = ContinuousClock.now
    #expect(policy.beginStartupRecovery(sourceLongestEdge: 2560, now: now) == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    let startup = WebRTCVideoStartupPolicy(enabled: true)
    #expect(startup.limitFramesPerSecond(30) == 30)
    #expect(startup.limitFramesPerSecond(60) == 60)
    #expect(startup.maximumSourceDimension(resolutionScale: 1) == nil)
    #expect(startup.maximumSourceDimension(resolutionScale: 4, severelyConstrained: true) == nil)
}

@Test func decodeStallRequestsKeyframesThenRestartsTheSameTransport() {
    var policy = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    #expect(policy.consume(decodedFrames: 0, receivedBytes: 1_000, interval: 1, now: start) == .none)
    #expect(policy.consume(decodedFrames: 0, receivedBytes: 1_000, interval: 1, now: start + .seconds(1)) == .none)
    var actions: [WebRTCVideoDecodeRecoveryPolicy.Action] = []
    for second in 2..<20 {
        actions.append(policy.consume(
            decodedFrames: 0, receivedBytes: 1_000, interval: 1,
            now: start + .seconds(second)
        ))
    }
    #expect(actions.filter { $0 == .requestKeyframe } == [.requestKeyframe, .requestKeyframe, .requestKeyframe])
    #expect(actions.contains(.restartTransport))
    #expect(actions.filter { $0 == .restartTransport }.count == 1)
}
