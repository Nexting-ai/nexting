import Foundation

/// Overlay size and hotspot so the drawn tip sits on the same remote pixel
/// the Mac click uses. Size tracks the picture (fit × pinch), matching the
/// on-screen Mac arrow instead of a fixed 6×9 that drifts at 1.9×.
public enum RemoteCursorOverlayLayout {
    /// Visible macOS arrow in display points (classic pointer, not the 24pt pad).
    public static let macArrowWidth: Double = 11
    public static let macArrowHeight: Double = 16
    /// Glyph path starts at the tip, same as the Mac arrow hotspot.
    public static let macHotspotX: Double = 0
    public static let macHotspotY: Double = 0

    public static func pictureScale(
        viewport: RemoteSize,
        remotePixels: RemoteSize,
        zoom: Double,
        displayPoints: RemoteSize? = nil
    ) -> Double {
        // Cursor glyphs are measured in Mac display points. Encoded pixels
        // may shrink independently; using them makes a 320px stream's arrow
        // six times larger than the same desktop at 1920px.
        let remotePixels = displayPoints ?? remotePixels
        guard viewport.width > 0,
            viewport.height > 0,
            remotePixels.width > 0,
            remotePixels.height > 0,
            zoom.isFinite,
            zoom > 0
        else {
            return 1
        }
        let fit = min(
            viewport.width / remotePixels.width,
            viewport.height / remotePixels.height
        )
        return fit * zoom
    }

    public static func size(pictureScale: Double) -> RemoteSize {
        size(kind: RemoteCursorKind.arrow.rawValue, pictureScale: pictureScale)
    }

    public static func size(kind: String, pictureScale: Double) -> RemoteSize {
        let scale = pictureScale.isFinite && pictureScale > 0 ? pictureScale : 1
        let canvas = canvasPoints(kind: kind)
        return RemoteSize(
            width: canvas.width * scale,
            height: canvas.height * scale
        )
    }

    public static func canvasPoints(kind: String) -> RemoteSize {
        switch kind {
        case RemoteCursorKind.ibeam.rawValue:
            return .init(width: 8, height: 22)
        case RemoteCursorKind.pointingHand.rawValue,
            RemoteCursorKind.openHand.rawValue,
            RemoteCursorKind.closedHand.rawValue:
            return .init(width: 18, height: 18)
        case RemoteCursorKind.resizeHorizontal.rawValue,
            RemoteCursorKind.resizeVertical.rawValue,
            RemoteCursorKind.resizeDiagonal.rawValue,
            RemoteCursorKind.crosshair.rawValue,
            RemoteCursorKind.notAllowed.rawValue:
            return .init(width: 16, height: 16)
        default:
            return .init(width: macArrowWidth, height: macArrowHeight)
        }
    }

    public static func hotspotFraction(kind: String) -> RemotePoint {
        switch kind {
        case RemoteCursorKind.ibeam.rawValue,
            RemoteCursorKind.resizeHorizontal.rawValue,
            RemoteCursorKind.resizeVertical.rawValue,
            RemoteCursorKind.resizeDiagonal.rawValue,
            RemoteCursorKind.crosshair.rawValue,
            RemoteCursorKind.notAllowed.rawValue:
            return .init(x: 0.5, y: 0.5)
        case RemoteCursorKind.pointingHand.rawValue:
            return .init(x: 0.32, y: 0.08)
        case RemoteCursorKind.openHand.rawValue,
            RemoteCursorKind.closedHand.rawValue:
            return .init(x: 0.5, y: 0.42)
        default:
            return .init(x: 0, y: 0)
        }
    }

    public static func viewHotspot(size: RemoteSize) -> RemotePoint {
        viewHotspot(size: size, kind: RemoteCursorKind.arrow.rawValue)
    }

    public static func viewHotspot(size: RemoteSize, kind: String) -> RemotePoint {
        let fraction = hotspotFraction(kind: kind)
        return RemotePoint(
            x: fraction.x * size.width,
            y: fraction.y * size.height
        )
    }

    /// SwiftUI `.position` is the frame center. Put the click hotspot on `tip`.
    public static func swiftUICenter(
        tip: RemotePoint,
        size: RemoteSize
    ) -> RemotePoint {
        swiftUICenter(
            tip: tip,
            size: size,
            kind: RemoteCursorKind.arrow.rawValue
        )
    }

    public static func swiftUICenter(
        tip: RemotePoint,
        size: RemoteSize,
        kind: String
    ) -> RemotePoint {
        let hotspot = viewHotspot(size: size, kind: kind)
        return RemotePoint(
            x: tip.x - hotspot.x + size.width / 2,
            y: tip.y - hotspot.y + size.height / 2
        )
    }
}
