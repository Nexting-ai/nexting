import SwiftUI
import UIKit

struct AgentSessionSwitcherHeader<Trailing: View>: View {
    let title: String
    let subtitle: String?
    let allowsComputerSwitch: Bool
    let closeAccessibilityLabel: String
    let onClose: () -> Void

    @ViewBuilder var trailing: () -> Trailing

    init(
        title: String,
        subtitle: String? = nil,
        allowsComputerSwitch: Bool = false,
        closeAccessibilityLabel: String,
        onClose: @escaping () -> Void,
        @ViewBuilder trailing: @escaping () -> Trailing
    ) {
        self.title = title
        self.subtitle = subtitle
        self.allowsComputerSwitch = allowsComputerSwitch
        self.closeAccessibilityLabel = closeAccessibilityLabel
        self.onClose = onClose
        self.trailing = trailing
    }

    var body: some View {
        centeredHeader
        .frame(height: AgentSessionSwitcherChrome.headerHeight)
        .padding(.horizontal, NextingTheme.spacingLG)
        .background(NextingTheme.background)
    }

    private var closeButton: some View {
        Button(action: onClose) {
            Image(lucide: "xmark")
                .font(.system(size: AgentSessionSwitcherChrome.iconSize, weight: .semibold))
                .foregroundColor(NextingTheme.textSecondary)
                .frame(width: AgentSessionSwitcherChrome.controlSize, height: AgentSessionSwitcherChrome.controlSize)
                .background(NextingTheme.surface)
                .clipShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(closeAccessibilityLabel)
        .accessibilityIdentifier("chat-session-picker-close")
    }

    private var centeredHeader: some View {
        ZStack {
            VStack(spacing: 2) {
                if allowsComputerSwitch {
                    Text(subtitle ?? title).font(NextingTheme.headlineFont(20))
                } else {
                    Text(title)
                        .font(NextingTheme.headlineFont(AgentSessionSwitcherChrome.titleSize))
                        .foregroundColor(NextingTheme.textPrimary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(NextingTheme.captionFont(11))
                            .foregroundColor(NextingTheme.textTertiary)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 52)
            HStack {
                closeButton
                Spacer(minLength: 0)
                HStack(spacing: 8) {
                    trailing()
                }
            }
        }
    }
}

extension AgentSessionSwitcherHeader where Trailing == EmptyView {
    init(
        title: String,
        subtitle: String? = nil,
        allowsComputerSwitch: Bool = false,
        closeAccessibilityLabel: String,
        onClose: @escaping () -> Void
    ) {
        self.init(
            title: title,
            subtitle: subtitle,
            allowsComputerSwitch: allowsComputerSwitch,
            closeAccessibilityLabel: closeAccessibilityLabel,
            onClose: onClose,
            trailing: { EmptyView() })
    }
}


/// Picker-sheet New session row. Same black fill as the composer session card.
struct AgentSwitcherNewSessionRow: View {
    let title: String
    var enabled: Bool = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(lucide: AgentSessionSwitcherChrome.composerNewSessionSymbol)
                    .font(.system(size: 18, weight: .medium))
                    .foregroundColor(.white.opacity(enabled ? 0.9 : 0.35))
                Text(title)
                    .font(NextingTheme.bodyFont(16))
                    .foregroundColor(.white.opacity(enabled ? 1 : 0.45))
                Spacer()
                Image(lucide: "chevron.right")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundColor(.white.opacity(0.45))
            }
            .padding(.horizontal, 14)
            .frame(
                maxWidth: .infinity,
                minHeight: AgentSessionSwitcherChrome.switcherNewSessionHeight,
                maxHeight: AgentSessionSwitcherChrome.switcherNewSessionHeight)
            .background(composerCardFill)
            .clipShape(RoundedRectangle(
                cornerRadius: 14,
                style: .continuous))
            .overlay {
                RoundedRectangle(
                    cornerRadius: 14,
                    style: .continuous)
                    .stroke(Color.white.opacity(0.1), lineWidth: 0.5)
            }
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(title)
    }

    private var composerCardFill: Color {
        Color(red: 10/255, green: 10/255, blue: 11/255)
    }
}

struct AgentComposerSessionCard<Trailing: View>: View {
    let title: String
    let folder: String
    let action: () -> Void
    @ViewBuilder var trailing: () -> Trailing
    var body: some View {
        HStack(spacing: 8) {
            Button(action: action) {
                HStack(spacing: 8) {
                    Image(lucide: "folder")
                        .font(.system(size: 20, weight: .medium))
                        .foregroundColor(Color(red: 196/255, green: 183/255, blue: 167/255))
                        .frame(
                            width: AgentSessionSwitcherChrome.composerFolderGlyphSize,
                            height: AgentSessionSwitcherChrome.composerFolderGlyphSize)
                        .accessibilityHidden(true)

                    VStack(alignment: .leading, spacing: 1) {
                        Text(title)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundColor(Color.white)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        if !folder.isEmpty {
                            Text("/" + folder)
                                .font(NextingTheme.monoFont(11))
                                .foregroundColor(Color.white.opacity(0.58))
                                .lineLimit(1)
                                .truncationMode(.head)
                        }
                    }
                    Spacer(minLength: 0)
                    Image(lucide: "chevron.up.chevron.down")
                        .font(.system(size: 9, weight: .medium))
                        .foregroundColor(.white.opacity(0.55))
                        .frame(width: 32, height: 32)
                        .accessibilityHidden(true)
                }
                .padding(.leading, 10)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            trailing()
        }
        .padding(.trailing, 10)
        .frame(
            maxWidth: .infinity,
            minHeight: AgentSessionSwitcherChrome.composerCardHeight,
            maxHeight: AgentSessionSwitcherChrome.composerCardHeight)
        // The primary button owns the title area and trailing accessories keep
        // their own actions. This background button catches only the remaining
        // black gaps and padding so no visible part of the card is inert.
        .background {
            Button(action: action) {
                Color.clear
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHidden(true)
        }
        .background(composerCardBackground)
        .clipShape(RoundedRectangle(
            cornerRadius: AgentSessionSwitcherChrome.composerCardCornerRadius,
            style: .continuous))
        .frame(height: AgentSessionSwitcherChrome.composerCardHeight)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var composerCardBackground: Color {
        let rgb = AgentSessionSwitcherChrome.composerCardBackground
        return Color(red: rgb.red, green: rgb.green, blue: rgb.blue)
    }
}

extension AgentComposerSessionCard where Trailing == EmptyView {
    init(title: String, folder: String, action: @escaping () -> Void) {
        self.init(title: title, folder: folder, action: action, trailing: { EmptyView() })
    }
}

struct AgentComposerNewSessionButton: View {
    let accessibilityLabel: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(lucide: AgentSessionSwitcherChrome.composerNewSessionSymbol)
                .font(.system(size: 18, weight: .medium))
                .foregroundColor(.white.opacity(0.9))
                .frame(
                    width: AgentSessionSwitcherChrome.composerNewSessionWidth,
                    height: AgentSessionSwitcherChrome.composerCardHeight)
                .background(composerCardBackground)
                .clipShape(RoundedRectangle(
                    cornerRadius: AgentSessionSwitcherChrome.composerCardCornerRadius,
                    style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
    }

    private var composerCardBackground: Color {
        let rgb = AgentSessionSwitcherChrome.composerCardBackground
        return Color(red: rgb.red, green: rgb.green, blue: rgb.blue)
    }
}
