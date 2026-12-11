import Foundation

/// One background subagent from the bridge's `subagent_roster` snapshot
/// (`packages/bridge/cc-bridge/src/cc-subagent-roster.ts`). Mirrors the official
/// Claude Code TUI footer: type, description, current activity, elapsed,
/// tokens and status.
struct CCSubagentRosterAgent: Codable, Equatable, Identifiable {
    let toolUseId: String
    let agentId: String?
    let agentType: String?
    let description: String?
    /// running | completed | failed | killed
    let status: String
    let startedAt: String?
    let endedAt: String?
    let durationMs: Int?
    let activity: String?
    let tokens: Int?

    var id: String { toolUseId }
    var isRunning: Bool { status == "running" }
}

struct CCSubagentRosterPayload: Decodable {
    let agents: [CCSubagentRosterAgent]
}

/// Pure presentation rules for the composer-adjacent subagent panel. The
/// panel exists only while the Mac reports a running background agent; it
/// never infers a stall or completion from time.
enum CCSubagentRosterPolicy {
    static let maxAgents = 50

    static func shouldShow(_ agents: [CCSubagentRosterAgent]) -> Bool {
        agents.contains { $0.isRunning }
    }

    static func runningCount(_ agents: [CCSubagentRosterAgent]) -> Int {
        agents.filter(\.isRunning).count
    }

    /// Collapsed task: newest running agent, preferring its description over a raw command.
    static func latestActivity(_ agents: [CCSubagentRosterAgent]) -> String? {
        agents
            .filter { $0.isRunning }
            .sorted { (parse($0.startedAt) ?? .distantPast) > (parse($1.startedAt) ?? .distantPast) }
            .lazy
            .compactMap { agent -> String? in
                let text = [agent.description, agent.activity]
                    .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .first { !$0.isEmpty }
                guard let text, !text.isEmpty else { return nil }
                return text
            }
            .first
    }

    /// `general-purpose` + description; either may be missing.
    static func title(_ agent: CCSubagentRosterAgent) -> String {
        [agent.agentType, agent.description]
            .compactMap { $0?.isEmpty == false ? $0 : nil }
            .joined(separator: "  ")
    }

    /// Seconds shown on the row. Running agents tick from `startedAt`;
    /// ended agents use the official duration (or end − start).
    static func elapsedSeconds(_ agent: CCSubagentRosterAgent, now: Date) -> Int? {
        if !agent.isRunning {
            if let ms = agent.durationMs, ms >= 0 { return ms / 1000 }
            guard let start = parse(agent.startedAt), let end = parse(agent.endedAt) else { return nil }
            return max(0, Int(end.timeIntervalSince(start)))
        }
        guard let start = parse(agent.startedAt) else { return nil }
        return max(0, Int(now.timeIntervalSince(start)))
    }

    /// TUI clock: `42s`, `13m 20s`, `2h 05m`.
    static func formatElapsed(_ seconds: Int) -> String {
        let s = max(0, seconds)
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m \(s % 60)s" }
        return String(format: "%dh %02dm", s / 3600, (s % 3600) / 60)
    }

    /// Right-aligned meta: elapsed time only (`13m 20s`).
    static func meta(_ agent: CCSubagentRosterAgent, now: Date) -> String {
        elapsedSeconds(agent, now: now).map(formatElapsed) ?? ""
    }

    private static let isoFractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let isoPlain = ISO8601DateFormatter()

    static func parse(_ value: String?) -> Date? {
        guard let value else { return nil }
        return isoFractional.date(from: value) ?? isoPlain.date(from: value)
    }
}
