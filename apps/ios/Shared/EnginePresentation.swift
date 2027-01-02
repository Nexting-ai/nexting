// Engine presentation shared with the Nexting iOS app (protocol-neutral declarations only).
import SwiftUI
import UIKit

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

enum AgentFolderBrowserPolicy {
    enum Banner: Equatable {
        case none
        case cannotOpenFolder
        case bridgeOffline
    }

    /// First paint (`homePath` still unknown, path still empty) is home so
    /// recent projects stay visible even when `listdir` has not succeeded.
    static func isHome(homePath: String?, currentPath: String) -> Bool {
        if let homePath { return currentPath == homePath }
        return currentPath.isEmpty
    }

    static func showRecentProjects(isHome: Bool, recentCount: Int) -> Bool {
        isHome && recentCount > 0
    }

    static func showEmptyFolder(
        listedSuccessfully: Bool,
        isHome: Bool,
        entriesEmpty: Bool
    ) -> Bool {
        listedSuccessfully && !isHome && entriesEmpty
    }

    static func banner(
        listedSuccessfully: Bool,
        hasCachedListing: Bool,
        hasVisibleTree: Bool,
        recentCount: Int,
        isRefreshingPaintedPath: Bool = false
    ) -> Banner {
        if listedSuccessfully || hasCachedListing || isRefreshingPaintedPath {
            return .none
        }
        if hasVisibleTree || recentCount > 0 { return .cannotOpenFolder }
        return .bridgeOffline
    }

    static let recentLimit = 5

    /// Keep a short list of real project directories. Root, temp, and
    /// Xcode scratch paths must not bury the live folder tree.
    static func visibleRecents(_ cwds: [String], limit: Int = recentLimit) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for raw in cwds {
            let path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !path.isEmpty, isUsableRecent(path), seen.insert(path).inserted else {
                continue
            }
            out.append(path)
            if out.count == limit { break }
        }
        return out
    }

    private static func isUsableRecent(_ path: String) -> Bool {
        if path == "/" { return false }
        let junk = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]
        if junk.contains(path) { return false }
        if path.contains("/var/folders/") { return false }
        return true
    }
    // MARK: Display

    /// One tappable ancestor above the current folder. `label == nil` is the
    /// user's home folder (the view localizes it).
    struct Crumb: Equatable {
        let label: String?
        let path: String
    }

    /// Two lines for a recent project: what tells it apart, and where it lives.
    struct RecentLabel: Equatable {
        let title: String
        let subtitle: String
    }

    /// Ancestors of `currentPath`, outermost first. Inside home the trail
    /// starts at home; at or outside home it is the absolute chain so the
    /// user can still climb above home (the old ".." row).
    static func breadcrumbs(currentPath: String, homePath: String?) -> [Crumb] {
        guard !currentPath.isEmpty else { return [] }
        let chain = ancestors(currentPath)
        if let homePath, homePath != currentPath, let start = chain.firstIndex(of: homePath) {
            return [Crumb(label: nil, path: homePath)]
                + chain[(start + 1)...].map { Crumb(label: lastComponent($0), path: $0) }
        }
        return chain.map { Crumb(label: lastComponent($0), path: $0) }
    }

    /// Large title for the current folder; `nil` means home (localized by the view).
    static func title(currentPath: String, homePath: String?) -> String? {
        if currentPath.isEmpty || currentPath == homePath { return nil }
        return lastComponent(currentPath)
    }

    /// Recents often share a folder name (git worktrees all end in the repo
    /// name). The shortest path keeps its own name; deeper duplicates are
    /// titled by their parent folder, which is what tells them apart.
    static func recentLabels(_ recents: [String], homePath: String?) -> [RecentLabel] {
        var shortest: [String: String] = [:]
        var counts: [String: Int] = [:]
        for path in recents {
            let name = lastComponent(path)
            counts[name, default: 0] += 1
            if let kept = shortest[name], kept.count <= path.count { continue }
            shortest[name] = path
        }
        return recents.map { path in
            let name = lastComponent(path)
            let parent = parentPath(path)
            if (counts[name] ?? 0) > 1, shortest[name] != path, let parent {
                let where_ = parentPath(parent).map { abbreviate($0, homePath: homePath) }
                return RecentLabel(
                    title: lastComponent(parent),
                    subtitle: [name, where_].compactMap { $0 }.joined(separator: " · "))
            }
            return RecentLabel(
                title: name,
                subtitle: parent.map { abbreviate($0, homePath: homePath) } ?? "")
        }
    }

    static func abbreviate(_ path: String, homePath: String?) -> String {
        guard let homePath, !homePath.isEmpty else { return path }
        if path == homePath { return "~" }
        let sep = separator(homePath)
        if path.hasPrefix(homePath + sep) { return "~" + path.dropFirst(homePath.count) }
        return path
    }

    // Bridges list macOS/Linux ("/") and Windows ("C:\") paths.
    private static func separator(_ path: String) -> String {
        !path.hasPrefix("/") && path.contains("\\") ? "\\" : "/"
    }

    private static func lastComponent(_ path: String) -> String {
        let sep = separator(path)
        let parts = path.components(separatedBy: sep).filter { !$0.isEmpty }
        guard let last = parts.last else { return path }
        return parts.count == 1 && sep == "\\" ? last + sep : last
    }

    private static func parentPath(_ path: String) -> String? {
        let chain = ancestors(path)
        return chain.last
    }

    /// Strict ancestors, root first: "/a/b" → ["/", "/a"]; "C:\\a\\b" → ["C:\\", "C:\\a"].
    private static func ancestors(_ path: String) -> [String] {
        let sep = separator(path)
        let parts = path.components(separatedBy: sep).filter { !$0.isEmpty }
        guard parts.count > (sep == "/" ? 0 : 1) else { return [] }
        var out: [String] = []
        if sep == "/" {
            var acc = ""
            out.append("/")
            for part in parts.dropLast() {
                acc += "/" + part
                out.append(acc)
            }
        } else {
            var acc = parts[0] + sep
            out.append(acc)
            for part in parts.dropFirst().dropLast() {
                acc += (acc.hasSuffix(sep) ? "" : sep) + part
                out.append(acc)
            }
        }
        return out
    }
}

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

struct ConnectionModeListPreferences: Codable {
    private var order: [String] = []
    private var hidden: Set<String> = []
    private var removed: Set<String> = []

    func visibleIDs(among eligibleIDs: [String]) -> [String] {
        managedIDs(among: eligibleIDs).filter { !hidden.contains($0) }
    }

    func managedIDs(among eligibleIDs: [String]) -> [String] {
        orderedIDs(among: eligibleIDs).filter { !removed.contains($0) }
    }

    func removedIDs(among eligibleIDs: [String]) -> [String] {
        orderedIDs(among: eligibleIDs).filter { removed.contains($0) }
    }

    func isHidden(_ id: String) -> Bool { hidden.contains(id) }
    func isRemoved(_ id: String) -> Bool { removed.contains(id) }

    mutating func toggleVisibility(_ id: String) {
        if hidden.remove(id) == nil { hidden.insert(id) }
    }

    mutating func remove(_ id: String) {
        removed.insert(id)
    }

    mutating func restore(_ id: String, makeVisible: Bool = true) {
        removed.remove(id)
        if makeVisible { hidden.remove(id) }
    }

    mutating func reorder(_ reorderedIDs: [String], among eligibleIDs: [String]) {
        let movable = Set(managedIDs(among: eligibleIDs))
        guard reorderedIDs.count == movable.count, Set(reorderedIDs) == movable else { return }
        // Leave removed and temporarily unavailable IDs in their old slots.
        var next = reorderedIDs.makeIterator()
        order = mergedOrder(eligibleIDs).map { id in
            movable.contains(id) ? (next.next() ?? id) : id
        }
    }

    private func orderedIDs(among eligibleIDs: [String]) -> [String] {
        let eligible = Set(eligibleIDs)
        return mergedOrder(eligibleIDs).filter { eligible.contains($0) }
    }

    private func mergedOrder(_ eligibleIDs: [String]) -> [String] {
        var seen: Set<String> = []
        return (order + eligibleIDs).filter { seen.insert($0).inserted }
    }

    static func load(accountID: String?, from defaults: UserDefaults = .standard) -> Self {
        guard let data = defaults.data(forKey: key(accountID)),
              let decoded = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
        return decoded
    }

    func save(accountID: String?, to defaults: UserDefaults = .standard) {
        if let data = try? JSONEncoder().encode(self) {
            defaults.set(data, forKey: Self.key(accountID))
        }
    }

