import CoreVideo
import Foundation
import Testing
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

private final class DirectEncodeEvidence: @unchecked Sendable {
    private let lock = NSLock()
    private var starts: [UInt32: Double] = [:]
    private var completed: [(Double, Double)] = []
    private var bytes = 0
    func add(bytes count: Int) { lock.withLock { bytes += count } }
    var byteTotal: Int { lock.withLock { bytes } }
    func begin(_ stamp: UInt32) { lock.withLock { starts[stamp] = ProcessInfo.processInfo.systemUptime } }
    func end(_ stamp: UInt32) {
        let now = ProcessInfo.processInfo.systemUptime
        lock.withLock {
            if let start = starts.removeValue(forKey: stamp) { completed.append((now, (now-start)*1000)) }
        }
    }
    var snapshot: [(Double, Double)] { lock.withLock { completed } }
}

/// Same-Mac real hardware codec, immutable synthetic office-like pictures.
/// No screen capture, production credentials, installation or physical FPS claim.
@Suite(.serialized, .enabled(if: ProcessInfo.processInfo.environment["NEXTING_DIRECT_CODEC_PROBE"] == "1"))
struct DirectEncoderLatencyProbeTests {
    @Test(.timeLimit(.minutes(3)), arguments: [RemoteVideoCodec.h264, .h265], [1080, 1920])
    func sustainedEncoderDoesNotAccumulateOldPictures(videoCodec: RemoteVideoCodec, height: Int) async throws {
        if videoCodec == .h265, !WebRTCVideoCodecSupport.hardwareEncodesHEVC { return }
        let factory = LKRTCDefaultVideoEncoderFactory()
        let codec = try #require(videoCodec == .h265 ? WebRTCVideoCodecSupport.hevcEncoderCodecInfo()
            : factory.supportedCodecs().first {
            $0.name == "H264" && $0.parameters["profile-level-id"]?.hasPrefix("64") == true
        })
        let tracker = OutboundFrameMarkerTracker()
        tracker.setRateLimits(kbps: 16000, fps: 30)
        let encoder = FrameMarkerVideoEncoder(inner: try #require(factory.createEncoder(codec)), tracker: tracker)
        let evidence = DirectEncodeEvidence()
        encoder.setCallback { image, _ in
            evidence.add(bytes: image.buffer.count); evidence.end(image.timeStamp); return true
        }
        defer { _ = encoder.release() }
        let settings = LKRTCVideoEncoderSettings()
        settings.name = codec.name; settings.width = 1920; settings.height = UInt16(height)
        settings.maxFramerate = 30; settings.startBitrate = 16000; settings.maxBitrate = 16000
        settings.minBitrate = 32; settings.mode = .screensharing
        try #require(encoder.startEncode(with: settings, numberOfCores: 4) == 0)
        try #require(encoder.setBitrate(16000, framerate: 30) == 0)
        let pictures = try (0..<2).map { try picture(height: height, offset: $0 * 12) }
        let clock = ContinuousClock(); let began = clock.now
        let duration = Int(ProcessInfo.processInfo.environment["NEXTING_DIRECT_CODEC_SECONDS"] ?? "10") ?? 10
        try #require((5...120).contains(duration))
        for tick in 0..<(duration*30) {
            try await clock.sleep(until: began + .nanoseconds(Int64(tick) * 1_000_000_000 / 30))
            let stamp = UInt32((tick+1)*3000)
            let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: pictures[tick % 2]), rotation: ._0,
                timeStampNs: Int64(DispatchTime.now().uptimeNanoseconds))
            frame.timeStamp = Int32(bitPattern: stamp)
            evidence.begin(stamp)
            try #require(encoder.encode(frame, codecSpecificInfo: nil,
                frameTypes: tick == 0 ? [NSNumber(value: LKRTCFrameType.videoFrameKey.rawValue)] : []) == 0)
        }
        try await Task.sleep(for: .milliseconds(500))
        let frames = evidence.snapshot.sorted { $0.0 < $1.0 }
        let steady = Array(frames.dropFirst(30))
        let latencies = steady.map(\.1).sorted()
        try #require(latencies.count > 30)
        func percentile(_ q: Double) -> Double { latencies[min(latencies.count-1, Int(ceil(Double(latencies.count)*q))-1)] }
        let elapsed = try #require(steady.last).0 - (try #require(steady.first)).0
        let fps = Double(steady.count-1)/elapsed
        let maxGap = zip(steady, steady.dropFirst()).map { ($1.0-$0.0)*1000 }.max() ?? 0
        let kbps = Double(evidence.byteTotal) * 8 / Double(duration) / 1_000
        print("DIRECT_CODEC codec=\(videoCodec.rawValue) height=\(height) kbps=\(Int(kbps)) frames=\(frames.count) duration=\(duration) fps=\(fps) p50_ms=\(percentile(0.5)) p95_ms=\(percentile(0.95)) p99_ms=\(percentile(0.99)) max_ms=\(latencies.last!) max_gap_ms=\(maxGap)")
        #expect(fps >= 28.5)
        #expect(Double(frames.count) / Double(duration * 30) >= 0.95)
        #expect(percentile(0.95) <= 25)
        #expect(percentile(0.99) <= 50)
    }
    private func picture(height: Int, offset: Int) throws -> CVPixelBuffer {
        var value: CVPixelBuffer?
        try #require(CVPixelBufferCreate(nil, 1920, height, kCVPixelFormatType_32BGRA,
            [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &value) == kCVReturnSuccess)
        let buffer = try #require(value)
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let base = try #require(CVPixelBufferGetBaseAddress(buffer)).assumingMemoryBound(to: UInt8.self)
        let stride = CVPixelBufferGetBytesPerRow(buffer)
        for y in 0..<height { for x in 0..<1920 {
            let ink = ((y+offset)%28 < 12 && x%80 < 56) ? 40 : 235
            let i=y*stride+x*4; base[i]=UInt8(ink);base[i+1]=UInt8(ink);base[i+2]=UInt8(ink);base[i+3]=255
        } }
        return buffer
    }
}
