import Foundation
import NextingRemoteProtocol

/// Diagnostic flags around GCC pacing. Cadence and pixels stay on the selected
/// profile; estimates cannot install a 5 fps or thumbnail mode.
struct WebRTCAdaptiveVideoPolicy: Sendable {
    enum Tier: Int, Sendable, CaseIterable {
        case normal, reduced, constrained, minimal
        var framesPerSecond: Int { [60, 30, 15, 15][rawValue] }
        var resolutionScale: Double { [1, 1, 2, 4][rawValue] }
        func framesPerSecond(profile: RemoteQualityProfile, supportsAdaptiveInput: Bool = true) -> Int {
            _ = (self, supportsAdaptiveInput)
            return profile.targetFramesPerSecond
        }
        func resolutionScale(supportsAdaptiveInput: Bool) -> Double {
            _ = (self, supportsAdaptiveInput)
            return 1
        }
    }
    private(set) var tier = Tier.normal
    private var pressuredSamples = 0
    private var pressureTarget: Tier?
    private var pressureWasLossOnly = false
    private var healthySamples = 0
    private var cadenceHealthySamples = 0
    private var fastHealthySamples = 0
    private var fastRecoveryTarget: Tier?
    private var lastFastPromotion: ContinuousClock.Instant?
    private var fastRecoveryDisabledUntil: ContinuousClock.Instant?
    private var lastChange: ContinuousClock.Instant?
    private var lastProbe: ContinuousClock.Instant?
    private var lastLoss: (value: Double, time: ContinuousClock.Instant)?
    private var receiverWasLimited = false
    private(set) var playoutLimited = false
    private var receiverThermalWasLimited = false
    private var lastActiveFrame: ContinuousClock.Instant?
    private var lastNetworkEvidence: ContinuousClock.Instant?
    private var lastSampleTime: ContinuousClock.Instant?
    private var activeResolutionScale = 1.0

    /// Unknown or expired feedback cannot clear previously observed pressure.
    var resourceLimited: Bool { receiverWasLimited || receiverThermalWasLimited }

    func resolutionScale(supportsAdaptiveInput: Bool) -> Double {
        guard supportsAdaptiveInput else { return 1 }
        return activeResolutionScale
    }

    /// Weak-path handoff retains a bounded physical ceiling. The ordinary
    /// recovery policy owns subsequent changes, including stronger source
    /// scaling inherited from earlier pressure.
    @discardableResult
    mutating func beginConservativeRecovery(
        resolutionScale: Double, now: ContinuousClock.Instant
    ) -> Tier {
        _ = resolutionScale
        let next = apply(.normal, now: now)
        activeResolutionScale = 1
        return next
    }

    /// Encoded progress ends bootstrap without inventing FPS pressure from a
    /// low bandwidth estimate. Keep the current picture size; stronger measured
    /// headroom can restore full pixels independently of the profile cadence.
    @discardableResult
    mutating func beginStartupRecovery(
        sourceLongestEdge: Int, resolutionScale: Double? = nil,
        now: ContinuousClock.Instant
    ) -> Tier {
        _ = apply(.normal, now: now)
        lastChange = nil
        lastFastPromotion = nil
        _ = (sourceLongestEdge, resolutionScale)
        activeResolutionScale = 1
        return .normal
    }

    mutating func resetObservationWindow() {
        resetEvidence()
        lastLoss = nil
        lastNetworkEvidence = nil
        lastActiveFrame = nil
        lastSampleTime = nil
    }

