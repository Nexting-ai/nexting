import Foundation

public enum RemoteScrollWheelDragRole: Equatable, Sendable {
    case undecided
    case relocate
}

public enum RemoteScrollWheelStep: Equatable, Sendable {
    case up
    case down
}

public struct RemoteScrollWheelPlacement: Equatable, Sendable {
    public var normalizedX: Double
    public var normalizedY: Double

    public static let trailingDefault = Self(normalizedX: 1, normalizedY: 0.45)

    public init(normalizedX: Double, normalizedY: Double) {
        self.normalizedX = normalizedX
        self.normalizedY = normalizedY
    }

    public var isUnmovedDefault: Bool {
        abs(normalizedX - Self.trailingDefault.normalizedX) < 0.0001
            && abs(normalizedY - Self.trailingDefault.normalizedY) < 0.0001
    }

    public static func chromeClusterSize(
        landscape: Bool,
        metrics: RemoteControlChromeMetrics,
        buttonCount: Int
    ) -> (width: Double, height: Double) {
        let long = metrics.occupiedLength(
            buttonCount: buttonCount,
            includesDivider: false
        )
        let tracks = max(1, metrics.tracks)
        let cross: Double
        if tracks == 1 {
            cross = metrics.buttonSide + metrics.padding * 2
        } else {
            cross = metrics.buttonSide * 2
                + metrics.spacing
                + metrics.padding * 2
        }
        if landscape {
            return (width: cross, height: long)
        }
        return (width: long, height: cross)
    }

    public static func docked(
        landscape: Bool,
        containerWidth: Double,
        containerHeight: Double,
        metrics: RemoteControlChromeMetrics,
        buttonCount: Int
    ) -> Self {
        let cluster = chromeClusterSize(
            landscape: landscape,
            metrics: metrics,
            buttonCount: buttonCount
        )
        let wheelWidth = RemoteScrollWheelPolicy.wheelWidth
        let wheelHeight = RemoteScrollWheelPolicy.wheelHeight
        let gap = RemoteScrollWheelPolicy.dockGap
        let centerX: Double
        let centerY: Double
        if landscape {
            let clusterLeft = containerWidth
                - RemoteScrollWheelPolicy.landscapeClusterPadding
                - cluster.width
            centerX = clusterLeft - gap - wheelWidth / 2
            centerY = containerHeight / 2
        } else {
            let clusterRight = containerWidth / 2 + cluster.width / 2
            centerX = clusterRight + gap + wheelWidth / 2
            centerY = containerHeight
                - RemoteScrollWheelPolicy.portraitClusterPadding
                - wheelHeight / 2
        }
        return fromCenter(
            x: centerX,
            y: centerY,
            containerWidth: containerWidth,
            containerHeight: containerHeight,
            wheelWidth: wheelWidth,
            wheelHeight: wheelHeight,
            insetTop: RemoteScrollWheelPolicy.edgeInset,
            insetLeading: RemoteScrollWheelPolicy.edgeInset,
            insetBottom: RemoteScrollWheelPolicy.edgeInset,
            insetTrailing: RemoteScrollWheelPolicy.edgeInset
        )
    }

    public func resolved(
        landscape: Bool,
        containerWidth: Double,
        containerHeight: Double,
        metrics: RemoteControlChromeMetrics,
        buttonCount: Int
    ) -> Self {
        guard isUnmovedDefault else { return self }
        return .docked(
            landscape: landscape,
            containerWidth: containerWidth,
            containerHeight: containerHeight,
            metrics: metrics,
            buttonCount: buttonCount
        )
    }

    public func center(
        containerWidth: Double,
        containerHeight: Double,
        wheelWidth: Double,
        wheelHeight: Double,
        insetTop: Double,
        insetLeading: Double,
        insetBottom: Double,
        insetTrailing: Double
    ) -> (x: Double, y: Double) {
        let bounds = Self.bounds(
            containerWidth: containerWidth,
            containerHeight: containerHeight,
            wheelWidth: wheelWidth,
            wheelHeight: wheelHeight,
            insetTop: insetTop,
            insetLeading: insetLeading,
            insetBottom: insetBottom,
            insetTrailing: insetTrailing
        )
        let nx = min(1, max(0, normalizedX.isFinite ? normalizedX : 1))
        let ny = min(1, max(0, normalizedY.isFinite ? normalizedY : 0.45))
        return (
            x: bounds.minX + nx * (bounds.maxX - bounds.minX),
            y: bounds.minY + ny * (bounds.maxY - bounds.minY)
        )
    }

