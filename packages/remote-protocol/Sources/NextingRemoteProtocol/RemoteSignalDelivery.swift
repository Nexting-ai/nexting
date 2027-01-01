import Foundation

/// Optional signaling admission receipts. Older servers strip the identifier and
/// never advertise support; their ordinary signaling/ping behavior is unchanged.
public enum RemoteSignalDelivery {
    public enum Receipt: Equatable, Sendable {
        case ready
        case accepted(UUID)
    }
    private struct Envelope: Decodable {
        let type: String
        let descriptionType: String?
        let deliveryId: String?
        let protocolVersion: RemoteProtocolVersion?
    }
    public static func receipt(_ data: Data) -> Receipt? {
        guard data.count <= 2048, let value = try? JSONDecoder().decode(Envelope.self, from: data),
              value.protocolVersion?.major == 1 else { return nil }
        switch value.type {
        case "signalDeliveryReady": return value.deliveryId == nil ? .ready : nil
        case "signalDeliveryReceipt":
            guard let id = value.deliveryId.flatMap(UUID.init(uuidString:)) else { return nil }
            return .accepted(id)
        default: return nil
        }
    }

    /// Existing description delivery IDs correlate endpoint evidence with Cloud.
    /// Missing/malformed IDs stay unknown; never derive identity from SDP.
    public static func identifier(_ data: Data) -> UUID? {
        guard data.count <= 1_049_600,
              let value = try? JSONDecoder().decode(Envelope.self, from: data),
              ["description", "signalDeliveryReceipt"].contains(value.type) else { return nil }
        return value.deliveryId.flatMap(UUID.init(uuidString:))
    }

    /// Classifies only the bounded wire envelope; SDP, ICE candidates, and
    /// other payload fields are never inspected or copied into diagnostics.
    public static func kind(_ data: Data) -> String? {
        guard data.count <= 1_049_600,
              let value = try? JSONDecoder().decode(Envelope.self, from: data) else { return nil }
        switch value.type {
        case "description":
            switch value.descriptionType {
            case "offer": return "description.offer"
            case "answer": return "description.answer"
            default: return "unsupported"
            }
        case "candidate", "iceServers", "path", "controlReady", "close", "natPunch",
             "restartRequest", "controlReadyRequest", "roomReady", "join", "leave",
             "session_offered": return value.type
        case "signalDeliveryReady", "signalDeliveryReceipt": return value.type
        default: return nil
        }
    }

    public static func kind(_ signal: RemoteSignalMessage) -> String {
        switch signal {
        case .description(let description):
            return description.type == .offer ? "description.offer" : description.type == .answer ? "description.answer" : "unsupported"
        case .candidate: return "candidate"
        case .iceServers: return "iceServers"
        case .path: return "path"
        case .controlReady: return "controlReady"
        case .close: return "close"
        case .natPunch: return "natPunch"
        case .restartRequest: return "restartRequest"
        case .controlReadyRequest: return "controlReadyRequest"
        case .roomReady: return "roomReady"
        case .join: return "join"
        case .leave: return "leave"
        case .sessionOffered: return "session_offered"
        case .identity: return "identity"
        case .ignored: return "unsupported"
        }
    }
    /// Server durations stay in their own clock domain. Forward enqueue is not
    /// evidence of peer receipt/application; those are measured by the peer.
    public static func observation(_ data: Data) -> [String: String] {
        guard receipt(data) != nil, let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        var result: [String: String] = [:]
        for key in ["serverReceivedAtMs", "serverProcessingMs", "serverSocketReceivedAtMs", "serverQueueMs", "serverPendingMessages", "serverPendingBytes", "forwardEnqueued", "serverBuffered"] {
            if let number = value[key] as? NSNumber, number.doubleValue.isFinite, number.doubleValue >= 0, number.doubleValue <= 1e15 {
                result[key] = number.stringValue
            }
        }
        return result
    }
    public static func description(_ data: Data, deliveryID: UUID) throws -> Data {
        guard case .description = try RemoteSignalCodec.decode(data),
              var object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw RemoteWireError.invalidValue
        }
        object["deliveryId"] = deliveryID.uuidString
        return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    }
}
