#if os(macOS)
    import Foundation
    import NextingRemoteProtocol

    public enum AutoUnlockCredentialAvailability: Equatable, Sendable {
        case notConfigured
        case ready
        case unavailableInLoginWindow
        case invalidRecord
    }

    public struct AutoUnlockCredentialContext: Equatable, Sendable {
        public let accountHash: String
        public let machineId: String

        public init(accountHash: String, machineId: String) {
            self.accountHash = accountHash
            self.machineId = machineId
        }
    }

    public protocol AutoUnlockSecretStore: Sendable {
        func enroll(
            secret: Data,
            context: AutoUnlockCredentialContext
        ) async throws
        func load(
            context: AutoUnlockCredentialContext
        ) async throws -> Data?
        func delete() async throws
        func availability(
            context: AutoUnlockCredentialContext
        ) async -> AutoUnlockCredentialAvailability
    }

    /// A credential record is stored as one protected Keychain item. The
    /// account and machine binding are inside the item so a copied item cannot
    /// be adopted by another signed Nexting installation or account.
    public actor SystemAutoUnlockSecretStore: AutoUnlockSecretStore {
        public static let account = "remote-auto-unlock-v1"

        private struct Record: Codable, Equatable {
            let version: Int
            let accountHash: String
            let machineId: String
            let secret: Data
        }

        private let keychain: any HostKeychain

        public init(
            keychain: any HostKeychain = SystemHostKeychain(
                service: RemoteProductIdentity.keychainPrefix + ".remote-host.auto-unlock.v1"
            )
        ) {
            self.keychain = keychain
        }

        public func enroll(
            secret: Data,
            context: AutoUnlockCredentialContext
        ) async throws {
            guard !secret.isEmpty,
                Self.isValidHash(context.accountHash),
                Self.isValidMachineId(context.machineId)
            else {
                throw AutoUnlockCredentialStoreError.invalidInput
            }
            let record = Record(
                version: 1,
                accountHash: context.accountHash,
                machineId: context.machineId,
                secret: secret
            )
            let data = try JSONEncoder().encode(record)
            try await keychain.setData(
                data,
                account: Self.account,
                accessibility: .afterFirstUnlockThisDeviceOnly
            )
        }

        public func load(
            context: AutoUnlockCredentialContext
        ) async throws -> Data? {
            guard let data = try await keychain.data(account: Self.account) else {
                return nil
            }
            guard let record = try? JSONDecoder().decode(Record.self, from: data),
                record.version == 1,
                record.accountHash == context.accountHash,
                record.machineId == context.machineId,
                !record.secret.isEmpty
            else {
                throw AutoUnlockCredentialStoreError.invalidRecord
            }
            return record.secret
        }

        public func delete() async throws {
            try await keychain.delete(account: Self.account)
        }

        public func availability(
            context: AutoUnlockCredentialContext
        ) async -> AutoUnlockCredentialAvailability {
            do {
                guard let secret = try await load(context: context) else {
                    return .notConfigured
                }
                return secret.isEmpty ? .invalidRecord : .ready
            } catch let error as AutoUnlockCredentialStoreError {
                if error == .invalidRecord { return .invalidRecord }
                return .unavailableInLoginWindow
            } catch {
                return .unavailableInLoginWindow
            }
        }

        private static func isValidHash(_ value: String) -> Bool {
            value.count == 64 && value.allSatisfy(\.isHexDigit)
        }

        private static func isValidMachineId(_ value: String) -> Bool {
            value.count == 64 && value.allSatisfy(\.isHexDigit)
        }
    }

    public enum AutoUnlockCredentialStoreError: Error, Equatable, Sendable {
        case invalidInput
        case invalidRecord
    }
#endif