    private static func key(_ accountID: String?) -> String {
        let scope = accountID.map { "account.\($0)" } ?? "signed-out"
        return "nexting_connection_mode_list.v1.\(scope)"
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

extension NextingTheme {
    static let uiBackground    = adaptiveUIColor(0xF5F5F5, 0x1B1D21)
    static let uiPaper         = adaptiveUIColor(0xFFFFFF, 0x1B1D21)
    static let uiCard          = adaptiveUIColor(0xFAFAFA, 0x212328)
    static let uiSurface       = adaptiveUIColor(0xFFFFFF, 0x26292E)
    static let uiSurfaceHover  = adaptiveUIColor(0xEFEFEF, 0x30343B)
    static let uiRaisedControl = adaptiveUIColor(0xFFFFFF, 0x30343B)
    static let uiDivider       = adaptiveUIColor(0x000000, 0x393D45, lightAlpha: 0.06)
    static let uiTextPrimary   = adaptiveUIColor(0x1A1A1A, 0xE8E9EC)
    static let uiTextSecondary = adaptiveUIColor(0x6B6B6B, 0xA8AEB8)
    static let uiTextTertiary  = adaptiveUIColor(0xA0A0A0, 0x969DA9)
    static let uiAccent        = adaptiveUIColor(0xC94040, 0xFF9B95)
    static let uiAccentFill    = adaptiveUIColor(0xC94040, 0xA44348)
    static let uiConnected     = adaptiveUIColor(0x007AFF, 0x9BBCF4)
    static let uiError         = adaptiveUIColor(0xD70015, 0xFFAAA2)
    static let uiErrorFill     = adaptiveUIColor(0xFF3B30, 0xA53B3A)
    static let uiSuccess       = adaptiveUIColor(0x34C759, 0x99CAAA)
    static let uiWarning       = adaptiveUIColor(0xFFD60A, 0xE2BC75)
    static let uiContrastFill  = adaptiveUIColor(0x000000, 0xE8E9EC)
    static let uiOnContrastFill = adaptiveUIColor(0xFFFFFF, 0x1B1D21)

    static let background     = Color(uiColor: uiBackground)
    static let paper          = Color(uiColor: uiPaper)
    static let surface        = Color(uiColor: uiCard)
    static let surfaceLight   = Color(uiColor: uiSurface)
    static let surfaceHover   = Color(uiColor: uiSurfaceHover)
    static let divider        = Color(uiColor: uiDivider)
    static let textPrimary    = Color(uiColor: uiTextPrimary)
    static let textSecondary  = Color(uiColor: uiTextSecondary)
    static let textTertiary   = Color(uiColor: uiTextTertiary)
    static let accent         = Color(uiColor: uiAccent)
    static let accentSoft     = accent.opacity(0.10)
    static let brand          = accent
    static let accentFill     = Color(uiColor: uiAccentFill)
    static let error          = adaptiveColor(0xFF3B30, 0xFFAAA2)
    static let errorFill      = Color(uiColor: uiErrorFill)
    static let success        = Color(uiColor: uiSuccess)
    static let warning        = Color(uiColor: uiWarning)
    static let contrastFill   = Color(uiColor: uiContrastFill)
    static let onContrastFill = Color(uiColor: uiOnContrastFill)

    static func adaptiveColor(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(uiColor: adaptiveUIColor(light, dark))
    }

    static func adaptiveUIColor(
        _ light: UInt32, _ dark: UInt32, lightAlpha: CGFloat = 1, darkAlpha: CGFloat = 1
    ) -> UIColor {
        let lightColor = rgb(light, alpha: lightAlpha)
        let darkColor = rgb(dark, alpha: darkAlpha)
        return UIColor { traits in
            traits.userInterfaceStyle == .dark ? darkColor : lightColor
        }
    }

    private static func rgb(_ value: UInt32, alpha: CGFloat) -> UIColor {
        UIColor(
            red: CGFloat((value >> 16) & 0xFF) / 255,
            green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255,
            alpha: alpha
        )
    }
}

enum ComposerCapsuleGlass {
    static let cornerRadius: CGFloat = 14
    static let placeholder = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 212/255, green: 215/255, blue: 220/255, alpha: 1) : .darkGray }
    static let toolInk = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 209/255, green: 214/255, blue: 219/255, alpha: 1) : .label }
    static let microphone = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 184/255, green: 190/255, blue: 198/255, alpha: 1) : .darkGray }
    static let stopInk = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 238/255, green: 170/255, blue: 161/255, alpha: 1)
        : UIColor(red: 0.63, green: 0.23, blue: 0.18, alpha: 1) }

    /// Template ink keeps both the low-opacity plate and the solid stop mark
    /// inside the existing action button's touch target.
    static let stopImage = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 32)).image { _ in
        UIColor.black.withAlphaComponent(0.09).setFill()
        UIBezierPath(roundedRect: CGRect(x: 0, y: 0, width: 32, height: 32), cornerRadius: 9).fill()
        UIColor.black.setFill()
        UIBezierPath(roundedRect: CGRect(x: 9, y: 9, width: 14, height: 14), cornerRadius: 2).fill()
    }.withRenderingMode(.alwaysTemplate)

    static func install(in capsule: UIView) {
        let surface = GraphiteSurface(frame: capsule.bounds)
        surface.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        capsule.insertSubview(surface, at: 0)
    }

    private final class GraphiteSurface: UIView {
        override class var layerClass: AnyClass { CAGradientLayer.self }
        private var editorFocused = false
        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            accessibilityElementsHidden = true
            layer.cornerCurve = .continuous
            layer.cornerRadius = ComposerCapsuleGlass.cornerRadius
            layer.masksToBounds = true
            let gradient = layer as! CAGradientLayer
            gradient.startPoint = .zero
            gradient.endPoint = CGPoint(x: 1, y: 1)
            registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: GraphiteSurface, _) in view.refresh() }
            for name in [UITextView.textDidBeginEditingNotification, UITextView.textDidEndEditingNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(editingChanged(_:)), name: name, object: nil)
            }
            NotificationCenter.default.addObserver(self, selector: #selector(refresh), name: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil)
            refresh()
        }
        required init?(coder: NSCoder) { nil }
        @objc private func editingChanged(_ note: Notification) {
            guard let editor = note.object as? UITextView, let capsule = superview, editor.isDescendant(of: capsule) else { return }
            editorFocused = note.name == UITextView.textDidBeginEditingNotification
            refresh()
        }
        @objc private func refresh() {
            let dark = traitCollection.userInterfaceStyle == .dark
            let stops: [(CGFloat, CGFloat, CGFloat)] = dark
                ? (editorFocused ? [(73,76,82), (55,59,67)] : [(65,68,75), (51,55,62)])
                : (editorFocused ? [(255,255,255), (239,242,245)] : [(249,250,251), (232,235,239)])
            let solid = UIAccessibility.isReduceTransparencyEnabled || editorFocused
            (layer as! CAGradientLayer).colors = stops.enumerated().map { index, rgb in
                UIColor(red: rgb.0/255, green: rgb.1/255, blue: rgb.2/255,
                        alpha: solid ? 1 : (index == 0 ? 0.96 : 0.95)).cgColor
            }
        }
    }
}

enum NextingUserBubbleStyle {
    static let fill = NextingTheme.adaptiveUIColor(0xEDEEF1, 0x343944)
    /// Extra room above a user row, so each question opens a new round.
    static var topGap: CGFloat { ChatPaperTypography.spacing(10) }
    static var font: UIFont { ChatPaperTypography.system(16) }
}

enum CodexSidebarTaskStatus: Equatable {
    case awaitingApproval
    case needsInput
    case working
    case completed

    static func resolve(
        status: String,
        activeFlags: [String]?,
        hasUnreadTurn: Bool
    ) -> Self? {
        let flags = Set(activeFlags ?? [])
        if flags.contains("waitingOnApproval") { return .awaitingApproval }
        if flags.contains("waitingOnUserInput") { return .needsInput }
        if status == "pending" { return .awaitingApproval }
        if status == "running" { return .working }
        if hasUnreadTurn { return .completed }
        return nil
    }
}

protocol CodexSidebarSession {
    var key: String { get }
    var cwd: String { get }
    var projectPath: String { get }
    var pinned: Bool? { get }
    var pinnedPosition: Int? { get }
    var projectId: String? { get }
    var projectRoot: String? { get }
    var projectPosition: Int? { get }
    var projectPinned: Bool? { get }
    var archived: Bool? { get }
}

