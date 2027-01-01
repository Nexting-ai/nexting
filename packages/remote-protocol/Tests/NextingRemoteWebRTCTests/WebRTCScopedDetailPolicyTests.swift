import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private struct ScopedDetailProbe {
    var policy = WebRTCAdaptiveVideoPolicy()
    var now = ContinuousClock.now
    var profile: RemoteQualityProfile = .balanced
    var supportsAdaptiveInput = true

    @discardableResult mutating func sample(
        bitrate: Int = 128_000, loss: Double? = 0
    ) -> WebRTCAdaptiveVideoPolicy.Tier? {
        now += .seconds(1)
        return policy.consume(availableBitrate: bitrate, loss: loss, cpuLimited: false,
            activeFrames: 30, profile: profile, supportsAdaptiveInput: supportsAdaptiveInput,
            receiverPressure: .normal, receiverThermalLimited: false,
            qualityKnown: true, canProbe: false, now: now)
    }

    mutating func fastRecoverToNormal() {
        policy.beginConservativeRecovery(resolutionScale: 8, now: now)
        for _ in 0..<3 { sample(bitrate: 2_000_000) }
        #expect(policy.tier == .normal)
        for _ in 0..<3 { sample(bitrate: 2_000_000) }
        #expect(policy.tier == .normal)
    }
}

@Test func normalAfterFastRecoveryNeedsFreshLossForItsDirectPixelRollback() {
    var p = ScopedDetailProbe()
    p.fastRecoverToNormal()
    #expect(p.sample(loss: 0.12) == nil)
    for _ in 0..<2 { #expect(p.sample(loss: nil) == nil) }
    #expect(p.policy.tier == .normal)
    #expect(p.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    #expect(p.sample(loss: 0.12) == nil)
    #expect(p.sample(loss: 0.12) == nil)
}

@Test func normalAfterFastRecoveryStillRetainsDetailWithLowBWEAndNoLoss() {
    var p = ScopedDetailProbe()
    p.fastRecoverToNormal()
    for _ in 0..<60 { p.sample() }
    #expect(p.policy.tier == .normal)
    #expect(p.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func expiredFastRecoveryAllowsFPSFirstWithoutRequiringPixelVotes() {
    var p = ScopedDetailProbe()
    p.fastRecoverToNormal()
    p.now += .seconds(11)
    #expect(p.sample(loss: 0.12) == nil)
    #expect(p.sample(loss: nil) == nil)
    #expect(p.sample(loss: nil) == nil)
    #expect(p.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func allProfilesKeepTheirCadenceWhenLowBWEStillEncodesPictures() {
    for modern in [false, true] {
        for profile in RemoteQualityProfile.allCases {
            var p = ScopedDetailProbe(profile: profile, supportsAdaptiveInput: modern)
            for _ in 0..<60 {
                p.sample()
                #expect(p.policy.tier == .normal)
            }
            #expect(p.policy.tier.framesPerSecond(profile: profile, supportsAdaptiveInput: modern) == profile.targetFramesPerSecond)
            #expect(p.policy.resolutionScale(supportsAdaptiveInput: modern) == 1)
        }
    }
}

@Test func highBWELossStillRequiresFreshReportsForEveryProfileAndGeneration() {
    for modern in [false, true] {
        for profile in RemoteQualityProfile.allCases {
            var p = ScopedDetailProbe(profile: profile, supportsAdaptiveInput: modern)
            p.sample(bitrate: 4_000_000, loss: 0.12)
            for _ in 0..<2 { #expect(p.sample(bitrate: 4_000_000, loss: nil) == nil) }
            #expect(p.policy.tier == .normal)
            #expect(p.sample(bitrate: 4_000_000, loss: 0.12) == nil)
            #expect(p.sample(bitrate: 4_000_000, loss: 0.12) == nil)
            for _ in 0..<20 { p.sample(bitrate: 4_000_000, loss: 0.12) }
            #expect(p.policy.tier == .normal)
        }
    }
}

@Test func moderateStartupHandoffIsRestrictedToNegotiatedOfficeProfiles() {
    for modern in [false, true] {
        for profile in RemoteQualityProfile.allCases {
            var startup = WebRTCVideoStartupPolicy(enabled: modern)
            var now = ContinuousClock.now
            var actions: [WebRTCVideoStartupPolicy.Action] = []
            for _ in 0..<8 {
                now += .seconds(1)
                if let action = startup.consume(availableBitrate: 1_000_000,
                    loss: 0, encodedFrames: 30, cpuLimited: false, resourceLimited: false,
                    qualityKnown: true, profile: profile, now: now) {
                    actions.append(action)
                }
            }
            #expect(actions.isEmpty)
        }
    }
}

@Test func responsiveStrongStartupReleaseRemainsTwoSamples() {
    var startup = WebRTCVideoStartupPolicy(enabled: true)
    var now = ContinuousClock.now
    for sample in 0..<2 {
        now += .seconds(1)
        let action = startup.consume(availableBitrate: 2_000_000, loss: 0,
            encodedFrames: 30, cpuLimited: false, resourceLimited: false,
            qualityKnown: true, profile: .responsive, now: now)
        #expect(action == nil)
    }
}
