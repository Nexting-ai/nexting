import Foundation

/// Grok's current conversation is the official TUI on the focused TTY.
/// Titles, directories and recency never supply that identity.
public enum RemoteGrokSessionIdentity {
    public struct Record: Equatable, Sendable {
        public let sessionId: String
        public let pid: Int32

        public init(sessionId: String, pid: Int32) {
            self.sessionId = sessionId
            self.pid = pid
        }
    }

    public static func records(fromJSON data: Data) -> [Record] {
        guard let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            return []
        }
        var out: [Record] = []
        var seen = Set<Int32>()
        for row in rows.prefix(128) {
            let id = ((row["session_id"] as? String) ?? (row["sessionId"] as? String))?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !id.isEmpty, id != "new", let pid = int32(row["pid"]), pid > 0, seen.insert(pid).inserted
            else { continue }
            out.append(.init(sessionId: id, pid: pid))
        }
        return out
    }

    public static func sessionId(
        focusedTTY: String?,
        records: [Record],
        pidsOnTTY: [Int32]
    ) -> String? {
        let tty = focusedTTY?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard tty.hasPrefix("/dev/") else { return nil }
        let onTTY = Set(pidsOnTTY.filter { $0 > 0 })
        guard !onTTY.isEmpty else { return nil }
        let hits = records.filter { $0.pid > 0 && onTTY.contains($0.pid) }
        let ids = Set(hits.map(\.sessionId).filter { !$0.isEmpty && $0 != "new" })
        guard ids.count == 1 else { return nil }
        return ids.first
    }

    private static func int32(_ value: Any?) -> Int32? {
        if let number = value as? Int32 { return number }
        if let number = value as? Int, number > 0, number <= Int(Int32.max) { return Int32(number) }
        if let number = value as? NSNumber { return number.int32Value }
        if let text = value as? String { return Int32(text) }
        return nil
    }
}
