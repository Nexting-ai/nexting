import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test
func rejectsUnsupportedMajorVersion() throws {
    let hello = RemoteHello(
        version: .init(major: 2, minor: 0),
        role: .host,
        capabilities: [.videoH264]
    )

    #expect(throws: RemoteProtocolError.unsupportedMajor(2)) {
        try hello.validate(supportedMajor: 1)
    }
}

@Test
func acceptsSupportedMajorAndNewerMinorVersion() throws {
    let hello = RemoteHello(
        version: .init(major: 1, minor: 9),
        role: .controller,
        capabilities: [.relativePointer, .videoH264]
    )

    try hello.validate(supportedMajor: 1)
}

@Test
func envelopeRoundTripsWithoutImplicitWireValues() throws {
    let envelope = RemoteMessageEnvelope(
        protocolVersion: RemoteProtocolVersion(major: 1, minor: 0),
        sessionId: "session-1",
        messageId: "message-1",
        sentAtNs: 42,
        payload: RemoteHello(
            version: .init(major: 1, minor: 0),
            role: .host,
            capabilities: [.videoH264]
        )
    )

    let encoded = try JSONEncoder().encode(envelope)
    let decoded = try JSONDecoder().decode(
        RemoteMessageEnvelope<RemoteHello>.self,
        from: encoded
    )

    #expect(decoded == envelope)
    #expect(String(decoding: encoded, as: UTF8.self).contains("\"host\""))
    #expect(String(decoding: encoded, as: UTF8.self).contains("\"video.h264\""))
}
