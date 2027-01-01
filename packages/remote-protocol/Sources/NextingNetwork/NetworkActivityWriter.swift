import Darwin
import Foundation

/// The network agent's half of the target-local activity log, next to
/// the harness's `harness-*.jsonl` (`activity/journal.ts`): one
/// `network-YYYY-MM-DD.jsonl` per UTC day, 0600 in a 0700 directory, ≤ 16 KiB
/// per entry, 30 days. Never commands, paths, file names or contents.
public struct NetworkActivityWriter: Sendable {
    public static let maxEntryBytes = 16 * 1024
    static let retentionDays = 30
    private let root: URL
    private let now: @Sendable () -> Date

    public init(root: URL, now: @escaping @Sendable () -> Date = Date.init) {
        self.root = root
        self.now = now
    }

    public enum WriteError: Error, Equatable { case tooLarge, io(Int32) }

    public func append(accountId: String, entry: [String: Any]) throws {
        let line = try JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys])
        guard line.count + 1 <= Self.maxEntryBytes else { throw WriteError.tooLarge }
        let directory = root.appendingPathComponent(Self.encodeURIComponent(accountId), isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        _ = chmod(directory.path, 0o700)
        let day = Self.day(now())
        prune(directory, today: now())
        let path = directory.appendingPathComponent("network-\(day).jsonl").path
        let fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw WriteError.io(errno) }
        defer { close(fd) }
        _ = fchmod(fd, 0o600)
        var bytes = line
        bytes.append(0x0a)
        let written = bytes.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
        guard written == bytes.count else { throw WriteError.io(errno) }
    }

    static func day(_ date: Date) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    /// JavaScript `encodeURIComponent`, so the directory equals the harness's.
    static func encodeURIComponent(_ value: String) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    private func prune(_ directory: URL, today: Date) {
        let cutoff = Self.day(today.addingTimeInterval(-Double(Self.retentionDays) * 86_400))
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasPrefix("network-") && name.hasSuffix(".jsonl") {
            let day = String(name.dropFirst("network-".count).dropLast(".jsonl".count))
            if day.count == 10, day < cutoff { try? FileManager.default.removeItem(at: directory.appendingPathComponent(name)) }
        }
    }
}
