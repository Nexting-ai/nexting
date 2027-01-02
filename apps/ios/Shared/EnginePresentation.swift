import SwiftUI

/// The picker supplies the status and badge. An unknown or hidden status has no dot.
struct SessionModeRow: View {
    let mode: (id: String, title: String, subtitle: String, icon: String)
    let selected: Bool
    let available: Bool?
    let badge: String?

    var body: some View {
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
                    if let badge {
                        Text(badge)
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
            if let available {
                Circle()
                    .fill(available ? NextingTheme.success : NextingTheme.textTertiary.opacity(0.5))
                    .frame(width: 7, height: 7)
            }
            if selected {
                Image(lucide: "checkmark.circle.fill")
                    .foregroundColor(NextingTheme.accent)
            }
        }
    }
}
