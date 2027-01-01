import CoreGraphics
import CoreText
import CoreVideo
import Foundation
import Testing
@testable import NextingRemoteWebRTC
@preconcurrency import LiveKitWebRTC

private struct ReplayAction: Decodable {
    let time: Double
    let kind: String
    let kbps: UInt32?
    let fps: UInt32?
    let picture: Int?
    let key: Int?
    let rtp: UInt32?
    let captureTime: Double?
}
private struct ReplayPlan: Decodable {
    let actions: [ReplayAction]
    let recoveryStart: Double
    let duration: Double
}
private final class ReplayFrames: @unchecked Sendable {
    private let lock = NSLock()
    private var times: [Double] = []
    func record() { lock.withLock { times.append(ProcessInfo.processInfo.systemUptime) } }
    var snapshot: [Double] { lock.withLock { times } }
}

/// Opt-in codec-only counterfactual: identical synthetic pixels, input cadence,
/// external key requests and native rate calls. No capture, network or display.
@Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_CODEC_RATE_REPLAY"] != nil), .timeLimit(.minutes(2)))
func hardwareEncoderReplaysRecordedRates() async throws {
    let path = try #require(ProcessInfo.processInfo.environment["NEXTING_CODEC_RATE_REPLAY"])
    let plan = try JSONDecoder().decode(ReplayPlan.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
    let actions = plan.actions
    try #require(!actions.isEmpty && actions.count < 20000 && actions[0].time == 0)
    try #require(plan.duration.isFinite && plan.duration > 0 && plan.duration <= 60)
    try #require(plan.recoveryStart.isFinite && plan.recoveryStart >= 0 && plan.recoveryStart+15 <= plan.duration)
    try #require(actions.allSatisfy { $0.time.isFinite && $0.time >= 0 && $0.time < plan.duration && ["rate", "frame"].contains($0.kind) })
    try #require(zip(actions, actions.dropFirst()).allSatisfy { $0.time <= $1.time })
    let factory = LKRTCDefaultVideoEncoderFactory()
    let codec = try #require(factory.supportedCodecs().first { $0.name == "H264" })
    let tracker = OutboundFrameMarkerTracker()
    let encoder = FrameMarkerVideoEncoder(inner: try #require(factory.createEncoder(codec)), tracker: tracker)
    let evidence = ReplayFrames()
    encoder.setCallback { _, _ in evidence.record(); return true }
    encoder.setFrameDropCallback({})
    defer { _ = encoder.release() }
    try #require(tracker.diagnosticFields["encoderDroppedTotal"] != nil)
    let settings = LKRTCVideoEncoderSettings()
    settings.name = "H264"; settings.width = 1920; settings.height = 1080
    settings.startBitrate = 2000; settings.minBitrate = 32; settings.maxBitrate = 16000
    settings.maxFramerate = 30; settings.qpMax = 56; settings.mode = .screensharing
    try #require(settings.responds(to: NSSelectorFromString("setNextingScreenTransportRecovery:")))
    settings.setValue(true, forKey: "nextingScreenTransportRecovery")
    try #require(encoder.startEncode(with: settings, numberOfCores: 4) == 0)
    let pictures = try (0..<8).map { try #require(SelfReplayPicture.makeFrame(sequence: UInt8($0), width: 1920, height: 1080, scrollOffset: $0 * 3)) }
    let clock = ContinuousClock(); let began = clock.now
    let uptime = ProcessInfo.processInfo.systemUptime
    var maximumScheduleLagMs = 0.0
    for action in actions {
        try await clock.sleep(until: began + .nanoseconds(Int64(action.time * 1e9)))
        maximumScheduleLagMs = max(maximumScheduleLagMs, ((clock.now-began) / .milliseconds(1)) - action.time*1000)
        if action.kind == "rate" {
            let kbps = try #require(action.kbps); let fps = try #require(action.fps)
            try #require(kbps > 0 && kbps <= 16000 && fps <= 60)
            try #require(encoder.setBitrate(kbps, framerate: fps) == 0)
        } else {
            let index = try #require(action.picture); let key = try #require(action.key)
            let rtp = try #require(action.rtp); let capture = try #require(action.captureTime)
            try #require((0..<8).contains(index) && (key == 0 || key == 1) && capture.isFinite && abs(capture-action.time) < 2)
            let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: pictures[index]), rotation: ._0,
                timeStampNs: Int64((uptime+capture)*1e9))
            frame.timeStamp = Int32(bitPattern: rtp)
            try #require(encoder.encode(frame, codecSpecificInfo: nil,
                frameTypes: key == 1 ? [NSNumber(value: LKRTCFrameType.videoFrameKey.rawValue)] : []) == 0)
        }
    }
    try await clock.sleep(until: began + .nanoseconds(Int64(plan.duration * 1e9)))
    let times = evidence.snapshot.map { $0 - uptime - plan.recoveryStart }
    let bins = (0..<15).map { second in times.filter { $0 >= Double(second) && $0 < Double(second+1) }.count }
    struct Receipt: Encodable {
        let codec: [String: String]
        let recoveryOutputsPerSecond: [Int]
        let firstRecoveryOutputMs: Double?
        let maximumScheduleLagMs: Double
        let diagnostics: [String: String]
        let scope: String
    }
    let result = Receipt(codec: codec.parameters, recoveryOutputsPerSecond: bins,
        firstRecoveryOutputMs: times.first(where: { $0 >= 0 }).map { $0*1000 }, maximumScheduleLagMs: maximumScheduleLagMs,
        diagnostics: tracker.diagnosticFields,
        scope: "codec-only; recorded admission, key requests and rates; no network or display")
    print("CODEC_RATE_REPLAY " + String(decoding: try JSONEncoder().encode(result), as: UTF8.self))
    #expect(bins.reduce(0,+) > 0)
}

