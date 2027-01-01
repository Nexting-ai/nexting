import Foundation
import NextingRemoteProtocol

/// Keyed Glass selection only. Observation stays mode-only; this runs on an
/// explicit picker tap and never walks titles, transcripts or the catalog.
public enum HostCursorSessionStore: Sendable {
    public static func read(from database: URL) -> (
        selectedAgent: String, composerValue: String, isSubagent: Int
    )? {
        guard isSafeDatabase(database) else { return nil }
        let sql = """
            SELECT i.value AS selectedAgent, h.value AS composerValue, h.isSubagent AS isSubagent
            FROM ItemTable i
            JOIN composerHeaders h ON lower(h.composerId) = lower(i.value)
            WHERE i.key = 'cursor/glass.selectedAgent'
            LIMIT 1;
            """
        guard let row = jsonRow(database: database, sql: sql),
            let selected = string(row["selectedAgent"]), UUID(uuidString: selected) != nil,
            selected != "empty-state-draft", selected != "new",
            let composer = string(row["composerValue"]), !composer.isEmpty
        else { return nil }
        return (selected, composer, int(row["isSubagent"]))
    }

    private static func isSafeDatabase(_ url: URL) -> Bool {
        let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        return values?.isRegularFile == true && values?.isSymbolicLink != true
    }

    private static func jsonRow(database: URL, sql: String) -> [String: Any]? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/sqlite3")
        // `.timeout` lets SQLite ride out a transient writer lock instead of
        // failing the one-shot read outright; the watchdog below still bounds it.
        process.arguments = ["-readonly", "-batch", "-json", "-cmd", ".timeout 1500", database.path, sql]
        // Temp files, never pipes: a composer header larger than the 64KB pipe
        // buffer otherwise blocks the writer until the watchdog kills it.
        let outURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("cursor-store-\(UUID().uuidString)")
        let errURL = outURL.appendingPathExtension("err")
        defer {
            try? FileManager.default.removeItem(at: outURL)
            try? FileManager.default.removeItem(at: errURL)
        }
        let fileAttrs: [FileAttributeKey: Any] = [.posixPermissions: 0o600]
        guard FileManager.default.createFile(atPath: outURL.path, contents: nil, attributes: fileAttrs),
            FileManager.default.createFile(atPath: errURL.path, contents: nil, attributes: fileAttrs),
            let outHandle = try? FileHandle(forWritingTo: outURL),
            let errHandle = try? FileHandle(forWritingTo: errURL)
        else {
            HostDiag.log("cursor store outcome=spawn_failed")
            return nil
        }
        process.standardOutput = outHandle
        process.standardError = errHandle
        let began = Date()
        do { try process.run() } catch {
            try? outHandle.close()
            try? errHandle.close()
            HostDiag.log("cursor store outcome=spawn_failed")
            return nil
        }
        // SIGKILL backstop keeps waitUntilExit bounded if sqlite ignores SIGTERM.
        let watchdog = DispatchWorkItem { if process.isRunning { process.terminate() } }
        let hardKill = DispatchWorkItem {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        let watchdogQueue = DispatchQueue.global(qos: .userInitiated)
        watchdogQueue.asyncAfter(deadline: .now() + 2.0, execute: watchdog)
        watchdogQueue.asyncAfter(deadline: .now() + 2.5, execute: hardKill)
        process.waitUntilExit()
        watchdog.cancel()
        hardKill.cancel()
        try? outHandle.close()
        try? errHandle.close()
        if process.terminationReason == .uncaughtSignal {
            let ms = Int(Date().timeIntervalSince(began) * 1000)
            HostDiag.log("cursor store outcome=deadline_killed elapsedMs=\(ms)")
            return nil
        }
        guard process.terminationStatus == 0 else {
            HostDiag.log(
                "cursor store outcome=exit_\(process.terminationStatus) stderr=\(errHead(errURL))")
            return nil
        }
        guard let data = try? Data(contentsOf: outURL), !data.isEmpty else {
            HostDiag.log("cursor store outcome=empty")
            return nil
        }
        guard data.count <= 256_000 else {
            HostDiag.log("cursor store outcome=oversize bytes=\(data.count)")
            return nil
        }
        guard let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            HostDiag.log("cursor store outcome=bad_json bytes=\(data.count)")
            return nil
        }
        guard rows.count == 1 else {
            HostDiag.log("cursor store outcome=row_count_\(rows.count)")
            return nil
        }
        return rows[0]
    }

    private static func errHead(_ url: URL) -> String {
        guard let data = try? Data(contentsOf: url) else { return "" }
        return String(decoding: data.prefix(160), as: UTF8.self)
            .replacingOccurrences(of: "\n", with: " ")
    }

    private static func string(_ value: Any?) -> String? {
        if let text = value as? String {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        return nil
    }

    private static func int(_ value: Any?) -> Int {
        if let number = value as? Int { return number }
        if let number = value as? NSNumber { return number.intValue }
        if let text = value as? String, let number = Int(text) { return number }
        return 0
    }
}

/// An explicit user operation, never a periodic probe.
public actor HostCursorSessionResolver {
    public static let shared = HostCursorSessionResolver()
    private var busy = false

    public static var defaultDatabase: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
            "Library/Application Support/Cursor/User/globalStorage/state.vscdb")
    }

    public func read(
        context: RemoteAgentContext,
        database: URL? = nil,
        isCurrent: @Sendable () async -> Bool
    ) async -> RemoteAgentContext? {
        let began = ContinuousClock.now
        var outcome = "ineligible"
        defer {
            let duration = began.duration(to: .now)
            let ms = duration.components.seconds * 1000
                + duration.components.attoseconds / 1_000_000_000_000_000
            HostDiag.log("agent resolution cursor outcome=\(outcome) elapsedMs=\(ms)")
        }
        guard !busy, context.engine == .cursor, context.sessionId == nil,
            context.surfaceId.hasPrefix("app-")
        else { return nil }
        busy = true
        defer { busy = false }
        outcome = "foreground_changed"
        guard await isCurrent() else { return nil }
        outcome = "storage_unavailable"
        let store = database ?? Self.defaultDatabase
        // The store read blocks on a subprocess watchdog (up to ~2.5s); keep
        // that wait off this actor's cooperative-pool thread.
        let row = await Task.detached(priority: .userInitiated) {
            HostCursorSessionStore.read(from: store)
        }.value
        guard let row else { return nil }
        outcome = "unverified_composer"
        guard await isCurrent(),
            let sessionId = RemoteCursorSessionPolicy.resolvedSessionId(
                selectedAgent: row.selectedAgent, composerValue: row.composerValue,
                isSubagent: row.isSubagent, sourceDeviceId: context.sourceDeviceId)
        else { return nil }
        outcome = "resolved"
        return .init(
            engine: .cursor, sourceDeviceId: context.sourceDeviceId, displayId: context.displayId,
            surfaceId: context.surfaceId, sessionId: sessionId)
    }
}
