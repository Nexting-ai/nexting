import Foundation
import CryptoKit

/// BLE proves possession of the ephemeral key in the authenticated host presence.
/// It is a prompt hint, never authorization to release privacy or a distance proof.
public enum RemoteNearbyPrivacy {
    public static let service = "AF294100-8A77-4D44-9B72-603D38391A11"
    public static let key = "AF294101-8A77-4D44-9B72-603D38391A11"
    public static let challenge = "AF294102-8A77-4D44-9B72-603D38391A11"
    public static let response = "AF294103-8A77-4D44-9B72-603D38391A11"
    public static func feature(_ key: Data) -> String {
        "nearby.v1." + key.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    public static func message(_ nonce: Data) -> Data { Data("Nexting nearby privacy v1\0".utf8) + nonce }
    public static func verifies(key: Data, nonce: Data, signature: Data) -> Bool {
        guard nonce.count == 32, signature.count == 64,
              let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: key) else { return false }
        return publicKey.isValidSignature(signature, for: message(nonce))
    }
}
