#if os(macOS)
    import CryptoKit
    import Foundation
    import Testing
    @testable import NextingRemoteMac

    private actor MemoryKeychain: HostKeychain {
        private var values: [String: Data] = [:]
        private(set) var writes: [(String, HostKeychainAccessibility)] = []
        private(set) var deletedAccounts: [String] = []

        func data(account: String) async throws -> Data? {
            values[account]
        }

        func setData(
            _ data: Data,
            account: String,
            accessibility: HostKeychainAccessibility
        ) async throws {
            values[account] = data
            writes.append((account, accessibility))
        }

        func delete(account: String) async throws {
            values.removeValue(forKey: account)
            deletedAccounts.append(account)
        }

        func snapshot() -> (
            [(String, HostKeychainAccessibility)],
            [String]
        ) {
            (writes, deletedAccounts)
        }

        func seed(_ data: Data, account: String = HostIdentityStore.account) {
            values[account] = data
        }
    }

    private struct FakeSigningKey: HostSigningKey {
        let keyReference: Data
        let publicKey: Data

        func signature(for challenge: Data) throws -> Data {
            Data("signature:".utf8) + challenge
        }
    }

    private final class FakeSigningKeyFactory:
        HostSigningKeyFactory, @unchecked Sendable
    {
        private let lock = NSLock()
        private var count = 0

        func create() throws -> any HostSigningKey {
            let value = lock.withLock {
                count += 1
                return count
            }
            return FakeSigningKey(
                keyReference: Data("key-\(value)".utf8),
                publicKey: Data("public-\(value)".utf8)
            )
        }

        func restore(reference: Data) throws -> any HostSigningKey {
            let suffix = String(decoding: reference, as: UTF8.self)
                .replacingOccurrences(of: "key-", with: "")
            return FakeSigningKey(
                keyReference: reference,
                publicKey: Data("public-\(suffix)".utf8)
            )
        }

        var creationCount: Int {
            lock.withLock { count }
        }
    }

    private struct LegacyRecord: Codable {
        let keyId: String
        let keyReference: Data
        let createdAt: Date
        let credential: HostCredential?
    }

    private let ownerAHash = String(repeating: "a", count: 64)
    private let ownerBHash = String(repeating: "b", count: 64)

    @Test
    func missingPhysicalIdentityCannotEnrollOrReuseACredential() async throws {
        let factory = FakeSigningKeyFactory()
        let store = HostIdentityStore(
            keychain: MemoryKeychain(), keyFactory: factory, machineIdProvider: { nil }
        )
        await #expect(throws: HostIdentityError.machineUnavailable) {
            _ = try await store.activateAccount(ownerAccountHash: ownerAHash)
        }
        #expect(factory.creationCount == 0)
    }

    @Test
    func copiedMachineStoreRotatesWhileOriginalKeepsItsIdentity() async throws {
        let originalKeychain = MemoryKeychain()
        let copiedKeychain = MemoryKeychain()
        let factory = FakeSigningKeyFactory()
        let originalStore = HostIdentityStore(
            keychain: originalKeychain, keyFactory: factory,
            machineIdProvider: { String(repeating: "1", count: 64) }
        )
        let originalContext = try await originalStore.activateAccount(ownerAccountHash: ownerAHash)
        let originalIdentity = try await originalStore.loadOrCreate(context: originalContext)
        let credential = HostCredential(hostId: UUID().uuidString, credentialVersion: 1, displayName: "MacBook Pro")
        try await originalStore.bindCredential(credential, context: originalContext)
        await copiedKeychain.seed(try #require(await originalKeychain.data(account: HostIdentityStore.account)))
        let copiedStore = HostIdentityStore(
            keychain: copiedKeychain, keyFactory: factory,
            machineIdProvider: { String(repeating: "2", count: 64) }
        )
        let copiedContext = try await copiedStore.activateAccount(ownerAccountHash: ownerAHash)
        #expect(try await copiedStore.existingCredential(context: copiedContext) == nil)
        #expect(try await copiedStore.loadOrCreate(context: copiedContext) != originalIdentity)
        #expect(try await originalStore.credential(context: originalContext) == credential)
        #expect(try await originalStore.loadOrCreate(context: originalContext) == originalIdentity)
    }

    @Test(arguments: [false, true])
    func copiedOrUnboundMachineCredentialIsRotated(legacy: Bool) async throws {
        let keychain = MemoryKeychain()
        let factory = FakeSigningKeyFactory()
        let store = HostIdentityStore(keychain: keychain, keyFactory: factory)
        let context = try await store.activateAccount(ownerAccountHash: ownerAHash)
        let original = try await store.loadOrCreate(context: context)
        try await store.bindCredential(
            HostCredential(hostId: UUID().uuidString, credentialVersion: 3, displayName: "MacBook Pro"),
            context: context
        )
        let data = try #require(await keychain.data(account: HostIdentityStore.account))
        var record = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        if legacy {
            record.removeValue(forKey: "machineId")
        } else {
            record["machineId"] = String(repeating: "f", count: 64)
        }
        await keychain.seed(try JSONSerialization.data(withJSONObject: record))

        // Also exercise the cached key: reactivation must discard it.
        let next = try await store.activateAccount(ownerAccountHash: ownerAHash)
        #expect(try await store.existingCredential(context: next) == nil)
        let replacement = try await store.loadOrCreate(context: next)
        #expect(replacement.publicKey != original.publicKey)
        #expect(factory.creationCount == 2)
    }

    @Test
    func sameAccountReactivationKeepsCredentialAndIdentity() async throws {
        let keychain = MemoryKeychain()
        let factory = FakeSigningKeyFactory()
        let store = HostIdentityStore(keychain: keychain, keyFactory: factory)
        let firstContext = try await store.activateAccount(ownerAccountHash: ownerAHash)
        let firstIdentity = try await store.loadOrCreate(context: firstContext)
        let credential = HostCredential(
            hostId: UUID().uuidString.lowercased(),
            credentialVersion: 1,
            displayName: "Owner A Mac"
        )
        try await store.bindCredential(credential, context: firstContext)

        let refreshedContext = try await store.activateAccount(ownerAccountHash: ownerAHash)
        let refreshedIdentity = try await store.loadOrCreate(context: refreshedContext)

        #expect(refreshedIdentity == firstIdentity)
        #expect(try await store.existingCredential(context: refreshedContext) == credential)
        #expect(factory.creationCount == 1)
    }

    @Test
    func differentAccountActivationRevokesOldCredentialAndProofKey() async throws {
        let keychain = MemoryKeychain()
        let factory = FakeSigningKeyFactory()
        let store = HostIdentityStore(keychain: keychain, keyFactory: factory)
        let ownerA = try await store.activateAccount(ownerAccountHash: ownerAHash)
        let firstIdentity = try await store.loadOrCreate(context: ownerA)
        try await store.bindCredential(
            HostCredential(
                hostId: UUID().uuidString.lowercased(),
                credentialVersion: 1,
                displayName: "Owner A Mac"
            ),
            context: ownerA
        )

        let ownerB = try await store.activateAccount(ownerAccountHash: ownerBHash)
        #expect(try await store.existingCredential(context: ownerB) == nil)
        let secondIdentity = try await store.loadOrCreate(context: ownerB)

        #expect(secondIdentity != firstIdentity)
        #expect(factory.creationCount == 2)
        #expect(await keychain.snapshot().1 == [HostIdentityStore.account])
        await #expect(throws: HostIdentityError.accountChanged) {
            _ = try await store.sign(Data("old-proof".utf8), context: ownerA)
        }
    }

    @Test
    func legacyCredentialWithoutOwnerFailsClosedAndReenrolls() async throws {
        let keychain = MemoryKeychain()
        let legacy = LegacyRecord(
            keyId: UUID().uuidString.lowercased(),
            keyReference: Data("key-legacy".utf8),
            createdAt: Date(timeIntervalSince1970: 1_700_000_000),
            credential: HostCredential(
                hostId: UUID().uuidString.lowercased(),
                credentialVersion: 1,
                displayName: "Legacy Mac"
            )
        )
        await keychain.seed(try JSONEncoder().encode(legacy))
        let factory = FakeSigningKeyFactory()
        let store = HostIdentityStore(keychain: keychain, keyFactory: factory)

        let context = try await store.activateAccount(ownerAccountHash: ownerBHash)

        #expect(try await store.existingCredential(context: context) == nil)
        _ = try await store.loadOrCreate(context: context)
        #expect(factory.creationCount == 1)
        #expect(await keychain.snapshot().1 == [HostIdentityStore.account])
    }

    @Test
    func identityIsStableAndStoredAsThisDeviceOnly() async throws {
        let keychain = MemoryKeychain()
        let factory = FakeSigningKeyFactory()
        let firstStore = HostIdentityStore(
            keychain: keychain,
            keyFactory: factory
        )
        let firstContext = try await firstStore.activateAccount(ownerAccountHash: ownerAHash)
        let first = try await firstStore.loadOrCreate(context: firstContext)
        let secondStore = HostIdentityStore(
            keychain: keychain,
            keyFactory: factory
        )
        let secondContext = try await secondStore.activateAccount(ownerAccountHash: ownerAHash)
        let second = try await secondStore.loadOrCreate(context: secondContext)

        #expect(first == second)
        #expect(factory.creationCount == 1)
        let snapshot = await keychain.snapshot()
        #expect(snapshot.0.count == 1)
        #expect(snapshot.0.first?.1 == .afterFirstUnlockThisDeviceOnly)
    }

    @Test
    func identitySignsChallengesWithoutExportingPrivateMaterial() async throws {
        let store = HostIdentityStore(
            keychain: MemoryKeychain(),
            keyFactory: FakeSigningKeyFactory()
        )
        let context = try await store.activateAccount(ownerAccountHash: ownerAHash)
        let identity = try await store.loadOrCreate(context: context)
        let signature = try await store.sign(Data("challenge".utf8), context: context)

        #expect(identity.algorithm == "p256-secure-enclave")
        #expect(signature == Data("signature:challenge".utf8))
        #expect(identity.publicKey == Data("public-1".utf8))
    }

    @Test
    func existingCredentialDoesNotCreateIdentityBeforeEnrollment() async throws {
        let keychain = MemoryKeychain()
        let factory = FakeSigningKeyFactory()
        let store = HostIdentityStore(
            keychain: keychain,
            keyFactory: factory
        )
        let context = try await store.activateAccount(ownerAccountHash: ownerAHash)

        #expect(try await store.existingCredential(context: context) == nil)
        #expect(factory.creationCount == 0)
        #expect(await keychain.snapshot().0.isEmpty)
    }

    @Test
    func revocationDeletesTheReferenceAndForcesANewIdentity() async throws {
        let keychain = MemoryKeychain()
        let factory = FakeSigningKeyFactory()
        let store = HostIdentityStore(
            keychain: keychain,
            keyFactory: factory
        )
        let firstContext = try await store.activateAccount(ownerAccountHash: ownerAHash)
        let first = try await store.loadOrCreate(context: firstContext)

        try await store.revoke()
        let secondContext = try await store.activateAccount(ownerAccountHash: ownerAHash)
        let second = try await store.loadOrCreate(context: secondContext)

        #expect(first.keyId != second.keyId)
        #expect(first.publicKey != second.publicKey)
        #expect(await keychain.snapshot().1 == [HostIdentityStore.account])
    }

    @Test
    func productionSecureEnclaveKeySignsAndRestoresOnAppleSilicon() throws {
        #expect(SecureEnclave.isAvailable)
        guard SecureEnclave.isAvailable else {
            return
        }
        let factory = SecureEnclaveHostSigningKeyFactory()
        let key = try factory.create()
        let challenge = Data("owned-mac-secure-enclave-probe".utf8)
        let signature = try key.signature(for: challenge)
        let publicKey = try P256.Signing.PublicKey(
            x963Representation: key.publicKey
        )
        let ecdsa = try P256.Signing.ECDSASignature(
            derRepresentation: signature
        )

        #expect(publicKey.isValidSignature(ecdsa, for: challenge))
        let restored = try factory.restore(reference: key.keyReference)
        #expect(restored.publicKey == key.publicKey)
    }
    @Test
    func terminalAdoptionRejectsWrongAccountWithoutMutatingEnrollment() async throws {
        let keychain = MemoryKeychain(), factory = FakeSigningKeyFactory()
        let store = HostIdentityStore(keychain: keychain, keyFactory: factory, machineIdProvider: { String(repeating: "1", count: 64) })
        let context = try await store.activateAccount(ownerAccountHash: ownerAHash)
        _ = try await store.loadOrCreate(context: context)
        let credential = HostCredential(hostId: UUID().uuidString, credentialVersion: 1, displayName: "Fixture")
        try await store.bindCredential(credential, context: context)
        let before = try await keychain.data(account: HostIdentityStore.account)
        await #expect(throws: HostIdentityError.accountChanged) {
            _ = try await store.activateExistingAccount(ownerAccountHash: ownerBHash)
        }
        #expect(try await keychain.data(account: HostIdentityStore.account) == before)
        #expect(await keychain.deletedAccounts.isEmpty)
        let adopted = try await store.activateExistingAccount(ownerAccountHash: ownerAHash)
        #expect(try await store.credential(context: adopted) == credential)
        #expect(factory.creationCount == 1)
    }
#endif
