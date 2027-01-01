import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

private struct WarmDetailProbe {
    var policy = WebRTCAdaptiveVideoPolicy()
    var now = ContinuousClock.now
    @discardableResult mutating func sample(
        bitrate: Int? = 128_000, loss: Double? = 0, frames: Int? = 1,
        starved: Bool = false, cpu: Bool = false, receiver: RemoteVideoResourcePressure = .normal,
        localThermal: Bool = false, remoteThermal: Bool? = false
    ) -> WebRTCAdaptiveVideoPolicy.Tier? {
        now += .seconds(1)
        return policy.consume(availableBitrate: bitrate, loss: loss, cpuLimited: cpu,
            activeFrames: frames, profile: .balanced, receiverPressure: receiver,
            receiverThermalLimited: remoteThermal, thermalLimited: localThermal,
            qualityKnown: true, canProbe: false, bandwidthStarved: starved, now: now)
    }
    mutating func settleAtFullPixelsReducedFPS() {
        for _ in 0..<10 { sample(cpu: true) }
        #expect(policy.tier == .normal)
        #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    }
}

@Test(arguments: [128_000, 300_000, 499_999])
func warmDetailLowEstimateRetainsPixelsWhenEncodingMakesProgress(bitrate: Int) {
    var p = WarmDetailProbe()
    for _ in 0..<120 { p.sample(bitrate: bitrate) }
    #expect(p.policy.tier == .normal)
    #expect(p.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    #expect(p.policy.tier.framesPerSecond(profile: .balanced) == 30)
}

@Test func warmDetailNeedsThreeFreshLossReportsAndDoesNotCountCachedPolls() {
    var p = WarmDetailProbe()
    p.settleAtFullPixelsReducedFPS()
    #expect(p.sample(loss: 0.12) == nil)
    for _ in 0..<3 { #expect(p.sample(loss: nil) == nil) }
    #expect(p.sample(loss: 0.12) == nil)
    #expect(p.sample(loss: nil) == nil)
    #expect(p.policy.tier == .normal)
    #expect(p.sample(loss: 0.12) == nil)
}

@Test func warmDetailOneHighLossReportCannotManufacturePixelPressure() {
    var p = WarmDetailProbe()
    p.settleAtFullPixelsReducedFPS()
    p.sample(loss: 0.12)
    for _ in 0..<60 { #expect(p.sample(loss: nil) == nil) }
    #expect(p.policy.tier == .normal)
}

@Test func warmDetailFreshLowLossAndExpiredLossResetPixelVotes() {
    for expires in [false, true] {
        var p = WarmDetailProbe()
        p.settleAtFullPixelsReducedFPS()
        for _ in 0..<2 { p.sample(loss: 0.12) }
        if expires {
            for _ in 0..<6 { p.sample(loss: nil) }
        } else {
            p.sample(loss: 0)
        }
        for _ in 0..<2 { #expect(p.sample(loss: 0.12) == nil) }
        #expect(p.policy.tier == .normal)
        #expect(p.sample(loss: 0.12) == nil)
    }
}

@Test func warmDetailLossAtHighBandwidthStillChangesOnlyFPS() {
    var p = WarmDetailProbe()
    for _ in 0..<60 { p.sample(bitrate: 1_000_000, loss: 0.12) }
    #expect(p.policy.tier == .normal)
    #expect(p.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func warmDetailUnknownCountersCannotBecomeStallEvidence() {
    for unknown in [nil, -1] as [Int?] {
        var p = WarmDetailProbe()
        for _ in 0..<30 { #expect(p.sample(frames: unknown, starved: true) == nil) }
        #expect(p.policy.tier == .normal)
    }
    var pending = WarmDetailProbe()
    for _ in 0..<2 { #expect(pending.sample(frames: 0, starved: true) == nil) }
    #expect(pending.sample(frames: 0, starved: true) == nil)
}

@Test func warmDetailReplayOnlyZeroFramesCannotDemandPixelReduction() {
    var p = WarmDetailProbe()
    for _ in 0..<60 { #expect(p.sample(frames: 0) == nil) }
    #expect(p.policy.tier == .normal)
    // Even a caller's stale demand flag cannot override positive progress.
    for _ in 0..<60 { p.sample(frames: 1, starved: true) }
    #expect(p.policy.tier == .normal)
}

@Test func warmDetailCurrentResourcesKeepFPSFirstThenAllowPixels() {
    for mode in 0..<3 {
        var p = WarmDetailProbe()
        for i in 0..<10 {
            p.sample(bitrate: 8_000_000, receiver: mode == 0 ? .limited : .normal,
                localThermal: mode == 1, remoteThermal: mode == 2)
            if i == 2 { #expect(p.policy.tier == .normal) }
        }
        #expect(p.policy.tier == .normal)
    }
}

@Test func warmDetailExpiredResourcePressureCannotVoteAsFreshLoss() {
    var p = WarmDetailProbe()
    p.settleAtFullPixelsReducedFPS()
    for _ in 0..<2 { p.sample(receiver: .limited) }
    for _ in 0..<2 { #expect(p.sample(loss: 0.12, receiver: .unknown) == nil) }
    #expect(p.policy.tier == .normal)
    #expect(p.sample(loss: 0.12, receiver: .unknown) == nil)
}

@Test func warmDetailEpochAndLongGapCannotReuseOldLossVotes() {
    for gap in [false, true] {
        var p = WarmDetailProbe()
        p.settleAtFullPixelsReducedFPS()
        for _ in 0..<2 { p.sample(loss: 0.12) }
        if gap { p.now += .seconds(6) } else { p.policy.resetObservationWindow() }
        for _ in 0..<2 { #expect(p.sample(loss: 0.12) == nil) }
        #expect(p.sample(loss: 0.12) == nil)
    }
}

@Test func warmDetailInvalidLossCannotVoteAndRecoveryRemainsThreeSamples() {
    var p = WarmDetailProbe()
    p.settleAtFullPixelsReducedFPS()
    p.sample(loss: 0.12)
    for invalid in [Double.nan, .infinity, -0.1, 1.1] {
        #expect(p.sample(loss: invalid) == nil)
    }
    #expect(p.policy.tier == .normal)
    for _ in 0..<2 { #expect(p.sample(bitrate: 2_000_000, loss: 0) == nil) }
    #expect(p.sample(bitrate: 2_000_000, loss: 0) == nil)
}
