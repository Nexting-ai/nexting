import Foundation

/// One pointer on the picture: either the real Mac cursor in the capture,
/// or a local overlay. Never both. Video cursor ghosts because H.264 lags
/// the sprite; `cursor.sprite.v1` draws the Mac shape locally instead.
public enum RemoteCursorCapturePolicy {
    public static func burnIntoVideo(features: [String]) -> Bool {
        if features.contains(RemoteCursorCapability.spriteV1) {
            return false
        }
        if features.contains(RemoteCursorCapability.videoV1) {
            return true
        }
        return !features.contains(RemoteCursorCapability.localV1)
    }

    public static func drawLocalOverlay(features: [String]) -> Bool {
        if features.contains(RemoteCursorCapability.spriteV1) {
            return true
        }
        return features.contains(RemoteCursorCapability.localV1)
            && !features.contains(RemoteCursorCapability.videoV1)
    }
}

public enum RemoteCursorSendPolicy {
    public static let minimumMovePixels: Double = 0.5

    public static func shouldPublish(
        previous: RemoteCursorState?,
        next: RemoteCursorState
    ) -> Bool {
        guard let previous else { return true }
        if previous.kind != next.kind { return true }
        if previous.displayId != next.displayId { return true }
        if previous.isVisible != next.isVisible { return true }
        let width = max(next.logicalWidth, 1)
        let height = max(next.logicalHeight, 1)
        let dx = (next.normalizedX - previous.normalizedX) * width
        let dy = (next.normalizedY - previous.normalizedY) * height
        return hypot(dx, dy) >= minimumMovePixels
    }
}
