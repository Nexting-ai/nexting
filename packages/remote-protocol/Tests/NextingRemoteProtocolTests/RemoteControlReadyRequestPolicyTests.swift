import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func controlReadyRequestRoundTripsOnTheWire() throws {
    let encoded = try RemoteSignalCodec.encode(.controlReadyRequest)
    #expect(try RemoteSignalCodec.decode(encoded) == .controlReadyRequest)
    let object = try #require(
        JSONSerialization.jsonObject(with: encoded) as? [String: Any]
    )
    #expect(object["type"] as? String == "controlReadyRequest")
}

@Test
func controlReadyRequestCapabilityFollowsHostFeatures() {
    #expect(
        RemoteControlReadyRequestCapability.hostSupportsControlReadyRequest(
            hostFeatures: ["ice.restartRequest.v1", "control.readyRequest.v1"]
        )
    )
    #expect(
        !RemoteControlReadyRequestCapability.hostSupportsControlReadyRequest(
            hostFeatures: ["ice.restartRequest.v1"]
        )
    )
    #expect(
        !RemoteControlReadyRequestCapability.hostSupportsControlReadyRequest(
            hostFeatures: nil
        )
    )
}

@Test
func controlReadyRequestPacingStopsAfterTwoPulls() {
    #expect(
        RemoteControlReadyRequestPolicy.shouldRequest(
            requestedCount: 0,
            hostSupports: true
        )
    )
    #expect(
        RemoteControlReadyRequestPolicy.shouldRequest(
            requestedCount: 1,
            hostSupports: true
        )
    )
    #expect(
        !RemoteControlReadyRequestPolicy.shouldRequest(
            requestedCount: 2,
            hostSupports: true
        )
    )
    #expect(
        !RemoteControlReadyRequestPolicy.shouldRequest(
            requestedCount: 0,
            hostSupports: false
        )
    )
}
