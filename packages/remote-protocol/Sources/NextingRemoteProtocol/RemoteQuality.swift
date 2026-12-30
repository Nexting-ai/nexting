import Foundation

public enum RemoteAdaptiveCapability {
    public static let adaptivePresetV1 = "video.adaptive-preset.v1"
}

/// Controller-selectable video quality presets for progressive bitrate,
/// cadence, and viewport-matched stream sizing.
public enum RemoteVideoQualityPreset: String, Codable, CaseIterable, Sendable {
    case auto
    case saver
    case smooth
    case sharp

    /// Readable hard floor for extreme-congestion resolution step-down.
    public static let minimumAdaptiveDimension = 1_280
    /// Lower bound for controller viewport-matched scaling on very small windows.
    public static let minimumViewportDimension = 640
    /// Wire validation range for reported controller canvas physical long edge.
    public static let validViewportEdgeRange = 320...7_680

    public init(legacyProfile: RemoteQualityProfile) {
        switch legacyProfile {
        case .balanced: self = .auto
        case .responsive: self = .smooth
        case .sharp: self = .sharp
        }
    }

    public var legacyProfile: RemoteQualityProfile {
        switch self {
        case .auto, .saver: .balanced
        case .smooth: .responsive
        case .sharp: .sharp
        }
    }

    public var targetFramesPerSecond: Int {
        switch self {
        case .auto, .saver: 30
        case .smooth, .sharp: 60
        }
    }

    public var maximumDimension: Int {
        switch self {
        case .auto: 2_560
        case .saver: 1_600
        case .smooth: 1_920
        case .sharp: 3_840
        }
    }

    public var maximumBitrateBps: Int {
        switch self {
        case .auto: 16_000_000
        case .saver: 4_000_000
        case .smooth: 10_000_000
        case .sharp: 30_000_000
        }
    }

    /// Soft bitrate ceiling applied only when ICE transport is confirmed on
    /// cloud TURN relay (`.relay` or `.tcpFallback`), keeping TURN egress
    /// bounded while P2P direct paths stay uncapped at `maximumBitrateBps`.
    public var relayMaximumBitrateBps: Int {
        switch self {
        case .auto: 8_000_000
        case .saver: 4_000_000
        case .smooth: 8_000_000
        case .sharp: 12_000_000
        }
    }

    public func effectiveMaximumBitrateBps(isRelay: Bool) -> Int {
        isRelay ? relayMaximumBitrateBps : maximumBitrateBps
    }

    /// `sharp` prioritizes full host screen detail even inside a smaller window.
    public var adaptsToControllerViewport: Bool {
        self != .sharp
    }

    /// L2 cadence ladder: preserve pixels first, step down frame rate before resolution.
    public var frameRateSteps: [Int] {
        switch self {
        case .auto, .saver: [30, 20, 15]
        case .smooth, .sharp: [60, 30, 20, 15]
        }
    }

    /// L3 extreme-congestion long-edge ladder, bounded at >= 1280 px readable floor.
    public var resolutionSteps: [Int] {
        switch self {
        case .auto: [2_560, 1_920, 1_600, 1_280]
        case .saver: [1_600, 1_280]
        case .smooth: [1_920, 1_600, 1_280]
        case .sharp: [3_840, 2_560, 1_920, 1_600, 1_280]
        }
    }

    /// Effective stream long-edge cap for Option A (window-canvas matching):
    /// `min(hostNativeEdge, controllerViewportEdge, presetMaxEdge)`, never upscaling
    /// smaller host displays and never altering the host OS display mode.
    public func effectiveMaximumDimension(
        hostLongestEdge: Int? = nil,
        viewportLongestEdge: Int? = nil
    ) -> Int {
        var cap = maximumDimension
        if adaptsToControllerViewport, let viewport = viewportLongestEdge, viewport > 0 {
            let boundedViewport = max(
                Self.minimumViewportDimension,
                min(Self.validViewportEdgeRange.upperBound, viewport)
            )
            cap = min(cap, boundedViewport)
        }
        if let host = hostLongestEdge, host > 0 {
            cap = min(cap, host)
        }
        return max(2, cap & ~1)
    }

    /// L3 extreme-congestion candidate dimensions strictly below `effectiveCap`
    /// down to the readable floor (`min(effectiveCap, 1280)`).
    public func adaptiveResolutionLadder(effectiveCap: Int) -> [Int] {
        let alignedCap = max(2, effectiveCap & ~1)
        let floor = min(alignedCap, Self.minimumAdaptiveDimension)
        var ladder = [alignedCap]
        for step in resolutionSteps where step < alignedCap && step >= floor {
            let aligned = max(2, step & ~1)
            if ladder.last != aligned { ladder.append(aligned) }
        }
        if let last = ladder.last, last > floor {
            ladder.append(max(2, floor & ~1))
        }
        return ladder
    }
}

public enum RemoteQualityProfile: String, Codable, CaseIterable, Sendable {
    case responsive
    case balanced
    case sharp

    public var targetFramesPerSecond: Int {
        switch self {
        case .responsive: 60
        case .balanced: 30
        case .sharp: 60
        }
    }

    public var maximumDimension: Int {
        switch self {
        case .responsive: 1_280
        case .balanced: 2_560
        case .sharp: 3_840
        }
    }

    public var maximumBitrateBps: Int {
        switch self {
        case .responsive: 8_000_000
        case .balanced: 16_000_000
        case .sharp: 24_000_000
        }
    }

