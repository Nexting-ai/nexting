import Foundation
import Testing
import NextingRemoteProtocol

@Test(arguments: [
    ("H264", RemoteVideoCodec.h264), ("h264", .h264), ("video/H264", .h264),
    ("H265", .h265), ("video/H265", .h265), ("HEVC", .h265),
])
func videoCodecParsesSdpNamesAndStatisticsMimeTypes(_ name: String, _ expected: RemoteVideoCodec) {
    #expect(RemoteVideoCodec(codecName: name) == expected)
}

@Test(arguments: ["VP8", "video/AV1", "rtx", "flexfec-03", ""])
func unrelatedCodecsAreNotMapped(_ name: String) {
    #expect(RemoteVideoCodec(codecName: name) == nil)
}

@Test(arguments: [
    (true, true, true, RemoteVideoCodec.h265),
    // Old controller without the advertisement.
    (false, true, true, .h264),
    // A decoder failure could not be reported without receiver feedback.
    (true, false, true, .h264),
    // Host without a usable hardware HEVC encoder (or after a learned failure).
    (true, true, false, .h264),
    (false, false, false, .h264),
])
func hostChoosesHEVCOnlyWhenBothSidesAndTheFeedbackChannelSupportIt(
    _ decodes: Bool, _ feedback: Bool, _ encodes: Bool, _ expected: RemoteVideoCodec
) {
    #expect(RemoteVideoCodecNegotiation.select(
        controllerDecodesHEVC: decodes, controllerReportsFeedback: feedback, hostEncodesHEVC: encodes) == expected)
}

@Test
func h264SessionsNeverOfferH265AndKeepPreHEVCOrder() {
    let names = ["VP8", "H265", "rtx", "H264", "VP9", "H264", "AV1"]
    let ordered = RemoteVideoCodecNegotiation.orderedCodecNames(names, preferred: .h264).map { names[$0] }
    #expect(ordered == ["H264", "H264", "VP8", "rtx", "VP9", "AV1"])
}

@Test
func hevcSessionsOfferH265FirstWithH264AsTheInSessionFallback() {
    let names = ["H264", "rtx", "H264", "VP8", "H265", "red"]
    let ordered = RemoteVideoCodecNegotiation.orderedCodecNames(names, preferred: .h265).map { names[$0] }
    #expect(ordered == ["H265", "H264", "H264", "rtx", "VP8", "red"])
}

@Test
func codecFallbackRoundTripsThroughReceiverFeedback() throws {
    let report = RemoteVideoReceiverFeedback(sequence: 3, decodePressure: .normal, thermalLimited: false,
                                             codecFallback: RemoteVideoCodecFallbackReason.decoderFailed.rawValue)
    let data = try RemoteVideoFeedbackCodec.encode(.report(report), latestOnly: true)
    #expect(data.count <= RemoteVideoFeedbackCodec.maximumBytes)
    guard case .report(let decoded) = try RemoteVideoFeedbackCodec.decode(data) else {
        Issue.record("Expected report"); return
    }
    #expect(decoded.codecFallbackReason == .decoderFailed)
}

@Test
func reportsWithoutTheFieldAndUnknownReasonsStayCompatible() throws {
    let prefix = Data([0x4e, 0x56, 0x52, 0x31])
    let legacy = prefix + Data(#"{"type":"video.receiver.report.v1","feedback":{"sequence":1,"decodePressure":"normal","thermalLimited":false}}"#.utf8)
    guard case .report(let old) = try RemoteVideoFeedbackCodec.decode(legacy) else {
        Issue.record("Expected legacy report"); return
    }
    #expect(old.codecFallback == nil && old.codecFallbackReason == nil)
    let future = prefix + Data(#"{"type":"video.receiver.report.v1","feedback":{"sequence":2,"decodePressure":"normal","thermalLimited":false,"codecFallback":"future_reason"}}"#.utf8)
    guard case .report(let next) = try RemoteVideoFeedbackCodec.decode(future) else {
        Issue.record("Expected future report"); return
    }
    // An unknown label must still leave HEVC rather than fail the session.
    #expect(next.codecFallbackReason == .decoderFailed)
}

@Test
func onlyRepeatableDeviceFailuresDisableHEVCForTheProcess() {
    #expect(Set(RemoteVideoCodecFallbackReason.allCases.filter(\.disablesDeviceForProcess))
        == [.encoderInitFailed, .encoderNoOutput, .decoderFailed])
}
