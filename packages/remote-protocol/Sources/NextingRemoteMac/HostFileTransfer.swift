#if os(macOS)
    import AppKit
    import Foundation
    import NextingRemoteProtocol

    /// One finished controller task, for the host's system notification.
    /// Cancelled tasks never produce one.
    public struct HostFileTransferTaskFinished: Equatable, Sendable {
        public let task: UUID
        /// `.toHost`: this Mac received (已接收); `.fromHost`: it sent (已发送).
        public let direction: RemoteFileHostDirection
        /// Host-observed operation kind (`upload`, `download`, `delete`, etc.).
        public let action: RemoteFileHostAuditEvent.Action
        public let ok: Int
        public let failed: Int
        /// Task (top-level item) name.
        public let name: String
        public let count: Int
        /// 存放路径 (received) or the source folder (sent/deleted); 打开所在文件夹 target.
        public let directory: URL

        /// `receiveDirectory` stands in for an empty `dir` (a phone sending
        /// from 此电脑 omits the destination, so files land there).
        public init(_ end: RemoteFileTaskEnd, receiveDirectory: URL? = nil) {
            task = end.task
            direction = end.direction
            action = end.direction == .toHost ? .upload : .download
            ok = end.ok
            failed = end.failed
            name = end.name
            count = end.count
            directory = end.dir.isEmpty
                ? (receiveDirectory ?? HostFileReceiveDirectory.current())
                : URL(fileURLWithPath: end.dir, isDirectory: true)
        }

        public init(
            task: UUID,
            direction: RemoteFileHostDirection,
            action: RemoteFileHostAuditEvent.Action,
            ok: Int,
            failed: Int,
            name: String,
            count: Int,
            directory: URL
        ) {
            self.task = task
            self.direction = direction
            self.action = action
            self.ok = ok
            self.failed = failed
            self.name = name
            self.count = count
            self.directory = directory
        }
    }

    /// Local 30-day metadata-only audit log for host-side `file.transfer.v2`
    /// activity. Writes POSIX `0600` JSONL records without file contents.
    public final class HostFileTransferAuditLog: @unchecked Sendable {
        public static let defaultRetentionDays = 30
        public static let defaultMaxBytes = 2 * 1024 * 1024

        private let fileURL: URL
        private let retentionMs: Int64
        private let maxBytes: Int
        private let nowMs: @Sendable () -> Int64
        private let lock = NSLock()
        private let encoder: JSONEncoder = {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            return encoder
        }()
        private var writesSincePrune = 0

        public init(
            fileURL: URL,
            retentionDays: Int = defaultRetentionDays,
            maxBytes: Int = defaultMaxBytes,
            nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1_000) }
        ) {
            self.fileURL = fileURL
            self.retentionMs = Int64(max(1, retentionDays)) * 86_400_000
            self.maxBytes = max(4_096, maxBytes)
            self.nowMs = nowMs
        }

        public func record(_ event: RemoteFileHostAuditEvent) {
            guard let line = try? encoder.encode(event) else { return }
            lock.withLock {
                let manager = FileManager.default
                let dir = fileURL.deletingLastPathComponent()
                try? manager.createDirectory(
                    at: dir,
                    withIntermediateDirectories: true,
                    attributes: [.posixPermissions: 0o700]
                )
                if !manager.fileExists(atPath: fileURL.path) {
                    _ = manager.createFile(
                        atPath: fileURL.path,
                        contents: nil,
                        attributes: [.posixPermissions: 0o600]
                    )
                }
                if let handle = try? FileHandle(forWritingTo: fileURL) {
                    defer { try? handle.close() }
                    _ = try? handle.seekToEnd()
                    var payload = line
                    payload.append(0x0A)
                    try? handle.write(contentsOf: payload)
                }
                try? manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
                writesSincePrune += 1
                let size = (try? manager.attributesOfItem(atPath: fileURL.path)[.size] as? NSNumber)?.intValue ?? 0
                if writesSincePrune >= 64 || size > maxBytes {
                    writesSincePrune = 0
                    pruneLocked()
                }
            }
        }

        public func prune() {
            lock.withLock { pruneLocked() }
        }

        public func recentEvents(limit: Int = 200) -> [RemoteFileHostAuditEvent] {
            guard limit > 0 else { return [] }
            return lock.withLock {
                guard let data = try? Data(contentsOf: fileURL), !data.isEmpty else { return [] }
                let cutoff = nowMs() - retentionMs
                let decoder = JSONDecoder()
                let lines = data.split(separator: 0x0A)
                var events: [RemoteFileHostAuditEvent] = []
                for raw in lines {
                    guard let event = try? decoder.decode(RemoteFileHostAuditEvent.self, from: Data(raw)),
                        event.timestampMs >= cutoff
                    else { continue }
                    events.append(event)
                }
                return events.count <= limit ? events : Array(events.suffix(limit))
            }
        }

        private func pruneLocked() {
            guard let data = try? Data(contentsOf: fileURL), !data.isEmpty else { return }
            let cutoff = nowMs() - retentionMs
            let decoder = JSONDecoder()
            var kept: [Data] = []
            for raw in data.split(separator: 0x0A) {
                let slice = Data(raw)
                guard let event = try? decoder.decode(RemoteFileHostAuditEvent.self, from: slice),
                    event.timestampMs >= cutoff
                else { continue }
                kept.append(slice)
            }
            var totalBytes = 0
            var trimmed: [Data] = []
            for slice in kept.reversed() {
                let lineBytes = slice.count + 1
                if totalBytes + lineBytes > maxBytes, !trimmed.isEmpty { break }
                trimmed.append(slice)
                totalBytes += lineBytes
            }
            trimmed.reverse()
            var output = Data(capacity: totalBytes)
            for slice in trimmed {
                output.append(slice)
                output.append(0x0A)
            }
            try? output.write(to: fileURL, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        }
    }

    /// Host-autonomous task notification coordinator. Guarantees the Mac owner
    /// is notified on uploads, downloads, and deletes even if a controller
    /// omits `taskEnd`, while deduplicating when `taskEnd` arrives normally.
    final class HostFileTransferActivityCoordinator: @unchecked Sendable {
        private struct PendingSummary {
            let task: UUID
            let direction: RemoteFileHostDirection
            let action: RemoteFileHostAuditEvent.Action
            var ok: Int
            var failed: Int
            let name: String
            let directory: URL
            var timer: Task<Void, Never>?
        }

        private let lock = NSLock()
        private let fallbackDelay: Duration
        private let receiveDirectory: @Sendable () -> URL
        private let onTaskFinished: @Sendable (HostFileTransferTaskFinished) -> Void
        private var pending: [UUID: PendingSummary] = [:]
        private var notifiedOrder: [UUID] = []
        private var notified: Set<UUID> = []

        init(
            fallbackDelay: Duration = .milliseconds(1_500),
            receiveDirectory: @escaping @Sendable () -> URL,
            onTaskFinished: @escaping @Sendable (HostFileTransferTaskFinished) -> Void
        ) {
            self.fallbackDelay = fallbackDelay
            self.receiveDirectory = receiveDirectory
            self.onTaskFinished = onTaskFinished
        }

        func handleControllerTaskEnd(_ end: RemoteFileTaskEnd) {
            let shouldEmit: Bool = lock.withLock {
                if let entry = pending.removeValue(forKey: end.task) {
                    entry.timer?.cancel()
                }
                guard !notified.contains(end.task) else { return false }
                markNotifiedLocked(end.task)
                return true
            }
            guard shouldEmit else { return }
            onTaskFinished(HostFileTransferTaskFinished(end, receiveDirectory: receiveDirectory()))
        }

        func handleHostAudit(_ event: RemoteFileHostAuditEvent) {
            guard event.outcome == .ok else { return }
            guard event.action == .upload || event.action == .download || event.action == .delete else { return }
            let taskID = event.taskID ?? UUID()
            let direction: RemoteFileHostDirection = event.action == .download ? .fromHost : .toHost
            let url = event.path.isEmpty ? receiveDirectory() : URL(fileURLWithPath: event.path)
            let name = url.lastPathComponent.isEmpty ? event.path : url.lastPathComponent
            let directory = event.path.isEmpty ? receiveDirectory() : url.deletingLastPathComponent()
            let delay = event.action == .delete ? min(fallbackDelay, .milliseconds(300)) : fallbackDelay

            lock.withLock {
                guard !notified.contains(taskID) else { return }
                var summary = pending[taskID] ?? PendingSummary(
                    task: taskID,
                    direction: direction,
                    action: event.action,
                    ok: 0,
                    failed: 0,
                    name: name,
                    directory: directory,
                    timer: nil
                )
                summary.ok += 1
                summary.timer?.cancel()
                summary.timer = Task { [weak self] in
                    try? await Task.sleep(for: delay)
                    guard !Task.isCancelled else { return }
                    self?.flushAutonomous(taskID: taskID)
                }
                pending[taskID] = summary
            }
        }

        private func flushAutonomous(taskID: UUID) {
            let finished: HostFileTransferTaskFinished? = lock.withLock {
                guard let summary = pending.removeValue(forKey: taskID) else { return nil }
                guard !notified.contains(taskID) else { return nil }
                markNotifiedLocked(taskID)
                return HostFileTransferTaskFinished(
                    task: summary.task,
                    direction: summary.direction,
                    action: summary.action,
                    ok: summary.ok,
                    failed: summary.failed,
                    name: summary.name,
                    count: summary.ok + summary.failed,
                    directory: summary.directory
                )
            }
            if let finished {
                onTaskFinished(finished)
            }
        }

        private func markNotifiedLocked(_ taskID: UUID) {
            notified.insert(taskID)
            notifiedOrder.append(taskID)
            if notifiedOrder.count > 256 {
                let oldest = notifiedOrder.removeFirst()
                notified.remove(oldest)
            }
        }
    }

    /// 设置 → 文件传输 →「移动设备传输文件存储路径」: where files without a
    /// destination (phones, v1 controllers) land. Default `~/Downloads/Nexting`.
    public enum HostFileReceiveDirectory {
        public static let defaultsKey = "nexting.fileTransfer.receiveDirectory"

        public static func current(
            defaults: UserDefaults = .standard, home: URL = FileManager.default.homeDirectoryForCurrentUser
        ) -> URL {
            // A stored folder that is now forbidden (system tree, app bundle)
            // falls back to the default instead of receiving there.
            if let path = defaults.string(forKey: defaultsKey), path.hasPrefix("/") {
                let url = URL(fileURLWithPath: path, isDirectory: true)
                if !RemoteLocalFileSystem.isForbiddenWriteDirectory(url, home: home) { return url }
            }
            return HostFileTransfer.destination(home: home)
        }

        /// Exists, is a directory, is writable and is not inside a system tree
        /// or app bundle (「该文件夹不可写，请选择其他路径。」).
        public static func validate(_ url: URL) -> RemoteFileTransferFailure? {
            if RemoteLocalFileSystem.isForbiddenWriteDirectory(url) { return .forbidden }
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory) else { return .notFound }
            guard isDirectory.boolValue else { return .notFound }
            guard FileManager.default.isWritableFile(atPath: url.path) else { return .permissionDenied }
            return nil
        }

        public static func set(_ url: URL, defaults: UserDefaults = .standard) throws {
            if let failure = validate(url) { throw failure }
            defaults.set(url.standardizedFileURL.path, forKey: defaultsKey)
        }

        public static func reset(defaults: UserDefaults = .standard) {
            defaults.removeObject(forKey: defaultsKey)
        }
    }

    /// One per session. Batch adjacent saves without waiting for the notification
    /// timer or accepting a display path from the controller.
    @MainActor
    final class HostUploadSelection {
        private let select: @MainActor @Sendable ([URL]) -> Void
        private var pending: [URL] = []

        nonisolated init(select: @escaping @MainActor @Sendable ([URL]) -> Void = {
            reveal($0, selectFile: { path, parent in
                NSWorkspace.shared.selectFile(path, inFileViewerRootedAtPath: parent)
            }, selectBatch: { NSWorkspace.shared.activateFileViewerSelecting($0) })
        }) {
            self.select = select
        }

        // For one drop request a viewer rooted in the actual destination. The
        // batch API alone may reuse a window the controller cannot see and
        // gives no indication that Finder rejected the request.
        static func reveal(
            _ urls: [URL],
            selectFile: (String, String) -> Bool,
            selectBatch: ([URL]) -> Void
        ) {
            guard let file = urls.first else { return }
            if urls.count == 1 {
                let accepted = selectFile(file.path, file.deletingLastPathComponent().path)
                HostDiag.log("file Finder selection accepted=\(accepted)")
                if accepted { return }
            }
            selectBatch(urls)
            HostDiag.log("file Finder selection requested count=\(urls.count)")
        }

        func enqueue(_ url: URL) {
            pending.append(url)
            guard pending.count == 1 else { return }
            Task { [self] in
                try? await Task.sleep(for: .milliseconds(150))
                let urls = pending
                pending.removeAll()
                select(urls)
            }
        }
    }

    /// Host side of peer-to-peer file transfer. Received files land in
    /// `~/Downloads/Nexting`; the controller may browse Downloads, Desktop and
    /// Documents (macOS privacy consent still applies to the host process).
    public enum HostFileTransfer {
        public static func destination(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
            home.appendingPathComponent("Downloads/Nexting", isDirectory: true)
        }

        public static func partials(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
            destination(home: home).appendingPathComponent(".nexting-partial", isDirectory: true)
        }

        /// v2 partial/done index (no privacy-protected folder involved).
        public static func taskPartials(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
            home.appendingPathComponent("Library/Application Support/\(RemoteProductIdentity.applicationSupportName)/FileTransfer/receiving", isDirectory: true)
        }

        /// Local 30-day host-autonomous metadata audit log (`0600` JSONL).
        public static func auditLogURL(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
            home.appendingPathComponent("Library/Application Support/\(RemoteProductIdentity.applicationSupportName)/FileTransfer/host-audit.jsonl")
        }

        /// One engine per claimed session; partials outlive it so a
        /// reconnecting controller resumes from the stored offset.
        public static func makeEngine(
            home: URL = FileManager.default.homeDirectoryForCurrentUser,
            receiveDirectory: URL? = nil
        ) -> RemoteFileTransferEngine {
            // No disk access here: Downloads is privacy-protected, and most
            // sessions never transfer a file. The engine purges expired
            // partials lazily on its first incoming offer.
            RemoteFileTransferEngine(
                role: .host(
                    browser: RemoteFileSystemBrowser.userFolders(home: home),
                    reveal: { url in
                        Task { @MainActor in NSWorkspace.shared.activateFileViewerSelecting([url]) }
                    }
                ),
                storage: .init(destination: receiveDirectory ?? destination(home: home), partials: partials(home: home)),
                onDiagnostic: { diagnostic in
                    // Counters only: never names, paths or contents.
                    HostDiag.log(
                        "file transfer direction=\(diagnostic.direction.rawValue) outcome=\(diagnostic.outcome) "
                            + "bytes=\(diagnostic.bytes) resumedFrom=\(diagnostic.resumedFromBytes) "
                            + "durationMs=\(diagnostic.durationMs)"
                    )
                }
            )
        }

        /// `file.transfer.v2` host endpoint for the `file` channel. Serves v2
        /// (whole-disk browse, ops, folder tasks, pause) and forwards v1
        /// frames to an embedded v1 engine, so old controllers keep working.
        /// Attach/detach/receive exactly like the v1 engine.
        public static func makeTaskEngine(
            home: URL = FileManager.default.homeDirectoryForCurrentUser,
            defaults: UserDefaults = .standard,
            auditLog: HostFileTransferAuditLog? = nil,
            autonomousNotificationDelay: Duration = .milliseconds(1_500),
            revealUploads: Bool = false,
            onTaskFinished: @escaping @Sendable (HostFileTransferTaskFinished) -> Void = { _ in }
        ) -> RemoteFileTaskEngine {
            let receive = HostFileReceiveDirectory.current(defaults: defaults, home: home)
            let selection = revealUploads ? HostUploadSelection() : nil
            let resolvedAudit = auditLog ?? HostFileTransferAuditLog(fileURL: auditLogURL(home: home))
            let activity = HostFileTransferActivityCoordinator(
                fallbackDelay: autonomousNotificationDelay,
                receiveDirectory: { HostFileReceiveDirectory.current(home: home) },
                onTaskFinished: onTaskFinished
            )
            return RemoteFileTaskEngine(
                role: .host,
                protocolVersion: .v2,
                fileSystem: RemoteLocalFileSystem(
                    home: home,
                    defaultReceiveDirectory: {
                        // Re-read so a settings change applies to the next file.
                        HostFileReceiveDirectory.current(home: home)
                    }),
                partials: taskPartials(home: home),
                legacy: makeEngine(home: home, receiveDirectory: receive),
                onTaskEnd: { end in
                    HostDiag.log("file task end direction=\(end.direction.rawValue) ok=\(end.ok) failed=\(end.failed)")
                    activity.handleControllerTaskEnd(end)
                },
                onHostFileSaved: { url in
                    guard let selection else { return }
                    Task { @MainActor in selection.enqueue(url) }
                },
                onHostAudit: { event in
                    // Local 0600 audit file keeps metadata (path + counters); HostDiag stays path-free.
                    resolvedAudit.record(event)
                    HostDiag.log(
                        "file host audit action=\(event.action.rawValue) outcome=\(event.outcome.rawValue) "
                            + "bytes=\(event.byteCount ?? 0) reason=\(event.reason ?? "none")"
                    )
                    activity.handleHostAudit(event)
                }
            )
        }
    }
#endif
