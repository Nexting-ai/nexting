import Foundation
import NextingRemoteProtocol

/// Three-tier progressive video adaptation around GCC:
/// - L1 (`bitrateOnly`): GCC + validated bitrate floor absorb normal jitter.
/// - L2 (`fpsReduced`): sustained moderate congestion preserves sharpness/pixels
///   and steps down frame rate (`60 -> 30 -> 20 -> 15` or `30 -> 20 -> 15`).
/// - L3 (`resolutionReduced`): only when already at 15 FPS and still severely
///   congested for >= 5 s, gently step down long edge while keeping a hard
///   readable floor (`>= 1280` px unless the host/window itself is smaller).
/// Receiver frame delay alone is jitter, not missing bandwidth: sending fewer
/// frames cannot shorten it, so it needs a starved estimate beside it.
/// Recovery starts after 3 consecutive clean active samples and always restores
/// resolution first, then frame rate. A step down shortly after a step up
/// doubles the proof required next time, so a marginal path does not oscillate.
public struct WebRTCProgressiveAdaptivePolicy: Sendable {
    public enum Level: String, Equatable, Sendable {
        case bitrateOnly = "l1_bitrate"
        case fpsReduced = "l2_fps"
        case resolutionReduced = "l3_resolution"
    }

    public struct Output: Equatable, Sendable {
        public let preset: RemoteVideoQualityPreset
        public let level: Level
        public let maxBitrateBps: Int
        public let targetFramesPerSecond: Int
        public let maximumDimension: Int
        public let changed: Bool
    }

    public static let moderateStepSamples = 3
    public static let severeStepSamples = 5
    /// Bandwidth evidence is noisier than loss or a slow device; GCC absorbs it
    /// through bitrate first.
    public static let bandwidthStepSamples = 5
    public static let recoveryStepSamples = 3
    public static let maximumRecoveryStepSamples = 24
    /// A step down this soon after a step up means the recovery was premature.
    public static let failedRecoveryWindow: Duration = .seconds(10)
    public static let recoveryBackoffReset: Duration = .seconds(60)
    public static let moderateStepCooldown: Duration = .seconds(3)
    public static let severeStepCooldown: Duration = .seconds(5)
    public static let recoveryStepCooldown: Duration = .seconds(2)
    public static let sampleGapExpiry: Duration = .seconds(5)
    public static let idleResetWindow: Duration = .seconds(15)
    public static let moderateLossThreshold = 0.04
    public static let severeLossThreshold = 0.06
    public static let extremeLossThreshold = 0.10
    public static let severeBitrateThresholdBps = 600_000
    public static let cleanLossThreshold = 0.02

    public private(set) var preset: RemoteVideoQualityPreset
    public private(set) var viewportLongestEdge: Int?
    public private(set) var hostLongestEdge: Int?
    public private(set) var isRelayPath: Bool
    public private(set) var level: Level = .bitrateOnly
    public private(set) var maxBitrateBps: Int
    public private(set) var targetFramesPerSecond: Int
    public private(set) var maximumDimension: Int

    private var fpsStepIndex = 0
    private var resolutionStepIndex = 0
    private var moderatePressureSamples = 0
    private var severePressureSamples = 0
    private var healthyRecoverySamples = 0
    private var requiredRecoverySamples = Self.recoveryStepSamples
    private var lastSampleAt: ContinuousClock.Instant?
    private var lastActiveFrameAt: ContinuousClock.Instant?
    private var lastStepDownAt: ContinuousClock.Instant?
    private var lastStepUpAt: ContinuousClock.Instant?

    public init(
        preset: RemoteVideoQualityPreset = .auto,
        hostLongestEdge: Int? = nil,
        viewportLongestEdge: Int? = nil,
        isRelayPath: Bool = false
    ) {
        self.preset = preset
        self.hostLongestEdge = hostLongestEdge
        self.viewportLongestEdge = viewportLongestEdge
        self.isRelayPath = isRelayPath
        self.maxBitrateBps = preset.effectiveMaximumBitrateBps(isRelay: isRelayPath)
        self.targetFramesPerSecond = preset.targetFramesPerSecond
        self.maximumDimension = preset.effectiveMaximumDimension(
            hostLongestEdge: hostLongestEdge,
            viewportLongestEdge: viewportLongestEdge
        )
    }

    public var currentOutput: Output {
        Output(
            preset: preset,
            level: level,
            maxBitrateBps: maxBitrateBps,
            targetFramesPerSecond: targetFramesPerSecond,
            maximumDimension: maximumDimension,
            changed: false
        )
    }

    public mutating func resetObservationWindow() {
        moderatePressureSamples = 0
        severePressureSamples = 0
        healthyRecoverySamples = 0
        lastSampleAt = nil
        lastActiveFrameAt = nil
    }

