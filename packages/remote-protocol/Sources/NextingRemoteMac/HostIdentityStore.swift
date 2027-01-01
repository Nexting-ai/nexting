#if os(macOS)
    import CryptoKit
    import Foundation
    import NextingRemoteProtocol
    import Security

    public enum HostKeychainAccessibility: Equatable, Sendable {
        case afterFirstUnlockThisDeviceOnly
    }

    public protocol HostKeychain: Sendable {
        func data(account: String) async throws -> Data?
        func setData(
            _ data: Data,
            account: String,
            accessibility: HostKeychainAccessibility
        ) async throws
        func delete(account: String) async throws
    }

    public protocol HostSigningKey: Sendable {
        var keyReference: Data { get }
        var publicKey: Data { get }
        func signature(for challenge: Data) throws -> Data
    }

    public protocol HostSigningKeyFactory: Sendable {
        func create() throws -> any HostSigningKey
        func restore(reference: Data) throws -> any HostSigningKey
    }

    public struct HostIdentity: Equatable, Sendable {
        public let keyId: String
        public let algorithm: String
        public let publicKey: Data

        public init(
            keyId: String,
            algorithm: String,
            publicKey: Data
        ) {
            self.keyId = keyId
            self.algorithm = algorithm
            self.publicKey = publicKey
        }
    }

    public struct HostIdentityAccountContext: Equatable, Sendable {
        fileprivate let ownerAccountHash: String
        fileprivate let generation: UUID

        fileprivate init(ownerAccountHash: String, generation: UUID) {
            self.ownerAccountHash = ownerAccountHash
            self.generation = generation
        }
    }

    public struct HostCredential: Codable, Equatable, Sendable {
        public let hostId: String
        public let credentialVersion: Int
        public let displayName: String

        public init(
            hostId: String,
            credentialVersion: Int,
            displayName: String
        ) {
            self.hostId = hostId
            self.credentialVersion = credentialVersion
            self.displayName = displayName
        }
    }

    public struct HostIdentityError: Error, Equatable, Sendable {
        public let code: String

        public static let invalidRecord = Self(
            code: "remote_host_identity_invalid_record"
        )
        public static let invalidChallenge = Self(
            code: "remote_host_identity_invalid_challenge"
        )
        public static let secureEnclaveUnavailable = Self(
            code: "remote_host_secure_enclave_unavailable"
        )
        public static let invalidOwnerAccountHash = Self(
            code: "remote_host_identity_invalid_owner_account_hash"
        )
        public static let accountChanged = Self(
            code: "remote_host_identity_account_changed"
        )
        public static let machineUnavailable = Self(
            code: "remote_host_identity_machine_unavailable"
        )
    }

    public actor HostIdentityStore {
        public static let account = "remote-host-secure-enclave-identity-v1"
        public static let algorithm = "p256-secure-enclave"

        private struct Record: Codable {
            let keyId: String
            let keyReference: Data
            let createdAt: Date
            let ownerAccountHash: String?
            let machineId: String?
            var credential: HostCredential?
        }

        private let keychain: any HostKeychain
        private let keyFactory: any HostSigningKeyFactory
        private let machineIdProvider: @Sendable () -> String?
        private var loadedIdentity: HostIdentity?
        private var loadedKey: (any HostSigningKey)?
        private var activeAccountContext: HostIdentityAccountContext?

        public init(
            keychain: any HostKeychain = SystemHostKeychain(),
            keyFactory: any HostSigningKeyFactory =
                SecureEnclaveHostSigningKeyFactory(),
            machineIdProvider: @escaping @Sendable () -> String? = HostMachineIdentity.hashedId
        ) {
            self.keychain = keychain
            self.keyFactory = keyFactory
            self.machineIdProvider = machineIdProvider
        }

        public func peekOwnerAccountHash() async -> String? {
            guard let data = try? await keychain.data(account: Self.account),
                let record = try? JSONDecoder().decode(Record.self, from: data)
            else {
                return nil
            }
            return record.ownerAccountHash
        }

        /// Background terminal workers may only adopt an existing matching enrollment.
        /// A stale bootstrap must never delete or replace another account's host key.
        public func activateExistingAccount(ownerAccountHash: String) async throws -> HostIdentityAccountContext {
            guard Self.isValidOwnerAccountHash(ownerAccountHash) else { throw HostIdentityError.invalidOwnerAccountHash }
            let machineId = try currentMachineId()
            guard let data = try await keychain.data(account: Self.account),
                  let record = try? JSONDecoder().decode(Record.self, from: data),
                  record.ownerAccountHash == ownerAccountHash, record.machineId == machineId,
                  record.credential != nil else { throw HostIdentityError.accountChanged }
            let context = HostIdentityAccountContext(ownerAccountHash: ownerAccountHash, generation: UUID())
            activeAccountContext = context
            clearCache()
            return context
        }

        public func activateAccount(
            ownerAccountHash: String
        ) async throws -> HostIdentityAccountContext {
            guard Self.isValidOwnerAccountHash(ownerAccountHash) else {
                throw HostIdentityError.invalidOwnerAccountHash
            }
            let machineId = try currentMachineId()

            let context = HostIdentityAccountContext(
                ownerAccountHash: ownerAccountHash,
                generation: UUID()
            )
            activeAccountContext = context
            clearCache()

            if let data = try await keychain.data(account: Self.account) {
                try requireCurrent(context)
                let record = try? JSONDecoder().decode(Record.self, from: data)
                // Software keys must survive logout, but a migrated home/shared
                // directory must never let a second Mac impersonate this host.
                // Legacy records have no trustworthy physical binding: re-enroll
                // with a fresh key rather than stamping a potentially copied key.
                if record?.ownerAccountHash != ownerAccountHash || record?.machineId != machineId {
                    try await keychain.delete(account: Self.account)
                    try requireCurrent(context)
                }
            }

            return context
        }

        public func deactivateAccount(
            context: HostIdentityAccountContext
        ) {
            guard activeAccountContext == context else { return }
            activeAccountContext = nil
            clearCache()
        }

        public func loadOrCreate(
            context: HostIdentityAccountContext
        ) async throws -> HostIdentity {
            try requireCurrent(context)
            if let loadedIdentity {
                return loadedIdentity
            }

            if let data = try await keychain.data(account: Self.account) {
                let record = try decodeOwnedRecord(data, context: context)
                let key = try restoreKey(from: record)
                try requireCurrent(context)
                return cache(record: record, key: key)
            }

            let key = try keyFactory.create()
            try requireCurrent(context)
            let record = Record(
                keyId: UUID().uuidString.lowercased(),
                keyReference: key.keyReference,
                createdAt: Date(),
                ownerAccountHash: context.ownerAccountHash,
                machineId: try currentMachineId(),
                credential: nil
            )
            try await persist(record, context: context)
            return cache(record: record, key: key)
        }

        public func sign(
            _ challenge: Data,
            context: HostIdentityAccountContext
        ) async throws -> Data {
            guard (1...4_096).contains(challenge.count) else {
                throw HostIdentityError.invalidChallenge
            }
            _ = try await loadOrCreate(context: context)
            try requireCurrent(context)
            guard let loadedKey else {
                throw HostIdentityError.invalidRecord
            }
            return try loadedKey.signature(for: challenge)
        }

        public func credential(
            context: HostIdentityAccountContext
        ) async throws -> HostCredential? {
            _ = try await loadOrCreate(context: context)
            guard let data = try await keychain.data(account: Self.account) else {
                throw HostIdentityError.invalidRecord
            }
            return try decodeOwnedRecord(data, context: context).credential
        }

        public func existingCredential(
            context: HostIdentityAccountContext
        ) async throws -> HostCredential? {
            try requireCurrent(context)
            guard let data = try await keychain.data(account: Self.account) else {
                return nil
            }
            return try decodeOwnedRecord(data, context: context).credential
        }

        public func bindCredential(
            _ credential: HostCredential,
            context: HostIdentityAccountContext
        ) async throws {
            try validate(credential)
            _ = try await loadOrCreate(context: context)
            guard let data = try await keychain.data(account: Self.account) else {
                throw HostIdentityError.invalidRecord
            }
            var record = try decodeOwnedRecord(data, context: context)
            record.credential = credential
            try await persist(record, context: context)
        }

        public func revoke() async throws {
            try await keychain.delete(account: Self.account)
            activeAccountContext = nil
            clearCache()
        }

        private func requireCurrent(
            _ context: HostIdentityAccountContext
        ) throws {
            guard activeAccountContext == context else {
                throw HostIdentityError.accountChanged
            }
        }

        private func decodeOwnedRecord(
            _ data: Data,
            context: HostIdentityAccountContext
        ) throws -> Record {
            try requireCurrent(context)
            guard let record = try? JSONDecoder().decode(Record.self, from: data),
                UUID(uuidString: record.keyId) != nil,
                record.ownerAccountHash == context.ownerAccountHash,
                record.machineId == (try currentMachineId())
            else {
                throw HostIdentityError.invalidRecord
            }
            return record
        }

        private func currentMachineId() throws -> String {
            guard let value = machineIdProvider(),
                value.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
            else {
                throw HostIdentityError.machineUnavailable
            }
            return value
        }

        private func restoreKey(from record: Record) throws -> any HostSigningKey {
            do {
                return try keyFactory.restore(reference: record.keyReference)
            } catch {
                throw HostIdentityError.invalidRecord
            }
        }

        private func persist(
            _ record: Record,
            context: HostIdentityAccountContext
        ) async throws {
            try requireCurrent(context)
            try await keychain.setData(
                try JSONEncoder().encode(record),
                account: Self.account,
                accessibility: .afterFirstUnlockThisDeviceOnly
            )
            try requireCurrent(context)
        }

        private func validate(_ credential: HostCredential) throws {
            guard UUID(uuidString: credential.hostId) != nil,
                credential.credentialVersion > 0,
                (1...64).contains(credential.displayName.count)
            else {
                throw HostIdentityError.invalidRecord
            }
        }

        private func clearCache() {
            loadedIdentity = nil
            loadedKey = nil
        }

        private static func isValidOwnerAccountHash(_ value: String) -> Bool {
            value.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
        }

        private func cache(
            record: Record,
            key: any HostSigningKey
        ) -> HostIdentity {
            let identity = HostIdentity(
                keyId: record.keyId,
                algorithm: Self.algorithm,
                publicKey: key.publicKey
            )
            loadedKey = key
            loadedIdentity = identity
            return identity
        }
    }

    public actor SystemHostKeychain: HostKeychain {
        private let service: String

        public init(
            service: String = RemoteProductIdentity.keychainPrefix + ".remote-host.identity.v2"
        ) {
            self.service = service
        }

        public func data(account: String) async throws -> Data? {
            var query = baseQuery(account: account)
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: CFTypeRef?
            let status = SecItemCopyMatching(
                query as CFDictionary,
                &result
            )
            if status == errSecItemNotFound {
                return nil
            }
            guard status == errSecSuccess, let data = result as? Data else {
                throw keychainError(status)
            }
            return data
        }

        public func setData(
            _ data: Data,
            account: String,
            accessibility: HostKeychainAccessibility
        ) async throws {
            let query = baseQuery(account: account)
            let updateStatus = SecItemUpdate(
                query as CFDictionary,
                [kSecValueData as String: data] as CFDictionary
            )
            if updateStatus == errSecSuccess {
                return
            }
            guard updateStatus == errSecItemNotFound else {
                throw keychainError(updateStatus)
            }

            var item = query
            item[kSecValueData as String] = data
            // The Developer ID build is intentionally not sandboxed and does
            // not carry a provisioning profile. On macOS that means the data
            // protection keychain returns errSecMissingEntitlement. Keep the
            // host record in a fresh, app-owned legacy item instead; the v2
            // service avoids the ACL attached to pre-release builds.
            _ = accessibility
            let addStatus = SecItemAdd(item as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                throw keychainError(addStatus)
            }
        }

        public func delete(account: String) async throws {
            let status = SecItemDelete(
                baseQuery(account: account) as CFDictionary
            )
            guard status == errSecSuccess || status == errSecItemNotFound else {
                throw keychainError(status)
            }
        }

        private func baseQuery(account: String) -> [String: Any] {
            [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ]
        }

        private func keychainError(_ status: OSStatus) -> NSError {
            NSError(
                domain: NSOSStatusErrorDomain,
                code: Int(status),
                userInfo: [
                    NSLocalizedDescriptionKey:
                        SecCopyErrorMessageString(status, nil) as String?
                        ?? "Keychain error \(status)"
                ]
            )
        }
    }

    public struct SecureEnclaveHostSigningKeyFactory:
        HostSigningKeyFactory, Sendable
    {
        public init() {}

        public func create() throws -> any HostSigningKey {
            var accessError: Unmanaged<CFError>?
            guard
                let accessControl = SecAccessControlCreateWithFlags(
                    nil,
                    kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                    .privateKeyUsage,
                    &accessError
                )
            else {
                throw accessError?.takeRetainedValue()
                    ?? HostIdentityError.secureEnclaveUnavailable
            }
            do {
                return SecureEnclaveHostSigningKey(
                    key: try SecureEnclave.P256.Signing.PrivateKey(
                        accessControl: accessControl
                    )
                )
            } catch {
                throw HostIdentityError.secureEnclaveUnavailable
            }
        }

        public func restore(reference: Data) throws -> any HostSigningKey {
            do {
                return SecureEnclaveHostSigningKey(
                    key: try SecureEnclave.P256.Signing.PrivateKey(
                        dataRepresentation: reference
                    )
                )
            } catch {
                throw HostIdentityError.invalidRecord
            }
        }
    }

    private struct SecureEnclaveHostSigningKey:
        HostSigningKey, @unchecked Sendable
    {
        let key: SecureEnclave.P256.Signing.PrivateKey

        var keyReference: Data {
            key.dataRepresentation
        }

        var publicKey: Data {
            key.publicKey.x963Representation
        }

        func signature(for challenge: Data) throws -> Data {
            try key.signature(for: challenge).derRepresentation
        }
    }
#endif
