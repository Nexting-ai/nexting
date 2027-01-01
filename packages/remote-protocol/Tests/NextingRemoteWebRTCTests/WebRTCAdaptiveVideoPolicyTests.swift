import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

private struct AdaptiveProbe {
    var policy = WebRTCAdaptiveVideoPolicy()
    var now = ContinuousClock.now
    @discardableResult mutating func sample(
        bitrate: Int? = 8_000_000, loss: Double? = 0, cpu: Bool = false,
        frames: Int? = 30, receiver: RemoteVideoResourcePressure = .normal,
        thermal: Bool = false, remoteThermal: Bool? = false,
        known: Bool = true, canProbe: Bool = true, starved: Bool = false,
        profile: RemoteQualityProfile = .balanced
    ) -> WebRTCAdaptiveVideoPolicy.Tier? {
        now += .seconds(1)
        return policy.consume(availableBitrate: bitrate, loss: loss, cpuLimited: cpu,
                              activeFrames: frames, profile: profile,
                              receiverPressure: receiver, receiverThermalLimited: remoteThermal,
                              thermalLimited: thermal,
                              qualityKnown: known, canProbe: canProbe, bandwidthStarved: starved, now: now)
    }
}

@Test func healthySparseRelayDoesNotTurnLowBandwidthEstimateIntoAFPSCap() {
    var probe = AdaptiveProbe()
    for _ in 0..<40 {
        probe.sample(bitrate: 400_000, frames: 5)
        #expect(probe.policy.tier == .normal)
    }
    #expect(probe.policy.tier == .normal)
    #expect(probe.policy.tier.framesPerSecond(profile: .balanced) == 30)
}

