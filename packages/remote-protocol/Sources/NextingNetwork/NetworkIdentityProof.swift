import CryptoKit
import Foundation

public enum NetworkRole: String, Codable, Sendable { case source, target }

/// Byte-exact signing messages shared with Cloud (`network-crypto.ts`) and the
/// DTLS-fingerprint helpers. Every message is NUL-joined UTF-8 so no field can
/// be shifted into another.
public enum NetworkIdentityProof {
    private static func joined(_ parts: String...) -> Data { Data(parts.joined(separator: "\u{0}").utf8) }

    public static func enrollMessage(deviceId: String, publicKey: String) -> Data {
        joined("nexting-network-enroll-v1", deviceId, publicKey)
    }

    public static func agentAuthMessage(challengeId: String, challenge: String, expiresAt: Int64) -> Data {
        joined("nexting-network-agent-auth-v1", challengeId, challenge, String(expiresAt))
    }

    public static func dtlsMessage(sessionId: String, role: NetworkRole, fingerprint: String) -> Data {
        joined("nexting-network-dtls-v1", sessionId, role.rawValue, fingerprint)
    }

    /// `"nk_"` + first 22 base64url characters of SHA-256 over the raw x963 key.
    public static func keyId(publicKey: String) -> String {
        let raw = Data(base64URL: publicKey) ?? Data()
        return "nk_" + String(Data(SHA256.hash(data: raw)).base64URL.prefix(22))
    }

    /// P-256 ECDSA-SHA256 over `message`; `publicKey` is base64url x963 and
    /// `signature` base64url DER. Any parse failure is a failed verification.
    public static func verify(publicKey: String, message: Data, signature: String) -> Bool {
        guard let raw = Data(base64URL: publicKey), let der = Data(base64URL: signature),
              let key = try? P256.Signing.PublicKey(x963Representation: raw),
              let sig = try? P256.Signing.ECDSASignature(derRepresentation: der) else { return false }
        return key.isValidSignature(sig, for: message)
    }

    /// The first `a=fingerprint:` line, normalised to `"sha-256 AB:…"`
    /// (uppercase, 32 groups). Missing or non-SHA-256 fingerprints are nil:
    /// a peer that cannot be bound to a signed SHA-256 certificate is refused.
    public static func fingerprint(sdp: String) -> String? {
        // "\r\n" is one Swift Character, so split on any newline grapheme.
        for line in sdp.split(whereSeparator: \.isNewline) {
            guard line.hasPrefix("a=fingerprint:") else { continue }
            let value = line.dropFirst("a=fingerprint:".count).split(separator: " ", maxSplits: 1)
            guard value.count == 2, value[0].lowercased() == "sha-256" else { return nil }
            let hex = value[1].trimmingCharacters(in: .whitespaces).uppercased()
            let groups = hex.split(separator: ":", omittingEmptySubsequences: false)
            guard groups.count == 32, groups.allSatisfy({ $0.count == 2 && $0.allSatisfy(\.isHexDigit) }) else { return nil }
            return "sha-256 " + hex
        }
        return nil
    }
}

extension Data {
    public var base64URL: String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public init?(base64URL: String) {
        guard base64URL.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        var s = base64URL.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while s.count % 4 != 0 { s += "=" }
        self.init(base64Encoded: s)
    }
}
