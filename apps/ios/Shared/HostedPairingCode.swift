import CryptoKit
import Foundation

/// Hosted pairing code: `nexting-agent-control-oss://pair?v2=<base64url JSON>`.
/// An app-only link: the payload carries the pairing secret, so it must never
/// be an https address that a browser could open on the relay's own page.
/// The code, not the relay, is the trust root. It names the computer (its id
/// and identity key) and the exact bridge key of each Agent it offers; the
/// phone keeps those keys with its grant and refuses any other key the relay
/// later presents.
struct HostedPairingCode: Equatable {
    private static let chatEngines: Set<String> = ["cc", "codex", "cursor", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"]
    #if NEXTING_COMMUNITY
    static let engines = chatEngines.union(["scheduler"])
    #else
    static let engines = chatEngines
    #endif
    /// DER prefix of an X25519 SubjectPublicKeyInfo.
    static let spkiPrefix = Data([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00])

    let origin: URL
    let computerId: String
    let identityPublicKey: String
    let bridgeKeys: [String: String]
    let invite: String
    /// Shared only by the computer and this phone; proves this phone's keys.
    let secret: String

    #if NEXTING_COMMUNITY
    static let scheme = "nexting-community"
    #else
    static let scheme = "nexting-agent-control-oss"
    #endif
    static func parse(_ url: URL) -> HostedPairingCode? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.scheme?.lowercased() == scheme,
              parts.host == "pair", parts.path.isEmpty || parts.path == "/", parts.fragment == nil, parts.user == nil, parts.password == nil,
              let items = parts.queryItems, items.count == 1, items[0].name == "v2", let encoded = items[0].value, encoded.utf8.count <= 4096
        else { return nil }
        guard encoded.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil,
              let data = base64URLDecode(encoded),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              value["v"] as? Int == 2,
              let originText = value["origin"] as? String, let origin = URL(string: originText),
              SelfHostedSessions.isOrigin(origin), originText == originString(origin),
              let computerId = value["computerId"] as? String,
              computerId.range(of: #"^[A-Za-z0-9_-]{16}$"#, options: .regularExpression) != nil,
              let identity = value["identityPublicKey"] as? String, let raw = Data(base64Encoded: identity), raw.count == 32,
              raw.base64EncodedString() == identity, Self.computerId(raw) == computerId,
              let invite = value["invite"] as? String,
              invite.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil,
              let secret = value["secret"] as? String,
              secret.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil,
              let keys = value["bridgeKeys"] as? [String: String], !keys.isEmpty,
              Set(keys.keys).isSubset(of: engines),
              keys.values.allSatisfy(validBridgeKey)
        else { return nil }
        return HostedPairingCode(origin: origin, computerId: computerId, identityPublicKey: identity, bridgeKeys: keys, invite: invite, secret: secret)
    }

    /// HMAC-SHA-256 keyed by HKDF-SHA-256(secret, info), base64url. Same as
    /// the computer (deploy/hosted.mjs) and the Web client.
    static func pairingMac(secret: String, info: String, message: String) -> String? {
        guard let raw = base64URLDecode(secret), raw.count == 32 else { return nil }
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: raw), salt: Data(), info: Data(info.utf8), outputByteCount: 32)
        return base64URLEncode(Data(HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: key)))
    }
    /// Same derivation as the relay and Orca: SHA-256 of the raw key, base64url, first 16 characters.
    static func computerId(_ raw: Data) -> String {
        String(base64URLEncode(Data(SHA256.hash(data: raw))).prefix(16))
    }
    static func validBridgeKey(_ key: String) -> Bool {
        guard let bytes = Data(base64Encoded: key), bytes.count == 44, bytes.base64EncodedString() == key else { return false }
        return bytes.starts(with: spkiPrefix)
    }
    /// The redeemed grant may only cover Agents this code pinned, for this computer.
    func accepts(grantComputerId: String?, engines: Set<String>) -> Bool {
        (grantComputerId == nil || grantComputerId == computerId) && !engines.isEmpty && engines.isSubset(of: Set(bridgeKeys.keys))
    }

    private static func originString(_ url: URL) -> String? {
        guard let scheme = url.scheme, let host = url.host else { return nil }
        return scheme + "://" + host + (url.port.map { ":\($0)" } ?? "")
    }
    static func base64URLDecode(_ text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }
    static func base64URLEncode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
