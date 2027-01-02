import SwiftUI

struct WorkspaceSessionRow: View {
    let title: String
    var selected = false
    let onSelect: () -> Void

    var body: some View {
        Button(action: onSelect) {
            Text(compactTitle)
                .font(.system(size: 15, weight: selected ? .medium : .regular))
                .foregroundColor(NextingTheme.textPrimary)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.horizontal, 12)
                .background(selected ? NextingTheme.textPrimary.opacity(0.07) : Color.clear)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }

    private var compactTitle: String {
        let compact = NextingChatSessionPolicy.clipTitle(title, max: 160)
        return compact.isEmpty ? L10n.Codex.newSession : compact
    }
}
