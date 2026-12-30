import Foundation
import Testing
@testable import NextingRemoteProtocol

@Suite struct RemoteSignalIdentityTests {
    @Test func identityRoundTripsWithTheFlatWireShape() throws {
        let identity = RemoteNetworkIdentity(keyId: "nk_aaaaaaaaaaaaaaaaaaaaaa", fingerprint: "sha-256 AB:CD", signature: "MEUCIQ")
        let data = try RemoteSignalCodec.encode(.identity(identity))
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(object["type"] as? String == "identity")
        #expect(object["keyId"] as? String == identity.keyId)
        #expect(object["fingerprint"] as? String == identity.fingerprint)
        #expect(object["signature"] as? String == identity.signature)
        #expect(try RemoteSignalCodec.decode(data) == .identity(identity))
    }

    @Test func identityFieldsMustBePresentNonEmptyAndBounded() {
        #expect(throws: (any Error).self) { try RemoteSignalCodec.decode(Data(#"{"type":"identity","keyId":"nk_a","fingerprint":"x"}"#.utf8)) }
        #expect(throws: (any Error).self) { try RemoteSignalCodec.decode(Data(#"{"type":"identity","keyId":"","fingerprint":"x","signature":"s"}"#.utf8)) }
        let long = String(repeating: "a", count: 257)
        #expect(throws: (any Error).self) { try RemoteSignalCodec.decode(Data("{\"type\":\"identity\",\"keyId\":\"nk\",\"fingerprint\":\"x\",\"signature\":\"\(long)\"}".utf8)) }
    }

    @Test func remoteDesktopFramesAreUnchanged() throws {
        let data = try RemoteSignalCodec.encode(.restartRequest(reason: "network_changed"))
        #expect(try RemoteSignalCodec.decode(data) == .restartRequest(reason: "network_changed"))
        #expect(RemoteSignalDelivery.kind(.identity(.init(keyId: "k", fingerprint: "f", signature: "s"))) == "identity")
    }
}
