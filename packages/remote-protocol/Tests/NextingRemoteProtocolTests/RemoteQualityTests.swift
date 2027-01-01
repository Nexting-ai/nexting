import Testing

@testable import NextingRemoteProtocol

@Test
func qualityProfilesExposeStableProductIntent() {
    #expect(RemoteQualityProfile.responsive.targetFramesPerSecond == 60)
    #expect(RemoteQualityProfile.responsive.maximumDimension == 1_280)
    #expect(RemoteQualityProfile.responsive.maximumBitrateBps == 8_000_000)
    #expect(RemoteQualityProfile.balanced.targetFramesPerSecond == 30)
    #expect(RemoteQualityProfile.balanced.maximumDimension == 2_560)
    #expect(RemoteQualityProfile.balanced.maximumBitrateBps == 16_000_000)
    #expect(RemoteQualityProfile.sharp.targetFramesPerSecond == 60)
    #expect(RemoteQualityProfile.sharp.maximumDimension == 3_840)
    #expect(RemoteQualityProfile.sharp.maximumBitrateBps == 24_000_000)
}

@Test
func captureRetainsNativePixelsOnlyWithinTheSelectedCeiling() {
    let balanced = RemoteQualityProfile.balanced.capturePixelSize(
        width: 3_024,
        height: 1_964
    )
    #expect(balanced.width == 2_560)
    #expect(balanced.height == 1_662)

    let sharp = RemoteQualityProfile.sharp.capturePixelSize(
        width: 3_024,
        height: 1_964
    )
    #expect(sharp.width == 3_024)
    #expect(sharp.height == 1_964)
}

@Test
func responsiveStillCapsTheLongEdge() {
    let size = RemoteQualityProfile.responsive.capturePixelSize(
        width: 3_024,
        height: 1_964
    )
    #expect(size.width == 1_280)
    #expect(size.height == 831)
}

@Test
func fiveKDisplayRespectsBalancedAndSharpCaptureCeilings() {
    let balanced = RemoteQualityProfile.balanced.capturePixelSize(
        width: 5_120,
        height: 2_880
    )
    #expect(balanced.width == 2_560)
    #expect(balanced.height == 1_440)

    let sharp = RemoteQualityProfile.sharp.capturePixelSize(
        width: 5_120,
        height: 2_880
    )
    #expect(sharp.width == 3_840)
    #expect(sharp.height == 2_160)
}

@Test
func adaptivePolicyDegradesQuicklyAndRecoversConservatively() throws {
    let degraded = try RemoteAdaptiveQualityPolicy.recommend(
        current: .sharp,
        snapshot: .init(
            roundTripTimeMs: 180,
            packetLossFraction: 0.08,
            availableOutgoingBitrateBps: 2_000_000,
            decoderQueueDepth: 4
        ),
        consecutiveHealthySamples: 0
    )
    #expect(degraded.profile == .balanced)
    #expect(degraded.reason == .networkPressure)

    let recovering = try RemoteAdaptiveQualityPolicy.recommend(
        current: .balanced,
        snapshot: .init(
            roundTripTimeMs: 24,
            packetLossFraction: 0.002,
            availableOutgoingBitrateBps: 40_000_000,
            decoderQueueDepth: 0
        ),
        consecutiveHealthySamples: 5
    )
    #expect(recovering.profile == .sharp)
    #expect(recovering.reason == .sustainedHeadroom)
}

@Test
func adaptivePolicyRejectsNonFiniteOrImpossibleMetrics() {
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteAdaptiveQualityPolicy.recommend(
            current: .responsive,
            snapshot: .init(
                roundTripTimeMs: .nan,
                packetLossFraction: 0,
                availableOutgoingBitrateBps: 4_000_000,
                decoderQueueDepth: 0
            ),
            consecutiveHealthySamples: 0
        )
    }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteAdaptiveQualityPolicy.recommend(
            current: .responsive,
            snapshot: .init(
                roundTripTimeMs: 10,
                packetLossFraction: 1.1,
                availableOutgoingBitrateBps: 4_000_000,
                decoderQueueDepth: 0
            ),
            consecutiveHealthySamples: 0
        )
    }
}

@Test
func phoneSessionsHonorExplicitQualityAndDefaultToAutomatic() {
    #expect(RemotePhoneQualityPolicy.resolved(storedRaw: nil) == .balanced)
    #expect(RemotePhoneQualityPolicy.resolved(storedRaw: "sharp") == .sharp)
    #expect(RemotePhoneQualityPolicy.resolved(storedRaw: "balanced") == .balanced)
    #expect(
        RemotePhoneQualityPolicy.resolved(storedRaw: "responsive") == .responsive
    )
    #expect(RemotePhoneQualityPolicy.resolved(storedRaw: "unknown") == .balanced)
}

@Test
func decodedFrameNoticesAreFirstFrameAndSizeChangesOnly() {
    var notice = RemoteDecodedFrameNoticeState()
    let first = notice.consume(width: 1_920, height: 1_080)
    let sameAfterFirst = notice.consume(width: 1_920, height: 1_080)
    let stillSame = notice.consume(width: 1_920, height: 1_080)
    let resized = notice.consume(width: 1_280, height: 720)
    let sameAfterResize = notice.consume(width: 1_280, height: 720)
    #expect(first)
    #expect(!sameAfterFirst)
    #expect(!stillSame)
    #expect(resized)
    #expect(!sameAfterResize)
}