    public func frame(
        containerWidth: Double,
        containerHeight: Double,
        wheelWidth: Double,
        wheelHeight: Double,
        insetTop: Double,
        insetLeading: Double,
        insetBottom: Double,
        insetTrailing: Double
    ) -> (x: Double, y: Double, width: Double, height: Double) {
        let mid = center(
            containerWidth: containerWidth,
            containerHeight: containerHeight,
            wheelWidth: wheelWidth,
            wheelHeight: wheelHeight,
            insetTop: insetTop,
            insetLeading: insetLeading,
            insetBottom: insetBottom,
            insetTrailing: insetTrailing
        )
        return (
            x: mid.x - wheelWidth / 2,
            y: mid.y - wheelHeight / 2,
            width: wheelWidth,
            height: wheelHeight
        )
    }

    public static func fromCenter(
        x: Double,
        y: Double,
        containerWidth: Double,
        containerHeight: Double,
        wheelWidth: Double,
        wheelHeight: Double,
        insetTop: Double,
        insetLeading: Double,
        insetBottom: Double,
        insetTrailing: Double
    ) -> Self {
        let bounds = bounds(
            containerWidth: containerWidth,
            containerHeight: containerHeight,
            wheelWidth: wheelWidth,
            wheelHeight: wheelHeight,
            insetTop: insetTop,
            insetLeading: insetLeading,
            insetBottom: insetBottom,
            insetTrailing: insetTrailing
        )
        let spanX = bounds.maxX - bounds.minX
        let spanY = bounds.maxY - bounds.minY
        let nx = spanX > 0 ? (x - bounds.minX) / spanX : 1
        let ny = spanY > 0 ? (y - bounds.minY) / spanY : 0.45
        return .init(
            normalizedX: min(1, max(0, nx.isFinite ? nx : 1)),
            normalizedY: min(1, max(0, ny.isFinite ? ny : 0.45))
        )
    }

    private static func bounds(
        containerWidth: Double,
        containerHeight: Double,
        wheelWidth: Double,
        wheelHeight: Double,
        insetTop: Double,
        insetLeading: Double,
        insetBottom: Double,
        insetTrailing: Double
    ) -> (minX: Double, maxX: Double, minY: Double, maxY: Double) {
        let minX = insetLeading + wheelWidth / 2
        let maxX = containerWidth - insetTrailing - wheelWidth / 2
        let minY = insetTop + wheelHeight / 2
        let maxY = containerHeight - insetBottom - wheelHeight / 2
        return (
            minX: minX,
            maxX: max(minX, maxX),
            minY: minY,
            maxY: max(minY, maxY)
        )
    }
}

/// Timing and drag roles for the on-screen mouse wheel.
public enum RemoteScrollWheelPolicy {
    public static let stepPoints: Double = 20
    public static let fingerGain: Double = 3.6
    public static let firstRepeatDelay: TimeInterval = 0.16
    public static let repeatInterval: TimeInterval = 0.055
    public static let relocateHold: TimeInterval = 0.32
    public static let relocateSlop: Double = 14
    public static let pressScale: Double = 0.88
    public static let wheelWidth: Double = 48
    public static let wheelHeight: Double = 148
    public static let dockGap: Double = 8
    public static let edgeInset: Double = 8
    public static let portraitClusterPadding: Double = 10
    public static let landscapeClusterPadding: Double = 10

    public static func extraHoldSteps(elapsed: TimeInterval) -> Int {
        guard elapsed.isFinite, elapsed >= firstRepeatDelay else { return 0 }
        return 1 + Int((elapsed - firstRepeatDelay) / repeatInterval)
    }

    /// Mouse-wheel buttons, not a natural trackpad swipe.
    /// CGEvent positive `wheel1` scrolls the page up (reveals content above).
    public static func stepDelta(for step: RemoteScrollWheelStep) -> Double {
        switch step {
        case .up:
            return stepPoints
        case .down:
            return -stepPoints
        }
    }

    public static func liveRelocateCenter(
        originX: Double,
        originY: Double,
        translationX: Double,
        translationY: Double
    ) -> (x: Double, y: Double) {
        guard originX.isFinite,
            originY.isFinite,
            translationX.isFinite,
            translationY.isFinite
        else {
            return (originX, originY)
        }
        return (originX + translationX, originY + translationY)
    }

    public static func shouldPersistPlacement(
        role: RemoteScrollWheelDragRole,
        phaseEnded: Bool
    ) -> Bool {
        phaseEnded && role == .relocate
    }

    public static func dragRole(
        elapsed: TimeInterval,
        translationX: Double,
        translationY: Double
    ) -> RemoteScrollWheelDragRole {
        guard elapsed.isFinite,
            translationX.isFinite,
            translationY.isFinite
        else {
            return .undecided
        }
        let ax = abs(translationX)
        let ay = abs(translationY)
        if max(ax, ay) >= relocateSlop {
            return .relocate
        }
        if elapsed >= relocateHold {
            return .relocate
        }
        return .undecided
    }

    public static func pixels(
        dx: Double,
        dy: Double
    ) -> (dx: Double, dy: Double) {
        guard dx.isFinite, dy.isFinite else {
            return (0, 0)
        }
        return (dx * fingerGain, dy * fingerGain)
    }
}
