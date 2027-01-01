import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol

/// Records the boundary where WebRTC has assembled an encoded frame and calls
/// the decoder. This is not packet arrival and is deliberately named separately.
final class DiagnosticVideoDecoder: NSObject, LKRTCVideoDecoder, @unchecked Sendable {
    private let inner: any LKRTCVideoDecoder
    private let trace: RemotePathTrace?
    private let codec: RemoteVideoCodec?
    private let counters: WebRTCVideoCodecCounters?
    init(inner: any LKRTCVideoDecoder, trace: RemotePathTrace?,
         codec: RemoteVideoCodec? = nil, counters: WebRTCVideoCodecCounters? = nil) {
        self.inner = inner; self.trace = trace; self.codec = codec; self.counters = counters
    }
    func setCallback(_ callback: @escaping RTCVideoDecoderCallback) {
        let trace = trace
        let codec = codec
        let counters = counters
        inner.setCallback { frame in
            trace?.record("decoderOutput", values: ["rtp": Double(UInt32(bitPattern: frame.timeStamp))])
            counters?.recordDecoderOutput(codec)
            callback(frame)
        }
    }
    func startDecode(withNumberOfCores numberOfCores: Int32) -> Int {
        let result = inner.startDecode(withNumberOfCores: numberOfCores)
        trace?.record("decoderStart", values: ["result": Double(result)])
        return result
    }
    func release() -> Int {
        trace?.record("decoderRelease")
        return inner.release()
    }
    func decode(_ encodedImage: LKRTCEncodedImage, missingFrames: Bool,
                codecSpecificInfo info: (any LKRTCCodecSpecificInfo)?, renderTimeMs: Int64) -> Int {
        trace?.record("decoderInput", values: ["rtp": Double(encodedImage.timeStamp),
            "bytes": Double(encodedImage.buffer.count), "missing": missingFrames ? 1 : 0,
            "key": encodedImage.frameType.rawValue == 3 ? 1 : 0])
        let result = inner.decode(encodedImage, missingFrames: missingFrames, codecSpecificInfo: info, renderTimeMs: renderTimeMs)
        counters?.recordDecoderInput(codec, result: result)
        if result != 0 { trace?.record("decoderResult", values: ["rtp": Double(encodedImage.timeStamp), "result": Double(result)]) }
        return result
    }
    func implementationName() -> String { inner.implementationName() }
}
final class DiagnosticVideoDecoderFactory: NSObject, LKRTCVideoDecoderFactory, @unchecked Sendable {
    private let inner = LKRTCDefaultVideoDecoderFactory()
    private let slot: RemotePathTraceSlot
    private let counters: WebRTCVideoCodecCounters?
    init(slot: RemotePathTraceSlot, counters: WebRTCVideoCodecCounters? = nil) {
        self.slot = slot; self.counters = counters
    }
    func createDecoder(_ info: LKRTCVideoCodecInfo) -> (any LKRTCVideoDecoder)? {
        guard let decoder = inner.createDecoder(info) else { return nil }
        // Only HEVC health is evaluated; H.264 frames skip the counter lock.
        let codec = RemoteVideoCodec(codecName: info.name)
        return DiagnosticVideoDecoder(inner: decoder, trace: slot.current,
            codec: codec, counters: codec == .h265 ? counters : nil)
    }
    func supportedCodecs() -> [LKRTCVideoCodecInfo] { inner.supportedCodecs() }
}
