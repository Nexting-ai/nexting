import NextingRemoteProtocol

enum WebRTCVideoPriority: Equatable, Sendable {
    case high
}

enum WebRTCVideoDegradationPreference: Equatable, Sendable {
    case disabled
    case maintainFramerate
    case maintainResolution

    /// RTCDegradationPreference raw values from the pinned WebRTC headers.
    var rtcRawValue: Int {
        switch self {
        case .disabled: 0
        case .maintainFramerate: 1
        case .maintainResolution: 2
        }
    }
}

struct WebRTCVideoSenderPolicy: Equatable, Sendable {
    static let startBitrateBps = 2_000_000
    /// UU Remote's floor (`WebRTC-PcFactoryDefaultBitrates/min:300`). At the
    /// former 32 kbit/s a starved link could leave a 1080p encoder emitting no
    /// frames at all; with no traffic GCC never probed back up and the picture
    /// stayed frozen after bandwidth returned (lab relay-starvation ~1/2 runs).
    /// Cost: links that stay below ~300 kbit/s are overdriven, as with UU.
    static let floorBitrateBps = 300_000
    /// A static desktop leaves GCC application-limited; one Wi-Fi delay spike
    /// then backs off to ~0.85× the tiny acked rate (live LAN: 14 Mbps →
    /// 70–200 kbps, 10–30 s to recover). A private host↔host pair can always
    /// carry this, so the next motion is never encoded into a starved budget.
    static let lanFloorBitrateBps = 3_000_000
    let maximumBitrateBps: Int
    /// Bounded startup probe; native congestion control owns subsequent rates.
    let startingBitrateBps: Int?
    let minimumBitrateBps: Int
    let maximumFramesPerSecond: Int
    let priority: WebRTCVideoPriority
    let degradationPreference: WebRTCVideoDegradationPreference

    init(
        preset: RemoteVideoQualityPreset,
        supportsAdaptiveInput: Bool = true,
        privateLan: Bool = false,
        isRelay: Bool = false
    ) {
        let cap = preset.effectiveMaximumBitrateBps(isRelay: isRelay)
        maximumBitrateBps = cap
        startingBitrateBps = min(cap, Self.startBitrateBps)
        minimumBitrateBps = privateLan
            ? min(cap, Self.lanFloorBitrateBps)
            : min(cap, Self.floorBitrateBps)
        maximumFramesPerSecond = preset.targetFramesPerSecond
        priority = .high
        degradationPreference = supportsAdaptiveInput
            ? .disabled : .maintainFramerate
    }

    init(
        profile: RemoteQualityProfile,
        supportsAdaptiveInput: Bool = false,
        privateLan: Bool = false
    ) {
        maximumBitrateBps = profile.maximumBitrateBps
        startingBitrateBps = min(profile.maximumBitrateBps, Self.startBitrateBps)
        minimumBitrateBps = privateLan ? Self.lanFloorBitrateBps : Self.floorBitrateBps
        maximumFramesPerSecond = profile.targetFramesPerSecond
        priority = .high
        // Modern remote desktops keep their selected cadence and readable
        // dimensions. GCC still controls bitrate/pacing; it must not silently
        // install a lower frame-rate tier through source adaptation.
        degradationPreference = supportsAdaptiveInput
            ? .disabled : .maintainFramerate
    }

    init(
        maximumBitrateBps: Int,
        startingBitrateBps: Int? = nil,
        minimumBitrateBps: Int,
        maximumFramesPerSecond: Int,
        priority: WebRTCVideoPriority,
        degradationPreference: WebRTCVideoDegradationPreference
    ) {
        self.maximumBitrateBps = maximumBitrateBps
        self.startingBitrateBps = startingBitrateBps
        self.minimumBitrateBps = minimumBitrateBps
        self.maximumFramesPerSecond = maximumFramesPerSecond
        self.priority = priority
        self.degradationPreference = degradationPreference
    }

    /// `googScreencastMinBitrate` is kilobits/sec. Receivers send nothing.
    /// Senders use the shared floor so GCC can estimate down from the
    /// 2 Mbit/s start instead of locking the profile ceiling.
    static func screencastMinBitrateKbps(profile: RemoteQualityProfile?) -> Int {
        guard profile != nil else { return 0 }
        return Self.floorBitrateBps / 1_000
    }
}

