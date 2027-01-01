import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private let start = ContinuousClock.now
private func at(_ seconds: Int) -> ContinuousClock.Instant { start + .seconds(seconds) }

@Test
func h264SessionsNeverRunTheHostCodecPolicy() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h264)
    for second in 0..<20 {
        #expect(policy.consume(negotiated: .h264, encoderInputs: 30, encoderOutputs: 0,
                               hevcInitFailures: 1, now: at(second)) == nil)
    }
    #expect(policy.consume(receiverFallback: .decoderFailed) == nil)
    #expect(policy.preferred == .h264)
}

@Test
func hevcEncoderInitializationFailureFallsBackOnce() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    #expect(policy.consume(negotiated: .h264, encoderInputs: 0, encoderOutputs: 0,
                           hevcInitFailures: 1, now: at(0)) == .encoderInitFailed)
    #expect(policy.preferred == .h264)
    #expect(policy.consume(negotiated: .h264, encoderInputs: 0, encoderOutputs: 0,
                           hevcInitFailures: 1, now: at(1)) == nil)
}

@Test
func answerWithoutH265IsRecordedAsNotNegotiated() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    #expect(policy.consume(negotiated: nil, encoderInputs: 0, encoderOutputs: 0,
                           hevcInitFailures: 0, now: at(0)) == nil)
    #expect(policy.consume(negotiated: .h264, encoderInputs: 30, encoderOutputs: 30,
                           hevcInitFailures: 0, now: at(1)) == .notNegotiated)
    #expect(!RemoteVideoCodecFallbackReason.notNegotiated.disablesDeviceForProcess)
}

@Test
func hevcEncoderWithoutAFirstPictureFallsBackAfterTheWindow() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    for second in 0..<5 {
        #expect(policy.consume(negotiated: .h265, encoderInputs: 30, encoderOutputs: 0,
                               hevcInitFailures: 0, now: at(second)) == nil)
    }
    #expect(policy.consume(negotiated: .h265, encoderInputs: 30, encoderOutputs: 0,
                           hevcInitFailures: 0, now: at(5)) == .encoderNoOutput)
}

@Test
func hevcEncoderStallAfterProgressEndsHEVCOnlyForTheSession() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    #expect(policy.consume(negotiated: .h265, encoderInputs: 30, encoderOutputs: 30,
                           hevcInitFailures: 0, now: at(0)) == nil)
    var reason: RemoteVideoCodecFallbackReason?
    for second in 1...6 where reason == nil {
        reason = policy.consume(negotiated: .h265, encoderInputs: 30, encoderOutputs: 0,
                                hevcInitFailures: 0, now: at(second))
    }
    #expect(reason == .encoderStalled)
    #expect(reason?.disablesDeviceForProcess == false)
}

@Test
func idleOrSparseInputIsNotAnEncoderFailure() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    // A static desktop submits no frames; nothing is expected from the encoder.
    for second in 0..<30 {
        #expect(policy.consume(negotiated: .h265, encoderInputs: 0, encoderOutputs: 0,
                               hevcInitFailures: 0, now: at(second)) == nil)
    }
    // Two inputs across a long window are not enough evidence.
    #expect(policy.consume(negotiated: .h265, encoderInputs: 1, encoderOutputs: 0,
                           hevcInitFailures: 0, now: at(30)) == nil)
    #expect(policy.consume(negotiated: .h265, encoderInputs: 1, encoderOutputs: 0,
                           hevcInitFailures: 0, now: at(40)) == nil)
    // Progress resets the window.
    #expect(policy.consume(negotiated: .h265, encoderInputs: 5, encoderOutputs: 1,
                           hevcInitFailures: 0, now: at(41)) == nil)
    #expect(policy.preferred == .h265)
}

@Test
func silentHEVCEncoderWithoutCodecStatisticsStillFallsBack() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    var reason: RemoteVideoCodecFallbackReason?
    for second in 0...5 where reason == nil {
        reason = policy.consume(negotiated: nil, encoderInputs: 30, encoderOutputs: 0,
                                hevcInitFailures: 0, now: at(second))
    }
    #expect(reason == .encoderNoOutput)
}

@Test
func controllerTreatsUnnamedCodecWithHEVCDecoderInputAsHEVC() {
    var policy = WebRTCControllerVideoCodecPolicy()
    var reason: RemoteVideoCodecFallbackReason?
    for second in 0...4 where reason == nil {
        reason = policy.consume(negotiated: nil, decoderInputs: 2, decoderOutputs: 0, now: at(second))
    }
    #expect(reason == .decoderFailed)
    #expect(policy.pendingFallback(negotiated: nil) == .decoderFailed)
}

