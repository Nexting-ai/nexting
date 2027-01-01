#if os(macOS)
    import CryptoKit
    import Foundation
    import NextingRemoteProtocol

    /// File identity readable at the LoginWindow session. The user
    /// keychain is locked there, so the host key lives in Shared.
    public actor HostSharedKeychain: HostKeychain {
        public static let defaultDirectory = URL(
            fileURLWithPath: RemoteProductIdentity.sharedDirectoryPath + "/remote-host",
            isDirectory: true
        )

        private let directory: URL

        public init(directory: URL = HostSharedKeychain.defaultDirectory) {
            self.directory = directory
        }

        public func data(account: String) async throws -> Data? {
            let url = fileURL(for: account)
            guard FileManager.default.fileExists(atPath: url.path) else {
                return nil
            }
            return try Data(contentsOf: url)
        }

        public func setData(
            _ data: Data,
            account: String,
            accessibility: HostKeychainAccessibility
        ) async throws {
            _ = accessibility
            try FileManager.default.createDirectory(
                at: directory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try FileManager.default.setAttributes(
                [.posixPermissions: 0o700],
                ofItemAtPath: directory.path
            )
            let url = fileURL(for: account)
            try data.write(to: url, options: .atomic)
            try FileManager.default.setAttributes(
                [.posixPermissions: 0o600],
                ofItemAtPath: url.path
            )
        }

        public func delete(account: String) async throws {
            let url = fileURL(for: account)
            guard FileManager.default.fileExists(atPath: url.path) else {
                return
            }
            try FileManager.default.removeItem(at: url)
        }

        public func fileURL(for account: String) -> URL {
            let fileName = Data(account.utf8)
                .base64EncodedString()
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "=", with: "")
            return directory.appendingPathComponent(
                "\(fileName).identity",
                isDirectory: false
            )
        }
    }

    /// Software P-256 so the LoginWindow agent can sign. Secure Enclave
    /// keys are bound to the user session and disappear at logout.
    public struct SoftwareHostSigningKeyFactory:
        HostSigningKeyFactory, Sendable
    {
        public init() {}

        public func create() throws -> any HostSigningKey {
            SoftwareHostSigningKey(key: P256.Signing.PrivateKey())
        }

        public func restore(reference: Data) throws -> any HostSigningKey {
            SoftwareHostSigningKey(
                key: try P256.Signing.PrivateKey(rawRepresentation: reference)
            )
        }
    }

    private struct SoftwareHostSigningKey:
        HostSigningKey, @unchecked Sendable
    {
        let key: P256.Signing.PrivateKey

        var keyReference: Data { key.rawRepresentation }
        var publicKey: Data { key.publicKey.x963Representation }

        func signature(for challenge: Data) throws -> Data {
            try key.signature(for: challenge).derRepresentation
        }
    }
#endif
