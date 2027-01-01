import CryptoKit
import Foundation
import Testing
@testable import NextingNetwork

@Suite struct NetworkIdentityProofTests {
    @Test func messagesMatchTheCloudContractByteForByte() {
        #expect(String(decoding: NetworkIdentityProof.enrollMessage(deviceId: "computer-a", publicKey: "PK"), as: UTF8.self) == "nexting-network-enroll-v1\u{0}computer-a\u{0}PK")
        #expect(String(decoding: NetworkIdentityProof.agentAuthMessage(challengeId: "nc_1", challenge: "ch", expiresAt: 1_760_900_000_000), as: UTF8.self) == "nexting-network-agent-auth-v1\u{0}nc_1\u{0}ch\u{0}1760900000000")
        #expect(String(decoding: NetworkIdentityProof.dtlsMessage(sessionId: "ns_1", role: .target, fingerprint: "sha-256 AA:BB"), as: UTF8.self) == "nexting-network-dtls-v1\u{0}ns_1\u{0}target\u{0}sha-256 AA:BB")
    }

    @Test func keyIdMatchesTheCloudVector() {
        let pk = "BAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"
        #expect(NetworkIdentityProof.keyId(publicKey: pk) == "nk_taPq3iOv_j8YnZbhoTGKE_")
    }

    @Test func verifiesCryptoKitDERSignaturesOnly() throws {
        let key = P256.Signing.PrivateKey(), other = P256.Signing.PrivateKey()
        let pk = key.publicKey.x963Representation.base64URL
        let message = NetworkIdentityProof.dtlsMessage(sessionId: "ns_1", role: .source, fingerprint: "sha-256 AA")
        let sig = try key.signature(for: message).derRepresentation.base64URL
        #expect(NetworkIdentityProof.verify(publicKey: pk, message: message, signature: sig))
        #expect(!NetworkIdentityProof.verify(publicKey: other.publicKey.x963Representation.base64URL, message: message, signature: sig))
        #expect(!NetworkIdentityProof.verify(publicKey: pk, message: Data("x".utf8), signature: sig))
        #expect(!NetworkIdentityProof.verify(publicKey: "not-a-key", message: message, signature: sig))
        #expect(!NetworkIdentityProof.verify(publicKey: pk, message: message, signature: "%%%"))
        #expect(!NetworkIdentityProof.verify(publicKey: pk, message: message, signature: try key.signature(for: message).rawRepresentation.base64URL), "raw r||s is not DER")
    }

    @Test func readsTheSha256FingerprintFromSDP() {
        let sdp = "v=0\r\na=group:BUNDLE 0\r\na=fingerprint:sha-256 4a:5B:" + Array(repeating: "0C", count: 30).joined(separator: ":") + "\r\na=setup:actpass\r\n"
        #expect(NetworkIdentityProof.fingerprint(sdp: sdp) == "sha-256 4A:5B:" + Array(repeating: "0C", count: 30).joined(separator: ":"))
        #expect(NetworkIdentityProof.fingerprint(sdp: "v=0\r\na=fingerprint:sha-1 AA:BB\r\n") == nil)
        #expect(NetworkIdentityProof.fingerprint(sdp: "v=0\r\n") == nil)
        #expect(NetworkIdentityProof.fingerprint(sdp: "v=0\r\na=fingerprint:sha-256 " + Array(repeating: "0C", count: 31).joined(separator: ":") + ":\r\n") == nil)
    }
}
