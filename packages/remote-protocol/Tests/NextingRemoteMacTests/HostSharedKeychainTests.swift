#if os(macOS)
    import CryptoKit
    import Foundation
    import Testing

    @testable import NextingRemoteMac

    @Test
    func sharedKeychainRoundTripsIdentityOnDisk() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(
                "nexting-shared-keychain-\(UUID().uuidString)",
                isDirectory: true
            )
        defer {
            try? FileManager.default.removeItem(at: directory)
        }
        let keychain = HostSharedKeychain(directory: directory)
        let payload = Data("host-identity".utf8)

        #expect(try await keychain.data(account: "remote-host") == nil)

        try await keychain.setData(
            payload,
            account: "remote-host",
            accessibility: .afterFirstUnlockThisDeviceOnly
        )
        #expect(try await keychain.data(account: "remote-host") == payload)

        let attributes = try FileManager.default.attributesOfItem(
            atPath: directory.path
        )
        let permissions = attributes[.posixPermissions] as? NSNumber
        #expect(permissions?.intValue == 0o700)

        let file = await keychain.fileURL(for: "remote-host")
        let fileAttributes = try FileManager.default.attributesOfItem(
            atPath: file.path
        )
        let filePermissions = fileAttributes[.posixPermissions] as? NSNumber
        #expect(filePermissions?.intValue == 0o600)

        try await keychain.delete(account: "remote-host")
        #expect(try await keychain.data(account: "remote-host") == nil)
    }

    @Test
    func softwareFactoryRestoresTheSameP256Key() throws {
        let factory = SoftwareHostSigningKeyFactory()
        let created = try factory.create()
        let restored = try factory.restore(reference: created.keyReference)
        #expect(restored.publicKey == created.publicKey)
        let challenge = Data("lock-agent-challenge".utf8)
        let publicKey = try P256.Signing.PublicKey(
            x963Representation: created.publicKey
        )
        let createdSignature = try P256.Signing.ECDSASignature(
            derRepresentation: created.signature(for: challenge)
        )
        let restoredSignature = try P256.Signing.ECDSASignature(
            derRepresentation: restored.signature(for: challenge)
        )
        #expect(publicKey.isValidSignature(createdSignature, for: challenge))
        #expect(publicKey.isValidSignature(restoredSignature, for: challenge))
    }
#endif
