import Foundation

/// Keyboard chrome must not resize the Metal drawable. Shift the already
/// fitted picture up so it sits in the hole above the IME / computer keyboard.
public enum RemoteKeyboardPictureLift {
    public static func coveredFromBottom(
        keyboardLift: Double,
        chromeHeight: Double
    ) -> Double {
        guard keyboardLift > 0 else { return 0 }
        return max(0, keyboardLift) + max(0, chromeHeight)
    }

    public static func reveal(
        viewport state: RemoteViewportState,
        canvas: RemoteSize,
        remotePixels: RemoteSize,
        cursorY: Double?,
        safeInsets: RemoteViewportSafeInsets,
        contextMargin: Double = 56
    ) -> RemoteViewportState {
        guard canvas.width > 0, canvas.height > 0, remotePixels.width > 0, remotePixels.height > 0 else {
            return state
        }
        let visible = safeInsets.vertical(in: canvas)
        let middle = (visible.lowerBound + visible.upperBound) / 2
        let topTarget = min(middle, visible.lowerBound + 20)
        let bottomTarget = max(topTarget, visible.upperBound - contextMargin)
        let height = state.drawnSize(viewport: canvas, remotePixels: remotePixels).height
        let top = visible.lowerBound + height / 2 - canvas.height / 2
        let bottom = visible.upperBound - height / 2 - canvas.height / 2
        let offsetY: Double
        if let cursorY, cursorY.isFinite {
            guard !(topTarget...bottomTarget).contains(cursorY) else { return state }
            let target = min(max(cursorY, topTarget), bottomTarget)
            let desired = state.offset.y + target - cursorY
            let bounded = min(max(desired, min(top, bottom)), max(top, bottom))
            // If the fitting image is already as far as it can travel in
            // the requested direction, leave the visible cursor where it is.
            offsetY = cursorY > bottomTarget ? min(state.offset.y, bounded) : max(state.offset.y, bounded)
        } else {
            guard state.offset.y > bottom else { return state }
            // A fitting desktop should never be moved above the canvas.
            offsetY = height <= visible.upperBound - visible.lowerBound
                ? max(bottom, height / 2 - canvas.height / 2) : bottom
        }
        return .init(scale: state.scale, offset: .init(x: state.offset.x, y: offsetY))
    }
}

/// Retains the view from before the keyboard covered the canvas. User pans
/// and zooms supersede that snapshot, and keyboard frame changes do not.
public struct RemoteKeyboardViewportRestoration: Equatable, Sendable {
    private var snapshot: RemoteViewportState?
    private var userAdjusted = false

    public init() {}

    public mutating func begin(with viewport: RemoteViewportState) {
        guard snapshot == nil else { return }
        snapshot = viewport
        userAdjusted = false
    }

    public mutating func noteUserAdjustment() {
        if snapshot != nil { userAdjusted = true }
    }

    public mutating func reframe(
        from oldCanvas: RemoteSize, to newCanvas: RemoteSize,
        remotePixels: RemoteSize, restingInsets: RemoteViewportSafeInsets
    ) {
        guard let snapshot, snapshot.scale > 1, oldCanvas.width > 0, oldCanvas.height > 0 else { return }
        let focus = snapshot.remotePoint(for: .init(x: oldCanvas.width / 2, y: oldCanvas.height / 2),
            viewport: oldCanvas, remotePixels: remotePixels)
        self.snapshot = snapshot.centered(on: focus, viewport: newCanvas,
            remotePixels: remotePixels, safeInsets: restingInsets)
    }

    public mutating func end(current: RemoteViewportState) -> RemoteViewportState {
        let restored = userAdjusted ? current : snapshot ?? current
        self = .init()
        return restored
    }
}
