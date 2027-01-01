import CoreVideo
import Foundation
import Testing
@testable import NextingRemoteWebRTC
@preconcurrency import LiveKitWebRTC

private final class RateRecordingEncoder: NSObject, LKRTCVideoEncoder, @unchecked Sendable {
    private let lock = NSLock()
    private var bitrate: UInt32 = 0
    private var framerate: UInt32 = 0
    var lastRate: (kbps: UInt32, fps: UInt32) { lock.withLock { (bitrate, framerate) } }
    var onEncode: (() -> Void)?
    var encodeResult = 0
    var starts = 0
    var startRates: [UInt32] = []
    func setCallback(_ callback: RTCVideoEncoderCallback?) {}
    func startEncode(with settings: LKRTCVideoEncoderSettings, numberOfCores: Int32) -> Int { starts += 1; startRates.append(settings.startBitrate); return 0 }
    func release() -> Int { 0 }
    func encode(_ frame: LKRTCVideoFrame, codecSpecificInfo info: (any LKRTCCodecSpecificInfo)?,
                frameTypes: [NSNumber]) -> Int { onEncode?(); return encodeResult }
    func setBitrate(_ bitrateKbit: UInt32, framerate: UInt32) -> Int32 {
        lock.withLock { bitrate = bitrateKbit; self.framerate = framerate }
        return 0
    }
    func implementationName() -> String { "rate-recording" }
    func scalingSettings() -> LKRTCVideoEncoderQpThresholds? { nil }
    var resolutionAlignment: Int { 1 }
    var applyAlignmentToAllSimulcastLayers: Bool { false }
    var supportsNativeHandle: Bool { false }
}

@Test func encoderHonorsNativeCongestionBudgetWithinProfileCeiling() {
    let tracker = OutboundFrameMarkerTracker()
    tracker.setRateLimits(kbps: 16_000, fps: 30)
    let inner = RateRecordingEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    #expect(encoder.setBitrate(200, framerate: 4) == 0)
    #expect(inner.lastRate.kbps == 200)
    #expect(inner.lastRate.fps == 4)
    #expect(tracker.diagnosticFields["encoderTargetFps"] == "4")
    #expect(tracker.diagnosticFields["encoderTargetKbps"] == "200")
}

@Test func unpinnedEncoderForwardsNativeRates() {
    let tracker = OutboundFrameMarkerTracker()
    let inner = RateRecordingEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    #expect(encoder.setBitrate(200, framerate: 4) == 0)
    #expect(inner.lastRate.kbps == 200)
    #expect(inner.lastRate.fps == 4)
}

@Test func encoderBoundsRatesAndPreservesNativePause() {
    let tracker = OutboundFrameMarkerTracker()
    tracker.setRateLimits(kbps: 16_000, fps: 30)
    let inner = RateRecordingEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    _ = encoder.setBitrate(24_000, framerate: 60)
    #expect(inner.lastRate.kbps == 16_000)
    #expect(inner.lastRate.fps == 30)
    _ = encoder.setBitrate(0, framerate: 0)
    #expect(inner.lastRate.kbps == 0)
    #expect(inner.lastRate.fps == 0)
}

@Test func encoderInitializationDoesNotPinItsFloorOrStartupToTheProfile() {
    let tracker = OutboundFrameMarkerTracker()
    tracker.setRateLimits(kbps: 16_000, fps: 30)
    let encoder = FrameMarkerVideoEncoder(inner: RateRecordingEncoder(), tracker: tracker)
    let settings = LKRTCVideoEncoderSettings()
    settings.maxBitrate = 24_000
    settings.minBitrate = 32
    settings.startBitrate = 2_000
    settings.maxFramerate = 60
    _ = encoder.startEncode(with: settings, numberOfCores: 4)
    #expect(settings.maxBitrate == 16_000)
    #expect(settings.minBitrate == 32)
    #expect(settings.startBitrate == 2_000)
    #expect(settings.maxFramerate == 30)
}

