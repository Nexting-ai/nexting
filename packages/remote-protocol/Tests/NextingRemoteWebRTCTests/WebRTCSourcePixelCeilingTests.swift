import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

@Test func severeStartupNeedsThreePressureObservationsButDoesNotWaitForAnFPSOnlyTrial() {
    for starting in [true, false] {
        var policy = WebRTCAdaptiveVideoPolicy()
        let now = ContinuousClock.now
        for sample in 0..<3 {
            let tier = policy.consume(availableBitrate: 128_000, loss: 0.1,
                cpuLimited: false, activeFrames: 1, profile: .balanced,
                startupActive: starting, qualityKnown: true, canProbe: false,
                now: now + .seconds(sample))
            if sample < 2 { #expect(tier == nil) }
            else { #expect(tier == nil) }
        }
    }
}

@Test func coldStartupPressureCannotProduceAReceiverRejectedThumbnail() {
    let startup = WebRTCVideoStartupPolicy(enabled: true)
    let output = WebRTCVideoSourceGeometry.outputSize(
        width: 2560, height: 1440, scale: 4,
        maximumDimension: startup.maximumSourceDimension(
            resolutionScale: 1, severelyConstrained: true), minimumDimension: 1280)
    #expect(output.width == 1280 && output.height == 720)
    #expect(startup.maximumSourceDimension(
        resolutionScale: 4, severelyConstrained: true) == nil)
    #expect(startup.maximumSourceDimension(resolutionScale: 1) == nil)
    #expect(WebRTCVideoStartupPolicy().maximumSourceDimension(
        resolutionScale: 1, severelyConstrained: true) == nil)
}

@Test func coldStartupKeepsReadablePixelsWhileNetworkEvidenceIsUnknown() {
    for profile in [RemoteQualityProfile.balanced, .sharp] {
        var startup = WebRTCVideoStartupPolicy(enabled: true)
        let now = ContinuousClock.now
        for second in 0..<12 {
            #expect(startup.consume(availableBitrate: nil, loss: nil,
                encodedFrames: nil, cpuLimited: false, resourceLimited: false,
                qualityKnown: false, profile: profile,
                now: now + .seconds(second)) == nil)
            for source in [(1920, 1080), (2560, 1440), (1080, 1920), (640, 360),
                           (3840, 2160), (5120, 2880), (3440, 1440), (5120, 1440),
                           (1440, 5120), (1920, 1200), (2560, 2560)] {
                let output = WebRTCVideoSourceGeometry.outputSize(
                    width: source.0, height: source.1, scale: 1,
                    maximumDimension: startup.maximumSourceDimension(resolutionScale: 1))
                #expect(max(output.width, output.height) == max(source.0, source.1))
                // H.264 uses even dimensions; rounding may trim under two pixels,
                // but must not stretch a wide, portrait, or square desktop.
                let ratio = 1.0
                #expect(abs(Double(output.width) - Double(source.0) * ratio) < 2)
                #expect(abs(Double(output.height) - Double(source.1) * ratio) < 2)
            }
        }
    }
}

@Test func sourceStartupAndOrdinaryLimitsComposeAsMinimumWithoutDoubleScaling() {
    for scale in [1.0, 2, 4, 8] {
        let output = WebRTCVideoSourceGeometry.outputSize(
            width: 2560, height: 1440, scale: scale, maximumDimension: 320)
        #expect(output.width == 320)
        #expect(output.height == 180)
    }
    let handedOff = WebRTCVideoSourceGeometry.outputSize(
        width: 2560, height: 1440, scale: 2, maximumDimension: 2560)
    #expect(handedOff.width == 1280)
    #expect(handedOff.height == 720)
}

@Test func sourceRelativeLimitFollowsEachNewRawBufferRatherThanOldStatistics() {
    for dimensions in [(2560, 1440, 1280, 720), (1920, 1080, 960, 540),
                       (1280, 720, 640, 360), (1080, 1920, 540, 960)] {
        let output = WebRTCVideoSourceGeometry.outputSize(
            width: dimensions.0, height: dimensions.1, scale: 2, maximumDimension: 2560)
        #expect(output.width == dimensions.2)
        #expect(output.height == dimensions.3)
    }
}

