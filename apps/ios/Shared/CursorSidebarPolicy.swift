import Foundation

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
