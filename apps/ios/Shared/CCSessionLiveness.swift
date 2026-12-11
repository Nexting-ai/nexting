func ccSessionPickerIsAlive(status: String, isLiveSync: Bool) -> Bool {
    isLiveSync || status == "running" || status == "pending"
}

/// Minimal shape the CC picker grouping needs. `NextingCloudAPI.CCSession`
/// conforms in the app; standalone swiftc checks substitute a stub.
protocol CCPickerSession {
    var key: String { get }
    var cwd: String { get }
    var status: String { get }
    var isLiveSync: Bool { get }
    var updatedAt: String? { get }
}

/// Claude Code session picker grouping. Home others use this so the
/// drawer matches the selection sheet.
enum CCSessionPickerPolicy {
    struct FolderGroup<Session> {
        var project: String
        var alive: [Session]
        var dead: [Session]
        var sessions: [Session] { alive + dead }
    }

    /// The phone's current session is displayed ONCE in the sheet's own
    /// "当前会话" section (same as Grok / Codex / Home), so it is excluded from
    /// folder groups — an idle current session must never hide behind the
    /// "显示全部 · N 个已关闭" fold.
    static func makeFolderGroups<Session: CCPickerSession>(
        _ sessions: [Session],
        currentKey: String = "",
        offline: Bool
    ) -> [FolderGroup<Session>] {
        let groupable = sessions.filter { $0.key != currentKey }
        let dict = Dictionary(grouping: groupable, by: \.cwd)
        let groups = dict.map { key, list -> FolderGroup<Session> in
            let sorted = list.sorted { ($0.updatedAt ?? "") > ($1.updatedAt ?? "") }
            if offline { return FolderGroup(project: key, alive: sorted, dead: []) }
            return FolderGroup(
                project: key,
                alive: sorted.filter { ccSessionPickerIsAlive(status: $0.status, isLiveSync: $0.isLiveSync) },
                dead: sorted.filter { !ccSessionPickerIsAlive(status: $0.status, isLiveSync: $0.isLiveSync) })
        }
        func recency(_ g: FolderGroup<Session>) -> String {
            (g.alive + g.dead).compactMap(\.updatedAt).max() ?? ""
        }
        return groups.sorted { a, b in
            if a.alive.isEmpty != b.alive.isEmpty { return !a.alive.isEmpty }
            return recency(a) > recency(b)
        }
    }
}
