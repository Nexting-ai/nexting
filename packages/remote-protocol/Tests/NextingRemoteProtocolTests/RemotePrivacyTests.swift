import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test
func privacySetRoundTripsAndCarriesSettings() throws {
    let settings = RemotePrivacySettings(screen: true, mute: false, lockOnEnd: true)
    let event = RemoteInputEvent.privacySet(
        sequence: 7,
        generation: "generation-1",
        settings: settings
    ).stamped(inputEpoch: 3)
    try event.validate()
    #expect(event.isReliable)
    let decoded = try RemoteInputCodec.decode(RemoteInputCodec.encode(event))
    #expect(decoded == event)
    #expect(decoded.privacySettings == settings)
}

@Test
func privacySetRejectsMissingOrMalformedSettings() {
    let valid = RemoteInputEvent.privacySet(
        sequence: 1, generation: "g", settings: .off
    )
    let malformed = RemoteInputEvent(
        kind: .privacySet, sequence: 1, generation: "g",
        deltaX: nil, deltaY: nil, positionX: nil, positionY: nil,
        button: nil, isDown: true, pressedKeys: [], pressedButtons: [],
        text: "{\"screen\":true}"
    )
    let noGeneration = RemoteInputEvent(
        kind: .privacySet, sequence: 1, generation: nil,
        deltaX: nil, deltaY: nil, positionX: nil, positionY: nil,
        button: nil, isDown: true, pressedKeys: [], pressedButtons: [],
        text: valid.text
    )
    #expect(throws: RemoteWireError.self) { try malformed.validate() }
    #expect(throws: RemoteWireError.self) { try noGeneration.validate() }
}

@Test
func privacyStateRoundTripsAsHostMessage() throws {
    let message = RemoteHostMessage.privacyState(
        RemotePrivacyState(
            settings: .init(screen: true, mute: true, lockOnEnd: false),
            screen: .on,
            coveredDisplays: 2,
            muted: true,
            requestId: 9
        )
    )
    let data = try RemoteHostMessageCodec.encode(message)
    #expect(try RemoteHostMessageCodec.decode(data) == message)
    let json = try #require(String(data: data, encoding: .utf8))
    #expect(json.contains("\"type\":\"privacyState\""))
}

@Test
func privacyStateRejectsOversizedReason() {
    let message = RemoteHostMessage.privacyState(
        RemotePrivacyState(
            settings: .off,
            screen: .failed,
            coveredDisplays: 0,
            muted: false,
            reason: String(repeating: "x", count: 65)
        )
    )
    #expect(throws: RemoteWireError.self) {
        try RemoteHostMessageCodec.encode(message)
    }
}

@Test
func privacySettingsDecodeIgnoresGarbage() {
    #expect(RemotePrivacySettings.decode(nil) == nil)
    #expect(RemotePrivacySettings.decode("not json") == nil)
    #expect(
        RemotePrivacySettings.decode(
            RemotePrivacySettings(screen: false, mute: true, lockOnEnd: true).encodedText()
        ) == .init(screen: false, mute: true, lockOnEnd: true)
    )
}
