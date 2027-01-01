import Foundation

public struct RemotePointerDelta: Equatable, Sendable {
    public let dx: Double
    public let dy: Double

    public init(dx: Double, dy: Double) {
        self.dx = dx
        self.dy = dy
    }

    public static let zero = Self(dx: 0, dy: 0)
}

public struct RemotePointerMotionFilter: Sendable {
    public private(set) var fractionalRemainder: RemotePointerDelta = .zero

    /// Deltas are already encoded-video pixels (1:1 with the picture).
    /// Keep a little flick acceleration; do not re-apply the old 2.4…4.2
    /// view-point gain or the overlay outruns the finger on a 1920×1080 stream.
    private static let minimumGain = 1.0
    private static let normalGain = 1.2
    private static let maximumGain = 1.6
    private static let precisionSpeed = 35.0
    private static let normalSpeed = 300.0
    private static let fastSpeed = 900.0
    private static let maximumElapsedSeconds = 1.0 / 20.0

    public init() {}

    public mutating func apply(
        dx: Double,
        dy: Double,
        elapsedSeconds: Double
    ) -> RemotePointerDelta {
        guard dx.isFinite,
            dy.isFinite,
            elapsedSeconds.isFinite,
            elapsedSeconds > 0
        else {
            return .zero
        }

        let elapsed = min(elapsedSeconds, Self.maximumElapsedSeconds)
        let speed = hypot(dx, dy) / elapsed
        let gain = Self.gain(for: speed)
        let accumulatedX = dx * gain + fractionalRemainder.dx
        let accumulatedY = dy * gain + fractionalRemainder.dy
        let emittedX = accumulatedX.rounded(.toNearestOrAwayFromZero)
        let emittedY = accumulatedY.rounded(.toNearestOrAwayFromZero)
        fractionalRemainder = .init(
            dx: accumulatedX - emittedX,
            dy: accumulatedY - emittedY
        )
        return .init(dx: emittedX, dy: emittedY)
    }

    public mutating func reset() {
        fractionalRemainder = .zero
    }

    private static func gain(for speed: Double) -> Double {
        if speed <= precisionSpeed {
            return minimumGain
        }
        if speed < normalSpeed {
            return interpolate(
                from: minimumGain,
                to: normalGain,
                progress: (speed - precisionSpeed)
                    / (normalSpeed - precisionSpeed)
            )
        }
        if speed < fastSpeed {
            return interpolate(
                from: normalGain,
                to: maximumGain,
                progress: (speed - normalSpeed) / (fastSpeed - normalSpeed)
            )
        }
        return maximumGain
    }

    private static func interpolate(
        from lower: Double,
        to upper: Double,
        progress: Double
    ) -> Double {
        let clamped = max(0, min(1, progress))
        let smooth = clamped * clamped * (3 - 2 * clamped)
        return lower + (upper - lower) * smooth
    }
}