struct CodexSidebarFolderGroup<Session: CodexSidebarSession>: Identifiable {
    let projectPath: String
    let title: String
    let sessions: [Session]
    let isPinned: Bool
    let projectPosition: Int?
    let order: Int
    var id: String { projectPath }
}

struct CodexSidebarSections<Session: CodexSidebarSession> {
    let current: Session?
    let pinned: [Session]
    let folders: [CodexSidebarFolderGroup<Session>]
    let archived: [Session]
}

enum CodexSidebarPolicy {
    static func basename(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        let name = (normalized as NSString).lastPathComponent
        return name.isEmpty ? trimmed : name
    }

    static func makeSections<Session: CodexSidebarSession>(
        _ sessions: [Session],
        currentKey: String,
        noProjectTitle: String
    ) -> CodexSidebarSections<Session> {
        let current = sessions.first { $0.key == currentKey }
        let remaining = sessions.filter { $0.key != currentKey }
        let pinned = remaining.enumerated()
            .filter { _, session in
                session.pinned == true && session.archived != true
            }
            .sorted { lhs, rhs in
                let left = lhs.element.pinnedPosition ?? Int.max
                let right = rhs.element.pinnedPosition ?? Int.max
                return left == right ? lhs.offset < rhs.offset : left < right
            }
            .map(\.element)
        let archived = remaining.filter { $0.archived == true }
        let groupable = remaining.filter {
            $0.pinned != true && $0.archived != true
        }
        let orderByKey = Dictionary(
            uniqueKeysWithValues: remaining.enumerated().map {
                ($0.element.key, $0.offset)
            }
        )
        let grouped = Dictionary(grouping: groupable, by: projectKey)
        let folders = grouped.compactMap { key, list -> CodexSidebarFolderGroup<Session>? in
            guard !list.isEmpty else { return nil }
            let projectPosition = list.compactMap(\.projectPosition).min()
            let displayRoot = projectDisplayRoot(for: list, fallback: key)
            return CodexSidebarFolderGroup(
                projectPath: key,
                title: displayRoot == "__codex_no_project__"
                    ? noProjectTitle : basename(displayRoot),
                sessions: list,
                isPinned: projectPosition != nil
                    || list.contains { $0.projectPinned == true },
                projectPosition: projectPosition,
                order: list.compactMap { orderByKey[$0.key] }.min() ?? Int.max
            )
        }.sorted { lhs, rhs in
            if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
            if lhs.projectPosition != rhs.projectPosition {
                return (lhs.projectPosition ?? Int.max)
                    < (rhs.projectPosition ?? Int.max)
            }
            if lhs.order != rhs.order { return lhs.order < rhs.order }
            return lhs.title.localizedStandardCompare(rhs.title) == .orderedAscending
        }
        return CodexSidebarSections(
            current: current,
            pinned: pinned,
            folders: folders,
            archived: archived
        )
    }

    /// First-wins map. `Dictionary(uniqueKeysWithValues:)` traps on a repeated
    /// Desktop thread id and kills the process.
    static func keyed<Session: CodexSidebarSession>(
        _ sessions: [Session]
    ) -> [String: Session] {
        var out: [String: Session] = [:]
        out.reserveCapacity(sessions.count)
        for session in sessions {
            let key = session.key.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty, out[key] == nil else { continue }
            out[key] = session
        }
        return out
    }

    private static func projectKey<Session: CodexSidebarSession>(
        for session: Session
    ) -> String {
        // Desktop rows carry a canonical project id/root, while older bridge
        // rows only carry cwd. Key both by the physical path so the two
        // representations of one checkout do not render as duplicate folders.
        // projectId is only the fallback for rows without any usable path.
        let projectRoot = session.projectRoot?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !projectRoot.isEmpty { return "path:\(projectRoot)" }
        let cwd = session.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cwd.isEmpty { return "path:\(cwd)" }
        let projectId = session.projectId?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !projectId.isEmpty { return "project:\(projectId)" }
        let projectPath = session.projectPath
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !projectPath.isEmpty { return "path:\(projectPath)" }
        return "__codex_no_project__"
    }

    private static func projectDisplayRoot<Session: CodexSidebarSession>(
        for sessions: [Session],
        fallback: String
    ) -> String {
        sessions.compactMap { session in
            let root = session.projectRoot?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return root.isEmpty ? nil : root
        }.first ?? fallback.replacingOccurrences(
            of: #"^(project|cwd|path):"#,
            with: "",
            options: .regularExpression
        )
    }
}

enum GrokSessionTaskStatus: Equatable {
    case awaitingApproval
    case needsInput
    case working
    case completed
    case live
    case idle
}

protocol GrokPickerSession {
    var key: String { get }
    var cwd: String { get }
    var presence: String? { get }
    var activity: String? { get }
    var status: String { get }
    var updatedAt: String? { get }
    var lastActiveAt: String? { get }
    var activeFlags: [String]? { get }
    var pendingPromptId: String? { get }
    var hasUnreadTurn: Bool? { get }
}

struct GrokSessionFolderGroup<Session> {
    let project: String
    let alive: [Session]
    let dead: [Session]
}

enum GrokSessionPickerPolicy {
    static func presence<Session: GrokPickerSession>(of session: Session) -> String {
        let raw = session.presence?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? "idle" : raw
    }

    static func isWorking<Session: GrokPickerSession>(_ session: Session) -> Bool {
        session.activity == "working"
    }

    /// 「实时·已在 Mac 打开」follows presence, even while the turn is working.
    static func showsLiveOnMac<Session: GrokPickerSession>(_ session: Session) -> Bool {
        switch presence(of: session) {
        case "live", "occupied": return true
        default: return false
        }
    }

    /// Official TUI status line. Do not invent localized chrome here.
    static func tuiStatusLabel(_ workPhase: String?) -> String? {
        switch workPhase {
        case "preparing": return "Preparing"
        case "thinking": return "Thinking"
        case "responding": return "Waiting for response"
        case "working": return "Working"
        default: return nil
        }
    }

    static func phaseStartDate(_ raw: String?) -> Date? {
        guard let raw, !raw.isEmpty else { return nil }
        return ISO8601DateFormatter.grokFractional.date(from: raw)
            ?? ISO8601DateFormatter.grok.date(from: raw)
    }

    static func isAlive<Session: GrokPickerSession>(_ session: Session) -> Bool {
        switch taskStatus(session) {
        case .awaitingApproval, .needsInput, .working, .live:
            return true
        case .completed, .idle:
            return presence(of: session) == "live"
        }
    }

    static func flags<Session: GrokPickerSession>(of session: Session) -> Set<String> {
        Set(session.activeFlags ?? [])
    }

    /// Codex one-slot precedence: approval → input → working → completed.
    static func taskStatus<Session: GrokPickerSession>(_ session: Session) -> GrokSessionTaskStatus {
        let flags = flags(of: session)
        if flags.contains("waitingOnApproval")
            || !(session.pendingPromptId ?? "").isEmpty {
            return .awaitingApproval
        }
        if flags.contains("waitingOnUserInput") { return .needsInput }
        if isWorking(session) { return .working }
        if session.hasUnreadTurn == true { return .completed }
        switch presence(of: session) {
        case "live", "occupied": return .live
        default: return .idle
        }
    }

    static func recency<Session: GrokPickerSession>(_ session: Session) -> String {
        let last = session.lastActiveAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !last.isEmpty { return last }
        return session.updatedAt ?? ""
    }

    private static func rank<Session: GrokPickerSession>(_ session: Session) -> Int {
        switch taskStatus(session) {
        case .awaitingApproval, .needsInput: return 5
        case .working: return 4
        case .completed: return 3
        case .live: return 2
        case .idle: return 1
        }
    }

    static func landingSessions<Session: GrokPickerSession>(
        _ sessions: [Session],
        currentKey: String,
        limit: Int = 8
    ) -> [Session] {
        let ranked = sessions.sorted { lhs, rhs in
            if lhs.key == currentKey && rhs.key != currentKey { return true }
            if rhs.key == currentKey && lhs.key != currentKey { return false }
            let leftRank = rank(lhs)
            let rightRank = rank(rhs)
            if leftRank != rightRank { return leftRank > rightRank }
            return recency(lhs) > recency(rhs)
        }
        return Array(ranked.prefix(max(limit, 0)))
    }