private struct SelfReplayPicture {
    static func makeFrame(sequence: UInt8, width: Int, height: Int,
                                  scrollOffset: Int = 0) -> CVPixelBuffer? {
        var buffer: CVPixelBuffer?
        guard CVPixelBufferCreate(
            kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA,
            [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer
        ) == kCVReturnSuccess, let buffer else { return nil }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let address = CVPixelBufferGetBaseAddress(buffer) else { return nil }
        if width > 640 {
            guard let context = CGContext(data: address, width: width, height: height,
                bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue)
            else { return nil }
            context.setFillColor(CGColor(gray: 0.97, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            context.setStrokeColor(CGColor(gray: 0.75, alpha: 1))
            context.setLineWidth(1)
            for x in stride(from: 0, to: width, by: 320) {
                context.move(to: CGPoint(x: x, y: 0)); context.addLine(to: CGPoint(x: x, y: height))
            }
            context.strokePath()
            let font = CTFontCreateWithName("Menlo" as CFString, 14, nil)
            let line = CTLineCreateWithAttributedString(NSAttributedString(
                string: "let message = reconnect(peer, 1234)",
                attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font,
                             NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0.1, alpha: 1)]
            ))
            for y in stride(from: 20, to: height, by: 24) {
                for x in stride(from: 8, to: width - 300, by: 320) {
                    context.textPosition = CGPoint(x: x, y: y - scrollOffset)
                    CTLineDraw(line, context)
                }
            }
            context.setFillColor(CGColor(red: 0.2, green: 0.4, blue: 0.8, alpha: 1))
            context.fill(CGRect(x: 8 + Int(sequence), y: 0, width: 64, height: 12))
            return buffer
        }
        let bytes = address.assumingMemoryBound(to: UInt8.self)
        let rowStride = CVPixelBufferGetBytesPerRow(buffer)
        for y in 0..<height {
            for x in 0..<width {
                let offset = y * rowStride + x * 4
                bytes[offset] = UInt8(truncatingIfNeeded: x + Int(sequence))
                bytes[offset + 1] = UInt8(truncatingIfNeeded: y)
                bytes[offset + 2] = sequence
                bytes[offset + 3] = 255
            }
        }
        return buffer
    }
}
