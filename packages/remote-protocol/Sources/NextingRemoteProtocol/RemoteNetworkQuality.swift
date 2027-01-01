import Foundation

/// Measured link quality. The header only paints a warning for `.fair`
/// and `.poor`; a good link stays silent.
/// Ordered so degradation comparisons read naturally.
public enum RemoteNetworkQualityLevel: Int, Codable, Sendable, Comparable {
    case poor = 1
    case fair = 2
    case good = 3
    case excellent = 4

    public static func < (lhs: Self, rhs: Self) -> Bool {
        lhs.rawValue < rhs.rawValue
    }
}

public enum RemoteNetworkQualityPolicy {
    /// Raw thresholds for one 1 Hz statistics sample. Ranges mirror the
    /// adaptive-quality pressure bands in `RemoteAdaptiveQualityPolicy`.
    public static func level(
        roundTripTimeMs: Double,
        packetLossFraction: Double
    ) -> RemoteNetworkQualityLevel? {
        guard
            roundTripTimeMs.isFinite,
            roundTripTimeMs >= 0,
            packetLossFraction.isFinite,
            (0...1).contains(packetLossFraction)
        else {
            return nil
        }
        if roundTripTimeMs <= 60, packetLossFraction <= 0.01 {
            return .excellent
        }
        if roundTripTimeMs <= RemoteAdaptiveQualityPolicy.pressureRoundTripTimeMs,
            packetLossFraction
                <= RemoteAdaptiveQualityPolicy.pressurePacketLossFraction
        {
            return .good
        }
        if roundTripTimeMs <= 250, packetLossFraction <= 0.08 {
            return .fair
        }
        return .poor
    }

    /// The header tower exists to say the link is bad. Excellent and good
    /// stay hidden so a healthy session is not decorated.
    public static func showsWarning(
        _ level: RemoteNetworkQualityLevel?
    ) -> Bool {
        switch level {
        case .fair, .poor:
            return true
        case .excellent, .good, nil:
            return false
        }
    }

    public static func warningLevel(
        _ level: RemoteNetworkQualityLevel?
    ) -> RemoteNetworkQualityLevel? {
        showsWarning(level) ? level : nil
    }
}

/// Smooths 1 Hz quality samples into a displayable level. Degradation applies
/// immediately — the user must see a bad link the moment it turns bad — while
/// recovery requires several consecutive better samples so the icon does not
/// flicker between levels on a borderline link. Invalid samples do not refresh the five-second
/// evidence window. Recovery has its own status, not an invented quality value.
public struct RemoteNetworkQualityTracker: Sendable {
    public private(set) var level: RemoteNetworkQualityLevel?
    /// Sparse/missing statistics do not prove that an old warning is current.
    public static let sampleLifetime: Duration = .seconds(5)
    private var lastSampleAt: ContinuousClock.Instant?
    private var upgradeCandidate: RemoteNetworkQualityLevel?
    private var upgradeStreak = 0
    private let requiredUpgradeSamples: Int

    public init(requiredUpgradeSamples: Int = 3) {
        self.requiredUpgradeSamples = max(1, requiredUpgradeSamples)
    }

    public mutating func reset() {
        level = nil
        lastSampleAt = nil
        upgradeCandidate = nil
        upgradeStreak = 0
    }

    @discardableResult
    public mutating func expire(now: ContinuousClock.Instant = .now) -> RemoteNetworkQualityLevel? {
        if let lastSampleAt, now - lastSampleAt >= Self.sampleLifetime { reset() }
        return level
    }

    @discardableResult
    public mutating func ingest(
        roundTripTimeMs: Double,
        packetLossFraction: Double,
        now: ContinuousClock.Instant = .now
    ) -> RemoteNetworkQualityLevel? {
        expire(now: now)
        guard
            let sample = RemoteNetworkQualityPolicy.level(
                roundTripTimeMs: roundTripTimeMs,
                packetLossFraction: packetLossFraction
            )
        else {
            return level
        }
        lastSampleAt = now
        guard let current = level else {
            level = sample
            return sample
        }
        if sample < current {
            level = sample
            upgradeCandidate = nil
            upgradeStreak = 0
            return sample
        }
        if sample > current {
            if upgradeCandidate == sample {
                upgradeStreak += 1
            } else {
                upgradeCandidate = sample
                upgradeStreak = 1
            }
            if upgradeStreak >= requiredUpgradeSamples {
                level = sample
                upgradeCandidate = nil
                upgradeStreak = 0
            }
            return level
        }
        upgradeCandidate = nil
        upgradeStreak = 0
        return current
    }
}