    /// Updates preset and/or geometry ceilings. A preset switch immediately
    /// resets congestion steps to the new preset's baseline; viewport/host
    /// updates recompute the effective ceiling while preserving active steps.
    @discardableResult
    public mutating func updatePreferences(
        preset nextPreset: RemoteVideoQualityPreset? = nil,
        viewportLongestEdge nextViewport: Int? = nil,
        updateViewport: Bool = false,
        hostLongestEdge nextHost: Int? = nil
    ) -> Output {
        let before = (preset, level, maxBitrateBps, targetFramesPerSecond, maximumDimension)
        if let nextPreset, nextPreset != preset {
            preset = nextPreset
            fpsStepIndex = 0
            resolutionStepIndex = 0
            moderatePressureSamples = 0
            severePressureSamples = 0
            healthyRecoverySamples = 0
            requiredRecoverySamples = Self.recoveryStepSamples
            lastStepDownAt = nil
            lastStepUpAt = nil
        }
        if updateViewport {
            viewportLongestEdge = nextViewport
        }
        if let nextHost, nextHost > 0 {
            hostLongestEdge = nextHost
        }
        recomputeTargets()
        let changed = before != (preset, level, maxBitrateBps, targetFramesPerSecond, maximumDimension)
        return Output(
            preset: preset,
            level: level,
            maxBitrateBps: maxBitrateBps,
            targetFramesPerSecond: targetFramesPerSecond,
            maximumDimension: maximumDimension,
            changed: changed
        )
    }

    @discardableResult
    public mutating func consume(
        availableBitrateBps: Int?,
        lossFraction: Double?,
        activeFrames: Int?,
        playoutLimited: Bool,
        decodeLimited: Bool,
        cpuLimited: Bool,
        thermalLimited: Bool,
        bandwidthStarved: Bool,
        hostLongestEdge: Int? = nil,
        isRelayPath: Bool? = nil,
        now: ContinuousClock.Instant
    ) -> Output {
        let before = (preset, level, maxBitrateBps, targetFramesPerSecond, maximumDimension)
        if let hostLongestEdge, hostLongestEdge > 0 {
            self.hostLongestEdge = hostLongestEdge
        }
        if let isRelayPath {
            self.isRelayPath = isRelayPath
        }
        if let lastSampleAt, now - lastSampleAt > Self.sampleGapExpiry {
            resetObservationWindow()
        }
        lastSampleAt = now

        let hasActiveFrames = (activeFrames ?? 0) > 0
        let stalledEncoder = bandwidthStarved && activeFrames == 0
        guard hasActiveFrames || stalledEncoder else {
            // Static desktop: never degrade or fabricate recovery proof.
            if lastActiveFrameAt.map({ now - $0 > Self.idleResetWindow }) ?? true {
                moderatePressureSamples = 0
                severePressureSamples = 0
                healthyRecoverySamples = 0
            }
            recomputeTargets()
            return Output(
                preset: preset,
                level: level,
                maxBitrateBps: maxBitrateBps,
                targetFramesPerSecond: targetFramesPerSecond,
                maximumDimension: maximumDimension,
                changed: before != (preset, level, maxBitrateBps, targetFramesPerSecond, maximumDimension)
            )
        }
        lastActiveFrameAt = now

        let validLoss = lossFraction.flatMap {
            $0.isFinite && (0...1).contains($0) ? $0 : nil
        }
        let lossValue = validLoss ?? 0
        let bitrate = availableBitrateBps.flatMap { $0 > 0 ? $0 : nil }

        let provenCongestion =
            decodeLimited
            || cpuLimited
            || thermalLimited
            || lossValue >= Self.moderateLossThreshold
        let bandwidthCongestion =
            bandwidthStarved
            || (playoutLimited && bitrate.map { $0 < Self.severeBitrateThresholdBps } == true)
        let moderateCongestion = provenCongestion || bandwidthCongestion

        let severeCongestion =
            bandwidthStarved
            || (bitrate != nil && bitrate! < Self.severeBitrateThresholdBps
                && (lossValue >= Self.severeLossThreshold || playoutLimited || decodeLimited))
            || (lossValue >= Self.extremeLossThreshold && playoutLimited)

        let fpsLadder = preset.frameRateSteps
        let atMinFps = fpsStepIndex >= fpsLadder.count - 1
        let effectiveCap = preset.effectiveMaximumDimension(
            hostLongestEdge: self.hostLongestEdge,
            viewportLongestEdge: viewportLongestEdge
        )
        let resLadder = preset.adaptiveResolutionLadder(effectiveCap: effectiveCap)
        let atMinResolution = resolutionStepIndex >= resLadder.count - 1

        if moderateCongestion {
            healthyRecoverySamples = 0
            if !atMinFps {
                moderatePressureSamples += 1
                severePressureSamples = 0
                let cooldownOk = lastStepDownAt.map { now - $0 >= Self.moderateStepCooldown } ?? true
                let required = provenCongestion ? Self.moderateStepSamples : Self.bandwidthStepSamples
                if moderatePressureSamples >= required && cooldownOk {
                    noteStepDown(now: now)
                    fpsStepIndex = min(fpsLadder.count - 1, fpsStepIndex + 1)
                    moderatePressureSamples = 0
                    lastStepDownAt = now
                }
            } else if severeCongestion && !atMinResolution {
                moderatePressureSamples = 0
                severePressureSamples += 1
                let cooldownOk = lastStepDownAt.map { now - $0 >= Self.severeStepCooldown } ?? true
                if severePressureSamples >= Self.severeStepSamples && cooldownOk {
                    noteStepDown(now: now)
                    resolutionStepIndex = min(resLadder.count - 1, resolutionStepIndex + 1)
                    severePressureSamples = 0
                    lastStepDownAt = now
                }
            } else {
                severePressureSamples = 0
            }
        } else {
            moderatePressureSamples = 0
            severePressureSamples = 0
            let isClean =
                hasActiveFrames
                && lossValue <= Self.cleanLossThreshold
                && hasRecoveryHeadroom(
                    availableBitrateBps: bitrate,
                    restoringResolution: resolutionStepIndex > 0,
                    nextFps: fpsStepIndex > 0 ? fpsLadder[fpsStepIndex - 1] : preset.targetFramesPerSecond
                )
            if isClean && (resolutionStepIndex > 0 || fpsStepIndex > 0) {
                healthyRecoverySamples += 1
                let cooldownOk = lastStepUpAt.map { now - $0 >= Self.recoveryStepCooldown } ?? true
                if healthyRecoverySamples >= requiredRecoverySamples && cooldownOk {
                    // Always restore sharpness (resolution) first, then FPS.
                    if resolutionStepIndex > 0 {
                        resolutionStepIndex -= 1
                    } else if fpsStepIndex > 0 {
                        fpsStepIndex -= 1
                    }
                    healthyRecoverySamples = 0
                    lastStepUpAt = now
                }
            } else {
                healthyRecoverySamples = 0
            }
        }

        recomputeTargets()
        return Output(
            preset: preset,
            level: level,
            maxBitrateBps: maxBitrateBps,
            targetFramesPerSecond: targetFramesPerSecond,
            maximumDimension: maximumDimension,
            changed: before != (preset, level, maxBitrateBps, targetFramesPerSecond, maximumDimension)
        )
    }

