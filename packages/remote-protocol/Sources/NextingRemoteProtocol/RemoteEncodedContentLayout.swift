import Foundation

/// A smaller display is nested (aspect-fit, centered, black letterbox) inside
/// the session-locked encode. The viewer crops that padding and fits the
/// real desktop edge-to-edge. Host still encodes at the largest display.
public enum RemoteEncodedContentLayout {
    public static func contentRect(
        source: RemoteSize?,
        encoded: RemoteSize
    ) -> RemoteRect {
        guard isValid(encoded) else {
            return RemoteRect(x: 0, y: 0, width: 0, height: 0)
        }
        guard let source, isValid(source) else {
            return RemoteRect(
                origin: .init(x: 0, y: 0),
                size: encoded
            )
        }
        let scale = min(
            encoded.width / source.width,
            encoded.height / source.height
        )
        let width = source.width * scale
        let height = source.height * scale
        return RemoteRect(
            origin: .init(
                x: (encoded.width - width) / 2,
                y: (encoded.height - height) / 2
            ),
            size: .init(width: width, height: height)
        )
    }

    public static func presentedPixels(
        source: RemoteSize?,
        encoded: RemoteSize
    ) -> RemoteSize {
        contentRect(source: source, encoded: encoded).size
    }

    /// Host still maps relative motion through the locked encode.
    /// A full swipe across the cropped desktop must move the full display.
    public static func encodedDelta(
        presentedDx: Double,
        presentedDy: Double,
        presented: RemoteSize,
        encoded: RemoteSize
    ) -> RemotePointerDelta {
        guard isValid(presented), isValid(encoded) else {
            return .init(dx: presentedDx, dy: presentedDy)
        }
        return .init(
            dx: presentedDx * encoded.width / presented.width,
            dy: presentedDy * encoded.height / presented.height
        )
    }

    public static func sourcePixels(
        displays: [RemoteDisplayInfo],
        activeId: String?
    ) -> RemoteSize? {
        guard let activeId,
            let display = displays.first(where: { $0.id == activeId }),
            display.pixelWidth > 0,
            display.pixelHeight > 0
        else {
            return nil
        }
        return RemoteSize(
            width: Double(display.pixelWidth),
            height: Double(display.pixelHeight)
        )
    }

    /// Screen-capture / CVPixelBuffer video is top-left, y-down.
    /// `CIImage(cvPixelBuffer:)` is bottom-left, y-up.
    public static func coreImageCropRect(
        content: RemoteRect,
        imageHeight: Double
    ) -> RemoteRect {
        RemoteRect(
            origin: .init(
                x: content.origin.x,
                y: imageHeight - content.origin.y - content.size.height
            ),
            size: content.size
        )
    }

    private static func isValid(_ size: RemoteSize) -> Bool {
        size.width.isFinite
            && size.height.isFinite
            && size.width > 0
            && size.height > 0
    }
}
