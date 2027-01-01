#if os(macOS)
import CoreVideo
import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol

public protocol WebRTCEncoderPrewarming: Sendable {
    func start()
    func stop()
}

protocol EncoderWarmupResource: AnyObject, Sendable {
    func close()
}

/// Warms the same native encoder paths as a remote session without a peer,
/// capture, microphone or network connection: HEVC first when this Mac has a
/// usable hardware HEVC encoder (the codec HEVC-capable controllers will get),
/// then H.264 (every other session and every fallback). One idle encoder per
/// codec keeps its process-local media resources alive while remote access is
/// enabled. It never supplies frames to a real session or counts as evidence
/// that a controller is ready.
public final class WebRTCEncoderPrewarmer: WebRTCEncoderPrewarming, @unchecked Sendable {
    private let lock = NSLock()
    private var generation: UUID?
    private let queue = DispatchQueue(label: "ai.nexting.remote.encoder-warmup", qos: .utility)
    private let prepare: @Sendable () -> (any EncoderWarmupResource)?
    // Only the serial worker accesses the native resource.
    private var resource: (any EncoderWarmupResource)?

    public convenience init() {
        self.init(prepare: { NativeEncoderWarmupResource.prepareSessionCodecs() })
    }

    init(prepare: @escaping @Sendable () -> (any EncoderWarmupResource)?) {
        self.prepare = prepare
    }

    public func start() {
        lock.withLock {
            guard generation == nil else { return }
            let token = UUID()
            generation = token
            // Enqueue under the intent lock so concurrent stop/start calls
            // cannot release the next generation's resource out of order.
            queue.async { [self] in
                guard isCurrent(token) else { return }
                let prepared = autoreleasepool(invoking: prepare)
                if isCurrent(token) {
                    resource = prepared
                } else {
                    prepared?.close()
                }
            }
        }
    }

    public func stop() {
        lock.withLock {
            guard generation != nil else { return }
            generation = nil
            queue.async { [self] in
                resource?.close()
                resource = nil
            }
        }
    }

    private func isCurrent(_ token: UUID) -> Bool {
        lock.withLock { generation == token }
    }

    deinit {
        let retained = resource
        queue.async { retained?.close() }
    }
}

/// Retains every successfully warmed codec until availability stops.
final class NativeEncoderWarmupSet: EncoderWarmupResource, @unchecked Sendable {
    let resources: [NativeEncoderWarmupResource]
    init(_ resources: [NativeEncoderWarmupResource]) { self.resources = resources }
    func close() { resources.forEach { $0.close() } }
}

/// All encoder methods run on the warmup queue. Its asynchronous output
/// callback captures only a semaphore, never this resource or a session.
final class NativeEncoderWarmupResource: EncoderWarmupResource, @unchecked Sendable {
    private let encoder: any LKRTCVideoEncoder
    let codec: RemoteVideoCodec

    private init(encoder: any LKRTCVideoEncoder, codec: RemoteVideoCodec) {
        self.encoder = encoder
        self.codec = codec
    }

    static func prepareSessionCodecs() -> NativeEncoderWarmupSet? {
        // H.264 first: every non-HEVC session and every fallback uses it, so a
        // slow HEVC warmup must not delay it.
        let factory = LKRTCDefaultVideoEncoderFactory()
        var prepared: [NativeEncoderWarmupResource] = []
        if let h264 = prepare(codec: .h264, factory: factory) { prepared.append(h264) }
        if WebRTCVideoCodecSupport.hostEncodesHEVC, let hevc = prepare(codec: .h265, factory: factory) {
            prepared.append(hevc)
        }
        return prepared.isEmpty ? nil : NativeEncoderWarmupSet(prepared)
    }

    static func prepare(
        codec: RemoteVideoCodec, factory: LKRTCDefaultVideoEncoderFactory = .init()
    ) -> NativeEncoderWarmupResource? {
        let started = ContinuousClock.now
        // The default factory creates, but does not list, the H.265 encoder.
        let info = codec == .h265 ? WebRTCVideoCodecSupport.hevcEncoderCodecInfo()
            : factory.supportedCodecs().first { $0.name == codec.sdpName }
        guard let info, let encoder = factory.createEncoder(info) else {
            WebRTCDiag.log("encoder warmup unavailable codec=\(codec.rawValue)")
            return nil
        }
        var retained = false
        defer { if !retained { _ = encoder.release() } }
        let output = DispatchSemaphore(value: 0)
        encoder.setCallback { image, _ in
            guard !image.buffer.isEmpty else { return false }
            output.signal()
            return true
        }
        let settings = LKRTCVideoEncoderSettings()
        settings.name = codec.sdpName
        settings.width = 1280
        settings.height = 720
        settings.startBitrate = 2_500
        settings.minBitrate = 100
        settings.maxBitrate = 4_000
        settings.maxFramerate = 30
        settings.qpMax = 56
        settings.mode = .screensharing
        WebRTCDiag.log("encoder warmup begin codec=\(codec.rawValue) synthetic=true")
        let status = encoder.startEncode(with: settings,
            numberOfCores: Int32(ProcessInfo.processInfo.activeProcessorCount))
        let initializedMs = started.duration(to: .now) / .milliseconds(1)
        WebRTCDiag.log("encoder warmup initialized codec=\(codec.rawValue) durationMs=\(initializedMs) result=\(status)")
        guard status == 0 else {
            // A deterministic HEVC initialization failure keeps later sessions
            // on H.264 for this process; a slow first output does not.
            if codec == .h265 { WebRTCVideoCodecHealth.shared.record(.encoderInitFailed) }
            return nil
        }
        guard let buffer = makeSyntheticBuffer() else {
            WebRTCDiag.log("encoder warmup synthetic buffer unavailable")
            return nil
        }
        // Initializing the factory alone is insufficient: force allocation and
        // the same NV12 -> BGRA transition that the screen source will need.
        let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: buffer),
            rotation: ._0, timeStampNs: 1_000_000_000)
        let encoded = encoder.encode(frame, codecSpecificInfo: nil,
            frameTypes: [NSNumber(value: LKRTCFrameType.videoFrameKey.rawValue)])
        guard encoded == 0, output.wait(timeout: .now() + 5) == .success else {
            WebRTCDiag.log("encoder warmup no output codec=\(codec.rawValue) result=\(encoded)")
            return nil
        }
        // Keep the callback until release(), which drains native callbacks
        // before clearing it. The output signal can arrive before it returns.
        retained = true
        let readyMs = started.duration(to: .now) / .milliseconds(1)
        WebRTCDiag.log("encoder warmup ready codec=\(codec.rawValue) durationMs=\(readyMs) synthetic=true")
        return NativeEncoderWarmupResource(encoder: encoder, codec: codec)
    }

    private static func makeSyntheticBuffer() -> CVPixelBuffer? {
        var buffer: CVPixelBuffer?
        let status = CVPixelBufferCreate(kCFAllocatorDefault, 1280, 720,
            kCVPixelFormatType_32BGRA,
            [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer)
        guard status == kCVReturnSuccess, let buffer else { return nil }
        guard CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let bytes = CVPixelBufferGetBaseAddress(buffer) else { return nil }
        memset(bytes, 0, CVPixelBufferGetDataSize(buffer))
        return buffer
    }

    func close() { _ = encoder.release() }
}
#endif
