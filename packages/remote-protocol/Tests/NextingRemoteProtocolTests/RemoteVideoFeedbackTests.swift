import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test
func videoReceiverFeedbackRoundTripsDeliveryFieldsUsedToCapTheSender() throws {
    let message = RemoteVideoFeedbackMessage.report(.init(
        sequence: 4, decodePressure: .normal, thermalLimited: false,
        playoutPressure: .limited, receivedKbps: 20, decodedFrames: 0
    ))
    let data = try RemoteVideoFeedbackCodec.encode(message)
    #expect(data.count <= RemoteVideoFeedbackCodec.maximumBytes)
    #expect(try RemoteVideoFeedbackCodec.decode(data) == message)
}

@Test
func videoReceiverFeedbackRoundTripsAllPressureStatesAndSequenceBoundaries() throws {
    let request = try RemoteVideoFeedbackCodec.encode(.request)
    #expect(RemoteVideoFeedbackCodec.isFeedbackFrame(request))
    #expect(try RemoteVideoFeedbackCodec.decode(request) == .request)
    for pressure in [RemoteVideoResourcePressure.unknown, .normal, .limited] {
        for thermalLimited in [false, true] {
            for sequence in [UInt64(1), RemoteInputEpoch.maximumSafeInteger] {
                let message = RemoteVideoFeedbackMessage.report(.init(
                    sequence: sequence, decodePressure: pressure, thermalLimited: thermalLimited
                ))
                let data = try RemoteVideoFeedbackCodec.encode(message)
                #expect(data.count <= RemoteVideoFeedbackCodec.maximumBytes)
                #expect(RemoteVideoFeedbackCodec.isFeedbackFrame(data))
                #expect(try RemoteVideoFeedbackCodec.decode(data) == message)
            }
        }
    }
}

@Test
func videoReceiverFeedbackRejectsInvalidSequencesOnBothEncodingAndDecoding() {
    for sequence in [UInt64(0), RemoteInputEpoch.maximumSafeInteger + 1, UInt64.max] {
        #expect(throws: RemoteWireError.invalidValue) {
            try RemoteVideoFeedbackCodec.encode(.report(.init(
                sequence: sequence, decodePressure: .unknown, thermalLimited: false
            )))
        }
        let data = feedbackWire("""
            {"type":"video.receiver.report.v1","feedback":{"sequence":\(sequence),"decodePressure":"unknown","thermalLimited":false}}
            """)
        #expect(throws: RemoteWireError.invalidValue) {
            try RemoteVideoFeedbackCodec.decode(data)
        }
    }
    for sequence in ["-1", "1.5", "\"1\"", "null"] {
        #expect(throws: (any Error).self) {
            try RemoteVideoFeedbackCodec.decode(feedbackWire("""
                {"type":"video.receiver.report.v1","feedback":{"sequence":\(sequence),"decodePressure":"normal","thermalLimited":false}}
                """))
        }
    }
}

@Test
func videoReceiverFeedbackRejectsMalformedEnvelopesAndResourceValues() {
    for json in [
        "{", "{}",
        #"{"type":"video.receiver.report.v2","feedback":{"sequence":1,"decodePressure":"normal","thermalLimited":false}}"#,
        #"{"type":"video.receiver.report.v1"}"#,
        #"{"type":"video.receiver.request.v1","feedback":{"sequence":1,"decodePressure":"normal","thermalLimited":false}}"#,
        #"{"type":"video.receiver.report.v1","feedback":{"sequence":1,"decodePressure":"healthy","thermalLimited":false}}"#,
        #"{"type":"video.receiver.report.v1","feedback":{"sequence":1,"decodePressure":null,"thermalLimited":false}}"#,
        #"{"type":"video.receiver.report.v1","feedback":{"sequence":1,"thermalLimited":false}}"#,
        #"{"type":"video.receiver.report.v1","feedback":{"sequence":1,"decodePressure":"unknown","thermalLimited":0}}"#,
        #"{"type":"video.receiver.report.v1","feedback":{"sequence":1,"decodePressure":"normal"}}"#,
    ] {
        #expect(throws: (any Error).self) {
            try RemoteVideoFeedbackCodec.decode(feedbackWire(json))
        }
    }
}

@Test
func videoReceiverFeedbackBoundsIncludeThePrefixAndAcceptExactlyTheLimit() throws {
    var atLimit = try RemoteVideoFeedbackCodec.encode(.request)
    atLimit.append(Data(repeating: 0x20, count: RemoteVideoFeedbackCodec.maximumBytes - atLimit.count))
    #expect(atLimit.count == 512)
    #expect(try RemoteVideoFeedbackCodec.decode(atLimit) == .request)
    #expect(throws: RemoteWireError.messageTooLarge) {
        try RemoteVideoFeedbackCodec.decode(atLimit + Data([0x20]))
    }
}