    static func makeFolderGroups<Session: GrokPickerSession>(
        _ sessions: [Session],
        currentKey: String,
        offline: Bool
    ) -> [GrokSessionFolderGroup<Session>] {
        let remaining = sessions.filter { $0.key != currentKey }
        let grouped = Dictionary(grouping: remaining, by: \.cwd)
        let groups = grouped.map { key, list -> GrokSessionFolderGroup<Session> in
            let sorted = list.sorted { recency($0) > recency($1) }
            if offline {
                return GrokSessionFolderGroup(project: key, alive: sorted, dead: [])
            }
            return GrokSessionFolderGroup(
                project: key,
                alive: sorted.filter(isAlive),
                dead: sorted.filter { !isAlive($0) })
        }
        func groupRecency(_ group: GrokSessionFolderGroup<Session>) -> String {
            (group.alive + group.dead).map(recency).max() ?? ""
        }
        return groups.sorted { lhs, rhs in
            if lhs.alive.isEmpty != rhs.alive.isEmpty { return !lhs.alive.isEmpty }
            return groupRecency(lhs) > groupRecency(rhs)
        }
    }


}

extension ISO8601DateFormatter {
    static let grok: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    static let grokFractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
}

enum CursorContinuationListPolicy {
    private static func key(_ id: String, _ device: String) -> String { device + "\u{0}" + id }

    static func groups(_ rows: [CursorSessionProjection]) -> [[CursorSessionProjection]] {
        let originals = Set(rows.filter { !$0.isContinuation }.map { key($0.sessionId, $0.sourceDeviceId) })
        let children = rows.filter { row in
            row.continuationOriginId.map { originals.contains(key($0, row.sourceDeviceId)) } ?? false
        }
        let ids = Set(children.map { key($0.sessionId, $0.sourceDeviceId) })
        let grouped = Dictionary(grouping: children) { key($0.continuationOriginId ?? "", $0.sourceDeviceId) }
        return rows.filter { !ids.contains(key($0.sessionId, $0.sourceDeviceId)) }.map { row in
            [row] + grouped[key(row.sessionId, row.sourceDeviceId), default: []]
        }
    }
}

enum CursorSidebarPolicy {
    struct Section: Equatable, Sendable {
        var id: String
        var title: String
        var rows: [CursorSessionProjection]
    }

    static func ordered(_ sessions: [CursorSessionProjection]) -> [CursorSessionProjection] {
        sessions.sorted { lhs, rhs in
            let left = lhs.snapshotPosition ?? Int.max
            let right = rhs.snapshotPosition ?? Int.max
            if left != right { return left < right }
            return lhs.sessionId < rhs.sessionId
        }
    }

    static func folderTitle(repositoryId: String, fallback: String) -> String {
        guard repositoryId.hasPrefix("repo:") else { return fallback }
        let names = repositoryId.dropFirst(5).split(separator: "|").compactMap { part -> String? in
            let name = part.split(separator: "/").last.map(String.init) ?? String(part)
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        let joined = names.joined(separator: ", ")
        return joined.isEmpty ? fallback : joined
    }

    static func sections(_ sessions: [CursorSessionProjection]) -> [Section] {
        var pinned: [CursorSessionProjection] = []
        var repos: [(id: String, name: String, rows: [CursorSessionProjection])] = []
        var repoIndex: [String: Int] = [:]
        var legacy: [CursorSessionProjection] = []
        var archived: [CursorSessionProjection] = []
        for group in CursorContinuationListPolicy.groups(ordered(sessions)) {
            let session = group[0]
            if session.isLegacyACP && !session.isContinuation {
                legacy.append(contentsOf: group)
                continue
            }
            if session.isPinned {
                pinned.append(contentsOf: group)
                continue
            }
            if session.isArchived {
                archived.append(contentsOf: group)
                continue
            }
            let id = session.repositoryKey
            if let index = repoIndex[id] {
                repos[index].rows.append(contentsOf: group)
            } else {
                repoIndex[id] = repos.count
                repos.append((id, folderTitle(repositoryId: id, fallback: session.repositoryDisplayName), group))
            }
        }
        var out: [Section] = []
        if !pinned.isEmpty {
            out.append(Section(id: "pinned", title: L10n.Cursor.pinned, rows: pinned))
        }
        for repo in repos {
            let title = repo.name.isEmpty ? L10n.Cursor.workspaceFolder : repo.name
            out.append(Section(id: repo.id, title: title, rows: repo.rows))
        }
        if !archived.isEmpty {
            out.append(Section(id: "archived", title: L10n.Cursor.archived, rows: archived))
        }
        if !legacy.isEmpty {
            out.append(Section(id: "legacy", title: L10n.Cursor.legacyBackground, rows: legacy))
        }
        return out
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

enum ConnectionModePillMetrics {
    static let height: CGFloat = 44
    static let verticalInset: CGFloat = 4
    static let leadingInset: CGFloat = 10
    static let iconSide: CGFloat = 24
    static let iconGap: CGFloat = 6
    static let titleFontSize: CGFloat = 13
    static let titleToDot: CGFloat = 8
    static let dotSide: CGFloat = 6
    static let dotToChevron: CGFloat = 5
    static let chevronWidth: CGFloat = 8
    static let chevronHeight: CGFloat = 10
    static let trailingInset: CGFloat = 7
    /// Title end to capsule end (dot + chevron live here in the native header).
    static let trailingAccessoryWidth = titleToDot + dotSide + dotToChevron + chevronWidth + trailingInset
    static let chevronOffsetFromTrailing = chevronWidth + trailingInset
    static let dotOffsetFromTrailing = dotSide + dotToChevron + chevronOffsetFromTrailing

    /// SwiftUI header cap: keeps the capsule centered between equal columns
    /// with room for the leading brand chip (+ privacy entry when shown).
    static func headerMaximumWidth(containerWidth: CGFloat, privacyEntryVisible: Bool) -> CGFloat {
        max(80, containerWidth - (privacyEntryVisible ? 176 : 88))
    }
}

enum GrokPaperPagePolicy {
    static let charactersPerPage = 800
    static let linesPerPage = 30

    static func split(_ source: String) -> [String] {
        guard !source.isEmpty else { return [""] }
        var pages: [String] = []
        var start = source.startIndex
        var cursor = start
        var count = 0
        var lines = 0
        while cursor < source.endIndex {
            let character = source[cursor]
            cursor = source.index(after: cursor)
            count += 1
            if character == "\n" || character == "\r\n" { lines += 1 }
            if count == charactersPerPage || lines == linesPerPage {
                pages.append(String(source[start..<cursor]))
                start = cursor
                count = 0
                lines = 0
            }
        }
        if start < source.endIndex { pages.append(String(source[start...])) }
        return pages
    }
}

final class AgentComposerView: UIView {
    let plusButton = UIButton(type: .system)
    let keyboardButton = UIButton(type: .system)
    let textView = ComposerTextView()
    let placeholderLabel = UILabel()
    let holdToTalkButton = UIButton(type: .system)
    let sendButton = UIButton(type: .system)
    let micButton = UIButton(type: .system)

    var layoutWidthDidChange: (() -> Void)?
    private var lastTextLayoutWidth: CGFloat = 0

    private(set) var textHeightConstraint: NSLayoutConstraint!
    private(set) var barHeightConstraint: NSLayoutConstraint!
    private(set) var micToSendConstraint: NSLayoutConstraint!
    private(set) var micToEdgeConstraint: NSLayoutConstraint!

    init(minTextHeight: CGFloat = 44) {
        super.init(frame: .zero)
        backgroundColor = .clear
        build(minTextHeight: minTextHeight)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func build(minTextHeight: CGFloat) {
        translatesAutoresizingMaskIntoConstraints = false
        ComposerCapsuleGlass.install(in: self)
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)

        let toolConfiguration = UIImage.SymbolConfiguration(
            pointSize: NextingTheme.composerToolIconSize, weight: .medium)

        plusButton.translatesAutoresizingMaskIntoConstraints = false
        plusButton.setImage(
            UIImage(lucide: "plus", withConfiguration: toolConfiguration),
            for: .normal)
        plusButton.tintColor = ComposerCapsuleGlass.toolInk
        plusButton.backgroundColor = .clear

        keyboardButton.translatesAutoresizingMaskIntoConstraints = false
        keyboardButton.setImage(
            UIImage(lucide: "keyboard", withConfiguration: toolConfiguration),
            for: .normal)
        keyboardButton.tintColor = NextingTheme.uiTextSecondary
        keyboardButton.backgroundColor = .clear
        keyboardButton.isHidden = true

        textView.translatesAutoresizingMaskIntoConstraints = false
        textView.font = UIFont.systemFont(ofSize: 15, weight: .regular)
        textView.textColor = NextingTheme.uiTextPrimary
        textView.backgroundColor = .clear
        textView.layer.cornerRadius = 0
        textView.textContainerInset = UIEdgeInsets(top: 9, left: 8, bottom: 9, right: 8)
        textView.isScrollEnabled = false
        textView.showsVerticalScrollIndicator = true
        textView.setContentHuggingPriority(.required, for: .vertical)
        textView.setContentCompressionResistancePriority(.required, for: .vertical)
        textView.returnKeyType = .default

        placeholderLabel.translatesAutoresizingMaskIntoConstraints = false
        placeholderLabel.font = UIFont.systemFont(ofSize: 15, weight: .regular)
        placeholderLabel.textColor = ComposerCapsuleGlass.placeholder
        textView.addSubview(placeholderLabel)

        holdToTalkButton.translatesAutoresizingMaskIntoConstraints = false
        holdToTalkButton.setTitleColor(NextingTheme.uiTextSecondary, for: .normal)
        holdToTalkButton.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        holdToTalkButton.backgroundColor = .clear
        holdToTalkButton.layer.cornerRadius = NextingTheme.radiusMD
        holdToTalkButton.isHidden = true

        sendButton.translatesAutoresizingMaskIntoConstraints = false
        sendButton.setImage(
            UIImage(lucide: "arrow.up.circle.fill", withConfiguration: toolConfiguration),
            for: .normal)
        sendButton.tintColor = NextingTheme.uiTextTertiary
        sendButton.setContentHuggingPriority(.required, for: .horizontal)
        sendButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        micButton.translatesAutoresizingMaskIntoConstraints = false
        let micConfiguration = UIImage.SymbolConfiguration(
            pointSize: NextingTheme.composerMicIconSize, weight: .medium)
        micButton.setImage(
            UIImage(lucide: "mic.fill", withConfiguration: micConfiguration),
            for: .normal)
        micButton.tintColor = ComposerCapsuleGlass.microphone
        micButton.backgroundColor = .clear
        micButton.setContentHuggingPriority(.required, for: .horizontal)
        micButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        addSubview(plusButton)
        addSubview(keyboardButton)
        addSubview(textView)
        addSubview(holdToTalkButton)
        addSubview(sendButton)
        addSubview(micButton)

        textHeightConstraint = textView.heightAnchor.constraint(equalToConstant: minTextHeight)
        barHeightConstraint = heightAnchor.constraint(
            equalToConstant: minTextHeight + NextingTheme.spacingSM * 2)

        NSLayoutConstraint.activate([

            barHeightConstraint,
            plusButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: NextingTheme.spacingLG),
            plusButton.centerYAnchor.constraint(equalTo: textView.centerYAnchor),
            plusButton.widthAnchor.constraint(equalToConstant: 34),
            plusButton.heightAnchor.constraint(equalToConstant: 34),

            keyboardButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: NextingTheme.spacingLG),
            keyboardButton.centerYAnchor.constraint(equalTo: holdToTalkButton.centerYAnchor),
            keyboardButton.widthAnchor.constraint(equalToConstant: 34),
            keyboardButton.heightAnchor.constraint(equalToConstant: 34),

            textHeightConstraint,
            textView.topAnchor.constraint(equalTo: topAnchor, constant: NextingTheme.spacingSM),
            textView.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -NextingTheme.spacingSM),
            textView.leadingAnchor.constraint(equalTo: plusButton.trailingAnchor, constant: 6),

            sendButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -NextingTheme.spacingLG),
            sendButton.centerYAnchor.constraint(equalTo: textView.centerYAnchor),
            sendButton.widthAnchor.constraint(equalToConstant: 34),
            sendButton.heightAnchor.constraint(equalToConstant: 34),

            textView.trailingAnchor.constraint(equalTo: micButton.leadingAnchor, constant: -NextingTheme.spacingSM),
            micButton.centerYAnchor.constraint(equalTo: textView.centerYAnchor),
            micButton.widthAnchor.constraint(equalToConstant: 34),
            micButton.heightAnchor.constraint(equalToConstant: 34),

            holdToTalkButton.leadingAnchor.constraint(equalTo: keyboardButton.trailingAnchor, constant: 6),
            holdToTalkButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -NextingTheme.spacingLG),
            holdToTalkButton.topAnchor.constraint(equalTo: topAnchor, constant: NextingTheme.spacingSM),
            holdToTalkButton.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -NextingTheme.spacingSM),

