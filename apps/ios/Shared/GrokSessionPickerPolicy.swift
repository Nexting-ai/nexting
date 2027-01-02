import Foundation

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