@Test func rejectedSizeDoesNotConsumeMetadataBeforeASmallDisplayBecomesActive() {
    var notice = RemoteDecodedFrameNoticeState()
    let rejectedFirst = notice.consume(width: 320, height: 180, accepted: false)
    #expect(!rejectedFirst)
    #expect(!notice.hasNotifiedFirstFrame)
    let clear = notice.consume(width: 1920, height: 1080)
    let rejectedSmall = notice.consume(width: 640, height: 480, accepted: false)
    #expect(clear && !rejectedSmall)
    #expect(notice.lastWidth == 1920)
    // The display ACK makes this real small desktop eligible. Its unchanged
    // decode dimensions still need a fresh metadata notice.
    let acceptedSmall = notice.consume(width: 640, height: 480)
    let duplicateSmall = notice.consume(width: 640, height: 480)
    #expect(acceptedSmall && !duplicateSmall)
}

@Test
func captureCeilingsNeverUpscaleAndBoundBothPortraitAndLockedCanvasAxes() {
    for profile in RemoteQualityProfile.allCases {
        let small = profile.capturePixelSize(width: 640, height: 360)
        #expect(small.width == 640)
        #expect(small.height == 360)
        let portrait = profile.capturePixelSize(width: 3_000, height: 6_000)
        #expect(portrait.height == profile.maximumDimension)
        #expect(portrait.width == profile.maximumDimension / 2)
        let landscape = profile.capturePixelSize(width: 6_000, height: 3_000)
        // Capture locks each axis to the largest selected-screen dimension.
        let lockedWidth = max(portrait.width, landscape.width)
        let lockedHeight = max(portrait.height, landscape.height)
        #expect(lockedWidth == profile.maximumDimension)
        #expect(lockedHeight == profile.maximumDimension)
    }
}

@Test
func adaptiveQualityPresetsExposeFourTiersAndViewportMatching() {
    #expect(RemoteVideoQualityPreset.auto.targetFramesPerSecond == 30)
    #expect(RemoteVideoQualityPreset.auto.maximumBitrateBps == 16_000_000)
    #expect(RemoteVideoQualityPreset.auto.relayMaximumBitrateBps == 8_000_000)
    #expect(RemoteVideoQualityPreset.auto.maximumDimension == 2_560)
    #expect(RemoteVideoQualityPreset.saver.targetFramesPerSecond == 30)
    #expect(RemoteVideoQualityPreset.saver.maximumBitrateBps == 4_000_000)
    #expect(RemoteVideoQualityPreset.saver.relayMaximumBitrateBps == 4_000_000)
    #expect(RemoteVideoQualityPreset.saver.maximumDimension == 1_600)
    #expect(RemoteVideoQualityPreset.smooth.targetFramesPerSecond == 60)
    #expect(RemoteVideoQualityPreset.smooth.maximumBitrateBps == 10_000_000)
    #expect(RemoteVideoQualityPreset.smooth.relayMaximumBitrateBps == 8_000_000)
    #expect(RemoteVideoQualityPreset.smooth.maximumDimension == 1_920)
    #expect(RemoteVideoQualityPreset.sharp.targetFramesPerSecond == 60)
    #expect(RemoteVideoQualityPreset.sharp.maximumBitrateBps == 30_000_000)
    #expect(RemoteVideoQualityPreset.sharp.relayMaximumBitrateBps == 12_000_000)
    #expect(RemoteVideoQualityPreset.sharp.maximumDimension == 3_840)

    #expect(RemoteVideoQualityPreset.sharp.effectiveMaximumBitrateBps(isRelay: false) == 30_000_000)
    #expect(RemoteVideoQualityPreset.sharp.effectiveMaximumBitrateBps(isRelay: true) == 12_000_000)
    #expect(RemoteVideoQualityPreset.auto.effectiveMaximumBitrateBps(isRelay: false) == 16_000_000)
    #expect(RemoteVideoQualityPreset.auto.effectiveMaximumBitrateBps(isRelay: true) == 8_000_000)

    // Option A: auto/saver/smooth cap by min(host, controllerViewport, presetMax) without upscaling.
    #expect(RemoteVideoQualityPreset.auto.effectiveMaximumDimension(hostLongestEdge: 3_840, viewportLongestEdge: 1_920) == 1_920)
    #expect(RemoteVideoQualityPreset.auto.effectiveMaximumDimension(hostLongestEdge: 1_366, viewportLongestEdge: 2_560) == 1_366)
    #expect(RemoteVideoQualityPreset.auto.effectiveMaximumDimension(hostLongestEdge: 3_840, viewportLongestEdge: 3_840) == 2_560)
    #expect(RemoteVideoQualityPreset.saver.effectiveMaximumDimension(hostLongestEdge: 3_840, viewportLongestEdge: 2_560) == 1_600)
    // Sharp ignores smaller controller window to preserve native clarity up to 4K.
    #expect(RemoteVideoQualityPreset.sharp.effectiveMaximumDimension(hostLongestEdge: 3_840, viewportLongestEdge: 1_440) == 3_840)
    #expect(RemoteVideoQualityPreset.sharp.effectiveMaximumDimension(hostLongestEdge: 2_560, viewportLongestEdge: 1_440) == 2_560)

    // L3 extreme-congestion ladder always holds the >= 1280 readable floor when cap >= 1280.
    #expect(RemoteVideoQualityPreset.auto.adaptiveResolutionLadder(effectiveCap: 2_560) == [2_560, 1_920, 1_600, 1_280])
    #expect(RemoteVideoQualityPreset.sharp.adaptiveResolutionLadder(effectiveCap: 3_840) == [3_840, 2_560, 1_920, 1_600, 1_280])
    #expect(RemoteVideoQualityPreset.auto.adaptiveResolutionLadder(effectiveCap: 1_000) == [1_000])
}
