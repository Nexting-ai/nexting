import Foundation

public struct RemoteTrackpadGesturePolicy: Equatable, Sendable {
    public var panWaitsForLongPressFailure: Bool
    public var tapWaitsForLongPressFailure: Bool
    public var panRecognizesWithLongPress: Bool
    public var longPressDuration: TimeInterval
    public var longPressMovementAllowance: Double
    public var clickTravelAllowance: Double

    public init(
        panWaitsForLongPressFailure: Bool,
        tapWaitsForLongPressFailure: Bool,
        panRecognizesWithLongPress: Bool,
        longPressDuration: TimeInterval,
        longPressMovementAllowance: Double,
        clickTravelAllowance: Double
    ) {
        self.panWaitsForLongPressFailure = panWaitsForLongPressFailure
        self.tapWaitsForLongPressFailure = tapWaitsForLongPressFailure
        self.panRecognizesWithLongPress = panRecognizesWithLongPress
        self.longPressDuration = longPressDuration
        self.longPressMovementAllowance = longPressMovementAllowance
        self.clickTravelAllowance = clickTravelAllowance
    }

    /// Trackpad motion starts on the first sample. A tap clicks on lift
    /// instead of waiting for the 350ms hold recognizer. A short nudge
    /// that the pan recognizer ate still clicks when the finger comes up.
    /// Hold-then-drag is the only path that presses the button down. The pan
    /// recognizer may remain active so the long press can take ownership after
    /// its threshold without losing the first drag sample.
    public static let current = Self(
        panWaitsForLongPressFailure: false,
        tapWaitsForLongPressFailure: false,
        panRecognizesWithLongPress: true,
        longPressDuration: 0.35,
        longPressMovementAllowance: 22,
        clickTravelAllowance: 24
    )

}

/// Trackpad taps click where the user sees the overlay, not wherever the
/// Mac cursor last sat (often another display on a 3-monitor setup).
public struct RemoteTrackpadClickTarget: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let normalizedX: Double
    public let normalizedY: Double

    public static func absolute(
        cursor: RemoteCursorState?,
        remotePixels: RemoteSize
    ) -> Self? {
        guard let cursor,
            cursor.isVisible,
            remotePixels.width > 0,
            remotePixels.height > 0
        else {
            return nil
        }
        let point = cursor.remotePoint(remotePixels: remotePixels)
        return .init(
            x: point.x,
            y: point.y,
            normalizedX: cursor.normalizedX,
            normalizedY: cursor.normalizedY
        )
    }
}


extension RemoteTrackpadGesturePolicy {
    public func shouldClickOnRelease(
        travelX: Double,
        travelY: Double,
        dragBegan: Bool
    ) -> Bool {
        guard !dragBegan, travelX.isFinite, travelY.isFinite else {
            return false
        }
        return hypot(travelX, travelY) <= clickTravelAllowance
    }
}
