import Foundation

/// Video codecs a remote-control session can carry. H.264 is the universal
/// baseline; every peer must keep decoding it.
public enum RemoteVideoCodec: String, Codable, Equatable, Sendable, CaseIterable {
    case h264
    case h265

    /// RTP/SDP codec name used by native WebRTC capability lists.
    public var sdpName: String {
        switch self {
        case .h264: "H264"
        case .h265: "H265"
        }
    }

    /// Accepts an SDP codec name (`H265`) or a statistics MIME type
    /// (`video/H265`). Unrelated codecs (VP8, AV1, rtx, FEC) are not mapped.
    public init?(codecName: String) {
        let name = codecName.split(separator: "/").last.map(String.init) ?? codecName
        switch name.uppercased() {
        case "H264": self = .h264
        case "H265", "HEVC": self = .h265
        default: return nil
        }
    }
}

/// Why a session left HEVC for H.264. Raw values are bounded wire/diagnostic
/// strings; unknown peer values decode to `decoderFailed` at the host.
public enum RemoteVideoCodecFallbackReason: String, Codable, Equatable, Sendable, CaseIterable {
    /// The answer did not carry H.265 first; nothing failed.
    case notNegotiated = "not_negotiated"
    /// The host's HEVC encoder could not initialize; native WebRTC already
    /// switched to the next negotiated codec.
    case encoderInitFailed = "encoder_init_failed"
    /// The HEVC encoder accepted input but never produced a first picture.
    case encoderNoOutput = "encoder_no_output"
    /// The HEVC encoder produced pictures and then stopped while input continued.
    case encoderStalled = "encoder_stalled"
    /// The controller's HEVC decoder never produced a picture.
    case decoderFailed = "decoder_failed"
    /// The controller's HEVC decoder produced pictures and then stopped.
    case decoderStalled = "decoder_stalled"

    /// A codec failure that is likely to repeat on this device for the rest of
    /// the process. Stalls after progress can be congestion; they only end
    /// HEVC for the current session.
    public var disablesDeviceForProcess: Bool {
        switch self {
        case .encoderInitFailed, .encoderNoOutput, .decoderFailed: true
        case .notNegotiated, .encoderStalled, .decoderStalled: false
        }
    }
}

/// Per-session codec choice. The controller advertises `video.hevc.v1` only
/// when it can hardware-decode HEVC through WebRTC. The host chooses HEVC only
/// when its own hardware encoder is usable and the receiver feedback channel
/// (adaptive input) exists to carry a decoder fallback request. Old controllers
/// and hosts never see an H.265-first offer, so they negotiate H.264 exactly as
/// before. `requestedCapabilities.codecs` stays `["h264"]`: older hosts reject
/// any other list.
public enum RemoteVideoCodecNegotiation {
    public static func select(
        controllerDecodesHEVC: Bool,
        controllerReportsFeedback: Bool,
        hostEncodesHEVC: Bool
    ) -> RemoteVideoCodec {
        controllerDecodesHEVC && controllerReportsFeedback && hostEncodesHEVC ? .h265 : .h264
    }

    /// Codec order for the host's send transceiver. HEVC sessions keep H.264
    /// immediately after H.265 so native WebRTC can switch to it in-session
    /// when the HEVC encoder fails to initialize. H.264 sessions never offer
    /// H.265, so they are byte-for-byte the pre-HEVC negotiation.
    public static func orderedCodecNames(
        _ names: [String],
        preferred: RemoteVideoCodec
    ) -> [Int] {
        let indexed = names.enumerated().compactMap { offset, name -> (Int, Int)? in
            let codec = RemoteVideoCodec(codecName: name)
            if preferred == .h264, codec == .h265 { return nil }
            let rank: Int
            switch (preferred, codec) {
            case (.h265, .h265?): rank = 0
            case (_, .h264?): rank = preferred == .h265 ? 1 : 0
            default: rank = 2
            }
            return (rank, offset)
        }
        return indexed.sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map(\.1)
    }
}
