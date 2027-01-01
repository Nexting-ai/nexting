import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol
import VideoToolbox

/// Device HEVC capability for remote control. The pinned SDK already contains
/// the H.265 RTP packetizer/depacketizer and VideoToolbox H.265 encoder/decoder;
/// its default encoder factory merely does not list H.265. Capability is the
/// actual hardware codec, minus an operator kill switch and failures learned in
/// this process (a runtime blocklist). Each session renegotiates from scratch.
public enum WebRTCVideoCodecSupport {
    /// `NEXTING_REMOTE_HEVC=0` (process environment) or the user default
    /// `NextingRemoteHEVCDisabled` keeps every session on H.264.
    static let killSwitchDefaultsKey = "NextingRemoteHEVCDisabled"

    private static let disabledByEnvironment = ProcessInfo.processInfo.environment["NEXTING_REMOTE_HEVC"] == "0"

    static var disabledByOperator: Bool {
        disabledByEnvironment || UserDefaults.standard.bool(forKey: killSwitchDefaultsKey)
    }

    /// Video features a controller adds to session create (iOS and Mac).
    public static var controllerVideoFeatures: [String] {
        controllerDecodesHEVC ? [RemoteVideoCapability.hevcV1] : []
    }

    /// Controller advertisement for `video.hevc.v1`.
    public static var controllerDecodesHEVC: Bool {
        !disabledByOperator && WebRTCVideoCodecHealth.shared.decoderFailure == nil
            && hardwareDecodesHEVC
    }

    /// Host-side input to `RemoteVideoCodecNegotiation`.
    public static var hostEncodesHEVC: Bool {
        !disabledByOperator && WebRTCVideoCodecHealth.shared.encoderFailure == nil
            && hardwareEncodesHEVC
    }

    /// VideoToolbox hardware decode plus an SDK decoder for the H.265 payload.
    static let hardwareDecodesHEVC: Bool =
        VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC)
            && LKRTCDefaultVideoDecoderFactory().supportedCodecs().contains {
                RemoteVideoCodec(codecName: $0.name) == .h265
            }

    /// Remote hosts are Macs. A software-only HEVC encoder is not a capability:
    /// it costs CPU the capture path needs and does not save latency.
    static let hardwareEncodesHEVC: Bool = {
        #if os(macOS)
        var list: CFArray?
        guard VTCopyVideoEncoderList(nil, &list) == noErr,
              let encoders = list as? [[String: Any]] else { return false }
        return encoders.contains { encoder in
            (encoder[kVTVideoEncoderList_CodecType as String] as? NSNumber)?.uint32Value == kCMVideoCodecType_HEVC
                && (encoder[kVTVideoEncoderList_IsHardwareAccelerated as String] as? Bool) == true
        }
        #else
        return false
        #endif
    }()

    /// The SDK's VideoToolbox H.265 encoder negotiates with empty fmtp
    /// (Main profile, tier 0, default level) — the same parameters its default
    /// decoder factory advertises, so both sides match by profile/tier/tx-mode.
    static func hevcEncoderCodecInfo() -> LKRTCVideoCodecInfo {
        LKRTCVideoCodecInfo(name: RemoteVideoCodec.h265.sdpName, parameters: [:])
    }
}

/// Process-local learned failures. A failure that is likely to repeat on this
/// device (`disablesDeviceForProcess`) stops advertising/offering HEVC until
/// the app restarts; per-session stalls do not.
final class WebRTCVideoCodecHealth: @unchecked Sendable {
    static let shared = WebRTCVideoCodecHealth()
    private let lock = NSLock()
    private var encoder: RemoteVideoCodecFallbackReason?
    private var decoder: RemoteVideoCodecFallbackReason?

    var encoderFailure: RemoteVideoCodecFallbackReason? { lock.withLock { encoder } }
    var decoderFailure: RemoteVideoCodecFallbackReason? { lock.withLock { decoder } }

    func record(_ reason: RemoteVideoCodecFallbackReason) {
        guard reason.disablesDeviceForProcess else { return }
        lock.withLock {
            switch reason {
            case .encoderInitFailed, .encoderNoOutput: if encoder == nil { encoder = reason }
            case .decoderFailed: if decoder == nil { decoder = reason }
            case .notNegotiated, .encoderStalled, .decoderStalled: break
            }
        }
    }

    func resetForTesting() { lock.withLock { encoder = nil; decoder = nil } }
}

/// Per-codec encoder/decoder evidence collected at the native codec wrappers.
/// Counters are monotonic; policies consume deltas per statistics tick.
final class WebRTCVideoCodecCounters: @unchecked Sendable {
    struct Snapshot: Equatable, Sendable {
        var encoderInitFailures = 0
        var decoderInputs = 0
        var decoderOutputs = 0
        var decoderErrors = 0
    }
    private let lock = NSLock()
    private var values: [RemoteVideoCodec: Snapshot] = [:]

    func snapshot(_ codec: RemoteVideoCodec) -> Snapshot { lock.withLock { values[codec] ?? .init() } }

    func recordEncoderStart(codecName: String, result: Int) {
        guard result != 0, let codec = RemoteVideoCodec(codecName: codecName) else { return }
        lock.withLock { values[codec, default: .init()].encoderInitFailures += 1 }
    }

    func recordDecoderInput(_ codec: RemoteVideoCodec?, result: Int) {
        guard let codec else { return }
        lock.withLock {
            values[codec, default: .init()].decoderInputs += 1
            if result != 0 { values[codec, default: .init()].decoderErrors += 1 }
        }
    }

    func recordDecoderOutput(_ codec: RemoteVideoCodec?) {
        guard let codec else { return }
        lock.withLock { values[codec, default: .init()].decoderOutputs += 1 }
    }
}

