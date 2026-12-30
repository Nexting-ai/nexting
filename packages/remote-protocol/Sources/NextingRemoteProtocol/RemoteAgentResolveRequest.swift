import Foundation

/// After the user picks an Agent, the phone tells the host which engine to
/// identify. A bare UUID is the older request that re-probes the screen.
/// The observed window/pane travels with the request so a second 250ms
/// AX probe is not required to attempt Codex copy, Cursor Glass, or
/// Grok/Claude TTY identity.
public struct RemoteAgentResolveRequest: Codable, Equatable, Sendable {
    public let requestId: String
    public let engine: RemoteAgentEngine
    public let surfaceId: String?
    public let sourceDeviceId: String?

    public init(requestId: String, engine: RemoteAgentEngine,
                surfaceId: String? = nil, sourceDeviceId: String? = nil) {
        self.requestId = requestId
        self.engine = engine
        self.surfaceId = surfaceId
        self.sourceDeviceId = sourceDeviceId
    }

    public func validate() throws {
        guard UUID(uuidString: requestId) != nil else { throw RemoteWireError.invalidValue }
        if let surfaceId {
            guard RemoteAgentIdentityPolicy.isIdentitySurface(surfaceId, for: engine) else {
                throw RemoteWireError.invalidValue
            }
        }
        if let sourceDeviceId {
            guard !sourceDeviceId.isEmpty, sourceDeviceId.utf8.count <= 256,
                  !sourceDeviceId.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            else { throw RemoteWireError.invalidValue }
        }
    }

    public static func decode(_ text: String?) -> Self? {
        guard let text, text.utf8.count <= 1024,
              let value = try? JSONDecoder().decode(Self.self, from: Data(text.utf8)),
              (try? value.validate()) != nil else { return nil }
        return value
    }

    public func encoded() -> String? {
        guard (try? validate()) != nil, let data = try? JSONEncoder().encode(self),
              data.count <= 1024 else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public static func requestId(in text: String?) -> String? {
        if let value = decode(text) { return value.requestId }
        guard let text, UUID(uuidString: text) != nil else { return nil }
        return text
    }
}
