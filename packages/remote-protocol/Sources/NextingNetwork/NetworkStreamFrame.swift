import Foundation

/// Per-stream control frames.
public enum NetworkStreamControl: Equatable, Sendable {
    case open(service: String, initiatorKind: String, initiatorLabel: String, via: [String])
    case opened(path: NetworkPath)
    case refused(error: String)
    case fin
    case error(code: String)
}

public enum NetworkStreamMessage: Equatable, Sendable {
    case data(Data)
    case control(NetworkStreamControl)
}

public enum NetworkStreamError: Error, Equatable { case malformed, tooLarge, unknownControl }

/// Wire form of one data-channel message: `0x01` + raw bytes, or `0x02` +
/// UTF-8 JSON control. Payload bytes are never logged or inspected.
public enum NetworkStreamCodec {
    public static let maxDataBytes = 64 * 1024
    static let maxControlBytes = 16 * 1024
    private static let dataTag: UInt8 = 0x01
    private static let controlTag: UInt8 = 0x02

    public static func encode(_ message: NetworkStreamMessage) throws -> Data {
        switch message {
        case .data(let bytes):
            guard bytes.count <= maxDataBytes else { throw NetworkStreamError.tooLarge }
            var out = Data(capacity: bytes.count + 1)
            out.append(dataTag)
            out.append(bytes)
            return out
        case .control(let control):
            let json = try JSONSerialization.data(withJSONObject: object(control), options: [.sortedKeys])
            guard json.count <= maxControlBytes else { throw NetworkStreamError.tooLarge }
            return Data([controlTag]) + json
        }
    }

    public static func decode(_ data: Data) throws -> NetworkStreamMessage {
        guard let tag = data.first else { throw NetworkStreamError.malformed }
        let body = data.dropFirst()
        switch tag {
        case dataTag:
            guard body.count <= maxDataBytes else { throw NetworkStreamError.tooLarge }
            return .data(Data(body))
        case controlTag:
            guard body.count <= maxControlBytes else { throw NetworkStreamError.tooLarge }
            guard let object = (try? JSONSerialization.jsonObject(with: Data(body))) as? [String: Any],
                  let type = object["t"] as? String else { throw NetworkStreamError.malformed }
            return .control(try control(type: type, object))
        default:
            throw NetworkStreamError.malformed
        }
    }

    /// Splits a local write into encoded data messages of at most 64 KiB.
    public static func chunks(_ data: Data) -> [Data] {
        guard !data.isEmpty else { return [] }
        var parts: [Data] = []
        parts.reserveCapacity(data.count / maxDataBytes + 1)
        var offset = data.startIndex
        while offset < data.endIndex {
            let end = data.index(offset, offsetBy: maxDataBytes, limitedBy: data.endIndex) ?? data.endIndex
            var part = Data(capacity: end - offset + 1)
            part.append(dataTag)
            part.append(data[offset..<end])
            parts.append(part)
            offset = end
        }
        return parts
    }

    private static func object(_ control: NetworkStreamControl) -> [String: Any] {
        switch control {
        case .open(let service, let kind, let label, let via):
            return ["t": "open", "v": 1, "service": service, "initiator": ["kind": kind, "label": label], "via": via]
        case .opened(let path): return ["t": "opened", "path": path.rawValue]
        case .refused(let error): return ["t": "refused", "error": error]
        case .fin: return ["t": "fin"]
        case .error(let code): return ["t": "error", "code": code]
        }
    }

    private static func control(type: String, _ object: [String: Any]) throws -> NetworkStreamControl {
        switch type {
        case "open":
            guard let service = object["service"] as? String, !service.isEmpty,
                  let initiator = object["initiator"] as? [String: Any],
                  let kind = initiator["kind"] as? String,
                  let label = initiator["label"] as? String,
                  let via = object["via"] as? [String] else { throw NetworkStreamError.malformed }
            return .open(service: service, initiatorKind: kind, initiatorLabel: label, via: via)
        case "opened":
            guard let raw = object["path"] as? String, let path = NetworkPath(rawValue: raw) else { throw NetworkStreamError.malformed }
            return .opened(path: path)
        case "refused":
            guard let error = object["error"] as? String, !error.isEmpty else { throw NetworkStreamError.malformed }
            return .refused(error: error)
        case "fin":
            return .fin
        case "error":
            guard let code = object["code"] as? String, !code.isEmpty else { throw NetworkStreamError.malformed }
            return .error(code: code)
        default:
            throw NetworkStreamError.unknownControl
        }
    }
}

public enum NetworkStreamLabel {
    public static let control = "nn-ctl"
    private static let prefix = "nn1:"

    public static func stream(_ id: UUID) -> String { prefix + id.uuidString.lowercased() }

    public static func streamId(_ label: String) -> UUID? {
        guard label.hasPrefix(prefix) else { return nil }
        let raw = String(label.dropFirst(prefix.count))
        guard raw == raw.lowercased() else { return nil }
        return UUID(uuidString: raw)
    }
}

/// Pause reading the local source above 1 MiB buffered; resume below 256 KiB.
public struct NetworkBackpressure: Equatable, Sendable {
    public static let high: UInt64 = 1 << 20
    public static let low: UInt64 = 256 << 10
    public private(set) var paused = false

    public init() {}

    /// Returns whether the local source may be read now.
    public mutating func update(buffered: UInt64) -> Bool {
        if buffered > Self.high { paused = true } else if paused, buffered < Self.low { paused = false }
        return !paused
    }
}
