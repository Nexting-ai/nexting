import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

@Test func progressiveAdaptiveStaysInL1OnIdleDesktopAndSparseHealthyRelay() {
    var policy = WebRTCProgressiveAdaptivePolicy(
        preset: .auto,
        hostLongestEdge: 2_560,
        viewportLongestEdge: 2_560
    )
    var now = ContinuousClock.now

    // Static desktop with low bandwidth estimate must never degrade FPS or pixels.
    for _ in 0..<40 {
        now += .seconds(1)
        let out = policy.consume(
            availableBitrateBps: 300_000,
            lossFraction: 0,
            activeFrames: 0,
            playoutLimited: false,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: false,
            now: now
        )
        #expect(out.level == .bitrateOnly)
        #expect(out.targetFramesPerSecond == 30)
        #expect(out.maximumDimension == 2_560)
    }

    // Sparse healthy relay (low BWE, 0% loss, no playout pressure) stays in L1.
    for _ in 0..<40 {
        now += .seconds(1)
        let out = policy.consume(
            availableBitrateBps: 400_000,
            lossFraction: 0,
            activeFrames: 5,
            playoutLimited: false,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: false,
            now: now
        )
        #expect(out.level == .bitrateOnly)
        #expect(out.targetFramesPerSecond == 30)
        #expect(out.maximumDimension == 2_560)
    }
}

@Test func progressiveAdaptiveDropsFPSFirstThenResolutionWith1280FloorAndRecoversResolutionFirst() {
    var policy = WebRTCProgressiveAdaptivePolicy(
        preset: .auto,
        hostLongestEdge: 3_840,
        viewportLongestEdge: 2_560
    )
    var now = ContinuousClock.now
    #expect(policy.targetFramesPerSecond == 30)
    #expect(policy.maximumDimension == 2_560)

    // L2: 3s moderate congestion drops 30 -> 20 FPS, keeping full 2560 resolution.
    for _ in 0..<3 {
        now += .seconds(1)
        _ = policy.consume(
            availableBitrateBps: 1_500_000,
            lossFraction: 0.05,
            activeFrames: 25,
            playoutLimited: true,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: false,
            now: now
        )
    }
    #expect(policy.level == .fpsReduced)
    #expect(policy.targetFramesPerSecond == 20)
    #expect(policy.maximumDimension == 2_560)

    // Continue moderate congestion -> 20 -> 15 FPS, still preserving 2560 resolution.
    for _ in 0..<4 {
        now += .seconds(1)
        _ = policy.consume(
            availableBitrateBps: 1_200_000,
            lossFraction: 0.05,
            activeFrames: 18,
            playoutLimited: true,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: false,
            now: now
        )
    }
    #expect(policy.level == .fpsReduced)
    #expect(policy.targetFramesPerSecond == 15)
    #expect(policy.maximumDimension == 2_560)

    // L3: now at 15 FPS + sustained 5s+ severe congestion (<600 kbps + loss/playout) steps down 2560 -> 1920 -> 1600 -> 1280.
    for _ in 0..<5 {
        now += .seconds(1)
        _ = policy.consume(
            availableBitrateBps: 450_000,
            lossFraction: 0.08,
            activeFrames: 12,
            playoutLimited: true,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: false,
            now: now
        )
    }
    #expect(policy.level == .resolutionReduced)
    #expect(policy.targetFramesPerSecond == 15)
    #expect(policy.maximumDimension == 1_920)

    // Push through remaining steps and verify hard readable floor >= 1280.
    for _ in 0..<25 {
        now += .seconds(1)
        _ = policy.consume(
            availableBitrateBps: 350_000,
            lossFraction: 0.12,
            activeFrames: 10,
            playoutLimited: true,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: true,
            now: now
        )
    }
    #expect(policy.level == .resolutionReduced)
    #expect(policy.targetFramesPerSecond == 15)
    #expect(policy.maximumDimension == 1_280)

    // Recovery: 3 clean ticks restore resolution FIRST (1280 -> 1600) while keeping 15 FPS.
    for _ in 0..<3 {
        now += .seconds(1)
        _ = policy.consume(
            availableBitrateBps: 5_000_000,
            lossFraction: 0,
            activeFrames: 15,
            playoutLimited: false,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: false,
            now: now
        )
    }
    #expect(policy.maximumDimension == 1_600)
    #expect(policy.targetFramesPerSecond == 15)

    // Two more clean windows restore 1920 then 2560, still before FPS.
    for _ in 0..<6 {
        now += .seconds(1)
        _ = policy.consume(
            availableBitrateBps: 8_000_000,
            lossFraction: 0,
            activeFrames: 15,
            playoutLimited: false,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: false,
            now: now
        )
    }
    #expect(policy.maximumDimension == 2_560)
    #expect(policy.targetFramesPerSecond == 15)
    #expect(policy.level == .fpsReduced)

    // Next two clean windows restore FPS 15 -> 20 -> 30.
    for _ in 0..<6 {
        now += .seconds(1)
        _ = policy.consume(
            availableBitrateBps: 8_000_000,
            lossFraction: 0,
            activeFrames: 20,
            playoutLimited: false,
            decodeLimited: false,
            cpuLimited: false,
            thermalLimited: false,
            bandwidthStarved: false,
            now: now
        )
    }
    #expect(policy.maximumDimension == 2_560)
    #expect(policy.targetFramesPerSecond == 30)
    #expect(policy.level == .bitrateOnly)
}

