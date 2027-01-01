import Foundation

/// Explicit user confirmation of a legacy terminal pane's conversation.
/// This is never inferred from a candidate shortcut or an ordinary row tap.
public struct RemoteAgentBindingRequest: Codable, Equatable, Sendable {
    public let requestId: String
    public let sourceDeviceId: String
    public let surfaceId: String
    public let engine: RemoteAgentEngine
    public let sessionId: String

    public init(requestId: String, sourceDeviceId: String, surfaceId: String,
                engine: RemoteAgentEngine, sessionId: String) {
        self.requestId = requestId
        self.sourceDeviceId = sourceDeviceId
        self.surfaceId = surfaceId
        self.engine = engine
        self.sessionId = sessionId
    }

    public func validate() throws {
        guard UUID(uuidString: requestId) != nil, UUID(uuidString: surfaceId) != nil,
              UUID(uuidString: sessionId) != nil, [.claude, .grok].contains(engine),
              !sourceDeviceId.isEmpty, sourceDeviceId.utf8.count <= 256,
              !sourceDeviceId.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else { throw RemoteWireError.invalidValue }
    }

    public static func decode(_ text: String?) -> Self? {
        guard let text, text.utf8.count <= 1024,
              let value = try? JSONDecoder().decode(Self.self, from: Data(text.utf8)),
              (try? value.validate()) != nil else { return nil }
        return value
    }

    public func encoded() -> String? {
        guard (try? validate()) != nil, let data = try? JSONEncoder().encode(self), data.count <= 1024 else { return nil }
        return String(data: data, encoding: .utf8)
    }
}
