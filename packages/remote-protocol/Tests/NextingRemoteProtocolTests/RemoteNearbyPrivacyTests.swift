import Foundation
import CryptoKit
import Testing
@testable import NextingRemoteProtocol

struct RemoteNearbyPrivacyTests {
    @Test func freshChallengeVerifiesOnlyForAdvertisedIdentity() throws {
        let key = Curve25519.Signing.PrivateKey()
        let nonce = Data(repeating: 3, count: 32)
        let signature = try key.signature(for: RemoteNearbyPrivacy.message(nonce))
        #expect(RemoteNearbyPrivacy.verifies(key: key.publicKey.rawRepresentation, nonce: nonce, signature: signature))
        #expect(!RemoteNearbyPrivacy.verifies(key: Curve25519.Signing.PrivateKey().publicKey.rawRepresentation, nonce: nonce, signature: signature))
        #expect(!RemoteNearbyPrivacy.verifies(key: key.publicKey.rawRepresentation, nonce: Data(repeating: 4, count: 32), signature: signature))
    }
    @Test func malformedAndCrossProtocolProofsFail() throws {
        let key = Curve25519.Signing.PrivateKey()
        let nonce = Data(repeating: 1, count: 32)
        #expect(!RemoteNearbyPrivacy.verifies(key: key.publicKey.rawRepresentation, nonce: nonce, signature: try key.signature(for: nonce)))
        #expect(!RemoteNearbyPrivacy.verifies(key: key.publicKey.rawRepresentation, nonce: Data(), signature: Data()))
        #expect(!RemoteNearbyPrivacy.verifies(key: Data(), nonce: nonce, signature: Data(repeating: 1, count: 64)))
    }
    @Test func featureFitsExistingCloudValidation() {
        let feature = RemoteNearbyPrivacy.feature(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation)
        #expect(feature.count <= 64)
        #expect(feature.range(of: "^[A-Za-z0-9._-]{1,64}$", options: .regularExpression) != nil)
    }
}
