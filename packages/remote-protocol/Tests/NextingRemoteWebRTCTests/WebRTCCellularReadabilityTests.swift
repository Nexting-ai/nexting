import CoreVideo
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private final class CellularSourceDimensions: @unchecked Sendable {
    private let lock = NSLock()
    private var value = [Int]()
    func record(_ width: Int, _ height: Int) { lock.withLock { value = [width, height] } }
    var latest: [Int] { lock.withLock { value } }
}

private func cellularSample() -> WebRTCStatisticsSample {
    .init(sampleIntervalSeconds: 1, roundTripTimeMs: 262, packetLossFraction: 0,
          availableOutgoingBitrateBps: 185_122, bytesSentDelta: nil, bytesReceivedDelta: nil,
          averageEncodeTimeMs: 6, averageDecodeTimeMs: nil, averageJitterBufferDelayMs: nil,
          framesPerSecond: 15, frameWidth: 960, frameHeight: 540,
          framesSentDelta: 15, framesEncodedDelta: 15, framesDecodedDelta: nil,
          framesRenderedDelta: nil, framesDroppedDelta: nil, averageProcessingDelayMs: nil,
          qualityLimitationReason: .none, icePath: .relay)
}

// Replay the recorded cellular observations through the production
// engine and actual source, including the healthy-but-low-bandwidth handoff.
@Test(arguments: [RemoteQualityProfile.balanced, .sharp], [640, 1920, 3840])
func cellularHandoffKeepsThePictureAlreadyBeingSent(profile: RemoteQualityProfile, sourceWidth: Int) async throws {
    let engine = NativeWebRTCEngine(outgoingVideoProfile: profile, supportsAdaptiveInput: true)
    let dimensions = CellularSourceDimensions()
    engine.videoSource.sizeChangeHandler = { width, height, _ in dimensions.record(width, height) }
    var buffer: CVPixelBuffer?
    try #require(CVPixelBufferCreate(kCFAllocatorDefault, sourceWidth, sourceWidth * 9 / 16,
        kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess)
    let pixels = try #require(buffer)
    try await engine.configure(iceServers: [], generation: .init(rawValue: "cellular-readability"))
    try await engine.addVideoTransceiver(direction: .sendOnly)
    try await engine.configureOutgoingVideo(profile: profile, supportsAdaptiveInput: true)
    let outputWidth = min(sourceWidth, profile.maximumDimension)
    let began = ContinuousClock.now
    engine.videoSource.push(pixelBuffer: pixels, timestampNs: 1)
    for tick in 1...12 {
        await engine.adaptOutgoingVideo(using: cellularSample(), now: began + .seconds(tick))
        engine.videoSource.push(pixelBuffer: pixels, timestampNs: Int64(tick) * 1_000_000_000)
        if tick >= 3 { #expect(dimensions.latest == [outputWidth, outputWidth * 9 / 16]) }
    }
    let state = await engine.efficiencySnapshot()
    #expect(!state.startupActive)
    #expect(state.maximumFramesPerSecond == profile.targetFramesPerSecond)
    #expect(state.resolutionScale == Double(sourceWidth) / Double(outputWidth))
    await engine.close()
}

@Test func readableHandoffStillRetreatsWhenNewContentActuallyStalls() {
    var policy = WebRTCAdaptiveVideoPolicy()
    var now = ContinuousClock.now
    policy.beginConservativeRecovery(resolutionScale: 2, now: now)
    now += .seconds(5)
    for sample in 0..<3 {
        _ = policy.consume(availableBitrate: 128_000, loss: 0, cpuLimited: false,
            activeFrames: 0, profile: .balanced, qualityKnown: true, canProbe: false,
            bandwidthStarved: true, now: now)
        #expect(policy.resolutionScale(supportsAdaptiveInput: true) == 1)
        now += .seconds(1)
    }
}

@Test func recoveringFromReadableHandoffCannotShrinkASmallerSource() {
    for sourceEdge in [640, 1280, 1920, 2560, 3840] {
        var policy = WebRTCAdaptiveVideoPolicy()
        var now = ContinuousClock.now
        let readableEdge = min(sourceEdge, 1280)
        policy.beginConservativeRecovery(
            resolutionScale: Double(sourceEdge) / Double(readableEdge), now: now)
        for _ in 0..<4 {
            #expect(Double(sourceEdge) / policy.resolutionScale(supportsAdaptiveInput: true)
                >= Double(readableEdge))
            now += .seconds(1)
            _ = policy.consume(availableBitrate: 400_000, loss: 0, cpuLimited: false,
                activeFrames: 5, profile: .balanced, qualityKnown: true, canProbe: true, now: now)
        }
    }
}
