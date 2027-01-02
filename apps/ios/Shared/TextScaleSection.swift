import SwiftUI

struct TextScaleSection: View {
    @AppStorage(ChatTextScalePolicy.storageKey) private var raw = ChatTextScalePolicy.Level.standard.rawValue
    @State private var isAdjusting = false
    @State private var previewLevel: ChatTextScalePolicy.Level?

    private static let levels = ChatTextScalePolicy.Level.allCases
    private static let sliderRange = 0...Double(levels.count - 1)

    private var selectedLevel: ChatTextScalePolicy.Level {
        previewLevel ?? ChatTextScalePolicy.parse(raw)
    }

    private var sliderValue: Binding<Double> {
        Binding(
            get: { Double(Self.levels.firstIndex(of: selectedLevel) ?? 0) },
            set: { value in
                let level = self.level(at: value)
                if isAdjusting {
                    previewLevel = level
                } else {
                    ChatTextScalePolicy.setLevel(level)
                }
            }
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            SectionHeader(title: L10n.Settings.textSize)

            NextingCard {
                previewBubble
                    .padding(.bottom, NextingTheme.spacingSM)
                Divider()
                slider
            }
            .padding(.horizontal, NextingTheme.spacingLG)
        }
    }

    @ViewBuilder
    private var slider: some View {
        if #available(iOS 26.0, macCatalyst 26.0, *) {
            Slider(
                value: sliderValue,
                in: Self.sliderRange,
                step: 1,
                label: { EmptyView() },
                tick: { value in
                    SliderTick(value) { levelLabel(level(at: value)) }
                },
                onEditingChanged: adjustmentChanged
            )
            .tint(NextingTheme.accent)
            .frame(minHeight: 44)
            .accessibilityLabel(L10n.Settings.textSize)
            .accessibilityValue(label(selectedLevel))
        } else {
            VStack(spacing: 0) {
                Slider(value: sliderValue, in: Self.sliderRange, step: 1, onEditingChanged: adjustmentChanged)
                    .tint(NextingTheme.accent)
                    .frame(minHeight: 44)
                    .accessibilityLabel(L10n.Settings.textSize)
                    .accessibilityValue(label(selectedLevel))
                HStack(spacing: 0) {
                    ForEach(Self.levels, id: \.rawValue) { level in
                        Button {
                            ChatTextScalePolicy.setLevel(level)
                        } label: {
                            VStack(spacing: 4) {
                                Circle()
                                    .fill(level == selectedLevel ? NextingTheme.accent : NextingTheme.textTertiary)
                                    .frame(width: 6, height: 6)
                                levelLabel(level)
                            }
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(level == selectedLevel ? .isSelected : [])
                    }
                }
            }
        }
    }

    private func level(at value: Double) -> ChatTextScalePolicy.Level {
        guard value.isFinite else { return .standard }
        let index = min(max(value.rounded(), Self.sliderRange.lowerBound), Self.sliderRange.upperBound)
        return Self.levels[Int(index)]
    }

    private func adjustmentChanged(_ editing: Bool) {
        isAdjusting = editing
        guard !editing, let previewLevel else { return }
        ChatTextScalePolicy.setLevel(previewLevel)
        self.previewLevel = nil
    }

    private func levelLabel(_ level: ChatTextScalePolicy.Level) -> some View {
        Text(label(level))
            .font(NextingTheme.captionFont(13).weight(level == selectedLevel ? .semibold : .regular))
            .foregroundStyle(level == selectedLevel ? NextingTheme.textPrimary : NextingTheme.textSecondary)
            .multilineTextAlignment(.center)
    }

    private var previewBubble: some View {
        Text(L10n.Settings.textSizePreview)
            .font(.system(size: ChatPaperTypography.pointSize(
                15,
                level: selectedLevel
            )))
            .foregroundColor(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(NextingTheme.accentFill)
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.top, 4)
            .allowsHitTesting(false)
    }

    private func label(_ level: ChatTextScalePolicy.Level) -> String {
        switch level {
        case .small: return L10n.Settings.textSizeSmall
        case .standard: return L10n.Settings.textSizeStandard
        case .large: return L10n.Settings.textSizeLarge
        case .extraLarge: return L10n.Settings.textSizeExtraLarge
        }
    }
}
