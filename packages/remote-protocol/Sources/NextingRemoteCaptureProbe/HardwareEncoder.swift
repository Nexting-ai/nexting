import Foundation
import CoreMedia
import CoreVideo
import VideoToolbox

final class HardwareEncoder: @unchecked Sendable {
    struct Capability: Sendable {
        let name: String
        let hardwareAccelerated: Bool
    }

    struct EncodedFrame: Sendable {
        let byteCount: Int
        let encodeDurationMs: Double
    }

    private final class EncodeContext {
        let startedAtNs: UInt64

        init(startedAtNs: UInt64) {
            self.startedAtNs = startedAtNs
        }
    }

    private let width: Int
    private let height: Int
    private let fps: Int
    private let bitrateMbps: Int
    private let codec: CaptureCodec
    private let onFrame: @Sendable (EncodedFrame) -> Void
    private var session: VTCompressionSession?

    init(
        configuration: CaptureConfiguration,
        onFrame: @escaping @Sendable (EncodedFrame) -> Void
    ) throws {
        width = configuration.width
        height = configuration.height
        fps = configuration.fps
        bitrateMbps = configuration.bitrateMbps
        codec = configuration.codec
        self.onFrame = onFrame
        try configure()
    }

    deinit {
        if let session {
            VTCompressionSessionInvalidate(session)
        }
    }

    var capability: Capability {
        return .init(
            name: "\(codec.encoderDisplayName) hardware",
            // Session creation requires (not merely prefers) hardware
            // acceleration, so a live session is direct capability evidence.
            hardwareAccelerated: session != nil
        )
    }

    func encode(
        _ pixelBuffer: CVPixelBuffer,
        presentationTime: CMTime
    ) throws {
        guard let session else {
            throw CaptureProbeError.encoderUnavailable("session missing")
        }
        let context = Unmanaged.passRetained(
            EncodeContext(startedAtNs: DispatchTime.now().uptimeNanoseconds)
        )
        var flags = VTEncodeInfoFlags()
        let status = VTCompressionSessionEncodeFrame(
            session,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: presentationTime,
            duration: CMTime(value: 1, timescale: CMTimeScale(fps)),
            frameProperties: nil,
            sourceFrameRefcon: context.toOpaque(),
            infoFlagsOut: &flags
        )
        if status != noErr {
            context.release()
            throw CaptureProbeError.encoderUnavailable("encode status \(status)")
        }
    }

    func finish() throws {
        guard let session else { return }
        let status = VTCompressionSessionCompleteFrames(
            session,
            untilPresentationTimeStamp: .invalid
        )
        guard status == noErr else {
            throw CaptureProbeError.encoderUnavailable("flush status \(status)")
        }
    }

    private func configure() throws {
        var created: VTCompressionSession?
        let encoderSpecification: [CFString: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder:
                true,
            kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder:
                true,
        ]
        let status = VTCompressionSessionCreate(
            allocator: nil,
            width: Int32(width),
            height: Int32(height),
            codecType: codec.codecType,
            encoderSpecification: encoderSpecification as CFDictionary,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: { outputReference, sourceReference, status, _, buffer in
                guard let outputReference, let sourceReference else { return }
                let encoder = Unmanaged<HardwareEncoder>
                    .fromOpaque(outputReference)
                    .takeUnretainedValue()
                let context = Unmanaged<EncodeContext>
                    .fromOpaque(sourceReference)
                    .takeRetainedValue()
                guard status == noErr,
                      let buffer,
                      CMSampleBufferDataIsReady(buffer)
                else {
                    return
                }
                let byteCount = CMSampleBufferGetTotalSampleSize(buffer)
                let elapsedNs =
                    DispatchTime.now().uptimeNanoseconds - context.startedAtNs
                encoder.onFrame(
                    .init(
                        byteCount: byteCount,
                        encodeDurationMs: Double(elapsedNs) / 1_000_000
                    )
                )
            },
            refcon: Unmanaged.passUnretained(self).toOpaque(),
            compressionSessionOut: &created
        )
        guard status == noErr, let created else {
            throw CaptureProbeError.encoderUnavailable(
                "\(codec.rawValue) status \(status)"
            )
        }
        session = created

        try set(kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        try set(kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        try set(kVTCompressionPropertyKey_ExpectedFrameRate, value: fps as CFNumber)
        try set(
            kVTCompressionPropertyKey_AverageBitRate,
            value: (bitrateMbps * 1_000_000) as CFNumber
        )
        try set(
            kVTCompressionPropertyKey_MaxKeyFrameInterval,
            value: (fps * 2) as CFNumber
        )
        let prepareStatus = VTCompressionSessionPrepareToEncodeFrames(created)
        guard prepareStatus == noErr else {
            throw CaptureProbeError.encoderUnavailable(
                "prepare status \(prepareStatus)"
            )
        }
    }

    private func set(_ key: CFString, value: CFTypeRef) throws {
        guard let session else {
            throw CaptureProbeError.encoderUnavailable("session missing")
        }
        let status = VTSessionSetProperty(session, key: key, value: value)
        guard status == noErr else {
            throw CaptureProbeError.encoderUnavailable(
                "property \(key) status \(status)"
            )
        }
    }
}

private extension CaptureCodec {
    var codecType: CMVideoCodecType {
        switch self {
        case .h264:
            kCMVideoCodecType_H264
        case .hevc:
            kCMVideoCodecType_HEVC
        }
    }

    var encoderDisplayName: String {
        switch self {
        case .h264:
            "VideoToolbox H.264"
        case .hevc:
            "VideoToolbox HEVC"
        }
    }
}
