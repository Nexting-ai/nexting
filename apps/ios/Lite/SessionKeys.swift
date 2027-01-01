import CryptoKit
import Foundation
import Security

struct SessionFailure: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { message }
}

enum SessionKeys {
  #if NEXTING_COMMUNITY
  private static let service = "org.nexting.community.ios.sessions.v1"
  #else
  private static let service = "ai.nexting.opensource.sessions.native.v1"
  #endif
  private static func query(_ key: String) -> [String: Any] {
    let account = Data(SHA256.hash(data: Data(key.utf8))).base64EncodedString()
    return [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }
  static func read(_ key: String) throws -> String? {
    var q = query(key)
    q[kSecReturnData as String] = true
    var found: CFTypeRef?
    let code = SecItemCopyMatching(q as CFDictionary, &found)
    if code == errSecItemNotFound { return nil }
    guard code == errSecSuccess, let data = found as? Data,
      let text = String(data: data, encoding: .utf8)
    else { throw SessionFailure(L10n.ui("无法读取配对凭证，请解锁设备后重试。")) }
    return text
  }
  static func write(_ key: String, _ text: String) throws {
    var q = query(key)
    let value = [kSecValueData as String: Data(text.utf8)]
    let update = SecItemUpdate(q as CFDictionary, value as CFDictionary)
    if update == errSecSuccess { return }
    guard update == errSecItemNotFound else { throw SessionFailure(L10n.ui("保存设备凭证失败。")) }
    q.merge(value) { $1 }
    q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    guard SecItemAdd(q as CFDictionary, nil) == errSecSuccess else {
      throw SessionFailure(L10n.ui("无法保存配对信息。"))
    }
  }
  // Compare and delete on the same actor used to install the next grant.
  // A late close from the previous connection must not unpair its replacement.
  @MainActor static func discardRevokedGrant(origin: URL, token: String) throws {
    let key = "grant:" + origin.absoluteString
    guard !token.isEmpty, let stored = try read(key),
      let grant = try JSONSerialization.jsonObject(with: Data(stored.utf8)) as? [String: Any],
      let web = grant["web"] as? [String: Any], web["token"] as? String == token else { return }
    let code = SecItemDelete(query(key) as CFDictionary)
    guard code == errSecSuccess || code == errSecItemNotFound else {
      throw SessionFailure(L10n.isZh ? "移除本机凭证失败" : "Could not remove local credentials")
    }
  }
  static func clearLocalPairings() throws {
    let code = SecItemDelete([kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service] as CFDictionary)
    guard code == errSecSuccess || code == errSecItemNotFound else { throw SessionFailure(L10n.isZh ? "移除本机凭证失败" : "Could not remove local credentials") }
  }
  static func bytes(_ b64: String) throws -> Data {
    guard let d = Data(base64Encoded: b64), d.base64EncodedString() == b64 else {
      throw SessionFailure(L10n.ui("加密数据格式无效。"))
    }
    return d
  }
  // SubjectPublicKeyInfo prefix for X25519, as used by the bridge.
  static let spki = Data([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00])
  static func identity(_ scope: String) throws -> Curve25519.KeyAgreement.PrivateKey {
    let name = "identity:" + scope
    if let saved = try read(name) { return try .init(rawRepresentation: bytes(saved)) }
    let key = Curve25519.KeyAgreement.PrivateKey()
    try write(name, key.rawRepresentation.base64EncodedString())
    return key
  }
  static func wrapping(
    _ key: Curve25519.KeyAgreement.PrivateKey, _ publicKey: Data, _ context: String
  ) throws -> SymmetricKey {
    guard publicKey.count == 44, publicKey.starts(with: spki) else {
      throw SessionFailure(L10n.ui("电脑公钥无效。"))
    }
    let peer = try Curve25519.KeyAgreement.PublicKey(
      rawRepresentation: publicKey.dropFirst(spki.count))
    let shared = try key.sharedSecretFromKeyAgreement(with: peer)
    return shared.hkdfDerivedSymmetricKey(
      using: SHA256.self, salt: Data(context.utf8), sharedInfo: Data("pinclaw-e2e-cek-wrap".utf8),
      outputByteCount: 32)
  }
  static func seal(_ data: Data, _ key: SymmetricKey, _ aad: String = "") throws -> Data {
    guard key.bitCount == 256,
      let box = try AES.GCM.seal(data, using: key, authenticating: Data(aad.utf8)).combined
    else { throw SessionFailure(L10n.ui("会话加密失败。")) }
    return box
  }
  static func open(_ data: Data, _ key: SymmetricKey, _ aad: String = "") throws -> Data {
    guard key.bitCount == 256 else { throw SessionFailure(L10n.ui("会话密钥无效。")) }
    return try AES.GCM.open(.init(combined: data), using: key, authenticating: Data(aad.utf8))
  }
}
