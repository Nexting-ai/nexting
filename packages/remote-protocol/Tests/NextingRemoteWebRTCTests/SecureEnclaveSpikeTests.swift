import CryptoKit
import Foundation
import Security
import Testing

/// Evidence only (`NEXTING_SE_SPIKE=1`): can a process without the
/// `keychain-access-groups` entitlement create, use and restore a Secure
/// Enclave P-256 key?
@Suite struct SecureEnclaveSpikeTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_SE_SPIKE"] == "1"))
    func createSignRestore() throws {
        #expect(SecureEnclave.isAvailable)
        var error: Unmanaged<CFError>?
        let access = try #require(SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &error))
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        let message = Data("nexting-network-spike".utf8)
        let signature = try key.signature(for: message)
        #expect(key.publicKey.isValidSignature(signature, for: message))
        let restored = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: key.dataRepresentation)
        #expect(restored.publicKey.x963Representation == key.publicKey.x963Representation)
        #expect(restored.publicKey.isValidSignature(try restored.signature(for: message), for: message))
    }

    /// The same record round-trips through a login-keychain generic password
    /// item (no data-protection keychain, no access group).
    @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_SE_SPIKE"] == "1"))
    func dataRepresentationSurvivesTheLoginKeychain() throws {
        var error: Unmanaged<CFError>?
        let access = try #require(SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &error))
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        let service = "com.nexting.network.identity.spike", account = UUID().uuidString
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        defer { SecItemDelete(base as CFDictionary) }
        var add = base
        add[kSecValueData as String] = key.dataRepresentation
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        #expect(SecItemAdd(add as CFDictionary, nil) == errSecSuccess)
        var query = base
        query[kSecReturnData as String] = true
        var out: CFTypeRef?
        #expect(SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess)
        let data = try #require(out as? Data)
        let restored = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data)
        #expect(restored.publicKey.x963Representation == key.publicKey.x963Representation)
    }
}
