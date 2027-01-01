import Foundation

/// Maps a computer-controller click in the aspect-fit video view to remote
/// pixels. Letterbox / pillarbox clicks are not remote input.
public enum RemoteComputerAbsolutePointerPolicy {
    public static func remotePoint(
        viewPoint: RemotePoint,
        viewport: RemoteSize,
        remotePixels: RemoteSize
    ) -> RemotePoint? {
        guard viewport.width > 0,
            viewport.height > 0,
            remotePixels.width > 0,
            remotePixels.height > 0,
            viewPoint.x.isFinite,
            viewPoint.y.isFinite
        else {
            return nil
        }
        let fitScale = min(
            viewport.width / remotePixels.width,
            viewport.height / remotePixels.height
        )
        let fitted = RemoteSize(
            width: remotePixels.width * fitScale,
            height: remotePixels.height * fitScale
        )
        let origin = RemotePoint(
            x: (viewport.width - fitted.width) / 2,
            y: (viewport.height - fitted.height) / 2
        )
        let inset: Double = 0.5
        guard viewPoint.x >= origin.x - inset,
            viewPoint.y >= origin.y - inset,
            viewPoint.x <= origin.x + fitted.width + inset,
            viewPoint.y <= origin.y + fitted.height + inset
        else {
            return nil
        }
        return RemoteViewportState().remotePoint(
            for: viewPoint,
            viewport: viewport,
            remotePixels: remotePixels
        )
    }
}

/// Cmd-Q / Cmd-W stay on this Mac: quit or close the canvas, never inject.
public enum RemoteComputerLocalShortcutPolicy {
    public static let commandQ: UInt16 = 12
    public static let commandW: UInt16 = 13

    public static func shouldKeepLocal(
        keyCode: UInt16,
        modifiers: RemoteKeyModifiers
    ) -> Bool {
        guard modifiers.contains(.command),
            !modifiers.contains(.option),
            !modifiers.contains(.control)
        else {
            return false
        }
        return keyCode == commandQ || keyCode == commandW
    }
}