@Test
func controllerDecoderFailureReachesTheHostOnce() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    #expect(policy.consume(receiverFallback: nil) == nil)
    #expect(policy.consume(receiverFallback: .decoderFailed) == .decoderFailed)
    #expect(policy.consume(receiverFallback: .decoderFailed) == nil)
    #expect(policy.preferred == .h264)
}

@Test
func controllerRequestsFallbackWhenTheHEVCDecoderNeverOutputs() {
    var policy = WebRTCControllerVideoCodecPolicy()
    for second in 0..<4 {
        #expect(policy.consume(negotiated: .h265, decoderInputs: 2, decoderOutputs: 0, now: at(second)) == nil)
    }
    #expect(policy.consume(negotiated: .h265, decoderInputs: 2, decoderOutputs: 0, now: at(4)) == .decoderFailed)
    #expect(policy.pendingFallback(negotiated: .h265) == .decoderFailed)
    // The request disappears once H.264 arrives; it is never re-reported.
    #expect(policy.pendingFallback(negotiated: .h264) == nil)
    #expect(policy.consume(negotiated: .h265, decoderInputs: 2, decoderOutputs: 0, now: at(9)) == nil)
}

@Test
func controllerStallAfterDecodedPicturesIsSessionOnly() {
    var policy = WebRTCControllerVideoCodecPolicy()
    #expect(policy.consume(negotiated: .h265, decoderInputs: 30, decoderOutputs: 30, now: at(0)) == nil)
    var reason: RemoteVideoCodecFallbackReason?
    for second in 1...6 where reason == nil {
        reason = policy.consume(negotiated: .h265, decoderInputs: 3, decoderOutputs: 0, now: at(second))
    }
    #expect(reason == .decoderStalled)
}

@Test
func framesWaitingForAKeyframeAndH264StreamsNeverRequestFallback() {
    var policy = WebRTCControllerVideoCodecPolicy()
    // Lost packets: nothing reaches the decoder, so it is not decoder evidence.
    for second in 0..<20 {
        #expect(policy.consume(negotiated: .h265, decoderInputs: 0, decoderOutputs: 0, now: at(second)) == nil)
    }
    for second in 20..<40 {
        #expect(policy.consume(negotiated: .h264, decoderInputs: 5, decoderOutputs: 0, now: at(second)) == nil)
    }
    #expect(policy.fallbackReason == nil)
}

@Test
func receiverFeedbackCarriesAStickyCodecFallbackPromptly() {
    var policy = WebRTCReceiverResourcePolicy()
    let first = policy.consume(averageDecodeTimeMs: 2, decodedFrames: 30, intervalSeconds: 1,
                               thermalLimited: false, now: at(0))
    #expect(first?.codecFallback == nil)
    // A newly requested fallback is a change: sent on the next 1 s tick.
    let requested = policy.consume(averageDecodeTimeMs: nil, decodedFrames: 0, intervalSeconds: 1,
                                   thermalLimited: false, codecFallback: .decoderFailed, now: at(1))
    #expect(requested?.codecFallbackReason == .decoderFailed)
    let repeated = policy.consume(averageDecodeTimeMs: nil, decodedFrames: 0, intervalSeconds: 1,
                                  thermalLimited: false, codecFallback: .decoderFailed, now: at(6))
    #expect(repeated?.codecFallbackReason == .decoderFailed)
}

@Test
func statisticsReportTheVideoStreamCodec() {
    var parser = WebRTCStatisticsParser()
    let reports = [
        WebRTCStatistic(id: "OT1", type: "outbound-rtp", timestampUs: 1_000_000,
                        values: ["kind": .string("video"), "codecId": .string("COT01_98")]),
        WebRTCStatistic(id: "COT01_98", type: "codec", values: ["mimeType": .string("video/H265")]),
        WebRTCStatistic(id: "COT01_96", type: "codec", values: ["mimeType": .string("video/H264")]),
    ]
    let sample = parser.parse(reports)
    #expect(sample.videoCodec == .h265)
    #expect(sample.diagnosticRecord.fields["videoCodec"] == "h265")
    #expect(sample.diagnosticRecord.fields.count <= 32)
    var fresh = WebRTCStatisticsParser()
    let unknown = fresh.parse([reports[0]])
    #expect(unknown.videoCodec == nil)
    #expect(unknown.diagnosticRecord.fields["videoCodec"] == nil)
}

@Test
func codecDiagnosticsAreExportedWithBoundedValues() {
    for codec in RemoteVideoCodec.allCases {
        #expect(RemoteDiagnosticExport.enums["videoCodec"]?.contains(codec.rawValue) == true)
    }
    for reason in RemoteVideoCodecFallbackReason.allCases {
        #expect(RemoteDiagnosticExport.enums["videoCodecFallback"]?.contains(reason.rawValue) == true)
    }
}

