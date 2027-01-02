import SwiftUI

private struct DashedRule: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return path
    }
}

extension SessionModePicker {
    var listHeader: some View {
        HStack(spacing: NextingTheme.spacingSM) {
            Text(L10n.ConnectionMode.title)
                .font(NextingTheme.headlineFont(16))
                .foregroundColor(NextingTheme.textPrimary)
                .layoutPriority(1)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            computer
                .font(NextingTheme.captionFont(11))
            let managing = listScreen == .manage
            Button {
                lastRemovedAgent = nil
                listScreen = managing ? .modes : .manage
            } label: {
                Text(managing ? AgentListCopy.done : AgentListCopy.manage)
                    .font(NextingTheme.captionFont(13))
                    .fontWeight(.semibold)
                    .foregroundColor(managing ? NextingTheme.accent : NextingTheme.textPrimary)
                    .fixedSize()
                    .padding(.horizontal, 10)
                    .frame(minWidth: 44, minHeight: 44)
                    .background(managing ? NextingTheme.accentSoft : NextingTheme.surface)
                    .cornerRadius(NextingTheme.radiusSM)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("connection-mode-manage")
        }
        .padding(.top, NextingTheme.spacingLG)
        .padding(.bottom, NextingTheme.spacingMD)
        .padding(.horizontal, NextingTheme.spacingLG)
    }

    var manageAgents: some View {
        let agents = eligibleModes.filter { $0.id != "cloud" }
        let eligibleIDs = agents.map(\.id)
        let managedIDs = listPreferences.managedIDs(among: eligibleIDs)
        let removed = agentRows(listPreferences.removedIDs(among: eligibleIDs), from: agents)
        return VStack(spacing: NextingTheme.spacingSM) {
            VStack(spacing: NextingTheme.spacingSM) {
                HStack {
                    listSectionTitle(AgentListCopy.order)
                    Spacer()
                }
                .frame(minHeight: 44)
                if managedIDs.isEmpty {
                    Text(AgentListCopy.empty)
                        .font(NextingTheme.captionFont(13))
                        .foregroundColor(NextingTheme.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, NextingTheme.spacingLG)

            List {
                ForEach(agentRows(managedIDs, from: agents), id: \.id) { row in
                    manageAgentRow(row)
                        .listRowInsets(agentListRowInsets)
                        .listRowSeparator(.hidden)
                        .listRowBackground(agentListRowBackground)
                }
                .onMove { offsets, destination in
                    guard eligibleModes.filter({ $0.id != "cloud" }).map(\.id) == eligibleIDs else { return }
                    var reordered = managedIDs
                    reordered.move(fromOffsets: offsets, toOffset: destination)
                    updateListPreferences { $0.reorder(reordered, among: eligibleIDs) }
                }
                if !removed.isEmpty {
                    DashedRule()
                        .stroke(NextingTheme.textSecondary.opacity(0.5),
                                style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
                        .frame(height: 1)
                        .listRowInsets(EdgeInsets(
                            top: NextingTheme.spacingMD, leading: NextingTheme.spacingLG,
                            bottom: NextingTheme.spacingMD, trailing: NextingTheme.spacingLG))
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                        .moveDisabled(true)
                        .accessibilityHidden(true)
                        .accessibilityIdentifier("connection-mode-not-added-divider")
                    ForEach(removed, id: \.id) { mode in
                        removedAgentRow(mode)
                            .listRowInsets(agentListRowInsets)
                            .listRowSeparator(.hidden)
                            .listRowBackground(agentListRowBackground)
                            .moveDisabled(true)
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .environment(\.editMode, .constant(.active))
            .accessibilityIdentifier("connection-mode-managed-list")
        }
    }

    private var agentListRowInsets: EdgeInsets {
        EdgeInsets(top: 4, leading: NextingTheme.spacingLG + NextingTheme.spacingMD,
                   bottom: 4, trailing: NextingTheme.spacingLG)
    }

    private var agentListRowBackground: some View {
        RoundedRectangle(cornerRadius: NextingTheme.radiusSM)
            .fill(NextingTheme.surface)
            .padding(.horizontal, NextingTheme.spacingLG)
            .padding(.vertical, 3)
    }

    private func removedAgentRow(_ mode: ModeRow) -> some View {
        HStack(spacing: 0) {
            agentListRowLabel(mode)
                .opacity(0.6)
            Spacer(minLength: 4)
            listIconButton(
                "plus.circle",
                label: AgentListCopy.add(mode.title),
                color: NextingTheme.accent
            ) {
                // Re-adding the row just removed restores it exactly (keeps its hidden state).
                let undo = lastRemovedAgent == mode.id
                updateListPreferences { $0.restore(mode.id, makeVisible: !undo) }
                if undo { lastRemovedAgent = nil }
            }
            .accessibilityIdentifier("connection-mode-add-\(mode.id)")
        }
    }

    private func manageAgentRow(_ mode: ModeRow) -> some View {
        let hidden = listPreferences.isHidden(mode.id)
        return HStack(spacing: 0) {
            agentListRowLabel(mode, subtitle: hidden ? AgentListCopy.hidden : (isSelected(mode.id) ? AgentListCopy.active : nil))
            Spacer(minLength: 4)
            listIconButton(
                hidden ? "eye.slash" : "eye",
                label: AgentListCopy.visibility(mode.title, hidden: hidden),
                color: NextingTheme.textSecondary
            ) {
                updateListPreferences { $0.toggleVisibility(mode.id) }
            }
            .accessibilityIdentifier("connection-mode-visibility-\(mode.id)")
            listIconButton(
                "minus.circle",
                label: AgentListCopy.remove(mode.title),
                color: NextingTheme.accent
            ) {
                updateListPreferences { $0.remove(mode.id) }
                lastRemovedAgent = mode.id
            }
            .accessibilityIdentifier("connection-mode-remove-\(mode.id)")
        }
    }

    private func listSectionTitle(_ title: String) -> some View {
        Text(title)
            .font(NextingTheme.captionFont(12))
            .foregroundColor(NextingTheme.textSecondary)
            .accessibilityAddTraits(.isHeader)
    }

    private func agentListRowLabel(_ mode: ModeRow, subtitle: String? = nil) -> some View {
        HStack(spacing: NextingTheme.spacingSM) {
            Image(mode.icon)
                .renderingMode(.original)
                .resizable()
                .scaledToFit()
                .frame(width: 28, height: 28)
                .clipShape(RoundedRectangle(cornerRadius: 6))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(mode.title)
                    .font(NextingTheme.bodyFont(14))
                    .foregroundColor(NextingTheme.textPrimary)
                if let subtitle {
                    Text(subtitle)
                        .font(NextingTheme.captionFont(11))
                        .foregroundColor(NextingTheme.textSecondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private func listIconButton(_ icon: String, label: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(lucide: icon)
                .font(.system(size: 16))
                .foregroundColor(color)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(label)
    }
}
