import Foundation

public enum RemoteKeyboardOverlap {
    /// Keep some desktop visible on short landscape/tabletop canvases, while
    /// leaving room for the switching header and any dictation feedback.
    /// Removing the bottom page-dots bar lets landscape sit at 55% height so
    /// more remote desktop remains visible while keeping all 5 key rows intact.
    public static func computerPanelHeight(
        containerHeight: Double,
        reservedChromeHeight: Double
    ) -> Double {
        guard containerHeight.isFinite, reservedChromeHeight.isFinite else { return 0 }
        return max(0, min(324, min(containerHeight * 0.55,
            containerHeight - max(0, reservedChromeHeight))))
    }

    /// Height the session chrome should rise when the system keyboard docks.
    /// A full-window frame is treated as a bad notification, not a request
    /// to pin the bar under the status clock.
    public static func height(
        keyboardMinY: Double,
        containerHeight: Double
    ) -> Double {
        guard containerHeight > 0 else { return 0 }
        let overlap = containerHeight - keyboardMinY
        guard overlap > 0 else { return 0 }
        let maximum = containerHeight * 0.55
        if keyboardMinY < containerHeight * 0.28 {
            return min(336, maximum)
        }
        return min(overlap, maximum)
    }

    /// SwiftUI lays the remote chrome out above the device's bottom safe area,
    /// while UIKit reports the keyboard overlap in full-screen coordinates.
    /// Subtract the inset already reserved by SwiftUI or the header floats one
    /// home-indicator height above the real keyboard.
    public static func chromeLift(
        keyboardOverlap: Double,
        bottomSafeArea: Double
    ) -> Double {
        max(0, keyboardOverlap - max(0, bottomSafeArea))
    }
}
