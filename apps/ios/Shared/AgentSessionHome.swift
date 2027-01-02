import SwiftUI

struct AgentSessionHome<Rows: View>: View {
    @AppStorage("nexting_language") private var language = "en"
    let computer: SessionComputerMenu
    let hasSessions: Bool
    let loading: Bool
    let canCreate: Bool
    let issue: String?
    let onNew: () -> Void
    let onViewAll: () -> Void
    let onRefresh: () async -> Void
    @ViewBuilder var rows: () -> Rows

    var body: some View {
        ScrollView {
            VStack(spacing: NextingTheme.spacingMD) {
                HStack {
                    computer
                    Spacer()
                }
                if let issue {
                    HStack(alignment: .top, spacing: 8) {
                        Text(issue).font(NextingTheme.captionFont(12))
                            .foregroundColor(NextingTheme.textSecondary)
                        Spacer(minLength: 0)
                        Button(L10n.Connection.retry) { Task { await onRefresh() } }
                            .font(NextingTheme.captionFont(12))
                            .foregroundColor(NextingTheme.accent)
                    }
                }
                Button(action: onNew) {
                    HStack(spacing: 10) {
                        Image(lucide: "plus.circle.fill").foregroundColor(NextingTheme.accent)
                        Text(L10n.Codex.newSession).font(NextingTheme.bodyFont(15))
                            .foregroundColor(NextingTheme.textPrimary)
                        Spacer()
                        Image(lucide: "chevron.right").font(.system(size: 11, weight: .medium))
                            .foregroundColor(NextingTheme.textTertiary)
                    }
                    .padding(NextingTheme.spacingMD)
                    .background(NextingTheme.surface)
                    .cornerRadius(NextingTheme.radiusSM)
                }
                .buttonStyle(.plain)
                .disabled(!canCreate)
                HStack {
                    Text(L10n.Codex.recentSessions).font(NextingTheme.monoFont(11))
                        .foregroundColor(NextingTheme.textTertiary)
                    Spacer()
                    Button(L10n.Codex.viewAll, action: onViewAll)
                        .font(NextingTheme.captionFont(12)).foregroundColor(NextingTheme.accent)
                }
                if hasSessions {
                    VStack(spacing: 0) { rows() }
                        .background(NextingTheme.surface)
                        .cornerRadius(NextingTheme.radiusSM)
                } else if loading {
                    ProgressView().padding(.top, 48)
                } else if issue == nil {
                    Text(L10n.isZh ? "这台电脑还没有会话" : "No conversations on this computer yet")
                        .font(NextingTheme.bodyFont(14)).foregroundColor(NextingTheme.textSecondary)
                        .padding(.top, 48)
                }
            }
            .padding(NextingTheme.spacingLG)
        }
        .refreshable { await onRefresh() }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(NextingTheme.surfaceLight)
    }
}