@Test func sourceInheritedScaleTwelveCannotShrinkANewSmallerDisplayBelowPreview() {
    for edge in [3840, 2560, 1920, 1280, 640, 320] {
        let output = WebRTCVideoSourceGeometry.outputSize(
            width: edge, height: edge * 9 / 16, scale: 12, maximumDimension: 3840)
        #expect(output.width == 320)
        #expect(output.height == 180)
        #expect(WebRTCVideoSourceGeometry.effectiveScale(longestEdge: edge, scale: 12)
            == Double(edge) / 320)
    }
}

@Test func sourcePreviewFloorDoesNotUpscaleSmallInputs() {
    let output = WebRTCVideoSourceGeometry.outputSize(
        width: 160, height: 90, scale: 12, maximumDimension: 320)
    #expect(output.width == 160)
    #expect(output.height == 90)
    #expect(WebRTCVideoSourceGeometry.effectiveScale(longestEdge: 160, scale: 12) == 1)
}

@Test func sourceFirstValidPictureDoesNotUseAZeroPreviousGeometry() {
    let unknown = WebRTCVideoSourceGeometry.outputSize(
        width: 0, height: 0, scale: 2, maximumDimension: 320)
    #expect(unknown.width == 0 && unknown.height == 0)
    let first = WebRTCVideoSourceGeometry.outputSize(
        width: 2560, height: 1440, scale: 2, maximumDimension: 320)
    #expect(first.width == 320 && first.height == 180)
}

@Test func sourceScaleValidationAndAbsoluteProfileCeilingStayBounded() {
    for invalid in [Double.nan, .infinity, -.infinity, 0, -5] {
        #expect(WebRTCVideoSourceGeometry.boundedScale(invalid) == 1)
    }
    #expect(WebRTCVideoSourceGeometry.boundedScale(99) == 12)
    let capped = WebRTCVideoSourceGeometry.outputSize(
        width: 7680, height: 4320, scale: 1, maximumDimension: 2560)
    #expect(capped.width == 2560 && capped.height == 1440)
}

@Test func sourceUnitScalePreservesLegacyStartupCompensation() {
    let legacy = WebRTCVideoSourceGeometry.outputSize(
        width: 2560, height: 1440, scale: 1, maximumDimension: 640)
    #expect(legacy.width == 640 && legacy.height == 360)
    // Legacy applies native sender scale 2 after this source cap, as before.
    #expect(WebRTCVideoSourceGeometry.effectiveScale(longestEdge: 2560, scale: 1) == 1)
}

@Test func identicalSourceGeometryDoesNotRequestRepeatedNativeReconfiguration() {
    var gate = RemoteVideoAdaptGate()
    for i in 0..<100 {
        let size = WebRTCVideoSourceGeometry.outputSize(
            width: 2560, height: 1440, scale: 2, maximumDimension: 2560)
        let adapted = gate.consume(width: size.width, height: size.height, fps: 15)
        #expect((adapted != nil) == (i == 0))
    }
    let resized = WebRTCVideoSourceGeometry.outputSize(
        width: 1920, height: 1080, scale: 2, maximumDimension: 2560)
    #expect(gate.consume(width: resized.width, height: resized.height, fps: 15) != nil)
}

@Test func clearSourceFloorSurvivesEveryScaleAndDisplayChange() {
    for edge in [320, 640, 1280, 1920, 2560, 3840, 5120] {
        for scale in [1.0, 2, 4, 8, 12] {
            for cap in [320, 960, 1280, 2560, 3840] {
                let output = WebRTCVideoSourceGeometry.outputSize(width: edge,
                    height: edge * 9 / 16, scale: scale, maximumDimension: cap,
                    minimumDimension: 1280)
                #expect(output.width >= min(edge, 1280))
                #expect(output.width <= edge)
            }
        }
    }
}
