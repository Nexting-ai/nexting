import Foundation

/// Shared session-switcher title-row metrics for Claude Code, Codex, Grok,
/// and Cursor. Protocol-neutral chrome only.
enum AgentSessionSwitcherChrome {
    static let headerHeight: CGFloat = 64
    static let controlSize: CGFloat = 44
    static let iconSize: CGFloat = 18
    static let titleSize: CGFloat = 20

    /// Session selector above every agent composer. Codex is the visual
    /// source; CC / Grok / Cursor must not fork these. Empty and populated
    /// sessions use the same full card. The full surface opens the picker.
    static let composerCardHeight: CGFloat = 36
    static let composerNewSessionWidth: CGFloat = 50
    static let composerShortcutHeight: CGFloat = 44
    static let composerCardBottomPadding: CGFloat = 8
    static let composerShortcutTopPadding: CGFloat = 8
    static let composerStackSpacing: CGFloat = 8
    static let composerCardCornerRadius: CGFloat = 9
    static let composerFolderGlyphSize: CGFloat = 20
    static let composerNewSessionSymbol = "square.and.pencil"
    static let switcherNewSessionHeight: CGFloat = 56
    static let composerCardBackground = (
        red: CGFloat(39) / 255,
        green: CGFloat(41) / 255,
        blue: CGFloat(45) / 255
    )

    /// Resume-command row under the shared header. Codex is the visual source.
    static let resumeIconSize: CGFloat = 10
    static let resumeFontSize: CGFloat = 11
    static let resumeVerticalPadding: CGFloat = 6
    static let resumeHorizontalPadding: CGFloat = 10

    /// Sticky locate bar under the resume row.
    static let locateFontSize: CGFloat = 12.5
    static let locateIconSize: CGFloat = 11
    static let locateVerticalPadding: CGFloat = 8

    /// UIKit floor for the hosted above-compose SwiftUI. Intrinsic size of a
    /// Button+shadow card can report 0 after a rootView refresh, which collapses
    /// the stack and paints the session card on the last transcript line.
    static func reservedAboveComposeHeight(
        keyboardVisible: Bool,
        extraHeight: CGFloat = 0
    ) -> CGFloat {
        var height = composerCardHeight + composerCardBottomPadding + extraHeight
        if keyboardVisible {
            height += composerShortcutTopPadding
                + composerShortcutHeight
                + composerStackSpacing
        }
        return height
    }
}

/// WeChat-style composer growth shared by Claude Code, Codex, Grok, and Cursor.
/// The inline well grows with the draft, then scrolls inside the capsule.
enum AgentComposerGrowthPolicy {
    /// Editing geometry stays standard, independently of conversation paper size.
    static let minTextHeight: CGFloat = 44
    static let maxVisibleLines: CGFloat = 10
    static let verticalTextInset: CGFloat = 18
    static let barVerticalPadding: CGFloat = 16
    static var minBarHeight: CGFloat { minTextHeight + barVerticalPadding }

    static func maxTextHeight(
        lineHeight: CGFloat,
        verticalInset: CGFloat = verticalTextInset
    ) -> CGFloat {
        ceil(max(lineHeight, 0) * maxVisibleLines) + max(0, verticalInset)
    }

    static func barHeight(textHeight: CGFloat) -> CGFloat {
        max(0, textHeight) + barVerticalPadding
    }

    static func clamp(
        fittingHeight: CGFloat,
        minHeight: CGFloat,
        maxHeight: CGFloat
    ) -> (height: CGFloat, shouldScroll: Bool) {
        let safeFitting = max(fittingHeight, 0)
        let clamped = min(max(safeFitting, minHeight), maxHeight)
        return (clamped, safeFitting > maxHeight)
    }

    static func representableHeight(
        fittingHeight: CGFloat,
        lineHeight: CGFloat
    ) -> (height: CGFloat, shouldScroll: Bool) {
        let metrics = clamp(
            fittingHeight: fittingHeight,
            minHeight: minTextHeight,
            maxHeight: maxTextHeight(lineHeight: lineHeight))
        return (barHeight(textHeight: metrics.height), metrics.shouldScroll)
    }
}

/// Shared last-line clearance for every conversation page. The transcript
/// paints under the floating composer; this is the only height that may
/// push the newest ink above the session card + capsule.
enum AgentComposerCoverPolicy {
    /// Unflipped lists use this as `contentInset.bottom`. Flipped lists use
    /// it as `contentInset.top`. `composeMinY` is the overlay's top edge in
    /// the page's coordinate space.
    static func overlayHeight(pageHeight: CGFloat, composeMinY: CGFloat) -> CGFloat {
        max(0, pageHeight - max(0, composeMinY))
    }

    /// The paper fills the screen, including the home-indicator region.
    /// Only the floating composer respects the bottom safe area, preserving
    /// its position while the transcript continues underneath it.
    static let keyboardGuideUsesBottomSafeArea = true

    /// Manual cover inset owns last-line clearance. Automatic safe-area
    /// adjustment only adds the home indicator and still misses the card.
    static let transcriptIgnoresSafeAreaAdjustment = true
}

/// Exact column geometry, independent of SwiftUI measurement and engine state.
struct NativeConversationHeaderRows {
    static let resumeHeight: CGFloat = 30
    static let locateHeight: CGFloat = 34
    let resumeY: CGFloat
    let noticeY: CGFloat
    let locateY: CGFloat
    let totalHeight: CGFloat

    init(topHeight: CGFloat, resumeVisible: Bool, noticeHeight: CGFloat, locateVisible: Bool) {
        resumeY = topHeight
        noticeY = resumeY + (resumeVisible ? Self.resumeHeight : 0)
        locateY = noticeY + max(0, noticeHeight)
        totalHeight = locateY + (locateVisible ? Self.locateHeight : 0)
    }
}
