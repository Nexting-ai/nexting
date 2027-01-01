import Foundation

public struct RemoteControlChromeMetrics: Equatable, Sendable {
    public var buttonSide: Double
    public var spacing: Double
    public var padding: Double
    public var dividerExtent: Double
    public var tracks: Int

    public init(
        buttonSide: Double,
        spacing: Double,
        padding: Double,
        dividerExtent: Double,
        tracks: Int
    ) {
        self.buttonSide = buttonSide
        self.spacing = spacing
        self.padding = padding
        self.dividerExtent = dividerExtent
        self.tracks = tracks
    }

    public func occupiedLength(
        buttonCount: Int,
        includesDivider: Bool
    ) -> Double {
        RemoteControlChromeLayout.occupiedLength(
            metrics: self,
            buttonCount: buttonCount,
            includesDivider: includesDivider
        )
    }
}

public enum RemoteControlChromeLayout {
    public static let comfortableButton: Double = 42
    public static let compactButton: Double = 36
    public static let minimumButton: Double = 34
    public static let comfortableSpacing: Double = 10
    public static let compactSpacing: Double = 6
    public static let tightSpacing: Double = 4
    public static let padding: Double = 8
    public static let dividerExtent: Double = 12

    public static func metrics(
        availableLength: Double,
        buttonCount: Int,
        includesDivider: Bool
    ) -> RemoteControlChromeMetrics {
        let candidates: [(Double, Double, Int)] = [
            (comfortableButton, comfortableSpacing, 1),
            (compactButton, compactSpacing, 1),
            (comfortableButton, comfortableSpacing, 2),
            (compactButton, compactSpacing, 2),
            (minimumButton, tightSpacing, 2),
        ]
        for (side, spacing, tracks) in candidates {
            let candidate = RemoteControlChromeMetrics(
                buttonSide: side,
                spacing: spacing,
                padding: padding,
                dividerExtent: dividerExtent,
                tracks: tracks
            )
            if candidate.occupiedLength(
                buttonCount: buttonCount,
                includesDivider: includesDivider
            ) <= availableLength {
                return candidate
            }
        }
        return RemoteControlChromeMetrics(
            buttonSide: minimumButton,
            spacing: tightSpacing,
            padding: padding,
            dividerExtent: dividerExtent,
            tracks: 2
        )
    }

    public static func occupiedLength(
        metrics: RemoteControlChromeMetrics,
        buttonCount: Int,
        includesDivider: Bool
    ) -> Double {
        let tracks = max(1, metrics.tracks)
        if tracks == 1 {
            return rowLength(
                metrics: metrics,
                buttonCount: buttonCount,
                includesDivider: includesDivider
            ) + metrics.padding * 2
        }
        let firstCount = (buttonCount + 1) / 2
        let secondCount = buttonCount - firstCount
        let longest = max(
            rowLength(
                metrics: metrics,
                buttonCount: firstCount,
                includesDivider: false
            ),
            rowLength(
                metrics: metrics,
                buttonCount: secondCount,
                includesDivider: includesDivider
            )
        )
        return longest + metrics.padding * 2
    }

    private static func rowLength(
        metrics: RemoteControlChromeMetrics,
        buttonCount: Int,
        includesDivider: Bool
    ) -> Double {
        let items = buttonCount + (includesDivider ? 1 : 0)
        guard items > 0 else { return 0 }
        return Double(buttonCount) * metrics.buttonSide
            + (includesDivider ? metrics.dividerExtent : 0)
            + Double(items - 1) * metrics.spacing
    }
}
