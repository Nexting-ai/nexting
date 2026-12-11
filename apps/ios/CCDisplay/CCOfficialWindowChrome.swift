import Foundation

/// File-inject (`sdk-cli`) chrome. The user bubble stays the normal cyan rail.
/// Only the AI side of that turn gets one dark rail, spanning thinking, tools,
/// the reply, and the tokens/time line.
enum CCOfficialWindowChrome {
    static let railWidth: CGFloat = 3
    /// Sit just left of the cells so one bar covers the whole AI group.
    static let railOutset: CGFloat = 5

    static func paintsInjectRail(kindIsUser: Bool, hiddenOnOfficialWindow: Bool) -> Bool {
        hiddenOnOfficialWindow && !kindIsUser
    }

    /// Consecutive AI blocks in one file-inject turn share one rail.
    static func railGroups(ids: [String], paintsRail: (String) -> Bool) -> [[String]] {
        var groups: [[String]] = []
        var current: [String] = []
        for id in ids {
            if paintsRail(id) {
                current.append(id)
            } else if !current.isEmpty {
                groups.append(current)
                current = []
            }
        }
        if !current.isEmpty { groups.append(current) }
        return groups
    }

    /// Streaming spinner sits after the newest real block. Fold it into that
    /// inject group so the rail keeps covering the live turn.
    static func attachWorking(
        groups: [[String]],
        chronologicalIds: [String],
        workingId: String?,
        paintsRail: (String) -> Bool
    ) -> [[String]] {
        guard let workingId else { return groups }
        guard let last = chronologicalIds.last, paintsRail(last) else { return groups }
        var out = groups
        if out.isEmpty { return [[workingId]] }
        out[out.count - 1].append(workingId)
        return out
    }

    /// Official spinner clock: `21s`, `8m 36s`, `1h 02m 03s`.
    static func formatElapsedSeconds(_ secs: Int) -> String {
        let s = max(0, secs)
        if s < 60 { return "\(s)s" }
        let hours = s / 3600
        let minutes = (s % 3600) / 60
        let rem = s % 60
        if hours > 0 {
            return String(format: "%dh %02dm %02ds", hours, minutes, rem)
        }
        return String(format: "%dm %02ds", minutes, rem)
    }

    /// Mac `elapsed_seconds` is the turn clock. Phone `workingSince` is now minus that.
    static func workingSince(fromOfficialElapsedSeconds elapsed: Int, now: Date = Date()) -> Date {
        now.addingTimeInterval(-TimeInterval(max(0, elapsed)))
    }

    /// Official TUI output tokens win over reconstructed jsonl/usage sums.
    static func workingTokens(official: Int?, jsonl: Int?) -> Int? {
        if let official, official > 0 { return official }
        if let jsonl, jsonl > 0 { return jsonl }
        return nil
    }

    /// A later jsonl user timestamp may replace a local-from-open "now" fallback.
    /// Official elapsed already owns the clock — do not overwrite it.
    static func shouldReplaceLocalAnchor(
        current: Date?,
        jsonl: Date?,
        now: Date,
        officialElapsed: Bool
    ) -> Bool {
        if officialElapsed { return false }
        guard let jsonl, jsonl <= now, now.timeIntervalSince(jsonl) < 3600 else { return false }
        guard let current else { return true }
        return current.timeIntervalSince(jsonl) > 2
    }

    /// Map chronological inject groups onto the flipped list (index 0 = newest).
    static func reversedIndexGroups(
        chronologicalIds: [String],
        reversedIds: [String],
        paintsRail: (String) -> Bool,
        workingId: String?
    ) -> [[Int]] {
        let named = attachWorking(
            groups: railGroups(ids: chronologicalIds, paintsRail: paintsRail),
            chronologicalIds: chronologicalIds,
            workingId: workingId,
            paintsRail: paintsRail)
        return named.map { group in
            group.compactMap { id in reversedIds.firstIndex(of: id) }
        }.filter { !$0.isEmpty }
    }

    /// Drop rail item indexes the live paper no longer has. A 40-row
    /// openWindow still holding index 212 was a real crash
    /// (`objectAtIndex: beyond bounds [0 .. 40]`).
    static func itemIndexGroups(_ groups: [[Int]], itemCount: Int) -> [[Int]] {
        let count = max(0, itemCount)
        return groups
            .map { $0.filter { $0 >= 0 && $0 < count } }
            .filter { !$0.isEmpty }
    }
}