@Test
func encoderFactoryListsHEVCOnlyForHEVCSessions() {
    let inner = ListingEncoderFactory()
    let plain = FrameMarkerVideoEncoderFactory(inner: inner, tracker: .init())
    #expect(!plain.supportedCodecs().contains { $0.name == "H265" })
    let hevc = FrameMarkerVideoEncoderFactory(inner: inner, tracker: .init(), offersHEVC: true)
    #expect(hevc.supportedCodecs().filter { $0.name == "H265" }.count == 1)
    #expect(hevc.supportedCodecs().first?.name == "H264")
}

@Test
func hevcEncoderCreationFailureCountsAsInitializationFailure() {
    let counters = WebRTCVideoCodecCounters()
    let factory = FrameMarkerVideoEncoderFactory(inner: ListingEncoderFactory(), tracker: .init(),
                                                 offersHEVC: true, codecCounters: counters)
    #expect(factory.createEncoder(WebRTCVideoCodecSupport.hevcEncoderCodecInfo()) == nil)
    #expect(counters.snapshot(.h265).encoderInitFailures == 1)
    #expect(counters.snapshot(.h264).encoderInitFailures == 0)
}

@Test
func learnedHealthDisablesOnlyTheFailedSide() {
    let health = WebRTCVideoCodecHealth()
    health.record(.encoderStalled)
    health.record(.decoderStalled)
    health.record(.notNegotiated)
    #expect(health.encoderFailure == nil && health.decoderFailure == nil)
    health.record(.decoderFailed)
    #expect(health.decoderFailure == .decoderFailed && health.encoderFailure == nil)
    health.record(.encoderNoOutput)
    health.record(.encoderInitFailed)
    #expect(health.encoderFailure == .encoderNoOutput)
}

private final class ListingEncoderFactory: NSObject, LKRTCVideoEncoderFactory, @unchecked Sendable {
    func createEncoder(_ info: LKRTCVideoCodecInfo) -> (any LKRTCVideoEncoder)? { nil }
    func supportedCodecs() -> [LKRTCVideoCodecInfo] {
        [LKRTCVideoCodecInfo(name: "H264", parameters: ["profile-level-id": "640c34"]), LKRTCVideoCodecInfo(name: "VP8")]
    }
}

@Test func severelyLateButStillProducingHEVCFallsBackOnceForThisSessionOnly() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    #expect(policy.consume(negotiated: .h265, encoderInputs: 13, encoderOutputs: 13,
        hevcInitFailures: 0, averageEncodeMs: 1156, now: at(0)) == nil)
    #expect(policy.consume(negotiated: .h265, encoderInputs: 6, encoderOutputs: 6,
        hevcInitFailures: 0, averageEncodeMs: 1450, now: at(4)) == .encoderStalled)
    #expect(policy.preferred == .h264)
    #expect(policy.fallbackReason?.disablesDeviceForProcess == false)
    #expect(policy.consume(negotiated: .h265, encoderInputs: 16, encoderOutputs: 16,
        hevcInitFailures: 0, averageEncodeMs: 1143, now: at(7)) == nil)
}

@Test func lateEvidenceCannotSurviveQuietMissingOrRecoveredSamples() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    for (i, ms) in [150.0, 10, 200, nil, 170, .nan, 220, .infinity, 250].enumerated() {
        #expect(policy.consume(negotiated: .h265, encoderInputs: 5, encoderOutputs: 5,
            hevcInitFailures: 0, averageEncodeMs: ms, now: at(i)) == nil)
    }
    #expect(policy.consume(negotiated: .h265, encoderInputs: 1, encoderOutputs: 1,
        hevcInitFailures: 0, averageEncodeMs: 600, now: at(9)) == nil)
    #expect(policy.consume(negotiated: .h265, encoderInputs: 5, encoderOutputs: 5,
        hevcInitFailures: 0, averageEncodeMs: 600, now: at(10)) == nil)
    policy.resetDelayEvidence()
    #expect(policy.consume(negotiated: .h265, encoderInputs: 5, encoderOutputs: 5,
        hevcInitFailures: 0, averageEncodeMs: 600, now: at(11)) == nil)
    #expect(policy.preferred == .h265)
}

@Test func aSuspendedSamplerCannotCombineOldAndNewSlowWindows() {
    var policy = WebRTCHostVideoCodecPolicy(preferred: .h265)
    for second in [0, 6] {
        #expect(policy.consume(negotiated: .h265, encoderInputs: 8, encoderOutputs: 1,
            hevcInitFailures: 0, averageEncodeMs: 700, now: at(second)) == nil)
    }
    #expect(policy.consume(negotiated: .h265, encoderInputs: 5, encoderOutputs: 1,
        hevcInitFailures: 0, averageEncodeMs: 150, now: at(7)) == .encoderStalled)
}