            placeholderLabel.leadingAnchor.constraint(equalTo: textView.leadingAnchor, constant: 12),
            placeholderLabel.topAnchor.constraint(
                equalTo: textView.topAnchor,
                constant: 9),
            placeholderLabel.trailingAnchor.constraint(
                lessThanOrEqualTo: textView.trailingAnchor,
                constant: -8),
        ])

        micToSendConstraint = micButton.trailingAnchor.constraint(
            equalTo: sendButton.leadingAnchor,
            constant: -NextingTheme.spacingSM)
        micToEdgeConstraint = micButton.trailingAnchor.constraint(
            equalTo: trailingAnchor,
            constant: -NextingTheme.spacingLG)
        micToSendConstraint.isActive = true
    }

    override var intrinsicContentSize: CGSize {
        CGSize(
            width: UIView.noIntrinsicMetric,
            height: barHeightConstraint?.constant ?? 60)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = textView.bounds.width
        guard width > 0, abs(width - lastTextLayoutWidth) > 0.5 else { return }
        lastTextLayoutWidth = width
        layoutWidthDidChange?()
    }
}

final class ComposerTextView: UITextView {


    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        configureEditingAppearance()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        configureEditingAppearance()
    }

    private func configureEditingAppearance() {
        // The composer is a light surface. Keep the caret and selection visible
        // regardless of the surrounding page's tint or conversation text size.
        tintColor = .systemBlue
        adjustsFontForContentSizeCategory = false
    }

    private var canSelectAllDraftText: Bool {
        isEditable && isSelectable && textStorage.length > 0 && selectedRange.length < textStorage.length
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        if isEditable, !isFirstResponder {
            becomeFirstResponder()
        }
        super.touchesEnded(touches, with: event)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(UIResponderStandardEditActions.selectAll(_:)) {
            return canSelectAllDraftText
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func buildMenu(with builder: UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard canSelectAllDraftText else { return }

        let selectAll = UIAction(title: selectAllTitle) { [weak self] _ in
            self?.selectEntireDraft()
        }
        let menu = UIMenu(
            identifier: UIMenu.Identifier("com.nexting.composer.select-all"),
            options: .displayInline,
            children: [selectAll])
        builder.insertSibling(menu, beforeMenu: .standardEdit)
    }

    private var selectAllTitle: String {
        let preferredLanguage = Locale.preferredLanguages.first?.lowercased() ?? ""
        return preferredLanguage.hasPrefix("zh") ? "全选" : "Select All"
    }

    private func selectEntireDraft() {
        becomeFirstResponder()
        selectAll(nil)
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

struct NextingCard<Content: View>: View {
    var padding: CGFloat = NextingTheme.spacingLG
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: NextingTheme.spacingSM) {
            content()
        }
        .padding(padding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NextingTheme.surface)
        .cornerRadius(NextingTheme.radiusMD)
    }
}

struct SectionHeader: View {
    let title: String

    var body: some View {
        Text(title.uppercased())
            .font(NextingTheme.labelFont)
            .foregroundColor(NextingTheme.textTertiary)
            .tracking(1.2)
            .padding(.horizontal, NextingTheme.spacingLG)
            .padding(.top, NextingTheme.spacingXL)
            .padding(.bottom, NextingTheme.spacingSM)
    }
}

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

enum ChatTextScalePolicy {
    enum Level: String, CaseIterable, Equatable {
        case small
        case standard
        case large
        case extraLarge
    }

    static let storageKey = "nexting_text_scale"
    static let didChangeNotification = Notification.Name("nextingTextScaleDidChange")

    static func parse(_ raw: String?) -> Level {
        Level(rawValue: raw ?? "") ?? .standard
    }

    static func multiplier(for level: Level) -> Double {
        switch level {
        case .small: return 0.85
        case .standard: return 1.0
        case .large: return 1.18
        case .extraLarge: return 1.35
        }
    }

    static func scaled(_ base: Double, level: Level) -> Double {
        (base * multiplier(for: level)).rounded()
    }

    static func cacheToken(for level: Level) -> String {
        level.rawValue
    }

    enum Relayout {
        static let dropHeightCache = true
        static let dropMarkdownCache = true
        static let recreateHostController = false
        /// Passing heightCache as `inout` into reloadData/scrollToItem is a
        /// Swift exclusivity abort: sizeForItemAt re-enters the same dict.
        static let holdHeightCacheAcrossReload = false
        /// Flow-layout preparation may invalidate itself while resolving the
        /// visible frontier. Keep that synchronous work finite and defer a
        /// scale notification until any active size measurement has returned.
        static let maxPaperPreparationPasses = 4
        static let deferScaleChangeDuringMeasurement = true
        static let previewIsAction = false
    }

    enum Surfaces {
        static let transcriptPaper = true
        static let composer = false
        /// Row gap, page inset, bubble pad — same multiplier as type.
        static let paperSpacing = true
        static let homeInbox = false
        static let header = false
        static let settingsChrome = false
        static let sessionPicker = false
        static let remoteDesktop = false
    }

    private static let standardMemo = StandardDefaultsStringMemo(key: storageKey)

    /// Read per cell/row by every paper; `.standard` is memoized.
    static func currentLevel(defaults: UserDefaults = .standard) -> Level {
        parse(defaults === UserDefaults.standard
            ? standardMemo.value
            : defaults.string(forKey: storageKey))
    }

    static func setLevel(
        _ level: Level,
        defaults: UserDefaults = .standard,
        post: Bool = true
    ) {
        guard currentLevel(defaults: defaults) != level else { return }
        defaults.set(level.rawValue, forKey: storageKey)
        guard post else { return }
        // UIKit observers invalidate layouts and Cursor also retypesets its
        // committed pages. Never run that work inside SwiftUI's ButtonAction.
        // Read the persisted final level when the queued notification arrives.
        let enqueue = {
            let notification = Notification(name: didChangeNotification)
            NotificationQueue.default.enqueue(
                notification,
                postingStyle: .asap,
                coalesceMask: .onName,
                forModes: [.common])
        }
        if Thread.isMainThread { enqueue() }
        else { DispatchQueue.main.async(execute: enqueue) }
    }
}

/// Per-string / per-row reads hit CFPrefs on every call. Memoize one
/// UserDefaults string and invalidate it via KVO on any in-process write
/// (`set`, `@AppStorage`, `removeObject`). The lock is never held while
/// calling into UserDefaults, so a KVO callback can never wait on it.
fileprivate final class StandardDefaultsStringMemo: NSObject, @unchecked Sendable {
    private let key: String
    private let lock = NSLock()
    private var cached: String??
    private var generation = 0

    init(key: String) {
        self.key = key
        super.init()
        UserDefaults.standard.addObserver(self, forKeyPath: key, options: [], context: nil)
    }

    var value: String? {
        lock.lock()
        if let cached { lock.unlock(); return cached }
        let started = generation
        lock.unlock()
        let fresh = UserDefaults.standard.string(forKey: key)
        lock.lock()
        if generation == started { cached = .some(fresh) }
        lock.unlock()
        return fresh
    }

    override func observeValue(forKeyPath keyPath: String?, of object: Any?,
                               change: [NSKeyValueChangeKey: Any]?, context: UnsafeMutableRawPointer?) {
        lock.lock()
        generation += 1
        cached = nil
        lock.unlock()
    }
}

enum ChatPaperTypography {
    static func pointSize(
        _ base: CGFloat,
        level: ChatTextScalePolicy.Level = ChatTextScalePolicy.currentLevel()
    ) -> CGFloat {
        CGFloat(ChatTextScalePolicy.scaled(Double(base), level: level))
    }

    /// Type-adjacent layout on the conversation paper.
    /// Same rounded 1.18 / 1.35 multiplier as `pointSize`.
    static func spacing(
        _ base: CGFloat,
        level: ChatTextScalePolicy.Level = ChatTextScalePolicy.currentLevel()
    ) -> CGFloat {
        pointSize(base, level: level)
    }

    static func insets(_ base: UIEdgeInsets) -> UIEdgeInsets {
        UIEdgeInsets(
            top: spacing(base.top),
            left: spacing(base.left),
            bottom: spacing(base.bottom),
            right: spacing(base.right)
        )
    }

    static func insets(
        top: CGFloat,
        leading: CGFloat,
        bottom: CGFloat,
        trailing: CGFloat
    ) -> NSDirectionalEdgeInsets {
        NSDirectionalEdgeInsets(
            top: spacing(top),
            leading: spacing(leading),
            bottom: spacing(bottom),
            trailing: spacing(trailing)
        )
    }

    static func applyFlowSpacing(
        _ layout: UICollectionViewFlowLayout?,
        lineSpacing: CGFloat,
        sectionInset: UIEdgeInsets
    ) {
        guard ChatTextScalePolicy.Surfaces.paperSpacing else { return }
        guard let layout else { return }
        layout.minimumLineSpacing = spacing(lineSpacing)
        layout.sectionInset = insets(sectionInset)
    }

    static func system(
        _ base: CGFloat,
        weight: UIFont.Weight = .regular
    ) -> UIFont {
        .systemFont(ofSize: pointSize(base), weight: weight)
    }

    static func mono(
        _ base: CGFloat,
        weight: UIFont.Weight = .regular
    ) -> UIFont {
        .monospacedSystemFont(ofSize: pointSize(base), weight: weight)
    }

    static func italic(_ base: CGFloat) -> UIFont {
        .italicSystemFont(ofSize: pointSize(base))
    }

    /// Monospace italic (monospaced system fonts have no native italic —
    /// synthesize the slant via the symbolic-traits descriptor), scaled by
    /// the in-app level.
    static func monoItalic(_ base: CGFloat) -> UIFont {
        let font = mono(base)
        if let desc = font.fontDescriptor.withSymbolicTraits(.traitItalic) {
            return UIFont(descriptor: desc, size: font.pointSize)
        }
        return font
    }

    static func applying(_ source: NSAttributedString) -> NSAttributedString {
        let level = ChatTextScalePolicy.currentLevel()
        if level == .standard { return source }
        let length = source.length
        guard length > 0 else { return source }
        let out = NSMutableAttributedString(attributedString: source)
        let full = NSRange(location: 0, length: length)
        out.enumerateAttribute(.font, in: full) { value, range, _ in
            guard let font = value as? UIFont else { return }
            out.addAttribute(
                .font,
                value: font.withSize(pointSize(font.pointSize, level: level)),
                range: range
            )
        }
        out.enumerateAttribute(.paragraphStyle, in: full) { value, range, _ in
            guard let para = (value as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle
            else { return }
            para.lineSpacing = pointSize(para.lineSpacing, level: level)
            para.paragraphSpacing = pointSize(para.paragraphSpacing, level: level)
            if para.minimumLineHeight > 0 {
                para.minimumLineHeight = pointSize(para.minimumLineHeight, level: level)
            }
            if para.maximumLineHeight > 0 {
                para.maximumLineHeight = pointSize(para.maximumLineHeight, level: level)
            }
            // Hanging indents and tab stops are point metrics too: bullets,
            // quote bars, and table columns must move with the glyphs.
            para.headIndent = pointSize(para.headIndent, level: level)
            para.firstLineHeadIndent = pointSize(para.firstLineHeadIndent, level: level)
            para.tailIndent = pointSize(para.tailIndent, level: level)
            if !para.tabStops.isEmpty {
                para.tabStops = para.tabStops.map {
                    NSTextTab(
                        textAlignment: $0.alignment,
                        location: pointSize($0.location, level: level),
                        options: $0.options
                    )
                }
            }
            para.defaultTabInterval = pointSize(para.defaultTabInterval, level: level)
            out.addAttribute(.paragraphStyle, value: para, range: range)
        }
        return out
    }
}

enum GrokTUIChrome {
    static let thinkingTruncatedLines = 3
    /// Phone-width wrap for official `truncated_lines`. A single long
    /// paragraph still folds at 3 visual rows, not 3 raw newlines.
    static let thinkingWrapColumns = 40
    /// Phone-width wrap for TUI box tables. Official Grok wraps cells to
    /// the current viewport, then redraws the box — it never wraps a
    /// Mac-width rule across a phone line.
    static let tableWrapColumns = 40
    static let expandableIndicator = "›"
    static let toolBullet = "◆"
    static let promptPrefix = ">"
    static let thinkingHeader = "Thinking"
    static let collapsedAccent = "❙"
    static let promptMinLines = 2
    static let executeFirstLines = 2
    static let executeLastLines = 3
    static let hunkSeparator = "…"
}

enum GrokTUIMarkdown {
    static func prepare(_ markdown: String, columns: Int = GrokTUIChrome.tableWrapColumns) -> String {
        renderTables(markdown, columns: columns)
    }

    static func displayWidth(_ text: String) -> Int {
        text.reduce(0) { $0 + (isWide($1) ? 2 : 1) }
    }

    static func thinkingPreview(
        _ text: String,
        lines: Int = GrokTUIChrome.thinkingTruncatedLines,
        columns: Int = GrokTUIChrome.thinkingWrapColumns
    ) -> (shown: String, truncated: Bool) {
        guard lines > 0 else { return ("", true) }
        // Height-cache keys and visible rows both request this preview during
        // layout. Stop as soon as another visual line is proven; splitting
        // the entire hidden thought makes each layout pass scan megabytes.
        let limit = max(columns, 1)
        var shown: [String] = []
        var current = ""
        var width = 0
        for character in text {
            if character.isNewline {
                shown.append(current)
                if shown.count == lines { return (shown.joined(separator: "\n"), true) }
                current = ""
                width = 0
                continue
            }
            let nextWidth = isWide(character) ? 2 : 1
            if width + nextWidth > limit && !current.isEmpty {
                shown.append(current)
                if shown.count == lines { return (shown.joined(separator: "\n"), true) }
                current = ""
                width = 0
            }
            current.append(character)
            width += nextWidth
        }
        return (text, false)
    }

    static func visualLineCount(
        _ text: String,
        columns: Int = GrokTUIChrome.thinkingWrapColumns
    ) -> Int {
        visualLines(text, columns: columns).count
    }

    static func visualLines(_ text: String, columns: Int) -> [String] {
        let raw = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .map(String.init)
        if raw.isEmpty { return [""] }
        return raw.flatMap { wrapLine($0, columns: max(columns, 1)) }
    }

    private static func wrapLine(_ line: String, columns: Int) -> [String] {
        if line.isEmpty { return [""] }
        var rows: [String] = []
        var current = ""
        var width = 0
        for ch in line {
            let w = isWide(ch) ? 2 : 1
            if width + w > columns && !current.isEmpty {
                rows.append(current)
                current = String(ch)
                width = w
            } else {
                current.append(ch)
                width += w
            }
        }
        if !current.isEmpty { rows.append(current) }
        return rows
    }

    private static func isWide(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first else { return false }
        return scalar.value >= 0x2E80
    }

    static func renderTables(
        _ markdown: String,
        columns: Int = GrokTUIChrome.tableWrapColumns
    ) -> String {
        let lines = markdown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .map(String.init)
        var out: [String] = []
        var i = 0
        while i < lines.count {
            if let table = readTable(lines, start: i) {
                out.append(boxTable(table.rows, columns: max(columns, 8)))
                i = table.end
            } else {
                out.append(lines[i])
                i += 1
            }
        }
        return out.joined(separator: "\n")
    }

    private static func readTable(_ lines: [String], start: Int) -> (rows: [[String]], end: Int)? {
        guard start + 1 < lines.count,
              isTableRow(lines[start]),
              isSeparator(lines[start + 1]) else { return nil }
        var rows: [[String]] = [cells(lines[start])]
        var i = start + 2
        while i < lines.count, isTableRow(lines[i]), !isSeparator(lines[i]) {
            rows.append(cells(lines[i]))
            i += 1
        }
        return (rows, i)
    }

    private static func isTableRow(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        return t.contains("|") && t.filter { $0 == "|" }.count >= 2
    }

    private static func isSeparator(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.contains("|") else { return false }
        let body = t.replacingOccurrences(of: "|", with: "")
            .replacingOccurrences(of: "-", with: "")
            .replacingOccurrences(of: ":", with: "")
            .replacingOccurrences(of: " ", with: "")
        return body.isEmpty
    }

    private static func cells(_ line: String) -> [String] {
        var parts = line.split(separator: "|", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
        if parts.first == "" { parts.removeFirst() }
        if parts.last == "" { parts.removeLast() }
        return parts
    }

    private static func boxTable(_ rows: [[String]], columns: Int) -> String {
        let cols = rows.map(\.count).max() ?? 0
        guard cols > 0 else { return "" }
        func cell(_ row: [String], _ c: Int) -> String {
            row.indices.contains(c) ? row[c] : ""
        }
        // "│ " + cells + " │ " between + " │"  =>  sum(widths) + 3*cols + 1
        let chrome = 3 * cols + 1
        let inner = max(cols, columns - chrome)
        let natural = (0..<cols).map { c in
            max(1, rows.map { displayWidth(cell($0, c)) }.max() ?? 1)
        }
        let widths = columnWidths(natural: natural, inner: inner)
        func pad(_ text: String, _ width: Int) -> String {
            let extra = max(0, width - displayWidth(text))
            return extra == 0 ? text : text + String(repeating: " ", count: extra)
        }
        func rule(_ left: String, _ mid: String, _ right: String) -> String {
            left + widths.map { String(repeating: "─", count: $0 + 2) }.joined(separator: mid) + right
        }
        let wrapped = rows.map { row in
            (0..<cols).map { c in wrapLine(cell(row, c), columns: widths[c]) }
        }
        var lines: [String] = [rule("┌", "┬", "┐")]
        for (index, wrappedRow) in wrapped.enumerated() {
            let height = wrappedRow.map(\.count).max() ?? 1
            for y in 0..<height {
                let parts = (0..<cols).map { c in
                    let pieces = wrappedRow[c]
                    return pad(y < pieces.count ? pieces[y] : "", widths[c])
                }
                lines.append("│ " + parts.joined(separator: " │ ") + " │")
            }
            if index == 0, wrapped.count > 1 {
                lines.append(rule("├", "┼", "┤"))
            }
        }
        lines.append(rule("└", "┴", "┘"))
        return lines.joined(separator: "\n")
    }

    /// Fair-share columns: nothing wider than `inner/n` until leftover
    /// goes to the naturally longest cell. Short columns keep a readable
    /// floor so a Mac-width table still looks like the TUI on a phone.
    private static func columnWidths(natural: [Int], inner: Int) -> [Int] {
        let n = natural.count
        guard n > 0 else { return [] }
        let floor = inner >= 4 * n ? 4 : (inner >= 2 * n ? 2 : 1)
        let fair = max(floor, inner / n)
        var widths = natural.map { min($0, max(floor, fair)) }
        var overflow = widths.reduce(0, +) - inner
        while overflow > 0 {
            guard let i = widths.indices.max(by: { widths[$0] < widths[$1] }),
                  widths[i] > floor else { break }
            widths[i] -= 1
            overflow -= 1
        }
        let leftover = inner - widths.reduce(0, +)
        if leftover > 0, let i = natural.indices.max(by: { natural[$0] < natural[$1] }) {
            let give = min(leftover, max(0, natural[i] - widths[i]))
            widths[i] += give
        }
        return widths
    }
}

enum GrokTUITheme {
    static let uiBgBase = NextingTheme.adaptiveUIColor(0xF6F6F3, 0x1E1E20)
    static let uiHighlight = NextingTheme.adaptiveUIColor(0xE4E4DE, 0x333338)
    static let uiText = NextingTheme.adaptiveUIColor(0x1C1C1A, 0xE9E8E5)
    static let uiMuted = NextingTheme.adaptiveUIColor(0x6A6A64, 0xB0AFAA)
    static let uiGrayDim = NextingTheme.adaptiveUIColor(0x9A9A94, 0x9E9D98)
    static let uiCode = NextingTheme.adaptiveUIColor(0x3D3D38, 0xE2DFDA)
    static let uiCodeBg = NextingTheme.adaptiveUIColor(0xE8E8E2, 0x2D2D31)
    static let uiHeading = NextingTheme.adaptiveUIColor(0x111110, 0xF2F1EE)
    static let uiLink = NextingTheme.adaptiveUIColor(0x7C3AED, 0xBEA6FF)
    static let uiAccentUser = NextingTheme.adaptiveUIColor(0xB5179E, 0xEFA1E1)
    static let uiAccentAssistant = NextingTheme.adaptiveUIColor(0x4A4A46, 0xCECBC6)
    static let uiAccentThinking = NextingTheme.adaptiveUIColor(0x7C6FBF, 0xC7B4FD)
    static let uiAccentTool = NextingTheme.adaptiveUIColor(0x0F766E, 0x85CEC2)
    static let uiDiffDeleteBg = NextingTheme.adaptiveUIColor(0xF4D6D3, 0x492B2B)
    static let uiDiffDeleteFg = NextingTheme.adaptiveUIColor(0x9B2C2C, 0xFFAAA2)
    static let uiDiffInsertBg = NextingTheme.adaptiveUIColor(0xD7ECD9, 0x263B2D)
    static let uiDiffInsertFg = NextingTheme.adaptiveUIColor(0x1B6B3A, 0xA3D7AE)

    static let bgBase = Color(uiColor: uiBgBase)
    static let bgLight = NextingTheme.adaptiveColor(0xECECE7, 0x29292D)
    static let bgHighlight = Color(uiColor: uiHighlight)
    static let textPrimary = Color(uiColor: uiText)
    static let textSecondary = Color(uiColor: uiMuted)
    static let grayDim = Color(uiColor: uiGrayDim)
    static let accentUser = Color(uiColor: uiAccentUser)
    static let accentAssistant = Color(uiColor: uiAccentAssistant)
    static let accentThinking = Color(uiColor: uiAccentThinking)
    static let accentTool = Color(uiColor: uiAccentTool)
    static let mdText = textPrimary
    static let mdMuted = textSecondary
    static let mdCode = Color(uiColor: uiCode)
    static let mdCodeBg = Color(uiColor: uiCodeBg)
    static let mdHeading = Color(uiColor: uiHeading)
    static let link = Color(uiColor: uiLink)
    static let promptBorder = NextingTheme.adaptiveColor(0xD0D0C8, 0x43434A)
    static let promptBorderActive = accentUser
    static let promptPrefix = GrokTUIChrome.promptPrefix
    static let thinkingTruncatedLines = GrokTUIChrome.thinkingTruncatedLines
    static let expandableIndicator = GrokTUIChrome.expandableIndicator
    static let toolBullet = GrokTUIChrome.toolBullet
    static let diffDeleteBg = Color(uiColor: uiDiffDeleteBg)
    static let diffDeleteFg = Color(uiColor: uiDiffDeleteFg)
    static let diffInsertBg = Color(uiColor: uiDiffInsertBg)
    static let diffInsertFg = Color(uiColor: uiDiffInsertFg)
    static let diffEqualFg = textSecondary
    static let diffGutterFg = grayDim
}

enum GrokMarkdown {
    private static let bodySize: CGFloat = 15.5
    private static let codeSize: CGFloat = 13.5

    private static let cache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.countLimit = 300
        c.totalCostLimit = 8 * 1024 * 1024
        return c
    }()

    static func tableColumns(for width: CGFloat) -> Int {
        let font = ChatTextScalePolicy.currentLevel() == .standard
            ? UIFont.monospacedSystemFont(ofSize: codeSize, weight: .regular)
            : ChatPaperTypography.mono(codeSize)
        let dash = ("─" as NSString).size(withAttributes: [.font: font]).width
        return max(24, Int(floor(width / max(dash, 1))))
    }

    static func render(
        _ markdown: String,
        isStreaming: Bool,
        columns: Int = GrokTUIChrome.tableWrapColumns
    ) -> NSAttributedString {
        let prepared = GrokTUIMarkdown.prepare(markdown, columns: columns)
        let key = "\(isStreaming ? "1" : "0")\u{1}\(columns)\u{1}\(prepared)" as NSString
        if let hit = cache.object(forKey: key) { return ChatPaperTypography.applying(hit) }

        let source = MarkdownNSRenderer.render(prepared, isStreaming: isStreaming)
        let out = NSMutableAttributedString(attributedString: source)
        let full = NSRange(location: 0, length: out.length)

        out.enumerateAttributes(in: full) { attrs, range, _ in
            var replacement: [NSAttributedString.Key: Any] = [:]
            let isLink = attrs[.link] != nil
            let isCode = attrs[.backgroundColor] != nil

            if let font = attrs[.font] as? UIFont {
                replacement[.font] = mappedFont(from: font, isCode: isCode)
            } else {
                replacement[.font] = UIFont.systemFont(ofSize: bodySize, weight: .regular)
            }

            replacement[.foregroundColor] = isLink ? GrokTUITheme.uiLink : (isCode ? GrokTUITheme.uiCode : GrokTUITheme.uiText)
            if isLink {
                replacement[.underlineStyle] = NSUnderlineStyle.single.rawValue
            }
            if isCode {
                replacement[.backgroundColor] = GrokTUITheme.uiCodeBg
            }
            replacement[.paragraphStyle] = paragraphStyle(from: attrs[.paragraphStyle] as? NSParagraphStyle)
            out.addAttributes(replacement, range: range)
        }
        restyleBoxTables(out)

        if isStreaming {
            out.append(NSAttributedString(string: " ▌", attributes: [
                .font: UIFont.systemFont(ofSize: bodySize, weight: .regular),
                .foregroundColor: GrokTUITheme.uiMuted,
            ]))
        }

        let frozen = NSAttributedString(attributedString: out)
        cache.setObject(frozen, forKey: key)
        return ChatPaperTypography.applying(frozen)
    }

    static func purgeCachedRenders() {
        cache.removeAllObjects()
    }

    private static func mappedFont(from font: UIFont, isCode: Bool) -> UIFont {
        if isCode { return .monospacedSystemFont(ofSize: codeSize, weight: .regular) }
        let traits = font.fontDescriptor.symbolicTraits
        let weight: UIFont.Weight
        if traits.contains(.traitBold) {
            weight = font.pointSize >= 17 ? .semibold : .semibold
        } else {
            weight = .regular
        }
        let size: CGFloat
        if font.pointSize >= 18 { size = 20 }
        else if font.pointSize >= 17 { size = 18 }
        else if font.pointSize >= 15.5 { size = 16.5 }
        else { size = bodySize }
        let base = UIFont.systemFont(ofSize: size, weight: weight)
        guard traits.contains(.traitItalic),
              let desc = base.fontDescriptor.withSymbolicTraits(.traitItalic) else {
            return base
        }
        return UIFont(descriptor: desc, size: size)
    }

    private static func paragraphStyle(from source: NSParagraphStyle?) -> NSParagraphStyle {
        let para = (source?.mutableCopy() as? NSMutableParagraphStyle) ?? NSMutableParagraphStyle()
        para.lineSpacing = max(para.lineSpacing, 3.5)
        para.paragraphSpacing = max(para.paragraphSpacing, 8)
        return para
    }

    private static func restyleBoxTables(_ out: NSMutableAttributedString) {
        let text = out.string as NSString
        var location = 0
        let box = CharacterSet(charactersIn: "┌┬┐├┼┤└┴┘│")
        while location < text.length {
            let range = text.lineRange(for: NSRange(location: location, length: 0))
            let line = text.substring(with: range)
            if let first = line.unicodeScalars.first, box.contains(first) {
                let para = NSMutableParagraphStyle()
                para.lineSpacing = 0
                para.paragraphSpacing = 0
                para.lineBreakMode = .byClipping
                out.addAttributes([
                    .font: UIFont.monospacedSystemFont(ofSize: codeSize, weight: .regular),
                    .foregroundColor: GrokTUITheme.uiText,
                    .paragraphStyle: para,
                ], range: range)
            }
            location = range.location + range.length
        }
    }
}

enum CursorMarkdownPaint {
    static let linkColor = NextingTheme.adaptiveUIColor(0x3B82F5, 0x9BBCF4)

    static func attributed(_ markdown: String, isStreaming: Bool) -> NSAttributedString {
        // Cursor uses the same transcript surface as the other agent modes.
        // Keep the full wire text for copy/history, but never hand an
        // unbounded reply to the renderer/CoreText on the main thread.
        // The production chat renderer (apps/ios/CursorDisplay) draws the body.
        let purpose: ChatCrashProofPolicy.Purpose = isStreaming ? .streaming : .transcript
        let layoutText = ChatCrashProofPolicy.layoutMarkdown(markdown, purpose: purpose)
        let source = PaperMarkdownRenderer.cursor.render(layoutText, isStreaming: isStreaming)
        let out = NSMutableAttributedString(attributedString: source)
        let full = NSRange(location: 0, length: out.length)
        out.enumerateAttribute(.link, in: full) { value, range, _ in
            guard value != nil else { return }
            out.addAttribute(.foregroundColor, value: linkColor, range: range)
            out.addAttribute(.underlineStyle, value: NSUnderlineStyle.single.rawValue, range: range)
        }
        return ChatPaperTypography.applying(out)
    }
}
