import Foundation

/// Coarse receiver resource evidence; never includes screen or input content.
public enum RemoteVideoResourcePressure: String, Codable, Equatable, Sendable {
    case unknown, normal, limited
}

public struct RemoteVideoReceiverFeedback: Codable, Equatable, Sendable {
    public let sequence: UInt64
    public let decodePressure: RemoteVideoResourcePressure
    public let thermalLimited: Bool
    /// Includes packet recovery and receiver buffering, independently of decode cost.
    /// Absent on older peers; absence is not evidence of recovery.
    public let playoutPressure: RemoteVideoResourcePressure?
    public let refreshRequested: Bool?
    /// Kilobits received in the last stats interval. Absent on older peers.
    public let receivedKbps: Int?
    /// Pictures decoded in the last stats interval. Absent on older peers.
    public let decodedFrames: Int?
    /// Sticky controller request to leave HEVC (a `RemoteVideoCodecFallbackReason`
    /// raw value). Repeated in every report until the received codec changes,
    /// so a lost latest-only report cannot strand the request. Absent unless
    /// the session negotiated H.265.
    public let codecFallback: String?
    /// Sticky controller quality preset (`auto`, `saver`, `smooth`, `sharp`).
    /// Optional so older controllers and older hosts stay wire-compatible.
    public let qualityPreset: String?
    /// Debounced controller visible canvas physical long edge in pixels (Option A).
    /// Optional so older controllers and older hosts stay wire-compatible.
    public let viewportLongestEdge: Int?

    public init(sequence: UInt64, decodePressure: RemoteVideoResourcePressure, thermalLimited: Bool,
                playoutPressure: RemoteVideoResourcePressure? = nil, refreshRequested: Bool? = nil,
                receivedKbps: Int? = nil, decodedFrames: Int? = nil, codecFallback: String? = nil,
                qualityPreset: String? = nil, viewportLongestEdge: Int? = nil) {
        self.sequence = sequence
        self.decodePressure = decodePressure
        self.thermalLimited = thermalLimited
        self.playoutPressure = playoutPressure
        self.refreshRequested = refreshRequested
        self.receivedKbps = receivedKbps
        self.decodedFrames = decodedFrames
        self.codecFallback = codecFallback
        self.qualityPreset = qualityPreset
        self.viewportLongestEdge = viewportLongestEdge
    }

    /// Unknown future reasons still request H.264; only the label is lost.
    public var codecFallbackReason: RemoteVideoCodecFallbackReason? {
        codecFallback.map { RemoteVideoCodecFallbackReason(rawValue: $0) ?? .decoderFailed }
    }

    /// Unknown future presets decode safely to nil instead of breaking the session.
    public var parsedQualityPreset: RemoteVideoQualityPreset? {
        qualityPreset.flatMap(RemoteVideoQualityPreset.init(rawValue:))
    }
}

public enum RemoteVideoFeedbackMessage: Equatable, Sendable {
    case request
    case report(RemoteVideoReceiverFeedback)
}

/// A separate bounded control-channel envelope, never an injectable input.
public enum RemoteVideoFeedbackCodec {
    public static let maximumBytes = 512
    private static let prefix = Data([0x4e, 0x56, 0x52, 0x31]) // NVR1

    /// Constant four-byte routing check; ordinary motion/input never pays for
    /// a second JSON decode just because resource feedback is supported.
    public static func isFeedbackFrame(_ data: Data) -> Bool {
        data.starts(with: prefix)
    }
    private struct Envelope: Codable {
        let type: String
        let feedback: RemoteVideoReceiverFeedback?
        var latestOnly: Bool? = nil
    }

    public static func requestsLatestOnly(_ data: Data) -> Bool {
        guard data.count <= maximumBytes, isFeedbackFrame(data),
              let envelope = try? JSONDecoder().decode(Envelope.self, from: data.dropFirst(prefix.count)) else { return false }
        return envelope.type == "video.receiver.request.v1" && envelope.latestOnly == true
    }

    public static func encode(_ message: RemoteVideoFeedbackMessage, latestOnly: Bool = false) throws -> Data {
        let envelope: Envelope
        switch message {
        case .request:
            envelope = .init(type: "video.receiver.request.v1", feedback: nil, latestOnly: latestOnly ? true : nil)
        case .report(let feedback):
            try validate(feedback)
            envelope = .init(type: "video.receiver.report.v1", feedback: feedback)
        }
        let data = prefix + (try JSONEncoder().encode(envelope))
        guard data.count <= maximumBytes else { throw RemoteWireError.messageTooLarge }
        return data
    }

    public static func decode(_ data: Data) throws -> RemoteVideoFeedbackMessage {
        guard data.count <= maximumBytes else { throw RemoteWireError.messageTooLarge }
        guard isFeedbackFrame(data) else { throw RemoteWireError.invalidValue }
        let envelope = try JSONDecoder().decode(Envelope.self, from: data.dropFirst(prefix.count))
        switch envelope.type {
        case "video.receiver.request.v1":
            guard envelope.feedback == nil else { throw RemoteWireError.invalidValue }
            return .request
        case "video.receiver.report.v1":
            guard let feedback = envelope.feedback else { throw RemoteWireError.invalidValue }
            try validate(feedback)
            return .report(feedback)
        default:
            throw RemoteWireError.invalidValue
        }
    }

    private static func validate(_ feedback: RemoteVideoReceiverFeedback) throws {
        guard feedback.sequence > 0,
            feedback.sequence <= RemoteInputEpoch.maximumSafeInteger
        else { throw RemoteWireError.invalidValue }
        if let edge = feedback.viewportLongestEdge,
            !RemoteVideoQualityPreset.validViewportEdgeRange.contains(edge)
        {
            throw RemoteWireError.invalidValue
        }
        if let preset = feedback.qualityPreset, preset.count > 32 {
            throw RemoteWireError.invalidValue
        }
    }
}
