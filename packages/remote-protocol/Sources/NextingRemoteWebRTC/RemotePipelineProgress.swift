import Foundation
import NextingRemoteProtocol

/// Counters only, sampled by the existing 1 Hz statistics loop. No frame I/O.
struct RemoteSourceProgress: Sendable {
    private var freshTotal = 0
    private var replayTotal = 0
    private var unconfirmedTotal = 0
    private var lastFreshAt: Double?

    mutating func submit(fresh: Bool, replay: Bool, now: Double) {
        if replay { replayTotal += 1 }
        else if fresh { freshTotal += 1; lastFreshAt = now }
        else { unconfirmedTotal += 1 }
    }

    func fields(now: Double) -> [String: String] {
        var result = ["freshTotal": String(freshTotal), "replayTotal": String(replayTotal),
                      "unconfirmedTotal": String(unconfirmedTotal)]
        if let lastFreshAt { result["freshAgeMs"] = String(max(0, now - lastFreshAt) * 1000) }
        return result
    }
}

/// Real renderer receipts, not decoder callbacks. Duplicate redraws do not
/// inflate frame rate. A new connection owns a fresh instance.
public struct RemotePresentationProgress: Sendable {
    private var presentedVersion: UInt64 = 0
    private var presentedTotal = 0
    private var lastPresentedAt: Double?
    private var timingSamples = 0
    private var timingSums = [Double](repeating: 0, count: 4)
    private var timingMaxima = [Double](repeating: 0, count: 4)
    private var displaySamples = 0
    private var displaySums = [Double](repeating: 0, count: 2)
    private var displayMaxima = [Double](repeating: 0, count: 2)
    public init() {}

    public mutating func presented(version: UInt64, now: Double = ProcessInfo.processInfo.systemUptime,
                                  timing: RemoteFramePresentationTiming? = nil) {
        guard version > presentedVersion else { return }
        presentedVersion = version
        presentedTotal += 1
        lastPresentedAt = now
        guard let timing else { return }
        let points = [timing.acceptedAt, timing.drawStartedAt, timing.submittedAt, timing.callbackAt, now]
        guard points.allSatisfy({ $0.isFinite && $0 >= 0 }),
            zip(points, points.dropFirst()).allSatisfy({ $0 <= $1 }) else { return }
        if let presentedAt = timing.presentedAt, presentedAt.isFinite,
           presentedAt >= timing.submittedAt, presentedAt <= timing.callbackAt {
            lastPresentedAt = presentedAt
            displaySamples += 1
            for (index, seconds) in [presentedAt - timing.submittedAt, timing.callbackAt - presentedAt].enumerated() {
                let milliseconds = seconds * 1000
                displaySums[index] += milliseconds
                displayMaxima[index] = max(displayMaxima[index], milliseconds)
            }
        }
        timingSamples += 1
        for index in 0..<4 {
            let milliseconds = (points[index + 1] - points[index]) * 1000
            timingSums[index] += milliseconds
            timingMaxima[index] = max(timingMaxima[index], milliseconds)
        }
    }

    /// Drained by the existing 1 Hz journal tick, never once per video frame.
    public mutating func takeTimingFields() -> [String: String] {
        guard timingSamples > 0 else { return [:] }
        var result = ["renderSamples": String(timingSamples)]
        for (index, name) in ["decodeToDraw", "drawSubmit", "submitToCallback", "callbackToMain"].enumerated() {
            result[name + "Ms"] = String(timingSums[index] / Double(timingSamples))
            result[name + "MaxMs"] = String(timingMaxima[index])
            timingSums[index] = 0
            timingMaxima[index] = 0
        }
        if displaySamples > 0 {
            result["displaySamples"] = String(displaySamples)
            for (index, name) in ["submitToDisplay", "displayToCallback"].enumerated() {
                result[name + "Ms"] = String(displaySums[index] / Double(displaySamples))
                result[name + "MaxMs"] = String(displayMaxima[index])
                displaySums[index] = 0
                displayMaxima[index] = 0
            }
            displaySamples = 0
        }
        timingSamples = 0
        return result
    }

    public func fields(now: Double = ProcessInfo.processInfo.systemUptime) -> [String: String] {
        var result = ["presentedVersion": String(presentedVersion), "presentedTotal": String(presentedTotal)]
        if let lastPresentedAt { result["presentedAgeMs"] = String(max(0, now - lastPresentedAt) * 1000) }
        return result
    }
}
