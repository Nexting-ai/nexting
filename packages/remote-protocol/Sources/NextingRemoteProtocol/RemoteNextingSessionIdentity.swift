import Foundation

/// Published by the visible Nexting computer paper on its owning window.
/// No transcript, title, credentials, or runtime focus guesses are involved.
public struct RemoteNextingSessionIdentity: Codable, Equatable, Sendable {
    public static let prefix = "nexting.computer-session.v1:"
    public let sourceDeviceId: String
    public let sessionId: String

    public init(sourceDeviceId: String, sessionId: String) {
        self.sourceDeviceId = sourceDeviceId
        self.sessionId = sessionId
    }

    public var windowIdentifier: String? {
        guard isValid, let data = try? JSONEncoder().encode(self) else { return nil }
        return Self.prefix + data.base64EncodedString()
    }

    public static func read(_ identifier: String?, sourceDeviceId: String) -> Self? {
        guard let identifier, identifier.utf8.count <= 2048, identifier.hasPrefix(prefix),
              let data = Data(base64Encoded: String(identifier.dropFirst(prefix.count))),
              let identity = try? JSONDecoder().decode(Self.self, from: data),
              identity.isValid, identity.sourceDeviceId == sourceDeviceId else { return nil }
        return identity
    }

    private var isValid: Bool {
        guard sessionId.hasPrefix("nc-"), sessionId.count > 3 else { return false }
        return (try? RemoteAgentContext(engine: .computer, sourceDeviceId: sourceDeviceId,
            displayId: "1", surfaceId: "app-1", sessionId: sessionId).validate()) != nil
    }
}
