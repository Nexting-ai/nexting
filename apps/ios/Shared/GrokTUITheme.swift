import SwiftUI
import UIKit

enum GrokTUITheme {
    static let uiBgBase = NextingTheme.adaptiveUIColor(0xF6F6F3, 0x1E1E20)
    static let uiHighlight = NextingTheme.adaptiveUIColor(0xE4E4DE, 0x333338)
    static let uiText = NextingTheme.adaptiveUIColor(0x1C1C1A, 0xE9E8E5)
    static let uiMuted = NextingTheme.adaptiveUIColor(0x6A6A64, 0xB0AFAA)
    static let uiGrayDim = NextingTheme.adaptiveUIColor(0x9A9A94, 0x9E9D98)
    static let uiCode = NextingTheme.adaptiveUIColor(0x3D3D38, 0xE2DFDA)
    static let uiCodeBg = NextingTheme.adaptiveUIColor(0xE8E8E2, 0x2D2D31)
    static let uiHeading = NextingTheme.adaptiveUIColor(0x111110, 0xF2F1EE)
    static let uiLink = NextingTheme.adaptiveUIColor(0x7C3AED, 0xBEA6FF)
    static let uiAccentUser = NextingTheme.adaptiveUIColor(0xB5179E, 0xEFA1E1)
    static let uiAccentAssistant = NextingTheme.adaptiveUIColor(0x4A4A46, 0xCECBC6)
    static let uiAccentThinking = NextingTheme.adaptiveUIColor(0x7C6FBF, 0xC7B4FD)
    static let uiAccentTool = NextingTheme.adaptiveUIColor(0x0F766E, 0x85CEC2)
    static let uiDiffDeleteBg = NextingTheme.adaptiveUIColor(0xF4D6D3, 0x492B2B)
    static let uiDiffDeleteFg = NextingTheme.adaptiveUIColor(0x9B2C2C, 0xFFAAA2)
    static let uiDiffInsertBg = NextingTheme.adaptiveUIColor(0xD7ECD9, 0x263B2D)
    static let uiDiffInsertFg = NextingTheme.adaptiveUIColor(0x1B6B3A, 0xA3D7AE)

    static let bgBase = Color(uiColor: uiBgBase)
    static let bgLight = NextingTheme.adaptiveColor(0xECECE7, 0x29292D)
    static let bgHighlight = Color(uiColor: uiHighlight)
    static let textPrimary = Color(uiColor: uiText)
    static let textSecondary = Color(uiColor: uiMuted)
    static let grayDim = Color(uiColor: uiGrayDim)
    static let accentUser = Color(uiColor: uiAccentUser)
    static let accentAssistant = Color(uiColor: uiAccentAssistant)
    static let accentThinking = Color(uiColor: uiAccentThinking)
    static let accentTool = Color(uiColor: uiAccentTool)
    static let mdText = textPrimary
    static let mdMuted = textSecondary
    static let mdCode = Color(uiColor: uiCode)
    static let mdCodeBg = Color(uiColor: uiCodeBg)
    static let mdHeading = Color(uiColor: uiHeading)
    static let link = Color(uiColor: uiLink)
    static let promptBorder = NextingTheme.adaptiveColor(0xD0D0C8, 0x43434A)
    static let promptBorderActive = accentUser
    static let promptPrefix = GrokTUIChrome.promptPrefix
    static let thinkingTruncatedLines = GrokTUIChrome.thinkingTruncatedLines
    static let expandableIndicator = GrokTUIChrome.expandableIndicator
    static let toolBullet = GrokTUIChrome.toolBullet
    static let diffDeleteBg = Color(uiColor: uiDiffDeleteBg)
    static let diffDeleteFg = Color(uiColor: uiDiffDeleteFg)
    static let diffInsertBg = Color(uiColor: uiDiffInsertBg)
    static let diffInsertFg = Color(uiColor: uiDiffInsertFg)
    static let diffEqualFg = textSecondary
    static let diffGutterFg = grayDim
}