@Test func encoderRateEvidenceSurvivesTheRealTraceWriter() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let trace = try #require(RemotePathTrace(sessionID: UUID().uuidString, role: "host", directory: directory))
    let slot = RemotePathTraceSlot()
    slot.set(trace)
    let tracker = OutboundFrameMarkerTracker(pathTraceSlot: slot)
    tracker.setRateLimits(kbps: 800, fps: 30)
    let inner = RateRecordingEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    _ = encoder.setBitrate(1_500, framerate: 60)
    _ = encoder.setBitrate(75, framerate: 5)
    _ = encoder.setBitrate(0, framerate: 0)
    // Unknown fields must still be rejected; admitting rate evidence must not
    // admit screen contents, endpoint addresses or arbitrary diagnostic keys.
    trace.record("nativeRate", values: ["nativeKbps": 75, "address": 1])
    trace.stop(); trace.flushForTesting()
    let chunks = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        .map { try JSONDecoder().decode(RemotePathChunk.self, from: Data(contentsOf: $0)) }
    let rates = chunks.sorted { $0.index < $1.index }.flatMap(\.events).filter { $0.stage == "nativeRate" }
    #expect(rates.map(\.values) == [
        ["kbps": 800, "fps": 30, "nativeKbps": 1_500, "nativeFps": 60],
        ["kbps": 75, "fps": 5, "nativeKbps": 75, "nativeFps": 5],
        ["kbps": 0, "fps": 0, "nativeKbps": 0, "nativeFps": 0]
    ])
    #expect(inner.lastRate.kbps == 0)
    #expect(inner.lastRate.fps == 0)
}

@Test func relayRefreshDoesNotRepeatWhileThePreviousRequestHasNoEncoderOutput() {
    let tracker = OutboundFrameMarkerTracker()
    tracker.setRelayRecoveryEnabled(true)
    tracker.recordEncoderOutput()
    tracker.requestRefresh(now: 10)
    #expect(tracker.takeRefresh(now: 10))
    tracker.requestRefresh(now: 13)
    #expect(!tracker.takeRefresh(now: 13))
    tracker.recordEncoderOutput()
    tracker.requestRefresh(now: 16)
    #expect(tracker.takeRefresh(now: 16))
}

@Test func relayRefreshExpiresBeforeADeferredEncoderInput() {
    let tracker = OutboundFrameMarkerTracker()
    tracker.setRelayRecoveryEnabled(true)
    tracker.requestRefresh(now: ProcessInfo.processInfo.systemUptime - 10)
    #expect(!tracker.takeRefresh())
}

@Test func relayRefreshIsCancelledByDecodedProgressAndCannotLeakIntoDirect() {
    let tracker = OutboundFrameMarkerTracker()
    tracker.setRelayRecoveryEnabled(true)
    tracker.requestRefresh(now: 10)
    #expect(tracker.receiverDecodedProgress())
    #expect(!tracker.takeRefresh(now: 11))
    #expect(tracker.refreshDiagnosticFields["relayRefreshCancelledTotal"] == "1")
    tracker.requestRefresh(now: 13)
    tracker.setRelayRecoveryEnabled(false)
    #expect(!tracker.takeRefresh(now: 13))
    // Direct keeps its existing semantics, including a later refresh without
    // intermediate output; no relay expiry or output gate escapes this path.
    tracker.requestRefresh(now: 15)
    #expect(!tracker.receiverDecodedProgress())
    #expect(tracker.takeRefresh(now: 30))
    tracker.requestRefresh(now: 31)
    #expect(tracker.takeRefresh(now: 31))
    #expect(tracker.refreshDiagnosticFields["relayRefreshAppliedTotal"] == "0")
}

@Test func relayRefreshDiagnosticsDistinguishAppliedSuppressedAndExpired() {
    let tracker = OutboundFrameMarkerTracker()
    tracker.setRelayRecoveryEnabled(true)
    tracker.requestRefresh(now: 10)
    #expect(tracker.takeRefresh(now: 11))
    tracker.requestRefresh(now: 13)
    #expect(!tracker.takeRefresh(now: 13))
    tracker.recordEncoderOutput()
    tracker.requestRefresh(now: 16)
    #expect(!tracker.takeRefresh(now: 20))
    #expect(tracker.refreshDiagnosticFields == [
        "relayRefreshPending": "0", "relayRefreshAppliedTotal": "1",
        "relayRefreshSuppressedTotal": "1", "relayRefreshExpiredTotal": "1",
        "relayRefreshCancelledTotal": "0"
    ])
}

private final class DropCallbackEncoder: NSObject, LKRTCVideoEncoder, @unchecked Sendable {
    var dropped: (() -> Void)?
    @objc(setFrameDropCallback:)
    func setFrameDropCallback(_ callback: (() -> Void)?) { dropped = callback }
    func setCallback(_ callback: RTCVideoEncoderCallback?) {}
    func startEncode(with settings: LKRTCVideoEncoderSettings, numberOfCores: Int32) -> Int { 0 }
    func release() -> Int { 0 }
    func encode(_ frame: LKRTCVideoFrame, codecSpecificInfo info: (any LKRTCCodecSpecificInfo)?,
                frameTypes: [NSNumber]) -> Int { 0 }
    func setBitrate(_ bitrateKbit: UInt32, framerate: UInt32) -> Int32 { 0 }
    func implementationName() -> String { "drop-callback" }
    func scalingSettings() -> LKRTCVideoEncoderQpThresholds? { nil }
    var resolutionAlignment: Int { 1 }
    var applyAlignmentToAllSimulcastLayers: Bool { false }
    var supportsNativeHandle: Bool { false }
}