/// Floor for native congestion control on non-private paths, earned from the
/// path's own recent clean estimates and withdrawn by congestion evidence.
///
/// Measured Mac to Mac over a TURN relay with 400 ms RTT:
/// a static desktop sends ~200 kbit/s of skip-coded pictures, so a delay blip
/// backs GCC off from a probe-validated 8–16 Mbit/s to that idle rate (40
/// times in 22 minutes, at zero loss and an empty pacer). Additive recovery at
/// 400 ms RTT then takes 5–120 s; 32% of seconds sat below 500 kbit/s, and 110
/// of 148 sub-20 FPS controller seconds were the sender encoding into that
/// starved budget (decoded p10: 8 FPS below 300 kbit/s, 30 FPS above 1 Mbit/s).
///
/// The floor is a quarter of the highest clean estimate seen in the last
/// minute, capped at 1.5 Mbit/s: the path must have recently carried four
/// times the floor without loss. Loss, RTT inflation or receiver playout
/// pressure in two of the last three samples withdraw it for a ten-second
/// holdoff and discard the evidence; GCC then owns the full range again. It never pads or forces a sending rate; an idle
/// desktop still sends only what the encoder produces.
struct WebRTCValidatedBitrateFloor: Sendable {
    static let maximumFloorBps = 1_500_000
    static let capacityMargin = 4
    static let stepBps = 250_000
    static let evidenceWindow: Duration = .seconds(60)
    static let holdoff: Duration = .seconds(10)
    static let cleanLossFraction = 0.02

    /// Clean samples; withdrawal discards `bps` evidence but the RTT baseline
    /// of the same route survives it.
    private var estimates: [(bps: Int, at: ContinuousClock.Instant)] = []
    private var roundTrips: [(ms: Double, at: ContinuousClock.Instant)] = []
    /// Bit 0 is the newest sample; three bits of history.
    private var pressureHistory: UInt8 = 0
    private var suspendedUntil: ContinuousClock.Instant?
    private var path: RemoteTransportPath?
    private var lastSampleAt: ContinuousClock.Instant?
    private var lastRttMs: Double?
    private(set) var floorBps = WebRTCVideoSenderPolicy.floorBitrateBps

    /// Teardown: the old route's capacity proves nothing.
    mutating func reset() { self = .init() }

    @discardableResult
    mutating func consume(
        availableBps: Int?, loss: Double?, roundTripTimeMs: Double?,
        playoutLimited: Bool, path: RemoteTransportPath?, now: ContinuousClock.Instant
    ) -> Int {
        // A new route or a statistics gap invalidates earlier evidence.
        if let path, path != self.path { self = .init(); self.path = path }
        if let lastSampleAt, now - lastSampleAt > .seconds(5) { self = .init(); self.path = path }
        lastSampleAt = now
        estimates.removeAll { now - $0.at > Self.evidenceWindow }
        roundTrips.removeAll { now - $0.at > Self.evidenceWindow }
        let validLoss = loss.flatMap { (0...1).contains($0) ? $0 : nil }
        let validRtt = roundTripTimeMs.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
        // Candidate-pair RTT only refreshes per STUN consent check (~2.5 s);
        // a repeated reading is one observation, not several.
        var rttInflated = false
        if let validRtt, validRtt != lastRttMs, let baseline = roundTrips.lazy.map(\.ms).min() {
            rttInflated = validRtt > baseline * 1.5 + 100
        }
        if let validRtt { lastRttMs = validRtt }
        // One RTCP interval of an idle desktop carries ~10–40 packets, so a
        // single lost packet reads as 6–11% (seen 10 times in d3fa88d7 at zero
        // NACK pressure). Receiver reports also do not align with 1 Hz samples:
        // sustained loss alternates with fresh-looking zero samples. Two
        // pressured samples among the last three count as congestion.
        let pressured = (validLoss ?? 0) >= Self.cleanLossFraction || rttInflated || playoutLimited
        pressureHistory = ((pressureHistory << 1) | (pressured ? 1 : 0)) & 0b111
        if pressureHistory.nonzeroBitCount >= 2 {
            pressureHistory = 0
            estimates.removeAll()
            suspendedUntil = now + Self.holdoff
            floorBps = WebRTCVideoSenderPolicy.floorBitrateBps
            return floorBps
        }
        if let suspendedUntil, now < suspendedUntil { return floorBps }
        if !pressured, validLoss != nil, let validRtt, let availableBps, availableBps > 0 {
            estimates.append((availableBps, now))
            roundTrips.append((validRtt, now))
        }
        let validated = estimates.lazy.map(\.bps).max() ?? 0
        let earned = min(Self.maximumFloorBps, validated / Self.capacityMargin) / Self.stepBps * Self.stepBps
        floorBps = max(WebRTCVideoSenderPolicy.floorBitrateBps, earned)
        return floorBps
    }
}
