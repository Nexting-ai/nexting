import CryptoKit
import Foundation

/// One ephemeral viewer key per visible fetch. The relay never receives either private key.
public struct RemoteWallpaperEnvelope: Codable, Sendable {
    public let sender: Data
    public let sealed: Data

    private static func key(privateKey: Curve25519.KeyAgreement.PrivateKey, peer: Data,
                            hostID: String, version: String) throws -> SymmetricKey {
        let publicKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peer)
        let secret = try privateKey.sharedSecretFromKeyAgreement(with: publicKey)
        let info = Data("nexting.wallpaper.v1|\(hostID.lowercased())|\(version)".utf8)
        return secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(), sharedInfo: info, outputByteCount: 32)
    }

    public init(jpeg: Data, recipient: Data, hostID: String, version: String) throws {
        let ephemeral = Curve25519.KeyAgreement.PrivateKey()
        let key = try Self.key(privateKey: ephemeral, peer: recipient, hostID: hostID, version: version)
        sender = ephemeral.publicKey.rawRepresentation
        sealed = try ChaChaPoly.seal(jpeg, using: key).combined
    }

    public func open(using privateKey: Curve25519.KeyAgreement.PrivateKey, hostID: String, version: String) throws -> Data {
        guard sealed.count <= RemoteHostCoverPolicy.maxBytes + 28 else { throw CocoaError(.fileReadCorruptFile) }
        let key = try Self.key(privateKey: privateKey, peer: sender, hostID: hostID, version: version)
        return try ChaChaPoly.open(ChaChaPoly.SealedBox(combined: sealed), using: key)
    }
}

public struct RemoteWallpaperQuery: Codable, Equatable, Sendable {
    public let publicKey: Data
    public let version: String
    public init(publicKey: Data, version: String) {
        self.publicKey = publicKey
        self.version = version
    }
}