@Test func progressiveAdaptiveImmediatePresetSwitchAndViewportResize() {
    var policy = WebRTCProgressiveAdaptivePolicy(
        preset: .auto,
        hostLongestEdge: 3_840,
        viewportLongestEdge: 1_920
    )
    #expect(policy.maximumDimension == 1_920)
    #expect(policy.targetFramesPerSecond == 30)
    #expect(policy.currentOutput.maxBitrateBps == 16_000_000)

    // Switch to sharp: 60 FPS, 30 Mbps, full 3840 regardless of 1920 controller window.
    let sharp = policy.updatePreferences(preset: .sharp)
    #expect(sharp.changed)
    #expect(sharp.targetFramesPerSecond == 60)
    #expect(sharp.maxBitrateBps == 30_000_000)
    #expect(sharp.maximumDimension == 3_840)

    // Switch to smooth: 60 FPS, 10 Mbps, capped to min(3840, 1920, 1920) = 1920.
    let smooth = policy.updatePreferences(preset: .smooth)
    #expect(smooth.changed)
    #expect(smooth.targetFramesPerSecond == 60)
    #expect(smooth.maxBitrateBps == 10_000_000)
    #expect(smooth.maximumDimension == 1_920)

    // Shrink controller window to 1440 physical px -> smooth adapts to 1440.
    let resized = policy.updatePreferences(viewportLongestEdge: 1_440, updateViewport: true)
    #expect(resized.changed)
    #expect(resized.maximumDimension == 1_440)
}

@Test func progressiveAdaptiveCapsBitrateOnlyOnConfirmedRelayAndRestoresOnDirect() {
    var policy = WebRTCProgressiveAdaptivePolicy(
        preset: .sharp,
        hostLongestEdge: 3_840,
        viewportLongestEdge: 2_560
    )
    var now = ContinuousClock.now
    // Startup / unknown path keeps full uncapped preset ceiling.
    #expect(policy.currentOutput.maxBitrateBps == 30_000_000)
    #expect(!policy.isRelayPath)

    // Confirmed cloud TURN relay immediately caps sharp to 12 Mbps even on an idle desktop.
    now += .seconds(1)
    let onRelayIdle = policy.consume(
        availableBitrateBps: 20_000_000,
        lossFraction: 0,
        activeFrames: 0,
        playoutLimited: false,
        decodeLimited: false,
        cpuLimited: false,
        thermalLimited: false,
        bandwidthStarved: false,
        isRelayPath: true,
        now: now
    )
    #expect(onRelayIdle.changed)
    #expect(onRelayIdle.maxBitrateBps == 12_000_000)
    #expect(policy.isRelayPath)

    // A stats tick with unknown path (`nil`) preserves the active relay cap without flickering.
    now += .seconds(1)
    let missingPath = policy.consume(
        availableBitrateBps: 20_000_000,
        lossFraction: 0,
        activeFrames: 10,
        playoutLimited: false,
        decodeLimited: false,
        cpuLimited: false,
        thermalLimited: false,
        bandwidthStarved: false,
        isRelayPath: nil,
        now: now
    )
    #expect(!missingPath.changed)
    #expect(missingPath.maxBitrateBps == 12_000_000)

    // Preset switches while on relay honor each preset's relay soft ceiling immediately.
    let autoOnRelay = policy.updatePreferences(preset: .auto)
    #expect(autoOnRelay.changed && autoOnRelay.maxBitrateBps == 8_000_000)
    let smoothOnRelay = policy.updatePreferences(preset: .smooth)
    #expect(smoothOnRelay.changed && smoothOnRelay.maxBitrateBps == 8_000_000)
    let saverOnRelay = policy.updatePreferences(preset: .saver)
    #expect(saverOnRelay.changed && saverOnRelay.maxBitrateBps == 4_000_000)
    let sharpOnRelay = policy.updatePreferences(preset: .sharp)
    #expect(sharpOnRelay.changed && sharpOnRelay.maxBitrateBps == 12_000_000)

    // Switching back to P2P direct immediately restores the uncapped 30 Mbps ceiling.
    now += .seconds(1)
    let backToDirect = policy.consume(
        availableBitrateBps: 25_000_000,
        lossFraction: 0,
        activeFrames: 10,
        playoutLimited: false,
        decodeLimited: false,
        cpuLimited: false,
        thermalLimited: false,
        bandwidthStarved: false,
        isRelayPath: false,
        now: now
    )
    #expect(backToDirect.changed)
    #expect(backToDirect.maxBitrateBps == 30_000_000)
    #expect(!policy.isRelayPath)
}

