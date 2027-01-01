import Foundation
import CoreVideo
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private struct StartupHandoffProbe {
    var startup = WebRTCVideoStartupPolicy(enabled: true)
    var now = ContinuousClock.now

    mutating func sample(
        bitrate: Int? = 1_000_000, loss: Double? = 0, encoded: Int? = 15,
        cpu: Bool = false, resource: Bool = false, known: Bool = true,
        profile: RemoteQualityProfile = .balanced
    ) -> WebRTCVideoStartupPolicy.Action? {
        now += .seconds(1)
        return startup.consume(availableBitrate: bitrate, loss: loss,
            encodedFrames: encoded, cpuLimited: cpu, resourceLimited: resource,
            qualityKnown: known, profile: profile, now: now)
    }
}

@Test func startupStrongHeadroomStillReleasesInTwoEligibleSamples() {
    var p = StartupHandoffProbe()
    #expect(p.sample(bitrate: 2_000_000) == nil)
    #expect(p.sample(bitrate: 2_000_000) == nil)
    #expect(!p.startup.isActive)
}

@Test func startupModerateHeadroomHandsOffOnceAfterThreeEligibleSamples() {
    var p = StartupHandoffProbe()
    #expect(p.sample(bitrate: 500_000) == nil)
    #expect(p.sample(bitrate: 500_000) == nil)
    #expect(p.sample(bitrate: 500_000) == nil)
    #expect(!p.startup.isActive)
    #expect(p.startup.maximumSourceDimension(resolutionScale: 2) == nil)
    for _ in 0..<20 { #expect(p.sample() == nil) }
}

@Test func startupSeverePathRetainsExistingEightSampleHandoff() {
    for bitrate in [128_000, 499_999] {
        var p = StartupHandoffProbe()
        for _ in 0..<7 { #expect(p.sample(bitrate: bitrate) == nil) }
        #expect(p.sample(bitrate: bitrate) == nil)
    }
}

@Test func startupModerateHeadroomCannotAccumulateAcrossBadObservations() {
    for bad in 0..<6 {
        var p = StartupHandoffProbe()
        for _ in 0..<2 { #expect(p.sample() == nil) }
        #expect(p.sample(bitrate: bad == 0 ? 400_000 : bad == 1 ? nil : 1_000_000,
                         loss: bad == 2 ? 0.08 : 0,
                         cpu: bad == 3, resource: bad == 4, known: bad != 5) == nil)
        for _ in 0..<2 { #expect(p.sample() == nil) }
        #expect(p.sample() == nil)
    }
}

@Test func startupBriefIdleAndMissingFrameSamplesAreNeitherGoodNorBadVotes() {
    var p = StartupHandoffProbe()
    #expect(p.sample() == nil)
    #expect(p.sample(encoded: 0) == nil)
    #expect(p.sample(encoded: nil) == nil)
    #expect(p.sample() == nil)
    #expect(p.sample() == nil)
}

@Test func startupLongIdleAndNewStatisticsWindowsDiscardModerateVotes() {
    for resetWindow in [false, true] {
        var p = StartupHandoffProbe()
        for _ in 0..<2 { #expect(p.sample() == nil) }
        if resetWindow { p.startup.resetObservationWindow() }
        else { p.now += .seconds(6) }
        for _ in 0..<2 { #expect(p.sample() == nil) }
        #expect(p.sample() == nil)
    }
}

@Test func startupModerateThresholdUsesSharpProfileDemand() {
    var p = StartupHandoffProbe()
    for _ in 0..<3 { #expect(p.sample(bitrate: 999_999, profile: .sharp) == nil) }
    for _ in 0..<2 { #expect(p.sample(bitrate: 1_000_000, profile: .sharp) == nil) }
    #expect(p.sample(bitrate: 1_000_000, profile: .sharp) == nil)
}

@Test(arguments: [320, 640, 1280, 1920, 2560, 3840])
func startupHeadroomNeverShrinksTheReadableFirstPicture(sourceLongestEdge: Int) {
    var policy = WebRTCAdaptiveVideoPolicy()
    policy.beginStartupRecovery(sourceLongestEdge: sourceLongestEdge, now: .now)
    let firstPictureEdge = min(sourceLongestEdge, 1280)
    let recoveredEdge = Double(sourceLongestEdge)
        / policy.resolutionScale(supportsAdaptiveInput: true)
    #expect(recoveredEdge >= Double(firstPictureEdge))
    #expect(policy.tier.framesPerSecond(profile: .balanced) == 30)
}

private func handoffAdaptiveSample(
    _ policy: inout WebRTCAdaptiveVideoPolicy,
    _ now: inout ContinuousClock.Instant, bitrate: Int, starved: Bool = false
) -> WebRTCAdaptiveVideoPolicy.Tier? {
    now += .seconds(1)
    return policy.consume(availableBitrate: bitrate, loss: 0, cpuLimited: false,
        activeFrames: starved ? 0 : 15, profile: .balanced, receiverPressure: .normal,
        receiverThermalLimited: false, qualityKnown: true, canProbe: true,
        bandwidthStarved: starved, now: now)
}

@Test func startupHandoffUsesIntermediateScaleAndDoesNotManufactureFailedPromotion() {
    var policy = WebRTCAdaptiveVideoPolicy()
    var now = ContinuousClock.now
    policy.beginConservativeRecovery(resolutionScale: 8, now: now)
    for _ in 0..<3 { _ = handoffAdaptiveSample(&policy, &now, bitrate: 400_000) }
    #expect(policy.tier == .normal)
    for _ in 0..<3 { _ = handoffAdaptiveSample(&policy, &now, bitrate: 1_000_000) }
    #expect(policy.tier == .normal) // Ordinary consume ran before startup in this same sample.
    #expect(policy.beginStartupRecovery(sourceLongestEdge: 2560, now: now) == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
    #expect(policy.tier.framesPerSecond(profile: .balanced) == 30)
    for _ in 0..<2 { #expect(handoffAdaptiveSample(&policy, &now, bitrate: 1_000_000) == nil) }
    #expect(handoffAdaptiveSample(&policy, &now, bitrate: 1_000_000) == nil)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func startupHandoffDoesNotEraseExistingCongestionInhibition() {
    var policy = WebRTCAdaptiveVideoPolicy()
    var now = ContinuousClock.now
    policy.beginConservativeRecovery(resolutionScale: 8, now: now)
    for _ in 0..<3 { _ = handoffAdaptiveSample(&policy, &now, bitrate: 2_000_000) }
    for _ in 0..<3 { _ = handoffAdaptiveSample(&policy, &now, bitrate: 128_000, starved: true) }
    #expect(policy.tier == .normal)
    policy.beginStartupRecovery(sourceLongestEdge: 2560, now: now)
    for _ in 0..<3 { #expect(handoffAdaptiveSample(&policy, &now, bitrate: 2_000_000) == nil) }
    #expect(policy.tier == .normal)
    #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
}

@Test func failedStartupPromotionCanRetreatWithoutTheFiveSecondSettleWait() {
    var policy = WebRTCAdaptiveVideoPolicy()
    var now = ContinuousClock.now
    policy.beginStartupRecovery(sourceLongestEdge: 2560, now: now)
    for _ in 0..<2 { #expect(handoffAdaptiveSample(&policy, &now, bitrate: 128_000, starved: true) == nil) }
    #expect(handoffAdaptiveSample(&policy, &now, bitrate: 128_000, starved: true) == nil)
}

// Exercise the real native source before configure(), then again before SDP.
// Capture can run before ICE, so both boundaries must already be capped.
@Test func hostSourceStartsCappedBeforeNegotiation() async throws {
    let engine = NativeWebRTCEngine(outgoingVideoProfile: .balanced, supportsAdaptiveInput: true)
    let source = engine.videoSource
    let observed = StartupSourceDimensions()
    source.sizeChangeHandler = { width, height, _ in observed.record(width, height) }
    var buffer: CVPixelBuffer?
    #expect(CVPixelBufferCreate(kCFAllocatorDefault, 1920, 1080,
        kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess)
    let pixels = try #require(buffer)
    source.push(pixelBuffer: pixels, timestampNs: 1)
    #expect(observed.latest == [1920, 1080])
    try await engine.configure(iceServers: [], generation: .init(rawValue: "startup"))
    source.push(pixelBuffer: pixels, timestampNs: 2)
    #expect(observed.latest == [1920, 1080])
    try await engine.addVideoTransceiver(direction: .sendOnly)
    source.push(pixelBuffer: pixels, timestampNs: 3)
    #expect(observed.latest == [1920, 1080])
    // Real native sender parameters must be accepted before creating the offer.
    _ = try await engine.makeDescription(type: .offer)
    await engine.close()
}

private final class StartupSourceDimensions: @unchecked Sendable {
    private let lock = NSLock()
    private var value: [Int] = []
    var latest: [Int] { lock.withLock { value } }
    func record(_ width: Int, _ height: Int) { lock.withLock { value = [width, height] } }
}

@Test func relayStartupReleasesOnRelaxedFastEvidence() {
    var startup = WebRTCVideoStartupPolicy(enabled: true)
    var now = ContinuousClock.now
    func sample(_ bitrate: Int) -> WebRTCVideoStartupPolicy.Action? {
        now += .seconds(1)
        return startup.consume(availableBitrate: bitrate, loss: 0,
            encodedFrames: 15, cpuLimited: false, resourceLimited: false,
            qualityKnown: true, profile: .balanced, icePath: .relay, now: now)
    }
    // 1.5 Mbps is below the direct-path 2 Mbps fast floor but above the
    // relay 1.2 Mbps floor: two strong relay observations release the cap.
    #expect(sample(1_500_000) == nil)
    #expect(sample(1_500_000) == nil)
    #expect(!startup.isActive)
}

@Test func relayStartupHandsOffAfterTwoModerateSamples() {
    var startup = WebRTCVideoStartupPolicy(enabled: true)
    var now = ContinuousClock.now
    func sample(_ bitrate: Int) -> WebRTCVideoStartupPolicy.Action? {
        now += .seconds(1)
        return startup.consume(availableBitrate: bitrate, loss: 0,
            encodedFrames: 15, cpuLimited: false, resourceLimited: false,
            qualityKnown: true, profile: .balanced, icePath: .relay, now: now)
    }
    #expect(sample(500_000) == nil)
    #expect(sample(500_000) == nil)
}

@Test func relayStartupSeverePathHandsOffAfterFiveSamples() {
    var startup = WebRTCVideoStartupPolicy(enabled: true)
    var now = ContinuousClock.now
    func sample(_ bitrate: Int) -> WebRTCVideoStartupPolicy.Action? {
        now += .seconds(1)
        return startup.consume(availableBitrate: bitrate, loss: 0,
            encodedFrames: 15, cpuLimited: false, resourceLimited: false,
            qualityKnown: true, profile: .balanced, icePath: .relay, now: now)
    }
    for _ in 0..<4 { #expect(sample(200_000) == nil) }
    #expect(sample(200_000) == nil)
}

@Test func relayStartupStartsAtARelaxedInitialCeiling() {
    let startup = WebRTCVideoStartupPolicy(enabled: true)
    #expect(startup.maximumSourceDimension(resolutionScale: 1) == nil)
    #expect(startup.maximumSourceDimension(resolutionScale: 1, icePath: .relay) == nil)
    #expect(startup.maximumSourceDimension(resolutionScale: 1, icePath: .tcpFallback) == nil)
    #expect(startup.maximumSourceDimension(resolutionScale: 1, severelyConstrained: true,
        icePath: .relay) == nil)
}

@Test func everyStartupPathProducesAnEligibleClearPicture() {
    let startup = WebRTCVideoStartupPolicy(enabled: true)
    for path in [RemoteTransportPath.lan, .relay, .tcpFallback] {
        for severe in [false, true] {
            #expect(startup.maximumSourceDimension(resolutionScale: 1,
                severelyConstrained: severe, icePath: path) == nil)
        }
    }
}

@Test func coldVideoBudgetReservesRoomForControlHandshake() {
    let active = WebRTCVideoStartupPolicy(enabled: true)
    #expect(active.limitFramesPerSecond(60) == 60)
    #expect(active.limitFramesPerSecond(5) == 5)
    #expect(WebRTCVideoStartupPolicy().limitFramesPerSecond(60) == 60)
}