    mutating func consume(
        availableBitrate: Int?, loss: Double?, cpuLimited: Bool,
        activeFrames: Int?, profile: RemoteQualityProfile,
        supportsAdaptiveInput: Bool = true,
        startupActive: Bool = false,
        receiverPressure: RemoteVideoResourcePressure = .unknown,
        receiverThermalLimited: Bool? = nil,
        receiverPlayoutPressure: RemoteVideoResourcePressure? = nil,
        thermalLimited: Bool = false, qualityKnown: Bool,
        canProbe: Bool,
        bandwidthStarved: Bool = false,
        now: ContinuousClock.Instant
    ) -> Tier? {
        if lastSampleTime.map({ now - $0 > .seconds(5) }) ?? false {
            resetObservationWindow()
        }
        lastSampleTime = now
        let freshLoss = loss.flatMap {
            $0.isFinite && (0...1).contains($0) ? $0 : nil
        }
        if let freshLoss { lastLoss = (freshLoss, now) }
        if receiverPlayoutPressure == .limited { playoutLimited = true }
        if receiverPlayoutPressure == .normal { playoutLimited = false }
        let delayLimited = playoutLimited
        if receiverPressure == .limited { receiverWasLimited = true }
        if receiverPressure == .normal { receiverWasLimited = false }
        if let receiverThermalLimited { receiverThermalWasLimited = receiverThermalLimited }
        guard let bitrate = availableBitrate, bitrate > 0 else {
            cadenceHealthySamples = 0
            fastHealthySamples = 0
            if lastNetworkEvidence.map({ now - $0 > .seconds(5) }) ?? true { resetEvidence() }
            return nil
        }
        lastNetworkEvidence = now
        let hasEncodedFrames = (activeFrames ?? 0) > 0
        // The caller also proves new-picture demand plus bandwidth limitation.
        // Missing/reset encoder counters are not an observed zero-frame stall.
        let stalledEncoder = bandwidthStarved && activeFrames == 0
        guard hasEncodedFrames || stalledEncoder else {
            cadenceHealthySamples = 0
            fastHealthySamples = 0
            if lastActiveFrame.map({ now - $0 > .seconds(15) }) ?? true { resetEvidence() }
            return nil // Idle samples do not count as healthy or pressured.
        }
        lastActiveFrame = now
        _ = (bitrate, delayLimited, cpuLimited, thermalLimited, qualityKnown, canProbe,
             stalledEncoder, hasEncodedFrames, startupActive, supportsAdaptiveInput,
             profile, freshLoss)
        return nil
    }

    private mutating func apply(
        _ next: Tier, now: ContinuousClock.Instant, fastRecovery: Bool = false
    ) -> Tier {
        if next.rawValue > tier.rawValue,
            lastFastPromotion.map({ now - $0 <= .seconds(10) }) ?? false {
            fastRecoveryDisabledUntil = now + .seconds(30)
        }
        if fastRecovery { lastFastPromotion = now }
        // A readable startup handoff can retain a scale below the tier's
        // default. Recovery must never make that already-sent picture smaller.
        // An FPS-only reduction must not enlarge the readable startup picture.
        if next != .reduced || next.rawValue <= tier.rawValue {
            activeResolutionScale = next.rawValue < tier.rawValue
                ? min(activeResolutionScale, next.resolutionScale) : next.resolutionScale
        }
        tier = next
        lastChange = now
        resetEvidence()
        return next
    }
    private mutating func resetEvidence() {
        cadenceHealthySamples = 0
        pressuredSamples = 0
        pressureTarget = nil
        pressureWasLossOnly = false
        healthySamples = 0
        fastHealthySamples = 0
        fastRecoveryTarget = nil
    }
}

/// Decoder cost excludes rendering/network delay. Missing or idle decode
/// samples remain unknown. Thermal state is an independent resource signal.
struct WebRTCReceiverResourcePolicy: Sendable {
    private(set) var pressure = RemoteVideoResourcePressure.unknown
    private(set) var playoutPressure = RemoteVideoResourcePressure.unknown
    private var playoutBadSamples = 0
    private var playoutHealthySamples = 0
    private var lastPlayoutEvidence: ContinuousClock.Instant?
    private var lastSentPlayoutPressure: RemoteVideoResourcePressure?
    private var pressuredSamples = 0
    private var healthySamples = 0
    private var lastSent: ContinuousClock.Instant?
    private var lastSentPressure: RemoteVideoResourcePressure?
    private var lastSentThermal: Bool?
    private var lastSentCodecFallback: RemoteVideoCodecFallbackReason?
    private var sequence: UInt64 = 0
    private var lastDecodeEvidence: ContinuousClock.Instant?
    private var qualityPreset: RemoteVideoQualityPreset?
    private var viewportLongestEdge: Int?

    mutating func setQuality(
        _ preset: RemoteVideoQualityPreset, viewportLongestEdge: Int?,
        sendImmediately: Bool, thermalLimited: Bool, now: ContinuousClock.Instant
    ) -> RemoteVideoReceiverFeedback? {
        guard qualityPreset != preset || self.viewportLongestEdge != viewportLongestEdge else { return nil }
        qualityPreset = preset
        self.viewportLongestEdge = viewportLongestEdge
        guard sendImmediately else { return nil }
        return qualityReport(thermalLimited: thermalLimited, now: now)
    }

    mutating func qualityReport(
        thermalLimited: Bool, now: ContinuousClock.Instant
    ) -> RemoteVideoReceiverFeedback? {
        guard qualityPreset != nil else { return nil }
        return makeReport(thermalLimited: thermalLimited, codecFallback: lastSentCodecFallback, now: now)
    }