private func feed(
    _ policy: inout WebRTCProgressiveAdaptivePolicy, now: inout ContinuousClock.Instant,
    kbps: Int, loss: Double = 0, frames: Int = 30, playout: Bool = false, starved: Bool = false
) -> Int {
    now += .seconds(1)
    return policy.consume(
        availableBitrateBps: kbps * 1_000, lossFraction: loss, activeFrames: frames,
        playoutLimited: playout, decodeLimited: false, cpuLimited: false,
        thermalLimited: false, bandwidthStarved: starved, now: now
    ).targetFramesPerSecond
}

/// Recorded episode: a 5 s dip with late frames cost 30 -> 15 FPS
/// for more than three minutes although the estimate was back above 4 Mbit/s at once.
@Test func progressiveAdaptiveKeepsCadenceThroughTheRecordedJitterEpisode() {
    var policy = WebRTCProgressiveAdaptivePolicy(preset: .auto, hostLongestEdge: 1_920, viewportLongestEdge: 1_920)
    var now = ContinuousClock.now
    for kbps in [920, 533, 544, 544, 361, 816, 4_600, 4_600, 4_600, 4_600, 4_600, 12_954] {
        #expect(feed(&policy, now: &now, kbps: kbps, playout: true) == 30)
    }
    // The receiver stayed "limited" for 200 s; ample bandwidth must not cost frames.
    for _ in 0..<200 { #expect(feed(&policy, now: &now, kbps: 13_000, playout: true) == 30) }
}

@Test func progressiveAdaptiveStillReducesFramesWhenBandwidthStaysShort() {
    var policy = WebRTCProgressiveAdaptivePolicy(preset: .auto, hostLongestEdge: 1_920, viewportLongestEdge: 1_920)
    var now = ContinuousClock.now
    for _ in 0..<4 { #expect(feed(&policy, now: &now, kbps: 350, playout: true) == 30) }
    #expect(feed(&policy, now: &now, kbps: 350, playout: true) == 20)
    for _ in 0..<5 { _ = feed(&policy, now: &now, kbps: 350, playout: true) }
    #expect(policy.targetFramesPerSecond == 15)
    // Back to full cadence within seven seconds of a clean path.
    for _ in 0..<6 { _ = feed(&policy, now: &now, kbps: 6_000) }
    #expect(policy.targetFramesPerSecond == 30)
}

@Test func progressiveAdaptiveAsksForMoreProofAfterAPrematureRecovery() {
    var policy = WebRTCProgressiveAdaptivePolicy(preset: .auto, hostLongestEdge: 1_920, viewportLongestEdge: 1_920)
    var now = ContinuousClock.now
    for _ in 0..<3 { _ = feed(&policy, now: &now, kbps: 1_500, loss: 0.06) }
    #expect(policy.targetFramesPerSecond == 20)
    for _ in 0..<3 { _ = feed(&policy, now: &now, kbps: 5_000) }
    #expect(policy.targetFramesPerSecond == 30)
    for _ in 0..<3 { _ = feed(&policy, now: &now, kbps: 1_500, loss: 0.06) }
    #expect(policy.targetFramesPerSecond == 20)
    for _ in 0..<5 { #expect(feed(&policy, now: &now, kbps: 5_000) == 20) }
    #expect(feed(&policy, now: &now, kbps: 5_000) == 30)
}
