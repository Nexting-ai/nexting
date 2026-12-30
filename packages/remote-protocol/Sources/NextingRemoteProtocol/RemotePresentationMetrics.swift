import Foundation

/// Counts distinct rendered versions, never redraws of a static desktop.
/// A long interval is evidence of no new picture, not proof of network loss.
public struct RemotePresentationMetrics: Sendable {
    public private(set) var firstFrameMs: Double?
    public private(set) var frameCount = 0
    public private(set) var maximumGapMs: Double = 0
    /// Longest gap within the last `sample` interval, including a gap still
    /// open at sampling time. Unlike `maximumGapMs` it locates each stall.
    public private(set) var intervalMaximumGapMs: Double = 0
    private var openIntervalGapMs: Double = 0
    private var lastVersion: UInt64 = 0
    private var lastFrameAt: Double?
    private var sampledCount = 0
    private var sampledAt: Double
    private let startedAt: Double

    public init(startedAt: Double) {
        self.startedAt = startedAt
        sampledAt = startedAt
    }

    public mutating func presented(version: UInt64, at time: Double) {
        guard version > lastVersion, time.isFinite, time >= startedAt,
            time >= (lastFrameAt ?? startedAt) else { return }
        if firstFrameMs == nil { firstFrameMs = (time - startedAt) * 1000 }
        if let lastFrameAt {
            let gap = (time - lastFrameAt) * 1000
            maximumGapMs = max(maximumGapMs, gap)
            openIntervalGapMs = max(openIntervalGapMs, gap)
        }
        lastVersion = version
        lastFrameAt = time
        frameCount += 1
    }

    public mutating func sample(at time: Double) -> Double? {
        guard time.isFinite, time > sampledAt else { return nil }
        defer { sampledAt = time; sampledCount = frameCount }
        guard firstFrameMs != nil else { return nil }
        let pending = lastFrameAt.map { max(0, time - $0) * 1000 } ?? 0
        intervalMaximumGapMs = max(openIntervalGapMs, pending)
        openIntervalGapMs = 0
        return Double(frameCount - sampledCount) / (time - sampledAt)
    }
}