    mutating func consume(
        averageDecodeTimeMs: Double?, decodedFrames: Int?, intervalSeconds: Double?,
        averageJitterBufferDelayMs: Double? = nil,
        bytesReceived: Int? = nil,
        thermalLimited: Bool, refreshRequested: Bool = false,
        codecFallback: RemoteVideoCodecFallbackReason? = nil, now: ContinuousClock.Instant
    ) -> RemoteVideoReceiverFeedback? {
        if let cost = averageDecodeTimeMs, cost.isFinite, cost >= 0,
            let frames = decodedFrames, frames > 0,
            let interval = intervalSeconds, interval.isFinite, (0...10).contains(interval), interval > 0 {
            if lastDecodeEvidence.map({ now - $0 > .seconds(15) }) ?? true {
                pressuredSamples = 0; healthySamples = 0
            }
            lastDecodeEvidence = now
            let utilization = cost * Double(frames) / (interval * 1_000)
            if utilization >= 0.65 {
                pressuredSamples = min(3, pressuredSamples + 1); healthySamples = 0
                if pressuredSamples >= 3 { pressure = .limited }
            } else if utilization <= 0.35 {
                healthySamples = min(5, healthySamples + 1); pressuredSamples = 0
                if healthySamples >= 5 { pressure = .normal }
            } else {
                pressuredSamples = 0; healthySamples = 0
            }
        } else if decodedFrames != 0
            || (lastDecodeEvidence.map({ now - $0 > .seconds(15) }) ?? true) {
            pressure = .unknown
            pressuredSamples = 0; healthySamples = 0
        }
        // Frame delay includes missing-packet recovery; do not report it as a
        // slow decoder or shrink pixels merely because a route was delayed.
        if lastPlayoutEvidence.map({ now - $0 > .seconds(15) }) ?? true {
            playoutPressure = .unknown
            playoutBadSamples = 0; playoutHealthySamples = 0
        }
        if let delay = averageJitterBufferDelayMs, delay.isFinite, delay >= 0,
            let frames = decodedFrames, frames > 0,
            let interval = intervalSeconds, interval.isFinite, interval > 0, interval <= 10 {
            lastPlayoutEvidence = now
            if delay >= 250 {
                playoutBadSamples = min(2, playoutBadSamples + 1); playoutHealthySamples = 0
                if playoutBadSamples >= 2 { playoutPressure = .limited }
            } else if delay <= 120 {
                playoutHealthySamples = min(5, playoutHealthySamples + 1); playoutBadSamples = 0
                if playoutHealthySamples >= 5 { playoutPressure = .normal }
            } else {
                playoutBadSamples = 0; playoutHealthySamples = 0
            }
        }
        let changed = pressure != lastSentPressure || thermalLimited != lastSentThermal
            || playoutPressure != lastSentPlayoutPressure || codecFallback != lastSentCodecFallback
        guard refreshRequested || (lastSent.map({ now - $0 >= .seconds(changed ? 1 : 5) }) ?? true) else { return nil }
        let receivedKbps: Int?
        if let bytesReceived, let intervalSeconds, intervalSeconds > 0, intervalSeconds <= 10 {
            receivedKbps = Int((Double(max(0, bytesReceived)) * 8 / intervalSeconds / 1_000).rounded())
        } else {
            receivedKbps = nil
        }
        return makeReport(thermalLimited: thermalLimited, codecFallback: codecFallback, now: now,
                          refreshRequested: refreshRequested, receivedKbps: receivedKbps, decodedFrames: decodedFrames)
    }

    private mutating func makeReport(
        thermalLimited: Bool, codecFallback: RemoteVideoCodecFallbackReason?, now: ContinuousClock.Instant,
        refreshRequested: Bool = false, receivedKbps: Int? = nil, decodedFrames: Int? = nil
    ) -> RemoteVideoReceiverFeedback? {
        guard sequence < RemoteInputEpoch.maximumSafeInteger else { return nil }
        sequence += 1
        lastSent = now
        lastSentPressure = pressure
        lastSentThermal = thermalLimited
        lastSentPlayoutPressure = playoutPressure
        lastSentCodecFallback = codecFallback
        return .init(sequence: sequence, decodePressure: pressure, thermalLimited: thermalLimited,
                     playoutPressure: playoutPressure, refreshRequested: refreshRequested ? true : nil,
                     receivedKbps: receivedKbps, decodedFrames: decodedFrames,
                     codecFallback: codecFallback?.rawValue, qualityPreset: qualityPreset?.rawValue,
                     viewportLongestEdge: viewportLongestEdge)
    }
}

public struct WebRTCNativeEfficiencySnapshot: Sendable {
    public let statisticsSamples: Int
    public let qualityParameterUpdates: Int
    public let maximumFramesPerSecond: Int
    public let resolutionScale: Double
    public let framesSent: Int
    public let startupActive: Bool
}

