#if os(macOS)
    import Foundation
    import Testing

    @testable import NextingRemoteMac

    private actor InMemoryAutoUnlockKeychain: HostKeychain {
        private var values: [String: Data] = [:]

        func data(account: String) async throws -> Data? {
            values[account]
        }

        func setData(
            _ data: Data,
            account: String,
            accessibility: HostKeychainAccessibility
        ) async throws {
            _ = accessibility
            values[account] = data
        }

        func delete(account: String) async throws {
            values.removeValue(forKey: account)
        }
    }

    private let testContext = AutoUnlockCredentialContext(
        accountHash: String(repeating: "a", count: 64),
        machineId: String(repeating: "b", count: 64)
    )

    @Test
    func storeRoundTripsSecretWithoutExposingItInAvailability() async throws {
        let keychain = InMemoryAutoUnlockKeychain()
        let store = SystemAutoUnlockSecretStore(keychain: keychain)
        let secret = Data("local-password".utf8)

        #expect(await store.availability(context: testContext) == .notConfigured)
        try await store.enroll(secret: secret, context: testContext)
        #expect(await store.availability(context: testContext) == .ready)
        #expect(try await store.load(context: testContext) == secret)
    }

    @Test
    func wrongContextCannotLoadRecord() async throws {
        let keychain = InMemoryAutoUnlockKeychain()
        let store = SystemAutoUnlockSecretStore(keychain: keychain)
        try await store.enroll(
            secret: Data("local-password".utf8),
            context: testContext
        )
        let wrong = AutoUnlockCredentialContext(
            accountHash: String(repeating: "c", count: 64),
            machineId: testContext.machineId
        )
        do {
            _ = try await store.load(context: wrong)
            Issue.record("wrong context unexpectedly loaded a credential")
        } catch let error as AutoUnlockCredentialStoreError {
            #expect(error == .invalidRecord)
        } catch {
            Issue.record("unexpected error: \(error)")
        }
    }

    @Test
    func deleteRevokesCredential() async throws {
        let keychain = InMemoryAutoUnlockKeychain()
        let store = SystemAutoUnlockSecretStore(keychain: keychain)
        try await store.enroll(
            secret: Data("local-password".utf8),
            context: testContext
        )
        try await store.delete()
        #expect(await store.availability(context: testContext) == .notConfigured)
        #expect(try await store.load(context: testContext) == nil)
    }

    @Test
    func invalidContextAndEmptySecretAreRejected() async throws {
        let keychain = InMemoryAutoUnlockKeychain()
        let store = SystemAutoUnlockSecretStore(keychain: keychain)
        do {
            try await store.enroll(secret: Data(), context: testContext)
            Issue.record("empty secret unexpectedly enrolled")
        } catch let error as AutoUnlockCredentialStoreError {
            #expect(error == .invalidInput)
        } catch {
            Issue.record("unexpected error: \(error)")
        }
        do {
            try await store.enroll(
                secret: Data("password".utf8),
                context: .init(accountHash: "bad", machineId: testContext.machineId)
            )
            Issue.record("invalid account hash unexpectedly enrolled")
        } catch let error as AutoUnlockCredentialStoreError {
            #expect(error == .invalidInput)
        } catch {
            Issue.record("unexpected error: \(error)")
        }
    }
#endif
