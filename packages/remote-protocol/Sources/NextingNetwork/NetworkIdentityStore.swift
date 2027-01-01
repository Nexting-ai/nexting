import CryptoKit
import Foundation
import NextingRemoteProtocol
import Security

public enum NetworkKeyKind: String, Codable, Sendable { case secureEnclave = "secure_enclave", software }

public enum NetworkIdentityError: Error, Equatable { case invalidRecord, secureEnclaveUnavailable, keychain(Int32) }

/// A network device key. The private key never leaves this process: callers
/// get only the public key, its id, and signatures.
public protocol NetworkSigner: Sendable {
    var keyId: String { get }
    var publicKey: String { get }
    var keyKind: NetworkKeyKind { get }
    /// base64url DER ECDSA-SHA256 signature.
    func sign(_ message: Data) throws -> String
}

public protocol NetworkKeychain: Sendable {
    func read(account: String) throws -> Data?
    func write(_ data: Data, account: String) throws
    func delete(account: String) throws
}

/// Login-keychain generic-password items under one service. No data-protection
/// keychain or access group: the App has no `keychain-access-groups`
/// entitlement.
public struct NetworkLoginKeychain: NetworkKeychain {
    private let service: String

    public init(service: String = RemoteProductIdentity.keychainPrefix + ".network.identity.v1") { self.service = service }

    private func base(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    public func read(account: String) throws -> Data? {
        var query = base(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &out)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw NetworkIdentityError.keychain(status) }
        return out as? Data
    }

    public func write(_ data: Data, account: String) throws {
        let update = SecItemUpdate(base(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if update == errSecSuccess { return }
        guard update == errSecItemNotFound else { throw NetworkIdentityError.keychain(update) }
        var add = base(account)
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        add[kSecAttrLabel as String] = "Nexting network device key"
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else { throw NetworkIdentityError.keychain(status) }
    }

    public func delete(account: String) throws {
        let status = SecItemDelete(base(account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw NetworkIdentityError.keychain(status) }
    }
}

public protocol NetworkKeyFactory: Sendable {
    var isSecureEnclaveAvailable: Bool { get }
    /// A new Secure Enclave key, returned as its stored record.
    func createSecureEnclave() throws -> Data
    func signer(record: Data) throws -> NetworkSigner
}

/// Keychain record: `{"v":1,"kind":"secure_enclave"|"software","key":"<base64url>"}`.
/// `secure_enclave` holds the SE `dataRepresentation` (usable only by this
/// Mac's Secure Enclave); `software` holds the P-256 raw private key.
struct NetworkKeyRecord: Codable, Equatable {
    let v: Int
    let kind: NetworkKeyKind
    let key: String

    func encoded() throws -> Data { try JSONEncoder().encode(self) }

    static func decode(_ data: Data) throws -> NetworkKeyRecord {
        guard let record = try? JSONDecoder().decode(NetworkKeyRecord.self, from: data), record.v == 1,
              Data(base64URL: record.key) != nil else { throw NetworkIdentityError.invalidRecord }
        return record
    }
}

public struct CryptoKitNetworkKeyFactory: NetworkKeyFactory {
    public init() {}

    public var isSecureEnclaveAvailable: Bool { SecureEnclave.isAvailable }

    public func createSecureEnclave() throws -> Data {
        var accessError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &accessError
        ) else { throw NetworkIdentityError.secureEnclaveUnavailable }
        do {
            let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
            return try NetworkKeyRecord(v: 1, kind: .secureEnclave, key: key.dataRepresentation.base64URL).encoded()
        } catch {
            throw NetworkIdentityError.secureEnclaveUnavailable
        }
    }

    static func createSoftware() throws -> Data {
        try NetworkKeyRecord(v: 1, kind: .software, key: P256.Signing.PrivateKey().rawRepresentation.base64URL).encoded()
    }

    public func signer(record data: Data) throws -> NetworkSigner {
        let record = try NetworkKeyRecord.decode(data)
        guard let raw = Data(base64URL: record.key) else { throw NetworkIdentityError.invalidRecord }
        switch record.kind {
        case .secureEnclave:
            guard let key = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: raw) else {
                throw NetworkIdentityError.invalidRecord
            }
            return SecureEnclaveNetworkSigner(key: key)
        case .software:
            guard let key = try? P256.Signing.PrivateKey(rawRepresentation: raw) else {
                throw NetworkIdentityError.invalidRecord
            }
            return SoftwareNetworkSigner(key: key)
        }
    }
}

struct SecureEnclaveNetworkSigner: NetworkSigner, @unchecked Sendable {
    private let key: SecureEnclave.P256.Signing.PrivateKey
    let publicKey: String
    let keyId: String
    var keyKind: NetworkKeyKind { .secureEnclave }

