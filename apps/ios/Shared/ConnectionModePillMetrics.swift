import Foundation

enum ConnectionModePillMetrics {
    static let height: CGFloat = 44
    static let verticalInset: CGFloat = 4
    static let leadingInset: CGFloat = 10
    static let iconSide: CGFloat = 24
    static let iconGap: CGFloat = 6
    static let titleFontSize: CGFloat = 13
    static let titleToDot: CGFloat = 8
    static let dotSide: CGFloat = 6
    static let dotToChevron: CGFloat = 5
    static let chevronWidth: CGFloat = 8
    static let chevronHeight: CGFloat = 10
    static let trailingInset: CGFloat = 7
    /// Title end to capsule end (dot + chevron live here in the native header).
    static let trailingAccessoryWidth = titleToDot + dotSide + dotToChevron + chevronWidth + trailingInset
    static let chevronOffsetFromTrailing = chevronWidth + trailingInset
    static let dotOffsetFromTrailing = dotSide + dotToChevron + chevronOffsetFromTrailing

    /// SwiftUI header cap: keeps the capsule centered between equal columns
    /// with room for the leading brand chip (+ privacy entry when shown).
    static func headerMaximumWidth(containerWidth: CGFloat, privacyEntryVisible: Bool) -> CGFloat {
        max(80, containerWidth - (privacyEntryVisible ? 176 : 88))
    }
}
