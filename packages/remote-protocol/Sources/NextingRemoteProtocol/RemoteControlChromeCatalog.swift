import Foundation

public enum RemoteControlChromeItem: String, Equatable, Sendable {
    case mode
    case keyboard
    case voice
    case missionControl
    case showDesktop
    case display
}

public enum RemoteDisplayPickerStyle: Equatable, Sendable {
    case inlineChrome
}

public enum RemoteDisplayBadgeAnchor: Equatable, Sendable {
    case center
    case bottomTrailing
}

public struct RemoteDisplayChromeIndicator: Equatable, Sendable {
    public let ordinal: Int
    public let label: String

    public init(
        ordinal: Int,
        label: String
    ) {
        self.ordinal = ordinal
        self.label = label
    }
}

public enum RemoteControlPanel: Equatable, Sendable {
    case mode
    case display
}

public struct RemoteControlPanelState: Equatable, Sendable {
    public private(set) var presented: RemoteControlPanel?

    public init(presented: RemoteControlPanel? = nil) {
        self.presented = presented
    }

    public mutating func toggle(_ panel: RemoteControlPanel) {
        presented = presented == panel ? nil : panel
    }

    public mutating func dismiss() {
        presented = nil
    }
}

public enum RemoteControlChromeCatalog {
    public static let includesDisconnect = false
    public static let displayPicker = RemoteDisplayPickerStyle.inlineChrome
    public static let displayBadgeAnchor = RemoteDisplayBadgeAnchor.bottomTrailing

    public static func displayBadgeFontSize(buttonSide: Double) -> Double {
        buttonSide >= 40 ? 12 : 11
    }

    public static let displayMenuActions: [RemoteControlChromeItem] = [
        .showDesktop,
        .missionControl,
    ]

    public static func items(displayCount _: Int) -> [RemoteControlChromeItem] {
        [
            .mode,
            .keyboard,
            .voice,
            .display,
        ]
    }

    /// The fourth control carries exactly one current-display ordinal. Mac
    /// order remains authoritative; missing or stale metadata fails back to 1.
    public static func displayIndicator(
        displays: [RemoteDisplayInfo],
        activeDisplayId: String?
    ) -> RemoteDisplayChromeIndicator {
        let ordinal = displays.firstIndex(where: {
            $0.id == activeDisplayId
        }).map { $0 + 1 } ?? 1
        return .init(ordinal: ordinal, label: String(ordinal))
    }

    public static func occupiedButtonCount(displayCount: Int) -> Int {
        items(displayCount: displayCount).count
    }

    /// Same family as `display`: one outline glyph, not a composite hand.
    public static func modeSymbol(isTrackpad: Bool) -> String {
        isTrackpad ? "computermouse" : "hand.point.up.left"
    }

    public static let displaySymbol = "display"
}
