import Foundation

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