@Test func encoderForwardsAsynchronousDropWithoutInventingEncodedOutput() throws {
    let tracker = OutboundFrameMarkerTracker()
    let inner = DropCallbackEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    let selector = NSSelectorFromString("setFrameDropCallback:")
    try #require(encoder.responds(to: selector))
    var notifications = 0
    let callback: @convention(block) () -> Void = { notifications += 1 }
    _ = encoder.perform(selector, with: callback as AnyObject)
    #expect(tracker.diagnosticFields["encoderDroppedTotal"] == "0")
    inner.dropped?()
    #expect(notifications == 1)
    #expect(tracker.diagnosticFields["encoderDroppedTotal"] == "1")
    #expect(tracker.diagnosticFields["encoderOutputTotal"] == "0")
    _ = encoder.perform(selector, with: nil)
    inner.dropped?()
    #expect(notifications == 1)
    _ = encoder.perform(selector, with: callback as AnyObject)
    _ = encoder.release()
    inner.dropped?()
    #expect(notifications == 1)
}

@Test func encoderDropCallbackIsOptionalForOlderNativeEncoders() {
    let tracker = OutboundFrameMarkerTracker()
    let inner = RateRecordingEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    encoder.setFrameDropCallback { Issue.record("A legacy encoder cannot report a native drop") }
    #expect(encoder.setBitrate(600, framerate: 30) == 0)
    #expect(inner.lastRate.kbps == 600)
    #expect(tracker.diagnosticFields["encoderDroppedTotal"] == nil)
    #expect(encoder.release() == 0)
}

private final class EncoderWorkTestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Double = 10
    var now: Double { lock.withLock { value } }
    func advance(_ seconds: Double) { lock.withLock { value += seconds } }
}

@Test func encoderCallTimingIncludesFailuresButNotAsynchronousCompletion() throws {
    let tracker = OutboundFrameMarkerTracker()
    let inner = RateRecordingEncoder()
    let clock = EncoderWorkTestClock()
    inner.onEncode = { clock.advance(0.25) }
    inner.encodeResult = -1
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker, clock: { clock.now })
    var buffer: CVPixelBuffer?
    try #require(CVPixelBufferCreate(nil, 4, 4, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess)
    let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: try #require(buffer)), rotation: ._0, timeStampNs: 1)
    #expect(encoder.encode(frame, codecSpecificInfo: nil, frameTypes: []) == -1)
    clock.advance(1)
    #expect(tracker.diagnosticFields["encoderCallSamples"] == "1")
    #expect(Double(tracker.diagnosticFields["encoderCallTotalMs"] ?? "") == 250)
    #expect(Double(tracker.diagnosticFields["encoderCallMaxMs"] ?? "") == 250)
    #expect(tracker.diagnosticFields["encoderErrorTotal"] == "1")
    #expect(tracker.diagnosticFields["encoderOutputTotal"] == "0")
}