@Test
func videoReceiverFeedbackRoutingRequiresTheFullExactPrefix() throws {
    for data in [Data(), Data("N".utf8), Data("NVR".utf8), Data("NVR2{}".utf8), Data("nvr1{}".utf8)] {
        #expect(!RemoteVideoFeedbackCodec.isFeedbackFrame(data))
        #expect(throws: RemoteWireError.invalidValue) {
            try RemoteVideoFeedbackCodec.decode(data)
        }
    }
    let truncated = Data("NVR1".utf8)
    #expect(RemoteVideoFeedbackCodec.isFeedbackFrame(truncated))
    #expect(throws: (any Error).self) {
        try RemoteVideoFeedbackCodec.decode(truncated)
    }
    for input in [
        RemoteInputEvent.pointerMove(sequence: 1, dx: 2, dy: 3),
        .button(sequence: 2, button: .left, isDown: true),
    ] {
        #expect(!RemoteVideoFeedbackCodec.isFeedbackFrame(try RemoteInputCodec.encode(input)))
    }
    #expect(!RemoteVideoFeedbackCodec.isFeedbackFrame(
        try RemoteHostMessageCodec.encode(.controlReady(inputEpoch: 1))
    ))
}

private func feedbackWire(_ json: String) -> Data {
    Data("NVR1".utf8) + Data(json.utf8)
}

@Test func videoFeedbackPreservesPlayoutPressureWithoutChangingLegacyEnvelope() throws {
    let data = feedbackWire(#"{"type":"video.receiver.report.v1","feedback":{"sequence":1,"decodePressure":"normal","thermalLimited":false,"playoutPressure":"limited"}}"#)
    let decoded = try RemoteVideoFeedbackCodec.decode(data)
    let roundTrip = try RemoteVideoFeedbackCodec.encode(decoded)
    let object = try #require(JSONSerialization.jsonObject(with: roundTrip.dropFirst(4)) as? [String: Any])
    let feedback = try #require(object["feedback"] as? [String: Any])
    #expect(feedback["playoutPressure"] as? String == "limited")
    #expect(feedback["decodePressure"] as? String == "normal")
}

@Test func videoFeedbackRejectsInvalidPlayoutPressure() {
    #expect(throws: (any Error).self) {
        try RemoteVideoFeedbackCodec.decode(feedbackWire(#"{"type":"video.receiver.report.v1","feedback":{"sequence":1,"decodePressure":"normal","thermalLimited":false,"playoutPressure":"invented"}}"#))
    }
}

@Test func videoFeedbackCarriesOptionalQualityPresetAndViewportEdge() throws {
    let report = RemoteVideoReceiverFeedback(
        sequence: 7,
        decodePressure: .normal,
        thermalLimited: false,
        playoutPressure: .normal,
        receivedKbps: 12_400,
        decodedFrames: 60,
        qualityPreset: RemoteVideoQualityPreset.sharp.rawValue,
        viewportLongestEdge: 2_560
    )
    let encoded = try RemoteVideoFeedbackCodec.encode(.report(report))
    #expect(encoded.count <= RemoteVideoFeedbackCodec.maximumBytes)
    guard case .report(let decoded) = try RemoteVideoFeedbackCodec.decode(encoded) else {
        Issue.record("expected feedback report")
        return
    }
    #expect(decoded.parsedQualityPreset == .sharp)
    #expect(decoded.viewportLongestEdge == 2_560)

    // Unknown future presets decode safely to nil without failing the session.
    let future = feedbackWire(#"{"type":"video.receiver.report.v1","feedback":{"sequence":8,"decodePressure":"normal","thermalLimited":false,"qualityPreset":"ultra8k","viewportLongestEdge":1920}}"#)
    guard case .report(let futureDecoded) = try RemoteVideoFeedbackCodec.decode(future) else {
        Issue.record("expected future feedback report")
        return
    }
    #expect(futureDecoded.parsedQualityPreset == nil)
    #expect(futureDecoded.viewportLongestEdge == 1_920)

    // Out-of-range viewport edge is rejected cleanly.
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteVideoFeedbackCodec.decode(feedbackWire(#"{"type":"video.receiver.report.v1","feedback":{"sequence":9,"decodePressure":"normal","thermalLimited":false,"viewportLongestEdge":50}}"#))
    }
}
