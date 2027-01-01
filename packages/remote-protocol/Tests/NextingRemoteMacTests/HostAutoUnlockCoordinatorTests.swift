#if os(macOS)
    import Foundation
    import Testing
    import NextingRemoteProtocol
    @testable import NextingRemoteMac

    private actor RecordingAutoUnlocker: HostLoginWindowUnlocking {
        private(set) var secrets: [Data] = []
        let result: HostAutoUnlockAttempt

        init(result: HostAutoUnlockAttempt) { self.result = result }

        func attempt(secret: Data) async -> HostAutoUnlockAttempt {
            secrets.append(secret)
            return result
        }
    }

    private actor AutoUnlockTestKeychain: HostKeychain {
        var value: Data?
        func data(account: String) async throws -> Data? { value }
        func setData(_ data: Data, account: String, accessibility: HostKeychainAccessibility) async throws {
            value = data
        }
        func delete(account: String) async throws { value = nil }
    }

    @Test
    func coordinatorDoesNotUnlockWhenScreenIsAlreadyOpen() async throws {
        let keychain = AutoUnlockTestKeychain()
        let store = SystemAutoUnlockSecretStore(keychain: keychain)
        let context = AutoUnlockCredentialContext(
            accountHash: String(repeating: "a", count: 64),
            machineId: String(repeating: "b", count: 64)
        )
        try await store.enroll(secret: Data("secret".utf8), context: context)
        let unlocker = RecordingAutoUnlocker(result: .unlocked)
        let coordinator = HostAutoUnlockCoordinator(
            store: store,
            unlocker: unlocker,
            isLocked: { false }
        )

        #expect(await coordinator.attempt(requestId: 1, context: context) == .unavailable)
        #expect(await unlocker.secrets.isEmpty)
    }

    @Test
    func coordinatorLoadsSecretLocallyAndReturnsUnlockOutcome() async throws {
        let keychain = AutoUnlockTestKeychain()
        let store = SystemAutoUnlockSecretStore(keychain: keychain)
        let context = AutoUnlockCredentialContext(
            accountHash: String(repeating: "a", count: 64),
            machineId: String(repeating: "b", count: 64)
        )
        try await store.enroll(secret: Data("secret".utf8), context: context)
        let unlocker = RecordingAutoUnlocker(result: .unlocked)
        let coordinator = HostAutoUnlockCoordinator(
            store: store,
            unlocker: unlocker,
            isLocked: { true }
        )

        #expect(await coordinator.attempt(requestId: 1, context: context) == .unlocked)
        #expect(await unlocker.secrets == [Data("secret".utf8)])
    }
#endif
