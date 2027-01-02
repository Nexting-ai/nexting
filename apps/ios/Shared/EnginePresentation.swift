// Engine presentation shared with the Nexting iOS app (protocol-neutral declarations only).
import SwiftUI
import UIKit

struct SessionModeRow: View {
    let mode: (id: String, title: String, subtitle: String, icon: String)
    let selected: Bool
    let available: Bool
    var body: some View { modeRowLabel(mode, selected: selected, showAvailabilityDot: selected) }
    private func modeRowLabel(
        _ mode: (id: String, title: String, subtitle: String, icon: String),
        selected: Bool,
        showAvailabilityDot: Bool = true,
        showCheckmark: Bool = true
    ) -> some View {
        HStack(spacing: NextingTheme.spacingMD) {
            Image(mode.icon)
                .renderingMode(.original)
                .resizable()
                .scaledToFit()
                .frame(width: 28, height: 28)
                .clipShape(RoundedRectangle(cornerRadius: 6))
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(mode.title)
                        .font(NextingTheme.bodyFont(14))
                        .foregroundColor(NextingTheme.textPrimary)
                    if mode.id == "cloud" {
                        Text("Pro")
                            .font(NextingTheme.monoFont(10))
                            .foregroundColor(NextingTheme.brand)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(NextingTheme.brand.opacity(0.12))
                            .cornerRadius(4)
                    }
                }
                Text(mode.subtitle)
                    .font(NextingTheme.captionFont(11))
                    .foregroundColor(NextingTheme.textTertiary)
                    .lineLimit(2)
                    .truncationMode(.tail)
            }
            Spacer()
            if showAvailabilityDot {
                Circle()
                    .fill(available ? NextingTheme.success : NextingTheme.textTertiary.opacity(0.5))
                    .frame(width: 7, height: 7)
            }
            if showCheckmark && selected {
                Image(lucide: "checkmark.circle.fill")
                    .foregroundColor(NextingTheme.accent)
            }
        }
    }
}

extension L10n.ConnectionMode {
        struct AgentList {
            static var manage: String { L10n.isZh ? "管理" : "Manage" }
            static var done: String { L10n.isZh ? "完成" : "Done" }
            static var order: String { L10n.isZh ? "Agent 显示顺序" : "Agent display order" }
            static var hidden: String { L10n.isZh ? "已隐藏" : "Hidden" }
            static var active: String { L10n.isZh ? "当前连接模式" : "Current connection mode" }
            static var empty: String { L10n.isZh ? "列表为空，可以从下方添加 Agent。" : "The list is empty. Add an Agent from below." }
            static func visibility(_ name: String, hidden: Bool) -> String {
                if hidden { return L10n.isZh ? "显示 \(name)" : "Show \(name)" }
                return L10n.isZh ? "隐藏 \(name)" : "Hide \(name)"
            }
            static func remove(_ name: String) -> String { L10n.isZh ? "移除 \(name)" : "Remove \(name)" }
            static func add(_ name: String) -> String { L10n.isZh ? "添加 \(name)" : "Add \(name)" }
            static func currentMode(_ name: String, removed: Bool) -> String {
                let detail = removed ? (L10n.isZh ? "已从列表移除" : "Removed from the list") : hidden
                return L10n.isZh ? "当前模式 · \(name)（\(detail)）" : "Current mode · \(name) (\(detail))"
            }
        }
}

enum NextingUserBubbleStyle {
    static let fill = NextingTheme.adaptiveUIColor(0xEDEEF1, 0x343944)
    /// Extra room above a user row, so each question opens a new round.
    static var topGap: CGFloat { ChatPaperTypography.spacing(10) }
    static var font: UIFont { ChatPaperTypography.system(16) }
}

enum NextingChatSessionPolicy {
    static func clipTitle(_ text: String, max: Int = 40) -> String {
        let oneLine = text.split { $0.isNewline || $0.isWhitespace }
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if oneLine.isEmpty { return "" }
        if oneLine.count <= max { return oneLine }
        return String(oneLine.prefix(max)).trimmingCharacters(in: .whitespaces) + "…"
    }
}

enum NextingAppearance: String, CaseIterable {
    case system, light, dark

    static let storageKey = "nexting_appearance"

    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    fileprivate var interfaceStyle: UIUserInterfaceStyle {
        switch self {
        case .system: return .unspecified
        case .light: return .light
        case .dark: return .dark
        }
    }
}

extension View {
    func nextingAppearance() -> some View {
        modifier(NextingAppearanceModifier())
    }
}

private struct NextingAppearanceModifier: ViewModifier {
    @AppStorage(NextingAppearance.storageKey) private var appearance = NextingAppearance.system

    func body(content: Content) -> some View {
        content
            .background {
                NextingWindowAppearance(style: appearance.interfaceStyle)
                    .frame(width: 0, height: 0)
                    .accessibilityHidden(true)
            }
            .preferredColorScheme(appearance.colorScheme)
    }
}

/// Retained UIKit controllers inherit the same override as the SwiftUI scene.
private struct NextingWindowAppearance: UIViewRepresentable {
    let style: UIUserInterfaceStyle

    func makeUIView(context: Context) -> WindowObserver {
        let observer = WindowObserver()
        observer.isUserInteractionEnabled = false
        observer.style = style
        return observer
    }

    func updateUIView(_ observer: WindowObserver, context: Context) {
        observer.style = style
    }

    final class WindowObserver: UIView {
        var style: UIUserInterfaceStyle = .unspecified {
            didSet { applyStyle() }
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            applyStyle()
        }

        private func applyStyle() {
            guard let window, window.overrideUserInterfaceStyle != style else { return }
            window.overrideUserInterfaceStyle = style
        }
    }
}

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

extension SessionSettingsDrawer {
    func settingsCategoryRow(icon: String, title: String, subtitle: String? = nil, action: @escaping () -> Void) -> some View {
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

extension L10n { enum Settings {
        static var textSize: String           { isZh ? "聊天字号" : "Chat Text Size" }
        static var appearance: String         { isZh ? "外观" : "Appearance" }
        static var appearanceSystem: String   { isZh ? "跟随系统" : "Follow System" }
        static var appearanceLight: String    { isZh ? "浅色" : "Light" }
        static var appearanceDark: String     { isZh ? "暗色" : "Dark" }
        static var textSizeSmall: String      { isZh ? "小" : "Small" }
        static var textSizeStandard: String   { isZh ? "标准" : "Standard" }
        static var textSizeLarge: String      { isZh ? "大" : "Large" }
        static var textSizeExtraLarge: String { isZh ? "超大" : "Extra Large" }
        static var textSizePreview: String    { isZh ? "字号预览" : "Preview" }
} }