    private mutating func noteStepDown(now: ContinuousClock.Instant) {
        guard let lastStepUpAt else { return }
        if now - lastStepUpAt <= Self.failedRecoveryWindow {
            requiredRecoverySamples = min(Self.maximumRecoveryStepSamples, requiredRecoverySamples * 2)
        } else if now - lastStepUpAt >= Self.recoveryBackoffReset {
            requiredRecoverySamples = Self.recoveryStepSamples
        }
    }

    private func hasRecoveryHeadroom(
        availableBitrateBps: Int?,
        restoringResolution: Bool,
        nextFps: Int
    ) -> Bool {
        guard let bitrate = availableBitrateBps else { return false }
        if restoringResolution {
            return bitrate >= (preset == .saver ? 900_000 : 1_200_000)
        }
        if nextFps >= 60 {
            return bitrate >= 3_000_000
        }
        return bitrate >= (preset == .saver ? 800_000 : 1_000_000)
    }

    private mutating func recomputeTargets() {
        maxBitrateBps = preset.effectiveMaximumBitrateBps(isRelay: isRelayPath)
        let fpsLadder = preset.frameRateSteps
        fpsStepIndex = max(0, min(fpsLadder.count - 1, fpsStepIndex))
        targetFramesPerSecond = fpsLadder[fpsStepIndex]

        let effectiveCap = preset.effectiveMaximumDimension(
            hostLongestEdge: hostLongestEdge,
            viewportLongestEdge: viewportLongestEdge
        )
        let resLadder = preset.adaptiveResolutionLadder(effectiveCap: effectiveCap)
        resolutionStepIndex = max(0, min(resLadder.count - 1, resolutionStepIndex))
        maximumDimension = resLadder[resolutionStepIndex]

        if resolutionStepIndex > 0 {
            level = .resolutionReduced
        } else if fpsStepIndex > 0 {
            level = .fpsReduced
        } else {
            level = .bitrateOnly
        }
    }
}
