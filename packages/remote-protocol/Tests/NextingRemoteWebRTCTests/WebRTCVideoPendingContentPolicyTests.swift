import CoreVideo
import Testing
@testable import NextingRemoteWebRTC

@Test func idleReplaysCannotManufactureEncoderDemand() {
    var source = WebRTCVideoSourceDemandCounter()
    var demand = WebRTCVideoPendingContentPolicy()
    demand.reset(to: source.snapshot)
    // A real picture was encoded once; subsequent keepalive timestamps are not
    // evidence of additional pictures, even at severe bandwidth estimates.
    source.submit(hasNewContent: true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 1) == false)
    for _ in 0..<100 {
        source.submit(hasNewContent: false)
        #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == false)
    }
    #expect(source.snapshot.contentUpdateCount == 1)
}

@Test func oneNewPictureRemainsPendingAcrossReplayOnlyIntervals() {
    var source = WebRTCVideoSourceDemandCounter()
    var demand = WebRTCVideoPendingContentPolicy()
    demand.reset(to: source.snapshot)
    source.submit(hasNewContent: true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == true)
    for _ in 0..<8 {
        source.submit(hasNewContent: false)
        #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == true)
    }
    #expect(demand.consume(source: source.snapshot, encodedFrames: 1) == false)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == false)
}

@Test func missingAndInvalidEncodedCountersAreNotZeroProgress() {
    var source = WebRTCVideoSourceDemandCounter()
    var demand = WebRTCVideoPendingContentPolicy()
    source.submit(hasNewContent: true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: nil) == false)
    #expect(demand.consume(source: source.snapshot, encodedFrames: -1) == false)
    // Unknown evidence invalidates the window; a later zero cannot revive it.
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == false)
    source.submit(hasNewContent: true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 3) == false)
}

@Test func reconnectDiscardedBacklogCannotBecomeNewDemand() {
    var source = WebRTCVideoSourceDemandCounter()
    var demand = WebRTCVideoPendingContentPolicy()
    source.submit(hasNewContent: true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == true)
    source.submit(hasNewContent: true) // capture continues while ICE is down
    demand.reset(to: source.snapshot)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == false)
    source.submit(hasNewContent: false)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == false)
    source.submit(hasNewContent: true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == true)
}

@Test func configurationChangesClearOldDemandButRetainSubsequentPictures() {
    var source = WebRTCVideoSourceDemandCounter()
    var demand = WebRTCVideoPendingContentPolicy()
    source.submit(hasNewContent: true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == true)
    source.resetConfiguration() // FPS, input size, cap, or native source changes
    source.submit(hasNewContent: false)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == false)
    source.submit(hasNewContent: true)
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == true)
    source.resetConfiguration()
    source.submit(hasNewContent: true) // arrives before next statistics sample
    #expect(demand.consume(source: source.snapshot, encodedFrames: 0) == true)
}

@Test func restartedSourceCountersDoNotReusePendingDemand() {
    var demand = WebRTCVideoPendingContentPolicy()
    #expect(demand.consume(source: .init(contentUpdateCount: 12,
        configurationRevision: 0, configurationBaseline: 0), encodedFrames: 0) == true)
    #expect(demand.consume(source: .init(contentUpdateCount: 0,
        configurationRevision: 0, configurationBaseline: 0), encodedFrames: 0) == false)
}

@Test func videoSourceCountsNewContentWithoutCountingIdlePushes() throws {
    let source = NativeWebRTCEngine().videoSource
    var output: CVPixelBuffer?
    #expect(CVPixelBufferCreate(kCFAllocatorDefault, 4, 4,
        kCVPixelFormatType_32BGRA, nil, &output) == kCVReturnSuccess)
    let buffer = try #require(output)
    source.push(pixelBuffer: buffer, timestampNs: 1, hasNewContent: true)
    let first = source.contentDemandSnapshot
    #expect(first.contentUpdateCount == 1)
    source.push(pixelBuffer: buffer, timestampNs: 2, hasNewContent: false)
    source.push(pixelBuffer: buffer, timestampNs: 3, hasNewContent: false)
    #expect(source.contentDemandSnapshot == first)
    #expect(source.submittedFrameCount == 3) // delivery diagnostics still see all pushes
    source.setFrameRateLimit(15)
    let changed = source.contentDemandSnapshot
    #expect(changed.configurationRevision != first.configurationRevision)
    #expect(changed.configurationBaseline == first.contentUpdateCount)
    source.setFrameRateLimit(15)
    #expect(source.contentDemandSnapshot == changed) // no false epoch on idempotent config
    source.push(pixelBuffer: buffer, timestampNs: 4) // default remains source-compatible
    #expect(source.contentDemandSnapshot.contentUpdateCount == 2)
}
