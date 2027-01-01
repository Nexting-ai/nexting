import Foundation
import NextingRemoteProtocol

/// Local diagnostic history only. Never a command queue or a source of session
/// authorization. One bounded snapshot is written off the calling executor.
public final class HostSessionDiagnosticJournal: @unchecked Sendable {
    public struct Entry: Codable, Equatable, Sendable {
        public let sessionId: String
        public let hostId: String
        public var state: String
        public var pathType: String?
        public var closeReason: String?
        public var updatedAt: Date
    }

    public static let maximumEntries = 32
    public static let maximumBytes = 65_536
    private static let retention: TimeInterval = 7 * 24 * 60 * 60
    private static let paths = Set([RemoteTransportPath.lan, .p2p, .relay, .tcpFallback].map(\.rawValue))
    private let url: URL
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "ai.nexting.remote-session-diagnostics", qos: .utility)
    private var entries: [Entry]
    private var writeScheduled = false
    private let presence: ActivePresence?

    public init(url: URL, now: Date = Date(), presenceURL: URL? = nil) {
        self.url = url
        presence = presenceURL.map { ActivePresence(url: $0) }
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let data = size <= Self.maximumBytes ? try? Data(contentsOf: url) : nil
        let decoded = data.flatMap { try? JSONDecoder().decode([Entry].self, from: $0) } ?? []
        entries = Array(decoded.filter {
            Self.valid($0) && now.timeIntervalSince($0.updatedAt) <= Self.retention
        }.suffix(Self.maximumEntries)).map {
            var entry = $0
            if entry.state != "closed" {
                // Process exit itself was not observed. Preserve uncertainty;
                // never claim a network failure or rewrite the Cloud ledger.
                entry.state = "interrupted"
                entry.closeReason = "host_process_interrupted"
            }
            return entry
        }
    }

    public static func applicationSupport() -> HostSessionDiagnosticJournal {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("Nexting/remote-host")
        return .init(
            url: dir.appendingPathComponent("session-diagnostics.json"),
            presenceURL: dir.appendingPathComponent(ActivePresence.fileName)
        )
    }

    public func record(
        sessionId: String, hostId: String, state: String? = nil,
        pathType: String? = nil, closeReason: String? = nil, now: Date = Date()
    ) {
        guard UUID(uuidString: sessionId) != nil, UUID(uuidString: hostId) != nil,
            state.map({ ["signaling", "streaming", "connected", "reconnecting", "closed"].contains($0) }) ?? true,
            pathType.map(Self.paths.contains) ?? true,
            closeReason.map(Self.safeCode) ?? true
        else { return }
        let schedule = lock.withLock {
            entries.removeAll { now.timeIntervalSince($0.updatedAt) > Self.retention }
            let index = entries.firstIndex { $0.sessionId == sessionId && $0.hostId == hostId }
            var entry = index.map { entries[$0] } ?? Entry(
                sessionId: sessionId, hostId: hostId, state: "signaling", updatedAt: now
            )
            guard entry.state != "closed" else { return false }
            if let state { entry.state = state }
            if let pathType { entry.pathType = pathType }
            if let closeReason { entry.closeReason = closeReason }
            entry.updatedAt = now
            presence?.set(entry.sessionId, active: entry.state != "closed")
            if let index { entries.remove(at: index) }
            entries.append(entry)
            if entries.count > Self.maximumEntries { entries.removeFirst(entries.count - Self.maximumEntries) }
            guard !writeScheduled else { return false }
            writeScheduled = true
            return true
        }
        guard schedule else { return }
        // Batch same-transition changes. No permanent timer, no per-frame IO.
        queue.asyncAfter(deadline: .now() + .milliseconds(250)) { [self] in persist() }
    }

    public func snapshot() -> [Entry] { lock.withLock { entries } }

    /// Test/support flush; production readiness and teardown never await disk.
    public func flush() async {
        await withCheckedContinuation { continuation in
            queue.async { [self] in
                persist()
                continuation.resume()
            }
        }
    }

    private func persist() {
        let snapshot = lock.withLock {
            writeScheduled = false
            return entries
        }
        do {
            let data = try JSONEncoder().encode(snapshot)
            guard data.count <= Self.maximumBytes else { return }
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try data.write(to: url, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        } catch {
            // Best effort diagnostics cannot fail a remote session. No retry
            // loop on full/read-only disk; the next state change may try again.
        }
    }

    private static func safeCode(_ code: String) -> Bool {
        !code.isEmpty && code.utf8.count <= 64 && code.utf8.allSatisfy {
            (97...122).contains($0) || (48...57).contains($0) || $0 == 95
        }
    }

    private static func valid(_ entry: Entry) -> Bool {
        UUID(uuidString: entry.sessionId) != nil && UUID(uuidString: entry.hostId) != nil
            && ["signaling", "streaming", "connected", "reconnecting", "closed", "interrupted"].contains(entry.state)
            && (entry.pathType.map(Self.paths.contains) ?? true)
            && (entry.closeReason.map(safeCode) ?? true)
    }
}

/// Local "a controller session is live" signal for install scripts. Written
/// atomically with a freshness timestamp refreshed while any session is open;
/// removed when none is. Readers treat `updatedAt` older than 30s as inactive,
/// so a crashed host never blocks forever. Never an authorization source.
final class ActivePresence: @unchecked Sendable {
    static let fileName = "active-session.json"
    private let url: URL
    private let lock = NSLock()
    private var ids = Set<String>()
    private var timer: DispatchSourceTimer?
    private let queue = DispatchQueue(label: "ai.nexting.remote-active-presence", qos: .utility)

    init(url: URL) { self.url = url }

    func set(_ id: String, active: Bool) {
        let (changed, empty) = lock.withLock { () -> (Bool, Bool) in
            let changed = active ? ids.insert(id).inserted : ids.remove(id) != nil
            return (changed, ids.isEmpty)
        }
        guard changed else { return }
        queue.async { [self] in
            if empty {
                lock.withLock { timer?.cancel(); timer = nil }
                try? FileManager.default.removeItem(at: url)
                return
            }
            write()
            lock.withLock {
                guard timer == nil else { return }
                let t = DispatchSource.makeTimerSource(queue: queue)
                t.schedule(deadline: .now() + 10, repeating: 10)
                t.setEventHandler { [weak self] in self?.write() }
                t.resume()
                timer = t
            }
        }
    }

    private func write() {
        let count = lock.withLock { ids.count }
        guard count > 0 else { return }
        let body = "{\"updatedAt\":\(Int(Date().timeIntervalSince1970)),\"sessions\":\(count)}"
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        try? Data(body.utf8).write(to: url, options: .atomic)
    }
}