@Test func adaptiveFastRecoveryRestoresPixelsThenFPSWithThreeNewSamplesEach() {
    var probe = AdaptiveProbe()
    probe.policy.beginConservativeRecovery(resolutionScale: 8, now: probe.now)
    for _ in 0..<2 { #expect(probe.sample(bitrate: 2_000_000, canProbe: false) == nil) }
    #expect(probe.sample(bitrate: 2_000_000, loss: nil, canProbe: false) == nil)
    #expect(probe.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    #expect(probe.policy.tier.framesPerSecond(profile: .balanced) == 30)
    for _ in 0..<2 { #expect(probe.sample(bitrate: 2_000_000, loss: nil, canProbe: false) == nil) }
    #expect(probe.sample(bitrate: 2_000_000, loss: nil, canProbe: false) == nil)
    #expect(probe.policy.tier.framesPerSecond(profile: .balanced) == 30)
}

@Test(arguments: [750_000, 1_000_000, 1_500_000])
func adaptiveFastRecoveryMediumPathsRelaxOnlyOnePixelTier(bitrate: Int) {
    var probe = AdaptiveProbe()
    probe.policy.beginConservativeRecovery(resolutionScale: 8, now: probe.now)
    for _ in 0..<2 { #expect(probe.sample(bitrate: bitrate) == nil) }
    #expect(probe.sample(bitrate: bitrate) == nil)
    #expect(probe.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    for _ in 0..<2 { #expect(probe.sample(bitrate: bitrate) == nil) }
    #expect(probe.sample(bitrate: bitrate) == nil)
    #expect(probe.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    for _ in 0..<2 { #expect(probe.sample(bitrate: bitrate) == nil) }
    #expect(probe.sample(bitrate: bitrate) == nil)
}

@Test func adaptiveFastRecoveryRequiresConsecutiveMeasuredUnrestrictedSamples() {
    for mode in 0..<9 {
        var probe = AdaptiveProbe()
        probe.policy.beginConservativeRecovery(resolutionScale: 8, now: probe.now)
        for _ in 0..<2 { #expect(probe.sample() == nil) }
        for _ in 0..<3 {
            #expect(probe.sample(bitrate: mode == 0 ? nil : 8_000_000,
                                 loss: mode == 1 ? 0.2 : 0,
                                 cpu: mode == 2, frames: mode == 3 ? 0 : mode == 4 ? nil : 30,
                                 receiver: mode == 5 ? .limited : .normal,
                                 thermal: mode == 6, remoteThermal: mode == 7,
                                 known: mode != 8) == nil)
        }
        #expect(probe.policy.tier == .normal)
        for _ in 0..<2 { #expect(probe.sample() == nil) }
        #expect(probe.sample() == nil)
    }
}

@Test func adaptiveFastRecoveryCannotUseOneHighEstimateToSkipThePixelStep() {
    var probe = AdaptiveProbe()
    probe.policy.beginConservativeRecovery(resolutionScale: 8, now: probe.now)
    for _ in 0..<2 { #expect(probe.sample(bitrate: 300_000) == nil) }
    // The two moderate observations authorize only the next pixel tier.
    // Jumping to full pixels needs three observations of the stronger threshold.
    for _ in 0..<2 { #expect(probe.sample(bitrate: 2_000_000) == nil) }
    #expect(probe.sample(bitrate: 2_000_000) == nil)
}

@Test func adaptiveFastRecoveryCannotCarryStaleLossOrStatisticsWindows() {
    var probe = AdaptiveProbe()
    probe.policy.beginConservativeRecovery(resolutionScale: 8, now: probe.now)
    #expect(probe.sample() == nil)
    probe.now += .seconds(6)
    for _ in 0..<3 { #expect(probe.sample(loss: nil) == nil) }
    for _ in 0..<2 { #expect(probe.sample() == nil) }
    probe.policy.resetObservationWindow()
    #expect(probe.sample(loss: nil) == nil)
    for _ in 0..<2 { #expect(probe.sample() == nil) }
    #expect(probe.sample() == nil)
}

@Test func adaptiveFastRecoveryFailureRetreatsPromptlyAndDisablesOnlyFastLaneForThirtySeconds() {
    var probe = AdaptiveProbe()
    probe.policy.beginConservativeRecovery(resolutionScale: 8, now: probe.now)
    for _ in 0..<2 { #expect(probe.sample() == nil) }
    #expect(probe.sample() == nil)
    // The larger picture actually stops encoding despite new content waiting.
    for _ in 0..<2 { #expect(probe.sample(bitrate: 128_000, frames: 0, starved: true) == nil) }
    #expect(probe.sample(bitrate: 128_000, frames: 0, starved: true) == nil) // No five-second cooldown blocks rollback.
    let failedAt = probe.now
    probe.policy.resetObservationWindow() // A new stats window cannot erase the inhibition.
    for _ in 0..<7 { #expect(probe.sample() == nil) }
    probe.now = failedAt + .seconds(28)
    #expect(probe.sample(frames: 0) == nil)
    for _ in 0..<2 { #expect(probe.sample() == nil) }
    #expect(probe.sample() == nil)
}

@Test func adaptiveFastRecoveryInhibitionPreservesTheExistingSlowFallback() {
    var probe = AdaptiveProbe()
    probe.policy.beginConservativeRecovery(resolutionScale: 8, now: probe.now)
    for _ in 0..<3 { probe.sample() }
    for _ in 0..<3 { probe.sample(bitrate: 128_000, frames: 0, starved: true) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<18 { #expect(probe.sample() == nil) }
    #expect(probe.sample() == nil) // Existing five-second settle plus fifteen healthy samples.
}

@Test func adaptiveFastRecoveryUsesProfileDemandAndDoesNotTreatLateCongestionAsAFailedProbe() {
    var sharp = AdaptiveProbe()
    sharp.policy.beginConservativeRecovery(resolutionScale: 12, now: sharp.now)
    for _ in 0..<2 { #expect(sharp.sample(bitrate: 2_000_000, profile: .sharp) == nil) }
    #expect(sharp.sample(bitrate: 2_000_000, profile: .sharp) == nil)
    var fastSharp = AdaptiveProbe()
    fastSharp.policy.beginConservativeRecovery(resolutionScale: 12, now: fastSharp.now)
    for _ in 0..<2 { #expect(fastSharp.sample(bitrate: 4_000_000, profile: .sharp) == nil) }
    #expect(fastSharp.sample(bitrate: 4_000_000, profile: .sharp) == nil)
    fastSharp.now += .seconds(11)
    for _ in 0..<2 { #expect(fastSharp.sample(bitrate: 128_000, frames: 0, starved: true, profile: .sharp) == nil) }
    #expect(fastSharp.sample(bitrate: 128_000, frames: 0, starved: true, profile: .sharp) == nil)
    for _ in 0..<2 { #expect(fastSharp.sample(bitrate: 4_000_000, profile: .sharp) == nil) }
    #expect(fastSharp.sample(bitrate: 4_000_000, profile: .sharp) == nil)
}

@Test func adaptiveVideoReducesFPSBeforePixelsAndWaitsForTheEffect() {
    var probe = AdaptiveProbe()
    #expect(probe.sample(bitrate: 128_000, cpu: true) == nil)
    #expect(probe.sample(bitrate: 128_000, cpu: true) == nil)
    #expect(probe.sample(bitrate: 128_000, cpu: true) == nil)
    #expect(probe.policy.tier.framesPerSecond(profile: .balanced) == 30)
    #expect(probe.policy.tier.resolutionScale == 1)
    // Measured CPU pressure first changes FPS. Pixel reduction additionally needs
    // a real stall, the existing settle time, and three eligible observations.
    for _ in 0..<6 { #expect(probe.sample(bitrate: 128_000, frames: 0, starved: true) == nil) }
    #expect(probe.sample(bitrate: 128_000, frames: 0, starved: true) == nil)
    #expect(probe.policy.tier.resolutionScale == 1)
    for _ in 0..<2 { #expect(probe.sample() == nil) }
    #expect(probe.sample() == nil)
    for _ in 0..<2 { #expect(probe.sample() == nil) }
    #expect(probe.sample() == nil)
}

@Test func isolatedLossAndCPUDoNotRatchetResolutionDown() {
    for cpu in [false, true] {
        var probe = AdaptiveProbe()
        for _ in 0..<100 { probe.sample(loss: cpu ? 0 : 0.12, cpu: cpu) }
        #expect(probe.policy.tier == .normal)
        #expect(probe.policy.tier.resolutionScale == 1)
    }
}

@Test func oneReceiverReportCannotBecomeRepeatedLossEvidence() {
    var probe = AdaptiveProbe()
    probe.sample(loss: 0.2)
    for _ in 0..<30 { probe.sample(loss: nil) }
    #expect(probe.policy.tier == .normal)
    // Independent fresh-content stalls can still justify a pixel ceiling.
    for _ in 0..<10 { probe.sample(bitrate: 128_000, frames: 0, starved: true) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<120 { probe.sample(bitrate: 128_000, canProbe: false) }
    #expect(probe.policy.tier == .normal)
}

@Test func adaptiveVideoIgnoresStaticAndUnknownEvidenceAndUsesBoundedRecoveryProbes() {
    var probe = AdaptiveProbe()
    for _ in 0..<100 { probe.sample(bitrate: 128_000, frames: 0) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<10 { probe.sample(bitrate: 128_000, frames: 0, starved: true) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<40 { probe.sample(bitrate: 128_000, loss: nil, frames: 0, known: false) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<120 { #expect(probe.sample(bitrate: 128_000) == nil) }
    #expect(probe.policy.tier == .normal)
    // Native headroom, rather than a timer, authorizes larger pixels again.
    for _ in 0..<3 { probe.sample(bitrate: 2_000_000) }
    #expect(probe.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func ongoingCaptureAndConfirmedBandwidthStarvationCanRescueTheFirstFrame() {
    var probe = AdaptiveProbe()
    for _ in 0..<2 { probe.sample(bitrate: 128_000, frames: 0, starved: true) }
    probe.sample(bitrate: nil, frames: 0, starved: true)
    #expect(probe.sample(bitrate: 128_000, frames: 0, starved: true) == nil)
    #expect(probe.policy.tier == .normal)
    for _ in 0..<120 { probe.sample(bitrate: 8_000_000, frames: 0, starved: true) }
    #expect(probe.policy.tier == .normal) // No encoded progress cannot be healthy.
}

@Test func observationGapsCannotJoinOldPressureWithAResumedSample() {
    var active = AdaptiveProbe()
    for _ in 0..<2 { active.sample(bitrate: 128_000, frames: 0, starved: true) }
    active.now += .seconds(60)
    #expect(active.sample(bitrate: 128_000, frames: 0, starved: true) == nil)
    #expect(active.policy.tier == .normal)
    var probe = AdaptiveProbe()
    for _ in 0..<2 { probe.sample(bitrate: 128_000, frames: 0, starved: true) }
    probe.now += .seconds(60)
    #expect(probe.sample(bitrate: 128_000, frames: 0, starved: false) == nil)
    #expect(probe.sample(bitrate: 128_000, frames: 0, starved: true) == nil)
    #expect(probe.policy.tier == .normal)
    probe.policy.resetObservationWindow()
    #expect(probe.sample(bitrate: 128_000, frames: 0, starved: true) == nil)
}

@Test func receiverExpiryDoesNotMeanTheDecoderRecovered() {
    var probe = AdaptiveProbe()
    for _ in 0..<10 { probe.sample(receiver: .limited) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<90 { probe.sample(receiver: .unknown) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<40 { probe.sample(receiver: .normal) }
    #expect(probe.policy.tier == .normal)
}

@Test func explicitThermalRecoveryDoesNotRequireUnknownDecoderToBecomeNormal() {
    var probe = AdaptiveProbe()
    for _ in 0..<10 { probe.sample(receiver: .unknown, remoteThermal: true) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<60 { probe.sample(receiver: .unknown, remoteThermal: nil) }
    #expect(probe.policy.tier == .normal)
    for _ in 0..<40 { probe.sample(receiver: .unknown, remoteThermal: false) }
    #expect(probe.policy.tier == .normal)
}

@Test func healthyVideoPreservesProfileAndAvoidsParameterChurn() {
    var probe = AdaptiveProbe()
    for _ in 0..<1_200 { #expect(probe.sample() == nil) }
    #expect(probe.policy.tier == .normal)
    for tier in WebRTCAdaptiveVideoPolicy.Tier.allCases {
        #expect(tier.resolutionScale(supportsAdaptiveInput: false) == 1)
        #expect(tier.resolutionScale(supportsAdaptiveInput: true) == 1)
    }
    #expect(WebRTCAdaptiveVideoPolicy.Tier.normal.framesPerSecond(profile: .balanced) == 30)
    #expect(WebRTCAdaptiveVideoPolicy.Tier.normal.framesPerSecond(profile: .sharp) == 60)
}

@Test func receiverDecodeEvidenceIsDebouncedAndFeedbackIsBounded() {
    var policy = WebRTCReceiverResourcePolicy()
    var now = ContinuousClock.now
    var reports: [RemoteVideoReceiverFeedback] = []
    for _ in 0..<15 {
        if let feedback = policy.consume(averageDecodeTimeMs: 30, decodedFrames: 30,
                                         intervalSeconds: 1, thermalLimited: false, now: now) {
            reports.append(feedback)
        }
        now += .seconds(1)
    }
    #expect(policy.pressure == .limited)
    #expect(reports.count <= 5)
    #expect(reports.map(\.sequence) == Array(1...UInt64(reports.count)))
    for _ in 0..<5 {
        _ = policy.consume(averageDecodeTimeMs: 2, decodedFrames: 30,
                           intervalSeconds: 1, thermalLimited: false, now: now)
        now += .seconds(1)
    }
    #expect(policy.pressure == .normal)
    _ = policy.consume(averageDecodeTimeMs: nil, decodedFrames: 0,
                       intervalSeconds: 1, thermalLimited: true, now: now)
    #expect(policy.pressure == .normal) // Idle is not a failed decoder sample.
    #expect(policy.consume(averageDecodeTimeMs: nil, decodedFrames: 0,
                           intervalSeconds: 1, thermalLimited: false, now: now) == nil)
    now += .seconds(16)
    _ = policy.consume(averageDecodeTimeMs: nil, decodedFrames: 0,
                       intervalSeconds: 1, thermalLimited: false, now: now)
    #expect(policy.pressure == .unknown)
}

@Test func receiverCanRecoverWithSparseFramesWithoutCountingIdleAsHealthy() {
    var policy = WebRTCReceiverResourcePolicy()
    var now = ContinuousClock.now
    for _ in 0..<3 {
        _ = policy.consume(averageDecodeTimeMs: 30, decodedFrames: 30,
                           intervalSeconds: 1, thermalLimited: false, now: now)
        now += .seconds(1)
    }
    #expect(policy.pressure == .limited)
    for step in 0..<5 {
        _ = policy.consume(averageDecodeTimeMs: nil, decodedFrames: 0,
                           intervalSeconds: 1, thermalLimited: false, now: now)
        now += .seconds(1)
        #expect(policy.pressure == .limited)
        _ = policy.consume(averageDecodeTimeMs: 2, decodedFrames: 1,
                           intervalSeconds: 1, thermalLimited: false, now: now)
        now += .seconds(1)
        #expect(policy.pressure == (step == 4 ? .normal : .limited))
    }
}

private struct StartupProbe {
    var policy = WebRTCVideoStartupPolicy(enabled: true)
    var now = ContinuousClock.now

    mutating func sample(
        bitrate: Int? = 8_000_000, loss: Double? = 0, frames: Int? = 30,
        cpu: Bool = false, resource: Bool = false, known: Bool = true,
        profile: RemoteQualityProfile = .balanced
    ) -> WebRTCVideoStartupPolicy.Action? {
        now += .seconds(1)
        return policy.consume(availableBitrate: bitrate, loss: loss, encodedFrames: frames,
                              cpuLimited: cpu, resourceLimited: resource, qualityKnown: known,
                              profile: profile, now: now)
    }
}

@Test func startupVideoCapWaitsForMeasuredPathAndReleasesOnlyOnce() {
    var probe = StartupProbe()
    #expect(probe.policy.maximumSourceDimension(resolutionScale: 1) == nil)
    #expect(probe.policy.maximumSourceDimension(resolutionScale: 4) == nil)
    #expect(probe.policy.maximumSourceDimension(resolutionScale: 12) == nil)
    #expect(probe.sample(bitrate: nil) == nil)
    #expect(probe.sample(cpu: true) == nil)
    #expect(probe.sample(resource: true) == nil)
    #expect(probe.sample() == nil)
    #expect(probe.sample(loss: nil) == nil)
    #expect(!probe.policy.isActive)
    #expect(probe.policy.maximumSourceDimension(resolutionScale: 1) == nil)
    #expect(probe.sample(bitrate: 128_000, loss: 0.5) == nil)
    #expect(WebRTCVideoStartupPolicy().maximumSourceDimension(resolutionScale: 1) == nil)
}

@Test(arguments: [500_000, 750_000, 1_000_000, 1_500_000])
func startupVideoMediumBandwidthHandsOffToExistingRecovery(bitrate: Int) {
    var probe = StartupProbe()
    for _ in 0..<2 { #expect(probe.sample(bitrate: bitrate) == nil) }
    #expect(probe.sample(bitrate: bitrate) == nil)
    #expect(!probe.policy.isActive)
    #expect(probe.policy.maximumSourceDimension(resolutionScale: 2) == nil)
    #expect(probe.sample(bitrate: bitrate) == nil)

    var adaptive = WebRTCAdaptiveVideoPolicy()
    adaptive.beginStartupRecovery(sourceLongestEdge: 2560, now: probe.now)
    #expect(adaptive.tier == .normal)
    #expect(adaptive.resolutionScale(supportsAdaptiveInput: true) == 1)
    var observedClearerTier = false
    for _ in 0..<80 {
        probe.now += .seconds(1)
        _ = adaptive.consume(availableBitrate: bitrate, loss: 0, cpuLimited: false,
                             activeFrames: 30, profile: .balanced, receiverPressure: .normal,
                             qualityKnown: true, canProbe: true, now: probe.now)
        observedClearerTier = observedClearerTier || adaptive.resolutionScale(supportsAdaptiveInput: true) == 1
    }
    #expect(observedClearerTier)
}

@Test func startupVideoFastReleaseHonorsProfileDemand() {
    for profile in [RemoteQualityProfile.responsive, .balanced] {
        var probe = StartupProbe()
        #expect(probe.sample(bitrate: 2_000_000, profile: profile) == nil)
        #expect(probe.sample(bitrate: 2_000_000, profile: profile) == nil)
    }
    var sharp = StartupProbe()
    #expect(sharp.sample(bitrate: 2_000_000, profile: .sharp) == nil)
    #expect(sharp.sample(bitrate: 2_000_000, profile: .sharp) == nil)
    #expect(sharp.sample(bitrate: 2_000_000, profile: .sharp) == nil)
    var fastSharp = StartupProbe()
    #expect(fastSharp.sample(bitrate: 4_000_000, profile: .sharp) == nil)
    #expect(fastSharp.sample(bitrate: 4_000_000, profile: .sharp) == nil)
}

@Test func startupVideoUnknownIdleAndPressureCannotManufactureAReleaseOrHandoff() {
    for mode in 0..<8 {
        var probe = StartupProbe()
        #expect(probe.sample() == nil)
        if mode == 2 { probe.now += .seconds(6) }
        for _ in 0..<30 {
            let result = probe.sample(
                bitrate: mode == 0 ? nil : mode == 1 ? 0 : 8_000_000,
                loss: mode == 2 ? nil : mode == 3 ? 0.2 : 0,
                frames: mode == 4 ? 0 : mode == 5 ? nil : 30,
                cpu: mode == 6, resource: mode == 7,
                known: mode != 0
            )
            #expect(result == nil)
        }
        #expect(!probe.policy.isActive || mode != 0)
    }
    var unknown = StartupProbe()
    for _ in 0..<30 { #expect(unknown.sample(known: false) == nil) }
    #expect(unknown.sample() == nil)
    #expect(unknown.sample() == nil)
}

@Test func startupVideoCapDoesNotUseIdleOrOldNetworkEvidence() {
    var probe = StartupProbe()
    #expect(probe.sample() == nil)
    probe.now += .seconds(60)
    #expect(probe.sample() == nil) // The first valid sample after a gap starts a new streak.
    for _ in 0..<20 { #expect(probe.sample(loss: 0, frames: 0) == nil) }
    #expect(probe.sample() == nil) // Fresh RTCP during idle did not preserve old encoded evidence.
    #expect(probe.sample(loss: nil) == nil)

    var stale = StartupProbe()
    // Below the headroom threshold, eight encoded observations cannot
    // all reuse one loss report whose validity expires after five seconds.
    #expect(stale.sample(bitrate: 400_000) == nil)
    for _ in 0..<20 { #expect(stale.sample(bitrate: 400_000, loss: nil) == nil) }
    #expect(!stale.policy.isActive)
    for _ in 0..<7 { #expect(stale.sample(bitrate: 400_000) == nil) }
    #expect(stale.sample(bitrate: 400_000) == nil)
}

@Test(arguments: [400_000, 1_000_000])
func startupVideoBriefSparseFramesCountOnlyActualEncodedObservations(bitrate: Int) {
    var probe = StartupProbe()
    let requiredSamples = bitrate >= 500_000 ? 3 : 8
    for _ in 0..<(requiredSamples - 1) {
        #expect(probe.sample(bitrate: bitrate) == nil)
        #expect(probe.sample(bitrate: bitrate, frames: 0) == nil)
        #expect(probe.sample(bitrate: bitrate, frames: nil) == nil)
    }
    #expect(!probe.policy.isActive)
    #expect(probe.sample(bitrate: bitrate) == nil)
}

@Test func startupVideoNewStatisticsWindowDiscardsOldPathWithoutRestartingCompletion() {
    var probe = StartupProbe()
    #expect(probe.sample() == nil)
    // A brief outage does not reach the ordinary five-second expiry. Neither
    // the old path's healthy count nor its loss report may authorize release.
    probe.policy.resetObservationWindow()
    #expect(probe.sample(loss: nil) == nil)
    #expect(probe.sample() == nil)
    #expect(probe.sample() == nil)
    probe.policy.resetObservationWindow()
    #expect(!probe.policy.isActive)
    #expect(probe.policy.maximumSourceDimension(resolutionScale: 1) == nil)
    #expect(probe.sample() == nil)

    for bitrate in [400_000, 1_000_000] {
        var handoff = StartupProbe()
        let requiredSamples = bitrate >= 500_000 ? 3 : 8
        for _ in 0..<(requiredSamples - 1) { #expect(handoff.sample(bitrate: bitrate) == nil) }
        handoff.policy.resetObservationWindow()
        #expect(handoff.sample(bitrate: bitrate, loss: nil) == nil)
        for _ in 0..<(requiredSamples - 1) { #expect(handoff.sample(bitrate: bitrate) == nil) }
        #expect(handoff.sample(bitrate: bitrate) == nil)
        handoff.policy.resetObservationWindow()
        #expect(!handoff.policy.isActive)
        #expect(handoff.policy.maximumSourceDimension(resolutionScale: 1) == nil)
        #expect(handoff.sample(bitrate: bitrate) == nil)
    }
}

@Test func startupVideoExpiredResourceFeedbackCannotRelaxEitherCeiling() {
    for thermal in [false, true] {
        var startup = WebRTCVideoStartupPolicy(enabled: true)
        var adaptive = WebRTCAdaptiveVideoPolicy()
        var now = ContinuousClock.now
        func sample(pressure: RemoteVideoResourcePressure, heat: Bool?) -> WebRTCVideoStartupPolicy.Action? {
            now += .seconds(1)
            _ = adaptive.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
                                 activeFrames: 30, profile: .balanced, receiverPressure: pressure,
                                 receiverThermalLimited: heat, qualityKnown: true, canProbe: true, now: now)
            return startup.consume(availableBitrate: 8_000_000, loss: 0, encodedFrames: 30,
                                   cpuLimited: false, resourceLimited: adaptive.resourceLimited,
                                   qualityKnown: true, profile: .balanced, now: now)
        }
        #expect(sample(pressure: thermal ? .unknown : .limited, heat: thermal ? true : nil) == nil)
        #expect(adaptive.resourceLimited)
        for _ in 0..<100 { #expect(sample(pressure: .unknown, heat: nil) == nil) }
        #expect(startup.isActive)
        #expect(adaptive.resourceLimited)
        #expect(sample(pressure: thermal ? .unknown : .normal, heat: false) == nil)
        #expect(sample(pressure: thermal ? .unknown : .normal, heat: false) == nil)
        #expect(!adaptive.resourceLimited)
    }
}

@Test func startupVideoHandoffPreservesPhysicalCeilingAndUsesNoPermanentExtraTier() {
    // These are the actual capture ceilings of every supported profile.
    for longestInput in [1280.0, 2560, 3840] {
        var adaptive = WebRTCAdaptiveVideoPolicy()
        var now = ContinuousClock.now
        adaptive.beginConservativeRecovery(resolutionScale: max(4, longestInput / 320), now: now)
        #expect(adaptive.resolutionScale(supportsAdaptiveInput: true) == 1)
        #expect(adaptive.resolutionScale(supportsAdaptiveInput: false) == 1)
        #expect(adaptive.tier == .normal)
        adaptive.resetObservationWindow()
        #expect(adaptive.resolutionScale(supportsAdaptiveInput: true) == 1)
        for _ in 0..<3 {
            now += .seconds(1)
            _ = adaptive.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
                                 activeFrames: 30, profile: .balanced, qualityKnown: true, canProbe: true, now: now)
        }
        #expect(adaptive.tier == .normal)
        #expect(adaptive.resolutionScale(supportsAdaptiveInput: true) == 1)
        for _ in 0..<10 {
            now += .seconds(1)
            _ = adaptive.consume(availableBitrate: 128_000, loss: 0, cpuLimited: false,
                                 activeFrames: 0, profile: .balanced, qualityKnown: true, canProbe: false,
                                 bandwidthStarved: true, now: now)
        }
        #expect(adaptive.tier == .normal)
        #expect(adaptive.resolutionScale(supportsAdaptiveInput: true) == 1)
    }
}

@Test func startupVideoHandoffPreservesUnresolvedDecoderAndThermalLatches() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let now = ContinuousClock.now
    _ = policy.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
                       activeFrames: 0, profile: .sharp, receiverPressure: .limited,
                       receiverThermalLimited: true, qualityKnown: true, canProbe: true, now: now)
    policy.beginConservativeRecovery(resolutionScale: 12, now: now)
    policy.resetObservationWindow()
    #expect(policy.resourceLimited)
    _ = policy.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
                       activeFrames: 30, profile: .sharp, receiverPressure: .unknown,
                       receiverThermalLimited: nil, qualityKnown: true, canProbe: true, now: now)
    #expect(policy.resourceLimited)
    _ = policy.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
                       activeFrames: 30, profile: .sharp, receiverPressure: .normal,
                       receiverThermalLimited: nil, qualityKnown: true, canProbe: true, now: now)
    #expect(policy.resourceLimited) // Decoder recovery does not claim thermal recovery.
    _ = policy.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
                       activeFrames: 30, profile: .sharp, receiverPressure: .unknown,
                       receiverThermalLimited: false, qualityKnown: true, canProbe: true, now: now)
    #expect(!policy.resourceLimited)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func noLossAtNarrowBandwidthCannotProbeLargerPixels() {
    var probe = AdaptiveProbe()
    probe.policy.beginConservativeRecovery(resolutionScale: 1.5, now: probe.now)
    for _ in 0..<120 { probe.sample(bitrate: 128_500) }
    #expect(probe.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    for _ in 0..<3 { probe.sample(bitrate: 2_000_000) }
    #expect(probe.policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func receiverQueueHoldsReadablePixelsDespiteOptimisticBandwidth() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let start = ContinuousClock.now
    policy.beginStartupRecovery(sourceLongestEdge: 1920, now: start)
    for second in 1...12 {
        _ = policy.consume(availableBitrate: 1_813_217, loss: 0, cpuLimited: false,
            activeFrames: 15, profile: .balanced, receiverPlayoutPressure: .limited, qualityKnown: true, canProbe: true, now: start + .seconds(second))
    }
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    for second in 13...15 {
        _ = policy.consume(availableBitrate: 1_813_217, loss: 0, cpuLimited: false,
            activeFrames: 15, profile: .balanced, receiverPlayoutPressure: .normal, qualityKnown: true, canProbe: true, now: start + .seconds(second))
    }
    #expect(policy.tier == .normal)
}

@Test func receiverQueueCannotReleaseTheReadableStartupCeiling() {
    var policy = WebRTCVideoStartupPolicy(enabled: true)
    let start = ContinuousClock.now
    for second in 1...12 {
        #expect(policy.consume(availableBitrate: 8_000_000, loss: 0, encodedFrames: 10,
            cpuLimited: false, resourceLimited: false, qualityKnown: true,
            profile: .balanced, icePath: .relay, playoutLimited: true,
            now: start + .seconds(second)) == nil)
    }
    #expect(policy.isActive)
}

@Test func receiverQueueReducesFPSWithoutWaitingForFreshLossOrShrinkingPixels() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let start = ContinuousClock.now
    for second in 1...3 {
        _ = policy.consume(availableBitrate: 8_000_000, loss: nil, cpuLimited: false,
            activeFrames: 30, profile: .balanced, receiverPlayoutPressure: .limited, qualityKnown: true, canProbe: true, now: start + .seconds(second))
    }
    #expect(policy.tier == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func receiverPlayoutPressureIsIndependentAndRequiresFreshRecovery() {
    var policy = WebRTCReceiverResourcePolicy()
    let start = ContinuousClock.now
    func sample(_ delay: Double?, _ frames: Int, _ second: Int) -> RemoteVideoReceiverFeedback? {
        policy.consume(averageDecodeTimeMs: 2, decodedFrames: frames,
            intervalSeconds: 1, averageJitterBufferDelayMs: delay,
            thermalLimited: false, now: start + .seconds(second))
    }
    for second in 0..<5 { _ = sample(30, 30, second) }
    #expect(policy.pressure == .normal)
    #expect(policy.playoutPressure == .normal)
    _ = sample(500, 30, 5)
    #expect(policy.playoutPressure == .normal)
    let report = sample(500, 30, 6)
    #expect(report?.playoutPressure == .limited)
    #expect(report?.decodePressure == .normal)
    _ = sample(0, 0, 7)
    #expect(policy.playoutPressure == .limited)
    _ = sample(nil, 0, 23)
    #expect(policy.playoutPressure == .unknown)
    for second in 24..<28 { _ = sample(30, 30, second) }
    #expect(policy.playoutPressure == .unknown)
    _ = sample(30, 30, 28)
    #expect(policy.playoutPressure == .normal)
}

@Test func receiverBacklogBlocksPromotionUntilExplicitRecovery() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let start = ContinuousClock.now
    policy.beginConservativeRecovery(resolutionScale: 1, now: start)
    for second in 1...20 {
        let pressure: RemoteVideoResourcePressure? = second == 1 ? .limited : nil
        #expect(policy.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
            activeFrames: 30, profile: .balanced, receiverPlayoutPressure: pressure,
            qualityKnown: true, canProbe: true, now: start + .seconds(second)) == nil)
    }
    #expect(policy.playoutLimited)
    #expect(!policy.resourceLimited)
    for second in 21...23 {
        _ = policy.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
            activeFrames: 30, profile: .balanced, receiverPlayoutPressure: .normal,
            qualityKnown: true, canProbe: true, now: start + .seconds(second))
    }
    #expect(!policy.playoutLimited)
    #expect(policy.tier == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func receiverBacklogReducesFPSWithoutSacrificingReadablePixels() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let start = ContinuousClock.now
    for second in 1...3 {
        _ = policy.consume(availableBitrate: 8_000_000, loss: 0, cpuLimited: false,
            activeFrames: 30, profile: .balanced, receiverPlayoutPressure: .limited,
            qualityKnown: true, canProbe: true, now: start + .seconds(second))
    }
    #expect(policy.tier == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func relayCadenceRecoversWithoutExpandingTheReadableStartupPicture() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let start = ContinuousClock.now
    policy.beginStartupRecovery(sourceLongestEdge: 1920, now: start)
    func sample(_ second: Int, pressure: RemoteVideoResourcePressure) -> WebRTCAdaptiveVideoPolicy.Tier? {
        policy.consume(availableBitrate: 200_000, loss: 0, cpuLimited: false,
            activeFrames: 15, profile: .balanced, receiverPressure: .normal,
            receiverThermalLimited: false, receiverPlayoutPressure: pressure,
            qualityKnown: true, canProbe: true, now: start + .seconds(second))
    }
    for second in 1...3 { _ = sample(second, pressure: .limited) }
    #expect(policy.tier == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    for second in 4...12 { _ = sample(second, pressure: .normal) }
    #expect(policy.tier.framesPerSecond(profile: .balanced) == 30)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    // A failed FPS probe retreats promptly at the SAME picture size.
    for second in 13...15 { _ = sample(second, pressure: .limited) }
    #expect(policy.tier == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    for second in 16...36 { _ = sample(second, pressure: .normal) }
    #expect(policy.tier == .normal) // No repeated probe inside 30 seconds.
    for second in 37...39 { _ = sample(second, pressure: .normal) }
    #expect(policy.tier == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func confirmedReceiverRecoveryRestoresCadenceInThreeSamplesWithoutPixelUpgrade() {
    var policy = WebRTCAdaptiveVideoPolicy()
    let start = ContinuousClock.now
    policy.beginStartupRecovery(sourceLongestEdge: 1920, now: start)
    for second in 1...3 {
        _ = policy.consume(availableBitrate: 200_000, loss: 0, cpuLimited: false,
            activeFrames: 30, profile: .balanced, receiverPressure: .normal,
            receiverPlayoutPressure: .limited, qualityKnown: true, canProbe: true, now: start + .seconds(second))
    }
    #expect(policy.tier == .normal)
    let scale = policy.resolutionScale(supportsAdaptiveInput: true)
    for second in 5...7 {
        _ = policy.consume(availableBitrate: 200_000, loss: 0, cpuLimited: false,
            activeFrames: 15, profile: .balanced, receiverPressure: .normal,
            receiverPlayoutPressure: .normal, qualityKnown: true, canProbe: true, now: start + .seconds(second))
    }
    #expect(policy.tier == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}


@Test func receiverQualitySwitchSendsImmediatelyAndPersistsInLaterFeedback() throws {
    var policy = WebRTCReceiverResourcePolicy()
    let now = ContinuousClock.now
    let initial = policy.consume(averageDecodeTimeMs: nil, decodedFrames: nil,
        intervalSeconds: nil, thermalLimited: false, codecFallback: .decoderFailed, now: now)
    let before = try #require(initial)
    let update = policy.setQuality(.saver, viewportLongestEdge: 2556,
        sendImmediately: true, thermalLimited: false, now: now + .milliseconds(50))
    let changed = try #require(update)
    #expect(changed.sequence == before.sequence + 1)
    #expect(changed.qualityPreset == "saver")
    #expect(changed.viewportLongestEdge == 2556)
    #expect(changed.codecFallback == before.codecFallback)
    let next = policy.consume(averageDecodeTimeMs: nil, decodedFrames: nil,
        intervalSeconds: nil, thermalLimited: false, codecFallback: .decoderFailed, now: now + .seconds(6))
    let refreshed = try #require(next)
    #expect(refreshed.qualityPreset == changed.qualityPreset)
    #expect(refreshed.viewportLongestEdge == changed.viewportLongestEdge)
}