/// Historical delay threshold for diagnostics only. It does not cap FPS.
enum WebRTCNetworkDelayPolicy {
    static let directThresholdMs = 300.0
    static let relayThresholdMs = 500.0

    static func isLimited(roundTripTimeMs: Double?, path: RemoteTransportPath?) -> Bool {
        guard let rtt = roundTripTimeMs, rtt.isFinite, rtt >= 0 else { return true }
        let threshold = WebRTCVideoStartupPolicy.isRelayPath(path)
            ? relayThresholdMs : directThresholdMs
        return rtt > threshold
    }
}

/// A readable source ceiling bounds the first I-frame. Fast paths
/// release it after two strong observations. Three moderate observations hand
/// off at an intermediate ceiling; severe paths retain the eight-observation handoff.
/// The existing outer recovery policy owns every subsequent quality change.
struct WebRTCVideoStartupPolicy: Sendable {
    static let initialMaximumDimension = 1280
    static let initialMaximumFramesPerSecond = 30
    /// Every transport must produce a picture the receiver can present.
    static let relayInitialMaximumDimension = initialMaximumDimension
    static let fastBitrateFloor = 2_000_000.0
    static let relayFastBitrateFloor = 1_200_000.0
    static let moderateHandoffSamples = 3
    static let relayModerateHandoffSamples = 2
    static let healthyHandoffSamples = 8
    static let relayHealthyHandoffSamples = 5
    // Confirmed severe pressure can require a smaller bootstrap keyframe.
    // Healthy office handoff instead preserves the source's current picture.
    static let constrainedMaximumDimension = initialMaximumDimension
    enum Action: Equatable, Sendable { case release, handoffWithHeadroom, handoff }

    private(set) var isActive = false
    private var fastHealthySamples = 0
    private var moderateHealthySamples = 0
    private var healthySamples = 0
    private var lastLoss: (value: Double, time: ContinuousClock.Instant)?
    private var lastSample: ContinuousClock.Instant?
    private var lastEncodedEvidence: ContinuousClock.Instant?

    init(enabled: Bool = false) { isActive = enabled }

    /// Relay paths (including the TCP fallback) pay for every relayed byte.
    static func isRelayPath(_ path: RemoteTransportPath?) -> Bool {
        path == .relay || path == .tcpFallback
    }

    /// A new ICE statistics window cannot reuse the previous path's evidence.
    /// Completion is sticky: resuming statistics does not restart bootstrap.
    mutating func resetObservationWindow() {
        resetEvidence()
        lastLoss = nil
        lastSample = nil
        lastEncodedEvidence = nil
    }

    mutating func consume(
        availableBitrate: Int?, loss: Double?, encodedFrames: Int?,
        cpuLimited: Bool, resourceLimited: Bool, qualityKnown: Bool,
        profile: RemoteQualityProfile, icePath: RemoteTransportPath? = nil,
        playoutLimited: Bool = false,
        now: ContinuousClock.Instant
    ) -> Action? {
        guard isActive else { return nil }
        let relayPath = Self.isRelayPath(icePath)
        if lastSample.map({ now - $0 > .seconds(5) }) ?? false {
            resetEvidence()
            lastLoss = nil
        }
        lastSample = now
        if let loss, loss.isFinite, (0...1).contains(loss) { lastLoss = (loss, now) }
        guard let bitrate = availableBitrate, bitrate > 0,
              let recentLoss = lastLoss, now - recentLoss.time <= .seconds(5), recentLoss.value <= 0.01,
              qualityKnown, !playoutLimited, !cpuLimited, !resourceLimited else {
            resetEvidence()
            return nil
        }
        // Fresh RTCP alone cannot extend old encoded-frame evidence forever.
        // No timer is needed: expire the streak when the next sample arrives.
        if lastEncodedEvidence.map({ now - $0 > .seconds(5) }) ?? false { resetEvidence() }
        guard (encodedFrames ?? 0) > 0 else { return nil }
        lastEncodedEvidence = now
        _ = (bitrate, profile, relayPath)
        isActive = false
        return nil
    }

    func limitFramesPerSecond(_ frames: Int) -> Int { frames }

    func maximumSourceDimension(
        resolutionScale: Double, severelyConstrained: Bool = false,
        icePath: RemoteTransportPath? = nil
    ) -> Int? {
        _ = (isActive, resolutionScale, severelyConstrained, icePath)
        return nil
    }

    private mutating func resetEvidence() {
        healthySamples = 0
        fastHealthySamples = 0
        moderateHealthySamples = 0
    }
}