@Test(arguments: ["H264", "H265", "healthy", "legacy"])
func encoderRecoversPartialHardwareStarvationOnlyAfterBudgetReturns(scenario: String) throws {
    let tracker = OutboundFrameMarkerTracker()
    if scenario != "legacy" { tracker.enableEncoderDropReporting() }
    let inner = RateRecordingEncoder()
    let clock = EncoderWorkTestClock()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker,
        codecName: scenario == "H265" ? "H265" : "H264", clock: { clock.now })
    let settings = LKRTCVideoEncoderSettings()
    settings.name = "H264"; settings.width = 1920; settings.height = 1080
    settings.mode = .screensharing; settings.startBitrate = 300
    settings.maxBitrate = 16000; settings.maxFramerate = 30
    #expect(encoder.startEncode(with: settings, numberOfCores: 4) == 0)
    _ = encoder.setBitrate(300, framerate: 30)
    var buffer: CVPixelBuffer?
    try #require(CVPixelBufferCreate(nil, 4, 4, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess)
    let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: try #require(buffer)), rotation: ._0, timeStampNs: 1)
    for tick in 0..<90 {
        _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
        // Two successful outputs per second must not erase sustained drops.
        if scenario == "healthy" || tick % 15 == 0 { tracker.recordEncoderOutput() } else if scenario != "legacy" { tracker.recordEncoderDrop() }
        clock.advance(1.0 / 30)
    }
    #expect(inner.starts == 1) // Never fight an unchanged congestion budget.
    _ = encoder.setBitrate(650, framerate: 30)
    // Keep partial starvation through a fresh full window at the new budget.
    for tick in 0..<35 {
        _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
        if scenario == "healthy" || tick % 15 == 0 { tracker.recordEncoderOutput() }
        else if scenario != "legacy" { tracker.recordEncoderDrop() }
        clock.advance(1.0 / 30)
    }
    let expectedStarts = scenario == "H264" ? 2 : 1
    #expect(inner.starts == expectedStarts)
    #expect(inner.startRates.last == (scenario == "H264" ? 650 : 300))
    for _ in 0..<90 {
        if scenario == "healthy" { tracker.recordEncoderOutput() }
        else if scenario != "legacy" { tracker.recordEncoderDrop() }
        clock.advance(1.0 / 30)
        _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
    }
    #expect(inner.starts == expectedStarts) // Bounded reset, no loop under continued pressure.
}

@Test
func encoderDoesNotResetUsingStaleStarvationAfterOutputRecovers() throws {
    let tracker = OutboundFrameMarkerTracker()
    tracker.enableEncoderDropReporting()
    let inner = RateRecordingEncoder()
    let clock = EncoderWorkTestClock()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker, codecName: "H264", clock: { clock.now })
    let settings = LKRTCVideoEncoderSettings()
    settings.name = "H264"; settings.width = 1920; settings.height = 1080
    settings.mode = .screensharing; settings.startBitrate = 300
    settings.maxBitrate = 16000; settings.maxFramerate = 30
    #expect(encoder.startEncode(with: settings, numberOfCores: 4) == 0)
    _ = encoder.setBitrate(300, framerate: 30)
    var buffer: CVPixelBuffer?
    try #require(CVPixelBufferCreate(nil, 4, 4, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess)
    let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: try #require(buffer)), rotation: ._0, timeStampNs: 1)
    for tick in 0..<100 {
        _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
        if tick >= 90 || tick % 15 == 0 { tracker.recordEncoderOutput() }
        else { tracker.recordEncoderDrop() }
        clock.advance(1.0 / 30)
    }
    // Recent pictures already flow. A budget change must not reuse the stale
    // completed poor window to restart an encoder recovering on its own.
    _ = encoder.setBitrate(650, framerate: 30)
    for _ in 0..<60 {
        _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
        tracker.recordEncoderOutput()
        clock.advance(1.0 / 30)
    }
    #expect(inner.starts == 1)
}

@Test
func encoderWaitsForAFullRecoveredBudgetWindowBeforeReset() throws {
    let tracker = OutboundFrameMarkerTracker()
    tracker.enableEncoderDropReporting()
    let inner = RateRecordingEncoder()
    let clock = EncoderWorkTestClock()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker, codecName: "H264", clock: { clock.now })
    let settings = LKRTCVideoEncoderSettings()
    settings.name = "H264"; settings.width = 1920; settings.height = 1080
    settings.mode = .screensharing; settings.startBitrate = 300
    settings.maxBitrate = 16000; settings.maxFramerate = 30
    #expect(encoder.startEncode(with: settings, numberOfCores: 4) == 0)
    _ = encoder.setBitrate(300, framerate: 30)
    var buffer: CVPixelBuffer?
    try #require(CVPixelBufferCreate(nil, 4, 4, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess)
    let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: try #require(buffer)), rotation: ._0, timeStampNs: 1)
    for tick in 0..<100 {
        _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
        if tick % 15 == 0 { tracker.recordEncoderOutput() } else { tracker.recordEncoderDrop() }
        clock.advance(1.0 / 30)
    }
    _ = encoder.setBitrate(650, framerate: 30)
    for tick in 0..<25 {
        _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
        if tick % 15 == 0 { tracker.recordEncoderOutput() } else { tracker.recordEncoderDrop() }
        clock.advance(1.0 / 30)
    }
    #expect(inner.starts == 1) // Latest window still contains low-budget time.
    for tick in 0..<35 {
        _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
        if tick % 15 == 0 { tracker.recordEncoderOutput() } else { tracker.recordEncoderDrop() }
        clock.advance(1.0 / 30)
    }
    #expect(inner.starts == 2) // Continued starvation at the restored budget.
}
