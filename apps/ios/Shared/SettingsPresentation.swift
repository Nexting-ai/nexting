import SwiftUI

struct AppearanceSection: View {
    @AppStorage(NextingAppearance.storageKey) private var appearance = NextingAppearance.system

    var body: some View {
        VStack(spacing: 0) {
            SectionHeader(title: L10n.Settings.appearance)
            NextingCard {
                Picker(L10n.Settings.appearance, selection: $appearance) {
                    ForEach(NextingAppearance.allCases, id: \.self) { option in
                        Text(label(option)).tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("settings.appearance")
            }
            .padding(.horizontal, NextingTheme.spacingLG)
        }
    }

    private func label(_ option: NextingAppearance) -> String {
        switch option {
        case .system: return L10n.Settings.appearanceSystem
        case .light: return L10n.Settings.appearanceLight
        case .dark: return L10n.Settings.appearanceDark
        }
    }
}

/// Navigation and destination ownership stay with the enclosing settings screen.
struct NextingSettingsCategoryRow: View {
    let icon: String
    let title: String
    var subtitle: String? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            NextingCard(padding: NextingTheme.spacingMD) {
                HStack(spacing: NextingTheme.spacingMD) {
                    Image(lucide: icon)
                        .font(.system(size: 16))
                        .foregroundColor(NextingTheme.textSecondary)
                        .frame(width: 24)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title)
                            .font(NextingTheme.bodyFont(15))
                            .foregroundColor(NextingTheme.textPrimary)
                        if let subtitle {
                            Text(subtitle)
                                .font(NextingTheme.captionFont(14))
                                .foregroundColor(NextingTheme.textSecondary)
                        }
                    }
                    Spacer()
                    Image(lucide: "chevron.right")
                        .font(.system(size: 12))
                        .foregroundColor(NextingTheme.textTertiary)
                }
            }
        }
        .buttonStyle(.plain)
    }
}
