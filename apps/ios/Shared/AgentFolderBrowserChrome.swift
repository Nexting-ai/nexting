import SwiftUI
import UIKit

enum AgentFolderBrowserChrome {
    static let inset: CGFloat = NextingTheme.spacingXL

    struct Header: View {
        let crumbs: [AgentFolderBrowserPolicy.Crumb]
        let title: String?
        let homeLabel: String
        let onCrumb: (String) -> Void

        var body: some View {
            VStack(alignment: .leading, spacing: 4) {
                if !crumbs.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(Array(crumbs.enumerated()), id: \.element.path) { index, crumb in
                                if index > 0 {
                                    Text("/").foregroundColor(NextingTheme.textTertiary.opacity(0.6))
                                }
                                Button(crumb.label ?? homeLabel) { onCrumb(crumb.path) }
                                    .buttonStyle(.plain)
                                    .foregroundColor(NextingTheme.textTertiary)
                            }
                        }
                        .font(NextingTheme.bodyFont(13))
                    }
                }
                Text(title ?? homeLabel)
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundColor(NextingTheme.textPrimary)
                    .lineLimit(1).truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.top, NextingTheme.spacingSM)
        }
    }

    struct SectionLabel: View {
        let text: String
        var body: some View {
            Text(text)
                .font(.system(size: 11, weight: .medium)).tracking(0.8)
                .foregroundColor(NextingTheme.textTertiary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 26).padding(.bottom, 6)
        }
    }

    struct Row: View {
        let icon: String
        let title: String
        var subtitle: String? = nil
        var chevron = true
        let action: () -> Void

        var body: some View {
            Button(action: action) {
                HStack(spacing: 14) {
                    Image(lucide: icon)
                        .font(.system(size: 16, weight: .light))
                        .foregroundColor(NextingTheme.textTertiary)
                        .frame(width: 18)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title)
                            .font(NextingTheme.bodyFont(16))
                            .foregroundColor(NextingTheme.textPrimary)
                            .lineLimit(1).truncationMode(.middle)
                        if let subtitle, !subtitle.isEmpty {
                            Text(subtitle)
                                .font(NextingTheme.bodyFont(12))
                                .foregroundColor(NextingTheme.textTertiary)
                                .lineLimit(1).truncationMode(.head)
                        }
                    }
                    Spacer(minLength: 0)
                    if chevron {
                        Image(lucide: "chevron.right").font(.system(size: 11, weight: .medium))
                            .foregroundColor(NextingTheme.textTertiary.opacity(0.7))
                    }
                }
                .padding(.vertical, subtitle == nil ? 13 : 10)
                .frame(minHeight: 48)
                .overlay(alignment: .bottom) {
                    NextingTheme.divider.frame(height: 0.5).padding(.leading, 32)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    struct StartBar: View {
        let path: String
        let displayPath: String
        let title: String
        let action: () -> Void

        var body: some View {
            VStack(spacing: 10) {
                if !displayPath.isEmpty {
                    Text(displayPath)
                        .font(NextingTheme.monoFont(11))
                        .foregroundColor(NextingTheme.textTertiary)
                        .lineLimit(1).truncationMode(.head)
                }
                Button(action: action) {
                    Text(title)
                        .font(NextingTheme.bodyFont(16)).fontWeight(.semibold)
                        .foregroundColor(.white)
                        .frame(maxWidth: .infinity).frame(height: 50)
                        .background(path.isEmpty ? NextingTheme.textTertiary : NextingTheme.accent)
                        .clipShape(Capsule())
                }
                .disabled(path.isEmpty)
            }
            .padding(.horizontal, inset).padding(.top, 12).padding(.bottom, NextingTheme.spacingLG)
            .overlay(alignment: .top) { NextingTheme.divider.frame(height: 0.5) }
        }
    }
}
