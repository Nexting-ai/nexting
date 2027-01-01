import Foundation

public enum NetworkPinVerdict: Equatable, Sendable { case firstSeen, known, changed(previousKeyId: String) }

/// Trust-on-first-use pins: `network/peers.json` in the state folder (0600,
/// atomic writes) remembers `(account, device) → keyId`. A pinned device that
/// shows up with another key is refused locally, whatever Cloud says.
public struct NetworkPeerPins: Sendable {
    private static let lock = NSLock()
    private let file: URL

    public init(file: URL) { self.file = file }

    private struct Document: Codable { var v = 1; var pins: [String: [String: String]] = [:] }

    /// `firstSeen` is written immediately.
    public func check(accountId: String, deviceId: String, keyId: String) throws -> NetworkPinVerdict {
        try Self.lock.withLock {
            var document = try load()
            if let known = document.pins[accountId]?[deviceId] {
                return known == keyId ? .known : .changed(previousKeyId: known)
            }
            document.pins[accountId, default: [:]][deviceId] = keyId
            try save(document)
            return .firstSeen
        }
    }

    /// The person at this Mac confirmed the new key ("是我重装的，信任新钥匙").
    public func trust(accountId: String, deviceId: String, keyId: String) throws {
        try Self.lock.withLock {
            var document = try load()
            document.pins[accountId, default: [:]][deviceId] = keyId
            try save(document)
        }
    }

    private func load() throws -> Document {
        guard let data = try? Data(contentsOf: file) else { return Document() }
        // A damaged file must not silently reset every pin to "first seen".
        guard let document = try? JSONDecoder().decode(Document.self, from: data), document.v == 1 else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return document
    }

    private func save(_ document: Document) throws {
        let directory = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let temporary = directory.appendingPathComponent(".\(file.lastPathComponent).\(UUID().uuidString).tmp")
        let data = try JSONEncoder().encode(document)
        guard FileManager.default.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        guard rename(temporary.path, file.path) == 0 else {
            try? FileManager.default.removeItem(at: temporary)
            throw CocoaError(.fileWriteUnknown)
        }
    }
}