/// "Input but no output for a window" for one codec, shared by the host's
/// encoder and the controller's decoder checks. Distinguishes a codec that
/// never produced a picture from one that stopped after progress.
struct WebRTCCodecProgressWatch: Sendable {
    enum Verdict: Equatable, Sendable { case neverProduced, stalledAfterProgress }

    let window: Duration
    let minimumInputs: Int
    private var produced = false
    private var stalledSince: ContinuousClock.Instant?
    private var stalledInputs = 0

    init(window: Duration, minimumInputs: Int) {
        self.window = window
        self.minimumInputs = minimumInputs
    }

    mutating func consume(inputs: Int, outputs: Int, now: ContinuousClock.Instant) -> Verdict? {
        if outputs > 0 {
            produced = true
            stalledSince = nil
            stalledInputs = 0
            return nil
        }
        guard inputs > 0 else { return nil }
        let start = stalledSince ?? now
        stalledSince = start
        stalledInputs += inputs
        guard now - start >= window, stalledInputs >= minimumInputs else { return nil }
        return produced ? .stalledAfterProgress : .neverProduced
    }
}

/// Host-side HEVC fallback policy, one per session generation. Pure apart from
/// the injected clock values; the engine feeds it one sample per stats tick.
struct WebRTCHostVideoCodecPolicy: Sendable {
    private(set) var fallbackReason: RemoteVideoCodecFallbackReason?
    private let startedWithHEVC: Bool
    private var encoder = WebRTCCodecProgressWatch(window: .seconds(5), minimumInputs: 10)
    private var slowSince: ContinuousClock.Instant?

    mutating func resetDelayEvidence() { slowSince = nil }

    init(preferred: RemoteVideoCodec) { startedWithHEVC = preferred == .h265 }

    var preferred: RemoteVideoCodec { startedWithHEVC && fallbackReason == nil ? .h265 : .h264 }

    /// `negotiated` is the outbound codec from statistics (nil until known).
    /// An unknown codec is still treated as HEVC: an H.264 answer or a native
    /// H.264 switch would itself produce output, so a stranded picture cannot
    /// wait for statistics that a silent encoder may never populate.
    mutating func consume(
        negotiated: RemoteVideoCodec?, encoderInputs: Int, encoderOutputs: Int,
        hevcInitFailures: Int, averageEncodeMs: Double? = nil, now: ContinuousClock.Instant
    ) -> RemoteVideoCodecFallbackReason? {
        guard preferred == .h265 else { return nil }
        if hevcInitFailures > 0 { return fallBack(.encoderInitFailed) }
        if negotiated == .h264 { return fallBack(.notNegotiated) }
        // A working but backlogged encoder resets the no-output watchdog every
        // tick. Two active measurements over a second apart, each taking more
        // than four 30 Hz slots per frame, justify a session-only codec change.
        // Require fresh inputs even when only one callback per tick survives.
        // An idle interval or a suspended sampler breaks continuity.
        if negotiated == .h265, encoderInputs >= 2, encoderOutputs > 0,
           let averageEncodeMs, averageEncodeMs.isFinite, averageEncodeMs >= 150 {
            if let slowSince, now - slowSince <= .seconds(5) {
                if now - slowSince >= .seconds(1) { return fallBack(.encoderStalled) }
            } else {
                slowSince = now
            }
        } else {
            resetDelayEvidence()
        }
        switch encoder.consume(inputs: encoderInputs, outputs: encoderOutputs, now: now) {
        case .neverProduced: return fallBack(.encoderNoOutput)
        case .stalledAfterProgress: return fallBack(.encoderStalled)
        case nil: return nil
        }
    }

    /// Controller-reported decoder failure; ignored unless HEVC is active.
    mutating func consume(receiverFallback: RemoteVideoCodecFallbackReason?) -> RemoteVideoCodecFallbackReason? {
        guard preferred == .h265, let receiverFallback else { return nil }
        return fallBack(receiverFallback == .notNegotiated ? .decoderFailed : receiverFallback)
    }

    private mutating func fallBack(_ reason: RemoteVideoCodecFallbackReason) -> RemoteVideoCodecFallbackReason {
        fallbackReason = reason
        return reason
    }
}

/// Controller-side HEVC decoder health. Only frames actually handed to the
/// decoder count: complete frames still waiting for a keyframe are not decoder
/// evidence, so ordinary loss recovery cannot trigger a codec change.
struct WebRTCControllerVideoCodecPolicy: Sendable {
    private(set) var fallbackReason: RemoteVideoCodecFallbackReason?
    private var decoder = WebRTCCodecProgressWatch(window: .seconds(4), minimumInputs: 3)

    /// Returns a reason once; `pendingFallback` stays set while HEVC is received.
    /// Decoder counts are H.265-only, so input already proves an HEVC stream
    /// even before statistics name the codec.
    mutating func consume(
        negotiated: RemoteVideoCodec?, decoderInputs: Int, decoderOutputs: Int,
        now: ContinuousClock.Instant
    ) -> RemoteVideoCodecFallbackReason? {
        guard fallbackReason == nil, negotiated != .h264 else { return nil }
        switch decoder.consume(inputs: decoderInputs, outputs: decoderOutputs, now: now) {
        case .neverProduced: fallbackReason = .decoderFailed
        case .stalledAfterProgress: fallbackReason = .decoderStalled
        case nil: return nil
        }
        return fallbackReason
    }

    /// The sticky request remains in feedback until H.264 arrives.
    func pendingFallback(negotiated: RemoteVideoCodec?) -> RemoteVideoCodecFallbackReason? {
        negotiated == .h264 ? nil : fallbackReason
    }
}
