import Testing
@testable import NextingRemoteProtocol

@Test func presentationCountsFramesInsteadOfRedrawsAndResetsPerConnection() {
    var metrics = RemotePresentationMetrics(startedAt: 10)
    #expect(metrics.sample(at: 11) == nil)
    metrics.presented(version: 8, at: 11.25)
    metrics.presented(version: 8, at: 11.5)
    metrics.presented(version: 7, at: 11.6)
    metrics.presented(version: 9, at: 11.75)
    #expect(metrics.firstFrameMs == 1250)
    #expect(metrics.frameCount == 2)
    #expect(metrics.maximumGapMs == 500)
    #expect(metrics.sample(at: 12) == 2)
    #expect(metrics.sample(at: 13) == 0)
    #expect(metrics.sample(at: 12) == nil)
    metrics = RemotePresentationMetrics(startedAt: 20)
    #expect(metrics.firstFrameMs == nil)
    #expect(metrics.frameCount == 0)
}

@Test func presentationMeasuresThirtyFpsWithoutInventingAnIdleRate() throws {
    var metrics = RemotePresentationMetrics(startedAt: 0)
    for frame in 1...30 { metrics.presented(version: UInt64(frame), at: Double(frame) / 30) }
    #expect(metrics.sample(at: 1) == 30)
    #expect(metrics.sample(at: 2) == 0)
    #expect(abs(metrics.maximumGapMs - 1000 / 30) < 0.001)
}

@Test func presentationIntervalGapLocatesEachStallIncludingAnOpenOne() {
    var metrics = RemotePresentationMetrics(startedAt: 0)
    metrics.presented(version: 1, at: 0.1)
    metrics.presented(version: 2, at: 0.7)
    _ = metrics.sample(at: 1)
    #expect(abs(metrics.intervalMaximumGapMs - 600) < 0.001)
    metrics.presented(version: 3, at: 1.1)
    _ = metrics.sample(at: 2)
    // 1.1 → 2.0 is still open: the stall is visible before the next frame.
    #expect(abs(metrics.intervalMaximumGapMs - 900) < 0.001)
    #expect(abs(metrics.maximumGapMs - 600) < 0.001)
}
