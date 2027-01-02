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
