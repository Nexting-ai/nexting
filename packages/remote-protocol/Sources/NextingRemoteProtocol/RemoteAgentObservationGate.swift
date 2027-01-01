import Foundation

/// Sampled by the optional observer, never from the video/render callback.
/// Both control readiness and advancing frames must settle after interruptions.
public struct RemoteAgentObservationGate: Sendable {
    public static let settlingTime: Duration = .seconds(3)
    private var readySince: ContinuousClock.Instant?
    private var frameVersion: UInt64?
    private var lastFrameAt: ContinuousClock.Instant?

    public init() {}
    public mutating func reset() {
        readySince = nil
        frameVersion = nil
        lastFrameAt = nil
    }

    public mutating func allows(
        ready: Bool, frameVersion: UInt64, now: ContinuousClock.Instant = .now
    ) -> Bool {
        guard ready, frameVersion > 0 else { reset(); return false }
        if self.frameVersion != frameVersion {
            self.frameVersion = frameVersion
            lastFrameAt = now
        }
        guard let lastFrameAt, lastFrameAt.duration(to: now) < .seconds(2) else {
            readySince = nil
            return false
        }
        guard let readySince else { self.readySince = now; return false }
        return readySince.duration(to: now) >= Self.settlingTime
    }
}