    init(key: SecureEnclave.P256.Signing.PrivateKey) {
        self.key = key
        publicKey = key.publicKey.x963Representation.base64URL
        keyId = NetworkIdentityProof.keyId(publicKey: publicKey)
    }

    func sign(_ message: Data) throws -> String { try key.signature(for: message).derRepresentation.base64URL }
}

struct SoftwareNetworkSigner: NetworkSigner, @unchecked Sendable {
    private let key: P256.Signing.PrivateKey
    let publicKey: String
    let keyId: String
    var keyKind: NetworkKeyKind { .software }

    init(key: P256.Signing.PrivateKey) {
        self.key = key
        publicKey = key.publicKey.x963Representation.base64URL
        keyId = NetworkIdentityProof.keyId(publicKey: publicKey)
    }

    func sign(_ message: Data) throws -> String { try key.signature(for: message).derRepresentation.base64URL }
}

/// One network key per (macOS user × Nexting account). Never shared with the
/// remote-desktop `HostIdentityStore`, never exported.
public actor NetworkIdentityStore {
    private let keychain: NetworkKeychain
    private let factory: NetworkKeyFactory
    private let log: @Sendable (String) -> Void
    private var cache: [String: NetworkSigner] = [:]

    public init(keychain: NetworkKeychain, factory: NetworkKeyFactory, log: @escaping @Sendable (String) -> Void = { _ in }) {
        self.keychain = keychain
        self.factory = factory
        self.log = log
    }

    /// Reads this account's key or creates it. A record that cannot be read
    /// fails closed: silently minting a new key would make every pinned peer
    /// refuse this Mac, so replacing a key is a human decision (`forget`).
    public func signer(accountId: String) throws -> NetworkSigner {
        if let cached = cache[accountId] { return cached }
        let account = Self.account(for: accountId)
        let signer: NetworkSigner
        if let record = try keychain.read(account: account) {
            signer = try factory.signer(record: record)
        } else {
            let record: Data
            if factory.isSecureEnclaveAvailable {
                do { record = try factory.createSecureEnclave() } catch {
                    log("key_kind=software reason=secure_enclave_create_failed")
                    record = try CryptoKitNetworkKeyFactory.createSoftware()
                }
            } else {
                log("key_kind=software reason=secure_enclave_unavailable")
                record = try CryptoKitNetworkKeyFactory.createSoftware()
            }
            signer = try factory.signer(record: record)
            try keychain.write(record, account: account)
        }
        cache[accountId] = signer
        return signer
    }

    /// Only after "remove this computer" — never on account switch.
    public func forget(accountId: String) throws {
        cache[accountId] = nil
        try keychain.delete(account: Self.account(for: accountId))
    }

    /// First 32 hex characters of SHA-256(accountId): the keychain item does
    /// not reveal which Nexting account it belongs to.
    public static func account(for accountId: String) -> String {
        String(SHA256.hash(data: Data(accountId.utf8)).map { String(format: "%02x", $0) }.joined().prefix(32))
    }
}
