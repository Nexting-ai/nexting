import CoreVideo
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC
@preconcurrency import LiveKitWebRTC

private final class EncoderBudgetProbeEvidence: @unchecked Sendable {
    private let lock = NSLock()
    private var outputs: [(tick: Int, time: Double, bytes: Int)] = []
    func record(_ frame: LKRTCEncodedImage) {
        lock.withLock {
            outputs.append((Int(frame.timeStamp) / 18_000,
                            ProcessInfo.processInfo.systemUptime, frame.buffer.count))
        }
    }
    var snapshot: [(tick: Int, time: Double, bytes: Int)] { lock.withLock { outputs } }
}

/// Opt-in codec experiment, not a claim that every desktop works at 75 kbps.
/// Uses the pinned production encoder with synthetic pixels; no capture,
/// network, device installation, encoder reset or production-state changes.
@Test(.serialized, .enabled(if: ProcessInfo.processInfo.environment["NEXTING_ENCODER_BUDGET_PROBE"] == "1"), arguments: ["relay", "legacy"])
func nativeEncoderBudgetProbeRejectsStaleReceiverDemand(profile: String) async throws {
    LKRTCSetMinDebugLogLevel(.info)
    defer { LKRTCSetMinDebugLogLevel(.none) }
    let dimension = 1920
    var recovery = WebRTCVideoDecodeRecoveryPolicy()
    let start = ContinuousClock.now
    let isRelay = profile == "relay"
    let factory = LKRTCDefaultVideoEncoderFactory()
    let codec = try #require(factory.supportedCodecs().first { $0.name == "H264" && ($0.parameters["profile-level-id"]?.hasPrefix("64") == true) })
    print("NATIVE_CODEC_PROFILE \(codec.parameters)")
    let native = try #require(factory.createEncoder(codec))
    let tracker = OutboundFrameMarkerTracker()
    tracker.setRelayRecoveryEnabled(isRelay)
    tracker.setRateLimits(kbps: 16_000, fps: 30)
    let encoder = FrameMarkerVideoEncoder(inner: native, tracker: tracker)
    let evidence = EncoderBudgetProbeEvidence()
    encoder.setCallback { image, _ in evidence.record(image); return true }
    defer { _ = encoder.release() }
    let settings = LKRTCVideoEncoderSettings()
    settings.name = codec.name
    settings.width = UInt16(dimension); settings.height = UInt16(dimension)
    settings.startBitrate = 1500; settings.minBitrate = 32; settings.maxBitrate = 16_000
    settings.maxFramerate = 30; settings.qpMax = 56; settings.mode = .screensharing
    try #require(encoder.startEncode(with: settings, numberOfCores: 4) == 0)
    let pictures = try [makeEncoderBudgetPicture(offset: 0), makeEncoderBudgetPicture(offset: 80)]
    for tick in 0..<180 {
        if tick == 0 || tick == 130 { #expect(encoder.setBitrate(1500, framerate: 5) == 0) }
        if tick == 10 { #expect(encoder.setBitrate(75, framerate: 5) == 0) }
        if tick >= 70, tick % 5 == 0 {
            // An isolated incoming packet, followed by silence, must not create
            // a second recovery owner that injects a keyframe at a low budget.
            let action = recovery.consume(decodedFrames: 0, receivedBytes: tick == 70 ? 1_000 : 0,
                interval: 1, path: isRelay ? .relay : .lan,
                now: start + .milliseconds(tick * 200))
            if action == .requestKeyframe { tracker.requestRefresh() }
        }
        let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: pictures[tick % 2]),
            rotation: ._0, timeStampNs: Int64(DispatchTime.now().uptimeNanoseconds))
        frame.timeStamp = Int32(tick * 18_000)
        #expect(encoder.encode(frame, codecSpecificInfo: nil,
            frameTypes: [NSNumber(value: tick == 0 ? LKRTCFrameType.videoFrameKey.rawValue
                                  : LKRTCFrameType.videoFrameDelta.rawValue)]) == 0)
        try await Task.sleep(for: .milliseconds(200))
    }
    let output = evidence.snapshot
    let maximumGap = zip(output, output.dropFirst()).map { $1.time - $0.time }.max() ?? 0
    let initial = output.filter { $0.tick < 10 }.count
    let lowBeforeRefresh = output.filter { (10..<70).contains($0.tick) }.count
    let lowAfterRefresh = output.filter { (70..<130).contains($0.tick) }.count
    let restored = output.filter { $0.tick >= 130 }.count
    print("NATIVE_ENCODER_BYTES low_before=\(output.filter { (10..<70).contains($0.tick) }.reduce(0) { $0 + $1.bytes }) low_after=\(output.filter { (70..<130).contains($0.tick) }.reduce(0) { $0 + $1.bytes }) largest=\(output.map(\.bytes).max() ?? 0)")
    let tailGap = output.last.map { ProcessInfo.processInfo.systemUptime - $0.time } ?? 0
    if isRelay {
        #expect(lowAfterRefresh >= 50)
        #expect(max(maximumGap, tailGap) < 3)
        let lowBytes = output.filter { (70..<130).contains($0.tick) }.reduce(0) { $0 + $1.bytes }
        #expect(lowBytes <= 75_000 / 8 * 12 * 12 / 10)
        #expect(tracker.diagnosticFields["refreshRequestTotal"] == "0")
    }
    #expect(initial > 0)
    #expect(restored > 0)
    print("NATIVE_ENCODER_BUDGET profile=\(profile) dimension=\(dimension) stale_packet_recovery=true inputs=180 tail_gap_s=\(tailGap) initial=\(initial) low_before_refresh=\(lowBeforeRefresh) low_after_refresh=\(lowAfterRefresh) restored=\(restored) maximum_output_gap_s=\(maximumGap) implementation=\(native.implementationName())")
}

private func makeEncoderBudgetPicture(offset: Int) throws -> CVPixelBuffer {
    var storage: CVPixelBuffer?
    try #require(CVPixelBufferCreate(kCFAllocatorDefault, 1920, 1920, kCVPixelFormatType_32BGRA,
        [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &storage) == kCVReturnSuccess)
    let pixels = try #require(storage)
    try #require(CVPixelBufferLockBaseAddress(pixels, []) == kCVReturnSuccess)
    defer { CVPixelBufferUnlockBaseAddress(pixels, []) }
    let base = try #require(CVPixelBufferGetBaseAddress(pixels)).assumingMemoryBound(to: UInt32.self)
    let stride = CVPixelBufferGetBytesPerRow(pixels) / 4
    for y in 0..<1920 {
        for x in 0..<1920 {
            let panel = (400 + offset..<900 + offset).contains(x) && (400..<1100).contains(y)
            let ink = y % 24 < 10 && x % 12 < 7
            base[y * stride + x] = panel ? 0xFF8090A0 : (ink ? 0xFF303030 : 0xFFF0F0F0)
        }
    }
    return pixels
}
