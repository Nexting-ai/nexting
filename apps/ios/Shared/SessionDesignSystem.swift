import SwiftUI
import UIKit

extension NextingTheme {
    static let uiBackground    = adaptiveUIColor(0xF5F5F5, 0x1B1D21)
    static let uiPaper         = adaptiveUIColor(0xFFFFFF, 0x1B1D21)
    static let uiCard          = adaptiveUIColor(0xFAFAFA, 0x212328)
    static let uiSurface       = adaptiveUIColor(0xFFFFFF, 0x26292E)
    static let uiSurfaceHover  = adaptiveUIColor(0xEFEFEF, 0x30343B)
    static let uiRaisedControl = adaptiveUIColor(0xFFFFFF, 0x30343B)
    static let uiDivider       = adaptiveUIColor(0x000000, 0x393D45, lightAlpha: 0.06)
    static let uiTextPrimary   = adaptiveUIColor(0x1A1A1A, 0xE8E9EC)
    static let uiTextSecondary = adaptiveUIColor(0x6B6B6B, 0xA8AEB8)
    static let uiTextTertiary  = adaptiveUIColor(0xA0A0A0, 0x969DA9)
    static let uiAccent        = adaptiveUIColor(0xC94040, 0xFF9B95)
    static let uiAccentFill    = adaptiveUIColor(0xC94040, 0xA44348)
    static let uiConnected     = adaptiveUIColor(0x007AFF, 0x9BBCF4)
    static let uiError         = adaptiveUIColor(0xD70015, 0xFFAAA2)
    static let uiErrorFill     = adaptiveUIColor(0xFF3B30, 0xA53B3A)
    static let uiSuccess       = adaptiveUIColor(0x34C759, 0x99CAAA)
    static let uiWarning       = adaptiveUIColor(0xFFD60A, 0xE2BC75)
    static let uiContrastFill  = adaptiveUIColor(0x000000, 0xE8E9EC)
    static let uiOnContrastFill = adaptiveUIColor(0xFFFFFF, 0x1B1D21)

    static let background     = Color(uiColor: uiBackground)
    static let paper          = Color(uiColor: uiPaper)
    static let surface        = Color(uiColor: uiCard)
    static let surfaceLight   = Color(uiColor: uiSurface)
    static let surfaceHover   = Color(uiColor: uiSurfaceHover)
    static let divider        = Color(uiColor: uiDivider)
    static let textPrimary    = Color(uiColor: uiTextPrimary)
    static let textSecondary  = Color(uiColor: uiTextSecondary)
    static let textTertiary   = Color(uiColor: uiTextTertiary)
    static let accent         = Color(uiColor: uiAccent)
    static let accentSoft     = accent.opacity(0.10)
    static let brand          = accent
    static let accentFill     = Color(uiColor: uiAccentFill)
    static let error          = adaptiveColor(0xFF3B30, 0xFFAAA2)
    static let errorFill      = Color(uiColor: uiErrorFill)
    static let success        = Color(uiColor: uiSuccess)
    static let warning        = Color(uiColor: uiWarning)
    static let contrastFill   = Color(uiColor: uiContrastFill)
    static let onContrastFill = Color(uiColor: uiOnContrastFill)

    static func adaptiveColor(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(uiColor: adaptiveUIColor(light, dark))
    }

    static func adaptiveUIColor(
        _ light: UInt32, _ dark: UInt32, lightAlpha: CGFloat = 1, darkAlpha: CGFloat = 1
    ) -> UIColor {
        let lightColor = rgb(light, alpha: lightAlpha)
        let darkColor = rgb(dark, alpha: darkAlpha)
        return UIColor { traits in
            traits.userInterfaceStyle == .dark ? darkColor : lightColor
        }
    }

    private static func rgb(_ value: UInt32, alpha: CGFloat) -> UIColor {
        UIColor(
            red: CGFloat((value >> 16) & 0xFF) / 255,
            green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255,
            alpha: alpha
        )
    }
}

struct NextingCard<Content: View>: View {
    var padding: CGFloat = NextingTheme.spacingLG
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: NextingTheme.spacingSM) {
            content()
        }
        .padding(padding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NextingTheme.surface)
        .cornerRadius(NextingTheme.radiusMD)
    }
}

struct SectionHeader: View {
    let title: String

    var body: some View {
        Text(title.uppercased())
            .font(NextingTheme.labelFont)
            .foregroundColor(NextingTheme.textTertiary)
            .tracking(1.2)
            .padding(.horizontal, NextingTheme.spacingLG)
            .padding(.top, NextingTheme.spacingXL)
            .padding(.bottom, NextingTheme.spacingSM)
    }
}
