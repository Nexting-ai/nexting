import Foundation

/// Preserve only HTTP status and bounded retry advice, never response bodies,
/// request URLs, credentials, or arbitrary error text.
public struct RemoteDiagnosticUploadFailure: Error, Sendable {
    public let statusCode: Int
    public let retryAfterSeconds: TimeInterval?

    public init(statusCode: Int, retryAfter: String? = nil, now: Date = Date()) {
        self.statusCode = statusCode
        var delay = retryAfter.flatMap(Double.init)
        if delay == nil, let retryAfter, retryAfter.count <= 128 {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
            delay = formatter.date(from: retryAfter)?.timeIntervalSince(now)
        }
        retryAfterSeconds = delay.flatMap { $0.isFinite ? min(3600, max(1, $0)) : nil }
    }
}

enum RemotePathArtifactLocalFailure: Error { case invalidFile }

struct RemotePathUploadRetry {
    struct Entry {
        let attempt: Int
        let next: TimeInterval
    }
    var entries: [String: Entry] = [:]
    var pauseUntil: TimeInterval = 0

    mutating func retain(_ keys: Set<String>) { entries = entries.filter { keys.contains($0.key) } }
    func canAttempt(_ key: String, now: TimeInterval) -> Bool {
        now >= pauseUntil && now >= (entries[key]?.next ?? 0)
    }
    mutating func failed(_ key: String, error: Error, now: TimeInterval) -> (attempt: Int, delay: TimeInterval) {
        let attempt = min(16, (entries[key]?.attempt ?? 0) + 1)
        let status = (error as? RemoteDiagnosticUploadFailure)?.statusCode
        let permanent = status.map { [400, 404, 409, 410, 413, 422].contains($0) }
            ?? (error is DecodingError || error is RemotePathArtifactLocalFailure)
        let delay: TimeInterval = permanent ? 86400 : max(
            min(300, 5 * pow(2, Double(attempt - 1))),
            (error as? RemoteDiagnosticUploadFailure)?.retryAfterSeconds ?? 0
        )
        // Auth/endpoint-wide throttling must not fan out across queued files.
        if status == 401 || status == 403 { pauseUntil = now + max(30, delay) }
        if status == 429 { pauseUntil = now + delay }
        if entries[key] != nil || entries.count < 512 {
            entries[key] = .init(attempt: attempt, next: now + delay)
        } else {
            pauseUntil = now + 300
        }
        return (attempt, delay)
    }
}