    /// Pixel size ScreenCaptureKit should emit. Each profile is a real
    /// long-edge ceiling, including Retina and multi-display capture canvases.
    /// Smaller source displays retain their native pixels; never upscale.
    public func capturePixelSize(
        width: Int,
        height: Int
    ) -> (width: Int, height: Int) {
        let sourceWidth = max(1, width)
        let sourceHeight = max(1, height)
        let sourceMaximum = Double(max(sourceWidth, sourceHeight))
        let scale = min(1, Double(maximumDimension) / sourceMaximum)
        return (
            width: max(1, Int(Double(sourceWidth) * scale)),
            height: max(1, Int(Double(sourceHeight) * scale))
        )
    }
}

public struct RemoteNetworkSnapshot: Codable, Equatable, Sendable {
    public let roundTripTimeMs: Double
    public let packetLossFraction: Double
    public let availableOutgoingBitrateBps: Int
    public let decoderQueueDepth: Int

    public init(
        roundTripTimeMs: Double,
        packetLossFraction: Double,
        availableOutgoingBitrateBps: Int,
        decoderQueueDepth: Int
    ) {
        self.roundTripTimeMs = roundTripTimeMs
        self.packetLossFraction = packetLossFraction
        self.availableOutgoingBitrateBps = availableOutgoingBitrateBps
        self.decoderQueueDepth = decoderQueueDepth
    }

    public func validate() throws {
        guard roundTripTimeMs.isFinite,
            roundTripTimeMs >= 0,
            packetLossFraction.isFinite,
            (0...1).contains(packetLossFraction),
            availableOutgoingBitrateBps >= 0,
            decoderQueueDepth >= 0,
            decoderQueueDepth <= 1_000
        else {
            throw RemoteWireError.invalidValue
        }
    }
}

public enum RemoteQualityReason: String, Codable, Sendable {
    case stable
    case networkPressure
    case sustainedHeadroom
}

public struct RemoteQualityRecommendation: Codable, Equatable, Sendable {
    public let profile: RemoteQualityProfile
    public let reason: RemoteQualityReason

    public init(
        profile: RemoteQualityProfile,
        reason: RemoteQualityReason
    ) {
        self.profile = profile
        self.reason = reason
    }
}

public enum RemoteAdaptiveQualityPolicy {
    /// Link-pressure thresholds shared with the header warning tower
    /// (`RemoteNetworkQualityPolicy`) so a silent header never claims the
    /// link is healthy while the encoder is backing off.
    public static let pressureRoundTripTimeMs = 120.0
    public static let pressurePacketLossFraction = 0.03

    public static func recommend(
        current: RemoteQualityProfile,
        snapshot: RemoteNetworkSnapshot,
        consecutiveHealthySamples: Int
    ) throws -> RemoteQualityRecommendation {
        try snapshot.validate()
        guard consecutiveHealthySamples >= 0 else {
            throw RemoteWireError.invalidValue
        }

        let underPressure =
            snapshot.roundTripTimeMs >= pressureRoundTripTimeMs
            || snapshot.packetLossFraction >= pressurePacketLossFraction
            || snapshot.decoderQueueDepth >= 3
            || snapshot.availableOutgoingBitrateBps
                < current.maximumBitrateBps / 2
        if underPressure {
            return .init(
                profile: lowerProfile(than: current),
                reason: .networkPressure
            )
        }

        let hasHeadroom =
            snapshot.roundTripTimeMs <= 50
            && snapshot.packetLossFraction <= 0.005
            && snapshot.decoderQueueDepth == 0
            && snapshot.availableOutgoingBitrateBps
                >= current.maximumBitrateBps * 2
        if hasHeadroom, consecutiveHealthySamples >= 5 {
            return .init(
                profile: higherProfile(than: current),
                reason: .sustainedHeadroom
            )
        }
        return .init(profile: current, reason: .stable)
    }

    private static func lowerProfile(
        than current: RemoteQualityProfile
    ) -> RemoteQualityProfile {
        switch current {
        case .sharp: .balanced
        case .balanced, .responsive: .responsive
        }
    }

    private static func higherProfile(
        than current: RemoteQualityProfile
    ) -> RemoteQualityProfile {
        switch current {
        case .responsive: .balanced
        case .balanced, .sharp: .sharp
        }
    }
}

/// Automatic starts from a bounded 2560-pixel/30-fps ceiling. The sender
/// adapts within that ceiling; explicit low-bandwidth or sharp preferences
/// remain intact rather than being silently replaced during a retry.
public enum RemotePhoneQualityPolicy {
    public static func resolved(storedRaw: String?) -> RemoteQualityProfile {
        storedRaw.flatMap(RemoteQualityProfile.init(rawValue:)) ?? .balanced
    }
}

/// Pixel store already drives the renderer. MainActor only needs the first
/// decoded frame and later size changes — not 60 metadata events a second.
public struct RemoteDecodedFrameNoticeState: Equatable, Sendable {
    public var hasNotifiedFirstFrame = false
    public var lastWidth = 0
    public var lastHeight = 0

    public init() {}

    public mutating func consume(width: Int, height: Int, accepted: Bool = true) -> Bool {
        guard accepted else { return false }
        if !hasNotifiedFirstFrame {
            hasNotifiedFirstFrame = true
            lastWidth = width
            lastHeight = height
            return true
        }
        if lastWidth != width || lastHeight != height {
            lastWidth = width
            lastHeight = height
            return true
        }
        return false
    }
}
