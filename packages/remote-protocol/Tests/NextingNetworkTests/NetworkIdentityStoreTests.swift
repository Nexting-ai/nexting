import CryptoKit
import Foundation
import Testing
@testable import NextingNetwork

private final class MemoryKeychain: NetworkKeychain, @unchecked Sendable {
    var items: [String: Data] = [:]
    func read(account: String) throws -> Data? { items[account] }
    func write(_ data: Data, account: String) throws { items[account] = data }
    func delete(account: String) throws { items[account] = nil }
}
private struct NoEnclaveFactory: NetworkKeyFactory {
    var isSecureEnclaveAvailable: Bool { false }
    func createSecureEnclave() throws -> Data { throw CocoaError(.featureUnsupported) }
    func signer(record: Data) throws -> NetworkSigner { try CryptoKitNetworkKeyFactory().signer(record: record) }
}
private struct BrokenEnclaveFactory: NetworkKeyFactory {
    var isSecureEnclaveAvailable: Bool { true }
    func createSecureEnclave() throws -> Data { throw NetworkIdentityError.secureEnclaveUnavailable }
    func signer(record: Data) throws -> NetworkSigner { try CryptoKitNetworkKeyFactory().signer(record: record) }
}
private final class Lines: @unchecked Sendable { var values: [String] = [] }

@Suite struct NetworkIdentityStoreTests {
    @Test func softwareFallbackIsStablePerAccountAndLabelled() async throws {
        let keychain = MemoryKeychain(), store = NetworkIdentityStore(keychain: keychain, factory: NoEnclaveFactory())
        let a1 = try await store.signer(accountId: "user-1"), a2 = try await store.signer(accountId: "user-1")
        let b = try await store.signer(accountId: "user-2")
        #expect(a1.keyKind == .software)
        #expect(a1.publicKey == a2.publicKey && a1.keyId == a2.keyId)
        #expect(a1.publicKey != b.publicKey, "one key per account: accounts are not linkable")
        #expect(a1.keyId == NetworkIdentityProof.keyId(publicKey: a1.publicKey))
        let message = Data("m".utf8)
        #expect(NetworkIdentityProof.verify(publicKey: a1.publicKey, message: message, signature: try a1.sign(message)))
        #expect(keychain.items.keys.sorted() == [NetworkIdentityStore.account(for: "user-1"), NetworkIdentityStore.account(for: "user-2")].sorted())
        #expect(NetworkIdentityStore.account(for: "user-1").count == 32)
        let reopened = try await NetworkIdentityStore(keychain: keychain, factory: NoEnclaveFactory()).signer(accountId: "user-1")
        #expect(reopened.publicKey == a1.publicKey, "the stored record restores the same key")
    }

    @Test func aCorruptRecordFailsClosedInsteadOfSilentlyMakingANewKey() async throws {
        let keychain = MemoryKeychain(), store = NetworkIdentityStore(keychain: keychain, factory: NoEnclaveFactory())
        keychain.items[NetworkIdentityStore.account(for: "user-1")] = Data("garbage".utf8)
        await #expect(throws: NetworkIdentityError.invalidRecord) { _ = try await store.signer(accountId: "user-1") }
        #expect(keychain.items[NetworkIdentityStore.account(for: "user-1")] == Data("garbage".utf8), "never overwritten")
    }

    @Test func aFailedEnclaveCreationFallsBackHonestlyAndSaysSo() async throws {
        let lines = Lines()
        let store = NetworkIdentityStore(keychain: MemoryKeychain(), factory: BrokenEnclaveFactory(), log: { lines.values.append($0) })
        #expect(try await store.signer(accountId: "u").keyKind == .software)
        #expect(lines.values == ["key_kind=software reason=secure_enclave_create_failed"])
    }

    @Test func forgetRemovesOnlyThatAccount() async throws {
        let keychain = MemoryKeychain(), store = NetworkIdentityStore(keychain: keychain, factory: NoEnclaveFactory())
        let first = try await store.signer(accountId: "u")
        _ = try await store.signer(accountId: "v")
        try await store.forget(accountId: "u")
        #expect(keychain.items.count == 1)
        #expect(try await store.signer(accountId: "u").publicKey != first.publicKey)
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_SE_SPIKE"] == "1"))
    func secureEnclaveRecordRestores() throws {
        let factory = CryptoKitNetworkKeyFactory()
        let record = try factory.createSecureEnclave()
        let a = try factory.signer(record: record), b = try factory.signer(record: record)
        #expect(a.keyKind == .secureEnclave && a.publicKey == b.publicKey)
        #expect(NetworkIdentityProof.verify(publicKey: a.publicKey, message: Data("x".utf8), signature: try b.sign(Data("x".utf8))))
    }
}
