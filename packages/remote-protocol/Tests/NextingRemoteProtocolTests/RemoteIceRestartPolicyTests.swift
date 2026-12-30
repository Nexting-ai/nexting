import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func restartRequestRoundTripsWithAndWithoutReason() throws {
    for message in [
        RemoteSignalMessage.restartRequest(reason: "ice_failed"),
        RemoteSignalMessage.restartRequest(reason: nil),
    ] {
        let encoded = try RemoteSignalCodec.encode(message)
        #expect(try RemoteSignalCodec.decode(encoded) == message)
    }
    let wire = try RemoteSignalCodec.encode(.restartRequest(reason: nil))
    let object = try #require(
        JSONSerialization.jsonObject(with: wire) as? [String: Any]
    )
    #expect(object["type"] as? String == "restartRequest")
    #expect(object["reason"] == nil)
}

@Test
func restartRequestRejectsEmptyOrOversizedReason() {
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteSignalCodec.encode(.restartRequest(reason: ""))
    }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteSignalCodec.encode(
            .restartRequest(reason: String(repeating: "x", count: 65))
        )
    }
}

@Test
func restartRequestSurvivesDecoderThatPredatesIt() throws {
    // A pre-restartRequest decoder maps the unknown kind to `.ignored`; it
    // must never throw and tear the session down.
    let wire = try RemoteSignalCodec.encode(.restartRequest(reason: "ice_failed"))
    let object = try #require(
        JSONSerialization.jsonObject(with: wire) as? [String: Any]
    )
    let legacy = try JSONSerialization.data(
        withJSONObject: object.merging(["type": "futureKind"]) { _, new in new }
    )
    #expect(try RemoteSignalCodec.decode(legacy) == .ignored)
}

@Test
func hostFeatureGateCoversMixedVersionRollout() {
    #expect(
        RemoteIceRestartCapability.hostSupportsRestartRequest(
            hostFeatures: [RemoteIceRestartCapability.restartRequestV1]
        )
    )
    #expect(
        !RemoteIceRestartCapability.hostSupportsRestartRequest(
            hostFeatures: ["cursor.sprite.v1"]
        )
    )
    #expect(
        !RemoteIceRestartCapability.hostSupportsRestartRequest(hostFeatures: [])
    )
    #expect(
        !RemoteIceRestartCapability.hostSupportsRestartRequest(hostFeatures: nil)
    )
}

@Test
func restartRequestPacingStaysAnEdgeNotAStream() {
    #expect(
        RemoteIceRestartRequestPolicy.shouldRequest(
            requestedCount: 0,
            hostSupports: true
        )
    )
    #expect(
        RemoteIceRestartRequestPolicy.shouldRequest(
            requestedCount: RemoteIceRestartRequestPolicy.maximumPerOutage - 1,
            hostSupports: true
        )
    )
    #expect(
        !RemoteIceRestartRequestPolicy.shouldRequest(
            requestedCount: RemoteIceRestartRequestPolicy.maximumPerOutage,
            hostSupports: true
        )
    )
    #expect(
        !RemoteIceRestartRequestPolicy.shouldRequest(
            requestedCount: 0,
            hostSupports: false
        )
    )
    #expect(RemoteIceRestartRequestPolicy.offerGraceSeconds >= 2)
    #expect(RemoteIceRestartRequestPolicy.offerGraceSeconds <= 5)
}
