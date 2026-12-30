import CryptoKit
import Foundation

public enum RemoteFileTaskRole: Sendable {
    /// Owns the task list (UI), browses the host, uploads and downloads.
    case controller
    /// Serves `ls`/ops/`scan`/`get`, receives `put`s, posts `taskEnd`.
    case host
}

/// Host-observed file-transfer event emitted autonomously by the host engine
/// regardless of whether the controller sends `taskEnd`. Metadata only — never
/// file contents.
public struct RemoteFileHostAuditEvent: Codable, Equatable, Sendable {
    public enum Action: String, Codable, Equatable, Sendable {
        case upload
        case download
        case delete
        case rename
        case mkdir
        case browse
    }

    public enum Outcome: String, Codable, Equatable, Sendable {
        case ok
        case failed
        case denied
    }

    public let timestampMs: Int64
    public let action: Action
    public let outcome: Outcome
    public let path: String
    public let byteCount: UInt64?
    public let reason: String?
    public let taskID: UUID?

    public init(
        timestampMs: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        action: Action,
        outcome: Outcome,
        path: String,
        byteCount: UInt64? = nil,
        reason: String? = nil,
        taskID: UUID? = nil
    ) {
        self.timestampMs = timestampMs
        self.action = action
        self.outcome = outcome
        self.path = path
        self.byteCount = byteCount
        self.reason = reason
        self.taskID = taskID
    }
}

public struct RemoteFileTaskEngineConfiguration: Sendable {
    public var maximumRunningTasksPerDirection = 2
    /// Host: simultaneous incoming files across controllers' tasks.
    public var maximumConcurrentIncoming = 8
    /// `put` → `accept`, `get` → `put`.
    public var replyTimeout: Duration = .seconds(90)
    /// No byte progress while streaming / waiting for the verdict.
    public var stallTimeout: Duration = .seconds(60)
    /// `ls`, `mkdir`, `rename`, `delete`, `exists`, `scan`.
    public var requestTimeout: Duration = .seconds(60)
    /// UI refresh sampling (spec: 0.3 s).
    public var progressInterval: Duration = .milliseconds(300)
    /// `hashing` keepalive period while re-hashing a resume prefix.
    public var hashingKeepaliveInterval: Duration = RemoteFileTransferLimits.hashingKeepaliveInterval
    /// Host: an incoming file with no byte (or `hashing`) progress for this
    /// long is closed; its partial stays for a later resume.
    public var incomingIdleTimeout: Duration = .seconds(120)
    /// Test hook: extra time spent before every resume prefix re-hash.
    var prefixHashDelay: Duration = .zero
    public var availableCapacity: @Sendable (URL) -> UInt64? = RemoteFileTransferStorage.volumeAvailableCapacity

    public init() {}
}

/// `file.transfer.v2` endpoint. One engine per side of
/// a `file` channel; frames are processed strictly in order.
///
/// Why a separate engine: v1 is offer-based (whole-file pre-hash, fixed
/// destination, one stream), v2 is task-based (put/get, folders, pause,
/// incremental hash). Keeping `RemoteFileTransferEngine` untouched keeps v1
/// peers byte- and behaviour-identical. A v2 host forwards every v1 frame to
/// its embedded v1 engine; a controller in `.v1` mode drives an embedded v1
/// controller engine behind the same task API (degraded capabilities).
public actor RemoteFileTaskEngine {
    public typealias FrameSender = @Sendable (Data) async throws -> Void
    public typealias ChangeHandler = @Sendable ([RemoteFileTask]) -> Void
    public typealias TaskEndHandler = @Sendable (RemoteFileTaskEnd) -> Void
    public typealias HostAuditHandler = @Sendable (RemoteFileHostAuditEvent) -> Void

    enum Reply: Sendable {
        case accepted(UInt64)
        case put(RemoteFilePut)
        case skipped
        case rejected(RemoteFileTransferFailure)
        case done(String)
        case failed(RemoteFileTransferFailure)
        case paused
        case cancelled
        case linkLost
        case timeout
    }

    enum OpReply: Sendable {
        case page(RemoteFilePage)
        case opDone(String?)
        case existing([String])
        case scan(RemoteFileScanPage)
    }

    enum FileOutcome: Sendable {
        case done(String)
        case skipped
        case failed(RemoteFileTransferFailure)
        /// The peer cancelled / paused this file's live run.
        case peerCancelled
        case peerPaused
        /// Local pause/cancel or link loss already moved the task.
        case interrupted

        var isPeerCancel: Bool {
            if case .peerCancelled = self { true } else { false }
        }
    }

    private enum SendOutcome { case sent, linkLost }

    enum PrepareOutcome: Sendable {
        case accepted(Incoming)
        case skipped
        case done(String)
        case rejected(RemoteFileTransferFailure)
    }

    struct Incoming: @unchecked Sendable {
        let id: UUID
        let put: RemoteFilePut
        let directory: URL
        let partURL: URL
        var handle: FileHandle?
        var hasher: SHA256
        var expected: UInt64
        var lastProgress: ContinuousClock.Instant
        /// Controller downloads: the owning task.
        var task: UUID?
    }

    struct PartialMeta: Codable {
        let part: String
        let size: UInt64
        let modifiedMs: Int64
        let createdMs: Int64
    }

    struct DoneMeta: Codable {
        let path: String
        let size: UInt64
        let modifiedMs: Int64
        let savedName: String
    }

    public nonisolated let role: RemoteFileTaskRole
    public nonisolated let protocolVersion: RemoteFileTransferProtocolVersion
    public nonisolated let capabilities: RemoteFileTransferCapabilities

    private let fileSystem: any RemoteFileSystemServing
    private let partials: URL
    private let legacy: RemoteFileTransferEngine?
    private let configuration: RemoteFileTaskEngineConfiguration
    private let onChange: ChangeHandler
    private let onTaskEnd: TaskEndHandler
    private let onHostAudit: HostAuditHandler
    private let onHostFileSaved: @Sendable (URL) -> Void

    private let inbox: AsyncStream<Data>.Continuation
    private var inboxStream: AsyncStream<Data>?
    private var inboxTask: Task<Void, Never>?
    private let outbox: AsyncStream<(RemoteFileMessage, UInt64)>.Continuation
    private var outboxStream: AsyncStream<(RemoteFileMessage, UInt64)>?
    private var outboxTask: Task<Void, Never>?
    private var attachWaiters: [CheckedContinuation<Void, Never>] = []

    private var sender: FrameSender?
    private var linkEpoch: UInt64 = 0
    private var closed = false

    // Controller task list.
    private var order: [UUID] = []
    private var taskTable: [UUID: RemoteFileTask] = [:]
    private var runners: [UUID: UUID] = [:]
    private var meters: [UUID: RemoteFileSpeedMeter] = [:]
    private var lastNotice = ContinuousClock.now
    private let clockOrigin = ContinuousClock.now
    private var legacyRoots: Set<String> = []
    private var rootTargets: Set<String> = []

    // Per-file streaming state (both roles).
    private var runs: [UUID: UUID] = [:]
    private var waiters: [UUID: Waiter] = [:]
    private var earlyReplies: [UUID: Reply] = [:]
    private var incoming: [UUID: Incoming] = [:]
    private var opWaiters: [UUID: CheckedContinuation<OpReply, Error>] = [:]
    private var partialsPurged = false
    /// Host: `put`s whose receive target is being prepared (token per put).
    /// A pause/cancel meanwhile removes the entry (tombstone).
    private var preparing: [UUID: UUID] = [:]
    private var cancelledWhilePreparing: Set<UUID> = []
    private var sweeper: Task<Void, Never>?

    struct Waiter {
        let token: UUID
        let continuation: CheckedContinuation<Reply, Never>
        let timeout: Duration
        var deadline: ContinuousClock.Instant
    }

    public init(
        role: RemoteFileTaskRole,
        protocolVersion: RemoteFileTransferProtocolVersion,
        fileSystem: any RemoteFileSystemServing,
        partials: URL,
        legacy: RemoteFileTransferEngine? = nil,
        configuration: RemoteFileTaskEngineConfiguration = .init(),
        onChange: @escaping ChangeHandler = { _ in },
        onTaskEnd: @escaping TaskEndHandler = { _ in },
        onHostFileSaved: @escaping @Sendable (URL) -> Void = { _ in },
        onHostAudit: @escaping HostAuditHandler = { _ in }
    ) {
        self.role = role
        // A host always serves v2 (and v1 through `legacy`).
        self.protocolVersion = role == .host ? .v2 : protocolVersion
        capabilities = .forVersion(self.protocolVersion)
        self.fileSystem = fileSystem
        self.partials = partials
        self.legacy = legacy
        self.configuration = configuration
        self.onChange = onChange
        self.onTaskEnd = onTaskEnd
        self.onHostAudit = onHostAudit
        self.onHostFileSaved = onHostFileSaved
        let (stream, continuation) = AsyncStream<Data>.makeStream()
        inbox = continuation
        inboxStream = stream
        let (replies, repliesContinuation) = AsyncStream<(RemoteFileMessage, UInt64)>.makeStream()
        outbox = repliesContinuation
        outboxStream = replies
    }

    deinit {
        inbox.finish()
        outbox.finish()
        inboxTask?.cancel()
        outboxTask?.cancel()
        sweeper?.cancel()
    }

    private var isLegacyController: Bool { role == .controller && protocolVersion == .v1 }

    // MARK: Link

    /// The `file` channel opened. Waiting tasks start (or resume from their partials).
    public func attach(sender: @escaping FrameSender) async {
        guard !closed else { return }
        startInboxIfNeeded()
        if self.sender != nil { interruptLink() }
        linkEpoch &+= 1
        self.sender = sender
        if role == .host { startHostMaintenance() }
        await legacy?.attach(sender: sender)
        let pending = attachWaiters
        attachWaiters.removeAll()
        for waiter in pending { waiter.resume() }
        notify()
        schedule()
    }

    /// The `file` channel closed. Partials stay; active tasks go back to
    /// `waiting` and resume on the next `attach`.
    public func detach() async {
        guard sender != nil else { return }
        linkEpoch &+= 1
        sender = nil
        interruptLink()
        await legacy?.detach()
        notify()
    }

    /// Permanent end. Unfinished tasks become `paused` (persist and resume later).
    public func close() async {
        guard !closed else { return }
        closed = true
        linkEpoch &+= 1
        sender = nil
        sweeper?.cancel()
        sweeper = nil
        interruptLink()
        for id in order where taskTable[id].map({ !$0.state.isTerminal }) == true {
            taskTable[id]?.state = .paused
        }
        let pending = attachWaiters
        attachWaiters.removeAll()
        for waiter in pending { waiter.resume() }
        inbox.finish()
        outbox.finish()
        await legacy?.close()
        notify()
    }

    public nonisolated func receive(_ data: Data) {
        inbox.yield(data)
    }

    public var isAttached: Bool { sender != nil }

    /// Session start: expired partials go (index lives outside privacy-
    /// protected folders), and stalled incoming files are swept from then on.
    private func startHostMaintenance() {
        if !partialsPurged {
            partialsPurged = true
            let partials = partials
            Task.detached(priority: .utility) { Self.purgeExpiredPartials(in: partials) }
        }
        guard sweeper == nil else { return }
        let idle = configuration.incomingIdleTimeout
        let period = min(idle / 4, .seconds(30))
        sweeper = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: period)
                guard let self, !Task.isCancelled else { return }
                await self.sweepIdleIncoming(olderThan: idle)
            }
        }
    }

    /// Closes incoming files whose sender went silent without pause/cancel
    /// (a slot would otherwise be held until `busy`). The partial stays, so
    /// a retry with the same id resumes; the sender learns `timeout`.
    func sweepIdleIncoming(olderThan idle: Duration) {
        let now = ContinuousClock.now
        for (id, record) in incoming where record.task == nil && now - record.lastProgress >= idle {
            try? record.handle?.close()
            incoming[id] = nil
            fireAndForget(.failed(id: id, reason: .timeout))
        }
    }

    private func interruptLink() {
        runs.removeAll()
        preparing.removeAll()
        resolveAllWaiters(.linkLost)
        let ops = opWaiters
        opWaiters.removeAll()
        for waiter in ops.values { waiter.resume(throwing: RemoteFileTransferFailure.connectionLost) }
        for (id, record) in incoming {
            try? record.handle?.close()
            incoming[id] = nil
        }
        guard !isLegacyController else { return failLegacyTasks() }
        for id in order where taskTable[id]?.state.isActive == true {
            taskTable[id]?.state = .waiting
            meters[id]?.reset()
        }
    }

    /// v1 has no task-level resume across links (and the next link may
    /// negotiate a different engine): unfinished v1 rows fail retryably
    /// instead of keeping a stale 进行中, and their v1 transfers are dropped
    /// so a later reattach cannot resurrect a duplicate.
    private func failLegacyTasks() {
        var orphaned: [UUID] = []
        for id in order {
            guard var task = taskTable[id], !task.state.isTerminal else { continue }
            Self.failLegacy(&task)
            taskTable[id] = task
            if let legacyID = task.legacyTransferID { orphaned.append(legacyID) }
        }
        guard !orphaned.isEmpty, let legacy else { return }
        Task {
            for legacyID in orphaned {
                await legacy.cancel(legacyID)
                await legacy.dismiss(legacyID)
            }
        }
    }

    static func failLegacy(_ task: inout RemoteFileTask) {
        task.state = .failed(.connectionLost)
        task.failedFileCount = 1
        task.bytesPerSecond = 0
        task.etaSeconds = nil
    }

    // MARK: Inbox

    private func startInboxIfNeeded() {
        if outboxTask == nil, let replies = outboxStream {
            outboxStream = nil
            outboxTask = Task { [weak self] in
                for await (message, epoch) in replies {
                    guard let self else { return }
                    _ = await self.sendMessage(message, epoch: epoch)
                }
            }
        }
        guard inboxTask == nil, let stream = inboxStream else { return }
        inboxStream = nil
        inboxTask = Task { [weak self] in
            for await data in stream {
                guard let self else { return }
                await self.waitUntilAttached()
                await self.process(data)
            }
        }
    }

    private func waitUntilAttached() async {
        guard sender == nil, !closed else { return }
        await withCheckedContinuation { attachWaiters.append($0) }
    }

    func process(_ data: Data) async {
        guard !closed else { return }
        if isLegacyController {
            legacy?.receive(data)
            return
        }
        let frame: RemoteFileFrame
        do { frame = try RemoteFileFrameCodec.decode(data) } catch { return }
        switch frame {
        case .chunk(let id, let offset, let payload):
            if incoming[id] != nil {
                receiveChunk(id: id, offset: offset, payload: payload)
            } else {
                legacy?.receive(data)
            }
        case .message(let message):
            if message.isV2Only {
                await handle(message)
            } else if let id = message.transferID, ownsTransfer(id) {
                await handle(message)
            } else {
                if case .cancel(let id) = message, role == .host { removePartial(id) }
                legacy?.receive(data)
            }
        }
    }

    private func ownsTransfer(_ id: UUID) -> Bool {
        incoming[id] != nil || runs[id] != nil || waiters[id] != nil || preparing[id] != nil
    }

    private func handle(_ message: RemoteFileMessage) async {
        switch message {
        case .accept(let id, let offset): resolveReply(id, .accepted(offset))
        case .reject(let id, let reason): resolveReply(id, .rejected(reason))
        case .skipped(let id): resolveReply(id, .skipped)
        case .done(let id, let savedName): resolveReply(id, .done(savedName))
        case .put(let put):
            if role == .host { receivePut(put) } else { resolveReply(put.id, .put(put)) }
        case .eof(let id, let digest): finishIncoming(id, digest: digest)
        // Peer pause/cancel/failed: a live run keeps its token so the
        // streaming loop (or the waiter) sees the reply and ends the file
        // terminally instead of silently dropping out.
        case .pause(let id):
            preparing[id] = nil
            if let record = incoming.removeValue(forKey: id) { try? record.handle?.close() }
            resolveReply(id, .paused)
        case .cancel(let id):
            if preparing.removeValue(forKey: id) != nil { cancelledWhilePreparing.insert(id) }
            if let record = incoming.removeValue(forKey: id) { try? record.handle?.close() }
            removePartial(id)
            resolveReply(id, .cancelled)
        case .failed(let id, let reason):
            if preparing.removeValue(forKey: id) != nil { cancelledWhilePreparing.insert(id) }
            if let record = incoming.removeValue(forKey: id) {
                try? record.handle?.close()
                removePartial(id)
            }
            resolveReply(id, .failed(reason))
        case .hashing(let id):
            extendReply(id)
            incoming[id]?.lastProgress = .now
        case .get(let id, let task, let path):
            guard role == .host else { return }
            serveGet(id: id, task: task, path: path)
        case .ls(let requestId, let path, let offset):
            serveOp(
                requestId,
                onFailure: { [weak self] reason in
                    guard reason == .forbidden else { return }
                    await self?.emitHostAudit(
                        action: .browse, outcome: .denied, path: path, reason: reason.rawValue, taskID: requestId)
                }
            ) { fs in
                let page = try fs.list(path: path, offset: offset)
                return .lsResult(requestId: requestId, path: page.path, entries: page.entries,
                    offset: page.offset, total: page.total)
            }
        case .mkdir(let requestId, let path, let name):
            let targetPath = Self.joinedPath(base: path, component: name)
            serveOp(
                requestId,
                onSuccess: { [weak self] reply in
                    let created = if case .opDone(_, let createdName) = reply { createdName ?? name } else { name }
                    await self?.emitHostAudit(
                        action: .mkdir, outcome: .ok, path: Self.joinedPath(base: path, component: created), taskID: requestId)
                },
                onFailure: { [weak self] reason in
                    await self?.emitHostAudit(
                        action: .mkdir, outcome: reason == .forbidden ? .denied : .failed, path: targetPath,
                        reason: reason.rawValue, taskID: requestId)
                }
            ) { fs in .opDone(requestId: requestId, name: try fs.makeDirectory(in: path, name: name)) }
        case .rename(let requestId, let path, let from, let to):
            let targetPath = Self.joinedPath(base: path, component: to)
            serveOp(
                requestId,
                onSuccess: { [weak self] _ in
                    await self?.emitHostAudit(action: .rename, outcome: .ok, path: targetPath, taskID: requestId)
                },
                onFailure: { [weak self] reason in
                    await self?.emitHostAudit(
                        action: .rename, outcome: reason == .forbidden ? .denied : .failed, path: targetPath,
                        reason: reason.rawValue, taskID: requestId)
                }
            ) { fs in
                try fs.rename(in: path, from: from, to: to)
                return .opDone(requestId: requestId, name: to)
            }
        case .delete(let requestId, let paths):
            serveOp(
                requestId,
                onSuccess: { [weak self] _ in
                    for deletedPath in paths.prefix(RemoteFileTransferLimits.maximumPageEntries) {
                        await self?.emitHostAudit(action: .delete, outcome: .ok, path: deletedPath, taskID: requestId)
                    }
                },
                onFailure: { [weak self] reason in
                    await self?.emitHostAudit(
                        action: .delete, outcome: reason == .forbidden ? .denied : .failed,
                        path: paths.first ?? "", reason: reason.rawValue, taskID: requestId)
                }
            ) { fs in
                try fs.delete(paths: paths)
                return .opDone(requestId: requestId, name: nil)
            }
        case .exists(let requestId, let path, let names):
            serveOp(
                requestId,
                onFailure: { [weak self] reason in
                    guard reason == .forbidden else { return }
                    await self?.emitHostAudit(
                        action: .browse, outcome: .denied, path: path, reason: reason.rawValue, taskID: requestId)
                }
            ) { fs in
                .existsResult(requestId: requestId, existing: try fs.existingNames(in: path, names: names))
            }
        case .scan(let requestId, let path, let offset):
            serveOp(
                requestId,
                onFailure: { [weak self] reason in
                    guard reason == .forbidden else { return }
                    await self?.emitHostAudit(
                        action: .browse, outcome: .denied, path: path, reason: reason.rawValue, taskID: requestId)
                }
            ) { fs in
                let page = try fs.scan(path: path, offset: offset)
                return .scanResult(requestId: requestId, items: page.items, offset: page.offset, total: page.total)
            }
        case .lsResult(let requestId, let path, let entries, let offset, let total):
            opWaiters.removeValue(forKey: requestId)?.resume(
                returning: .page(.init(path: path, entries: entries, offset: offset, total: total)))
        case .opDone(let requestId, let name):
            opWaiters.removeValue(forKey: requestId)?.resume(returning: .opDone(name))
        case .existsResult(let requestId, let existing):
            opWaiters.removeValue(forKey: requestId)?.resume(returning: .existing(existing))
        case .scanResult(let requestId, let items, let offset, let total):
            opWaiters.removeValue(forKey: requestId)?.resume(
                returning: .scan(.init(items: items, offset: offset, total: total)))
        case .opFailed(let requestId, let reason, let failedNames):
            opWaiters.removeValue(forKey: requestId)?.resume(
                throwing: RemoteFileOperationError(reason: reason, failedNames: failedNames ?? []))
        case .taskEnd(let end):
            if role == .host, end.ok + end.failed > 0 { onTaskEnd(end) }
        default:
            break
        }
    }

    // MARK: Host services

    private func serveOp(
        _ requestId: UUID,
        onSuccess: (@Sendable (RemoteFileMessage) async -> Void)? = nil,
        onFailure: (@Sendable (RemoteFileTransferFailure) async -> Void)? = nil,
        _ body: @escaping @Sendable (any RemoteFileSystemServing) throws -> RemoteFileMessage
    ) {
        guard role == .host else { return }
        let fs = fileSystem
        let epoch = linkEpoch
        Task.detached { [weak self] in
            let reply: RemoteFileMessage
            var failureReason: RemoteFileTransferFailure?
            do {
                reply = try body(fs)
            } catch let error as RemoteFileOperationError {
                failureReason = error.reason
                reply = .opFailed(requestId: requestId, reason: error.reason,
                    failedNames: error.failedNames.isEmpty ? nil : Array(error.failedNames.prefix(RemoteFileTransferLimits.maximumPageEntries)))
            } catch {
                let reason = RemoteLocalFileSystem.reason(error)
                failureReason = reason
                reply = .opFailed(requestId: requestId, reason: reason, failedNames: nil)
            }
            if let failureReason {
                await onFailure?(failureReason)
            } else {
                await onSuccess?(reply)
            }
            // An unencodable reply (oversized page, invalid name) still answers.
            let frame = (try? RemoteFileFrameCodec.encode(reply))
                ?? (try? RemoteFileFrameCodec.encode(.opFailed(requestId: requestId, reason: .protocolError, failedNames: nil)))
            guard let frame else { return }
            _ = await self?.sendEncoded(frame, epoch: epoch)
        }
    }

    private func emitHostAudit(
        action: RemoteFileHostAuditEvent.Action,
        outcome: RemoteFileHostAuditEvent.Outcome,
        path: String,
        byteCount: UInt64? = nil,
        reason: String? = nil,
        taskID: UUID? = nil
    ) {
        guard role == .host else { return }
        onHostAudit(RemoteFileHostAuditEvent(
            action: action,
            outcome: outcome,
            path: path,
            byteCount: byteCount,
            reason: reason,
            taskID: taskID
        ))
    }

    private nonisolated static func joinedPath(base: String, component: String) -> String {
        guard !base.isEmpty else { return component }
        return (base as NSString).appendingPathComponent(component)
    }

    private nonisolated static func putTargetPath(_ put: RemoteFilePut, savedName: String? = nil) -> String {
        var components = put.rel
        if let savedName, !components.isEmpty {
            components[components.count - 1] = savedName
        }
        let rel = components.joined(separator: "/")
        guard let dest = put.dest, !dest.isEmpty else { return rel }
        return rel.isEmpty ? dest : (dest as NSString).appendingPathComponent(rel)
    }

    /// Prepares off the inbox so a long resume re-hash never blocks other
    /// frames (ops, replies, pause/cancel for this very id).
    private func receivePut(_ put: RemoteFilePut) {
        if let existing = incoming.removeValue(forKey: put.id) { try? existing.handle?.close() }
        guard put.size <= RemoteFileTransferLimits.maximumV2FileBytes else {
            emitHostAudit(
                action: .upload, outcome: .failed, path: Self.putTargetPath(put),
                byteCount: put.size, reason: RemoteFileTransferFailure.protocolError.rawValue, taskID: put.task)
            return fireAndForget(.reject(id: put.id, reason: .protocolError))
        }
        guard preparing[put.id] == nil, incoming.count + preparing.count < configuration.maximumConcurrentIncoming else {
            emitHostAudit(
                action: .upload, outcome: .failed, path: Self.putTargetPath(put),
                byteCount: put.size, reason: RemoteFileTransferFailure.busy.rawValue, taskID: put.task)
            return fireAndForget(.reject(id: put.id, reason: .busy))
        }
        let token = UUID()
        preparing[put.id] = token
        let epoch = linkEpoch
        let keepalive = !put.isDirectory && Self.hasPartialMeta(put.id, in: partials)
        Task { [weak self] in
            guard let self else { return }
            let outcome = await self.withHashingKeepalive(keepalive ? put.id : nil, epoch: epoch) {
                await self.prepareIncoming(put)
            }
            await self.completePut(put, token: token, epoch: epoch, outcome: outcome)
        }
    }

    private func completePut(_ put: RemoteFilePut, token: UUID, epoch: UInt64, outcome: PrepareOutcome) {
        let cancelled = cancelledWhilePreparing.remove(put.id) != nil
        guard epoch == linkEpoch, preparing[put.id] == token else {
            // Link lost, or paused/cancelled while preparing (tombstone).
            if case .accepted(let record) = outcome { try? record.handle?.close() }
            // The cancel ran before prepare finished writing; drop what it left.
            if cancelled { removePartial(put.id) }
            return
        }
        preparing[put.id] = nil
        switch outcome {
        case .accepted(let record):
            incoming[put.id] = record
            fireAndForget(.accept(id: put.id, offset: record.expected))
        case .skipped:
            fireAndForget(.skipped(id: put.id))
        case .done(let savedName):
            if put.isDirectory {
                emitHostAudit(
                    action: .mkdir, outcome: .ok, path: Self.putTargetPath(put, savedName: savedName),
                    byteCount: 0, taskID: put.task)
            }
            fireAndForget(.done(id: put.id, savedName: savedName))
        case .rejected(let reason):
            emitHostAudit(
                action: .upload, outcome: reason == .forbidden ? .denied : .failed,
                path: Self.putTargetPath(put), byteCount: put.size, reason: reason.rawValue, taskID: put.task)
            fireAndForget(.reject(id: put.id, reason: reason))
        }
    }

    private func serveGet(id: UUID, task: UUID, path: String) {
        let run = UUID()
        runs[id] = run
        earlyReplies[id] = nil
        let epoch = linkEpoch
        let fs = fileSystem
        Task { [weak self] in
            let source: Result<RemoteFileSourceInfo, RemoteFileTransferFailure> = await Task.detached {
                do { return .success(try fs.readableFile(path)) } catch { return .failure(RemoteLocalFileSystem.reason(error)) }
            }.value
            await self?.streamGet(id: id, task: task, requestedPath: path, source: source, run: run, epoch: epoch)
        }
    }

    private func streamGet(
        id: UUID, task: UUID, requestedPath: String,
        source: Result<RemoteFileSourceInfo, RemoteFileTransferFailure>, run: UUID, epoch: UInt64
    ) async {
        guard owns(id, run) else { return }
        let info: RemoteFileSourceInfo
        switch source {
        case .failure(let reason):
            runs[id] = nil
            emitHostAudit(
                action: .download, outcome: reason == .forbidden ? .denied : .failed,
                path: requestedPath, reason: reason.rawValue, taskID: task)
            return fireAndForget(.reject(id: id, reason: reason))
        case .success(let value): info = value
        }
        let name = RemoteFileNaming.isValidWireName(info.url.lastPathComponent)
            ? info.url.lastPathComponent : RemoteFileNaming.sanitized(info.url.lastPathComponent)
        let put = RemoteFilePut(id: id, task: task, dest: nil, rel: [name], isDirectory: false, size: info.size,
            modifiedMs: info.modifiedMs, conflict: .keepBoth)
        guard await sendMessage(.put(put), epoch: epoch) == .sent else { return }
        guard case .accepted(let offset) = await awaitReply(id, timeout: configuration.replyTimeout), owns(id, run) else {
            if runs[id] == run { runs[id] = nil }
            return
        }
        guard offset <= info.size else {
            runs[id] = nil
            emitHostAudit(
                action: .download, outcome: .failed, path: info.url.path, byteCount: info.size,
                reason: RemoteFileTransferFailure.protocolError.rawValue, taskID: task)
            return fireAndForget(.failed(id: id, reason: .protocolError))
        }
        let outcome = await streamFile(id: id, url: info.url, size: info.size, offset: offset, run: run, epoch: epoch) { _ in }
        // `.peer`: the controller ended it; nothing to echo.
        if case .failed(let reason) = outcome {
            emitHostAudit(
                action: .download, outcome: .failed, path: info.url.path, byteCount: info.size,
                reason: reason.rawValue, taskID: task)
            fireAndForget(.failed(id: id, reason: reason))
        }
        // The receiver's verdict only ends the run; the controller owns the task record.
        if case .sent = outcome {
            emitHostAudit(
                action: .download, outcome: .ok, path: info.url.path, byteCount: info.size, taskID: task)
            _ = await awaitReply(id, timeout: configuration.stallTimeout)
        }
        if runs[id] == run { runs[id] = nil }
    }

    // MARK: Receiving

    /// Prepares (or resumes) the receive target for `put`.
    func prepareIncoming(_ put: RemoteFilePut, task: UUID? = nil) async -> PrepareOutcome {
        let fs = fileSystem
        let partials = partials
        let capacity = configuration.availableCapacity
        let delay = configuration.prefixHashDelay
        let purge = !partialsPurged
        partialsPurged = true
        return await Task.detached {
            if purge { Self.purgeExpiredPartials(in: partials) }
            if delay > .zero, Self.hasPartialMeta(put.id, in: partials) { try? await Task.sleep(for: delay) }
            return Self.prepare(put, task: task, fileSystem: fs, partials: partials, capacity: capacity)
        }.value
    }

    nonisolated static func prepare(
        _ put: RemoteFilePut, task: UUID?, fileSystem: any RemoteFileSystemServing, partials: URL,
        capacity: @Sendable (URL) -> UInt64?
    ) -> PrepareOutcome {
        let manager = FileManager.default
        let doneURL = partials.appendingPathComponent("\(put.id.uuidString).done.json")
        if let data = try? Data(contentsOf: doneURL), let done = try? JSONDecoder().decode(DoneMeta.self, from: data),
            done.size == put.size, done.modifiedMs == put.modifiedMs,
            (try? manager.attributesOfItem(atPath: done.path)[.size] as? NSNumber)?.uint64Value == done.size
        {
            // The sender missed our verdict across a link loss.
            return .done(done.savedName)
        }
        do {
            let directory = try fileSystem.receiveDirectory(dest: put.dest, rel: put.rel)
            let name = put.rel[put.rel.count - 1]
            let target = directory.appendingPathComponent(name)
            var isDirectory: ObjCBool = false
            let exists = manager.fileExists(atPath: target.path, isDirectory: &isDirectory)
            if put.isDirectory {
                if exists {
                    guard isDirectory.boolValue else { return .rejected(.exists) }
                } else {
                    try manager.createDirectory(at: target, withIntermediateDirectories: false)
                }
                return .done(name)
            }
            if exists, put.conflict == .skip { return .skipped }
            if exists, isDirectory.boolValue, put.conflict == .overwrite { return .rejected(.exists) }

            try manager.createDirectory(at: partials, withIntermediateDirectories: true)
            let part = directory.appendingPathComponent(
                RemoteLocalFileSystem.partialPrefix + put.id.uuidString + RemoteLocalFileSystem.partialSuffix)
            let metaURL = partials.appendingPathComponent("\(put.id.uuidString).json")
            var offset: UInt64 = 0
            if let data = try? Data(contentsOf: metaURL), let meta = try? JSONDecoder().decode(PartialMeta.self, from: data) {
                if meta.part == part.path, meta.size == put.size, meta.modifiedMs == put.modifiedMs,
                    let length = (try? manager.attributesOfItem(atPath: part.path)[.size] as? NSNumber)?.uint64Value,
                    length <= put.size
                {
                    offset = length
                } else {
                    // Same id, changed source or target: restart from 0.
                    try? manager.removeItem(atPath: meta.part)
                }
            }
            if offset == 0 {
                try? manager.removeItem(at: part)
                let meta = PartialMeta(part: part.path, size: put.size, modifiedMs: put.modifiedMs,
                    createdMs: Int64(Date().timeIntervalSince1970 * 1_000))
                try JSONEncoder().encode(meta).write(to: metaURL, options: .atomic)
            }
            // offset ≤ size; the sum saturates instead of trapping.
            let (needed, overflow) = (put.size - offset).addingReportingOverflow(RemoteFileTransferLimits.freeSpaceReserveBytes)
            if let available = capacity(directory), overflow || available < needed { return .rejected(.diskFull) }
            if !manager.fileExists(atPath: part.path) {
                guard manager.createFile(atPath: part.path, contents: nil) else { return .rejected(.permissionDenied) }
            }
            var hasher = SHA256()
            if offset > 0 {
                guard let seeded = hashPrefix(of: part, length: offset) else { return .rejected(.ioError) }
                hasher = seeded
            }
            let handle = try FileHandle(forWritingTo: part)
            try handle.truncate(atOffset: offset)
            try handle.seek(toOffset: offset)
            return .accepted(.init(id: put.id, put: put, directory: directory, partURL: part, handle: handle,
                hasher: hasher, expected: offset, lastProgress: .now, task: task))
        } catch {
            return .rejected(RemoteLocalFileSystem.reason(error))
        }
    }

    nonisolated static func hashPrefix(of url: URL, length: UInt64) -> SHA256? {
        guard let reader = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? reader.close() }
        var hasher = SHA256()
        var remaining = length
        while remaining > 0 {
            guard let block = try? reader.read(upToCount: Int(min(remaining, 1 << 20))), !block.isEmpty else { return nil }
            hasher.update(data: block)
            remaining -= UInt64(block.count)
        }
        return hasher
    }

    private func receiveChunk(id: UUID, offset: UInt64, payload: Data) {
        guard var record = incoming[id], let handle = record.handle else { return }
        let (end, overflow) = offset.addingReportingOverflow(UInt64(payload.count))
        guard !overflow else { return failIncoming(id, .protocolError) }
        if offset < record.expected, end <= record.expected { return }
        guard offset == record.expected, end <= record.put.size else {
            return failIncoming(id, .protocolError)
        }
        do {
            try handle.write(contentsOf: payload)
        } catch {
            return failIncoming(id, RemoteLocalFileSystem.reason(error) == .diskFull ? .diskFull : .ioError)
        }
        record.hasher.update(data: payload)
        record.expected = end
        record.lastProgress = .now
        incoming[id] = record
        if let task = record.task { addProgress(task: task, fileID: id, transferred: end) }
    }

    private func failIncoming(_ id: UUID, _ reason: RemoteFileTransferFailure) {
        guard let record = incoming.removeValue(forKey: id) else { return }
        try? record.handle?.close()
        removePartial(id)
        if role == .host {
            let name = record.put.rel.last ?? ""
            emitHostAudit(
                action: .upload, outcome: reason == .forbidden ? .denied : .failed,
                path: record.directory.appendingPathComponent(name).path,
                byteCount: record.put.size, reason: reason.rawValue, taskID: record.put.task)
        }
        fireAndForget(.failed(id: id, reason: reason))
        resolveReply(id, .failed(reason))
    }

    private func finishIncoming(_ id: UUID, digest: String) {
        guard var record = incoming[id] else { return }
        guard record.expected == record.put.size else { return failIncoming(id, .protocolError) }
        try? record.handle?.close()
        record.handle = nil
        let actual = record.hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard actual == digest else { return failIncoming(id, .hashMismatch) }
        incoming[id] = nil
        switch Self.finalize(record, partials: partials) {
        case .success(let savedName):
            if role == .host {
                let savedURL = record.directory.appendingPathComponent(savedName)
                // Only a newly committed standalone file. Replayed puts, taskEnd
                // summaries and nested folder entries never trigger presentation.
                if record.put.rel.count == 1 { onHostFileSaved(savedURL) }
                emitHostAudit(
                    action: .upload, outcome: .ok,
                    path: savedURL.path,
                    byteCount: record.put.size, taskID: record.put.task)
            }
            fireAndForget(.done(id: id, savedName: savedName))
            resolveReply(id, .done(savedName))
        case .failure(let reason):
            removePartial(id)
            if role == .host {
                let name = record.put.rel.last ?? ""
                emitHostAudit(
                    action: .upload, outcome: reason == .forbidden ? .denied : .failed,
                    path: record.directory.appendingPathComponent(name).path,
                    byteCount: record.put.size, reason: reason.rawValue, taskID: record.put.task)
            }
            fireAndForget(.failed(id: id, reason: reason))
            resolveReply(id, .failed(reason))
        }
    }

    /// Moves a verified partial into place under the conflict policy.
    nonisolated static func finalize(_ record: Incoming, partials: URL) -> Result<String, RemoteFileTransferFailure> {
        let manager = FileManager.default
        let put = record.put
        let requested = put.rel[put.rel.count - 1]
        var name = requested
        var isDirectory: ObjCBool = false
        let exists = manager.fileExists(atPath: record.directory.appendingPathComponent(requested).path, isDirectory: &isDirectory)
        if exists {
            switch put.conflict {
            case .keepBoth:
                name = RemoteFileNaming.keepBothName(for: requested) {
                    RemoteLocalFileSystem.entryExists(record.directory.appendingPathComponent($0))
                }
            case .overwrite:
                if isDirectory.boolValue { return .failure(.exists) }
            case .skip:
                try? manager.removeItem(at: record.partURL)
                return .failure(.exists)
            }
        }
        let target = record.directory.appendingPathComponent(name)
        // rename(2) atomically replaces an existing file (overwrite).
        guard Darwin.rename(record.partURL.path, target.path) == 0 else {
            return .failure(RemoteFileSystemBrowser.posixFailure(errno))
        }
        if put.modifiedMs > 0 {
            try? manager.setAttributes(
                [.modificationDate: Date(timeIntervalSince1970: TimeInterval(put.modifiedMs) / 1_000)], ofItemAtPath: target.path)
        }
        try? manager.removeItem(at: partials.appendingPathComponent("\(put.id.uuidString).json"))
        let done = DoneMeta(path: target.path, size: put.size, modifiedMs: put.modifiedMs, savedName: name)
        if let data = try? JSONEncoder().encode(done) {
            try? data.write(to: partials.appendingPathComponent("\(put.id.uuidString).done.json"), options: .atomic)
        }
        return .success(name)
    }

    /// A stored partial index entry (a resume, so `prepare` may re-hash a prefix).
    nonisolated static func hasPartialMeta(_ id: UUID, in partials: URL) -> Bool {
        FileManager.default.fileExists(atPath: partials.appendingPathComponent("\(id.uuidString).json").path)
    }

    private func removePartial(_ id: UUID) {
        let metaURL = partials.appendingPathComponent("\(id.uuidString).json")
        if let data = try? Data(contentsOf: metaURL), let meta = try? JSONDecoder().decode(PartialMeta.self, from: data) {
            try? FileManager.default.removeItem(atPath: meta.part)
        }
        try? FileManager.default.removeItem(at: metaURL)
    }

    /// Drops partial/done records (and their part files) older than 24 h.
    public nonisolated static func purgeExpiredPartials(in directory: URL, now: Date = Date()) {
        let manager = FileManager.default
        guard let names = try? manager.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasSuffix(".json") {
            let url = directory.appendingPathComponent(name)
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            guard now.timeIntervalSince(modified) > RemoteFileTransferLimits.partialLifetime else { continue }
            if !name.hasSuffix(".done.json"), let data = try? Data(contentsOf: url),
                let meta = try? JSONDecoder().decode(PartialMeta.self, from: data)
            {
                try? manager.removeItem(atPath: meta.part)
            }
            try? manager.removeItem(at: url)
        }
    }

    // MARK: Sending

    enum StreamOutcome: Sendable {
        case sent
        case interrupted
        /// Local failure; the caller tells the peer.
        case failed(RemoteFileTransferFailure)
        /// The peer ended the file (failed / rejected / cancel / pause) mid-stream.
        case peer(Reply)
    }

    /// A peer reply that arrived while streaming (stored by `resolveReply`).
    private func takeEarlyReply(_ id: UUID) -> StreamOutcome? {
        guard let early = earlyReplies[id] else { return nil }
        switch early {
        case .failed, .rejected, .cancelled, .paused:
            earlyReplies[id] = nil
            return .peer(early)
        case .linkLost:
            earlyReplies[id] = nil
            return .interrupted
        default:
            return nil
        }
    }

    /// Runs `body` and, when it outlasts one keepalive period, sends
    /// `hashing{id}` every period until it returns (`id == nil`: no keepalive).
    func withHashingKeepalive<T: Sendable>(
        _ id: UUID?, epoch: UInt64, _ body: @Sendable () async -> T
    ) async -> T {
        guard let id else { return await body() }
        let interval = configuration.hashingKeepaliveInterval
        let keepalive = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled, let self else { return }
                await self.sendKeepalive(id, epoch: epoch)
            }
        }
        defer { keepalive.cancel() }
        return await body()
    }

    private func sendKeepalive(_ id: UUID, epoch: UInt64) {
        guard epoch == linkEpoch, sender != nil else { return }
        outbox.yield((.hashing(id: id), epoch))
    }

    /// Streams `url` from `offset` (re-hashing the prefix first) and sends `eof`.
    private func streamFile(
        id: UUID, url: URL, size: UInt64, offset: UInt64, run: UUID, epoch: UInt64,
        progress: (UInt64) -> Void
    ) async -> StreamOutcome {
        let seeded: SHA256?
        if offset > 0 {
            let delay = configuration.prefixHashDelay
            let box = await withHashingKeepalive(id, epoch: epoch) {
                await Task.detached {
                    if delay > .zero { try? await Task.sleep(for: delay) }
                    return Self.hashPrefix(of: url, length: offset).map(RemoteFileTransferEngine.SHA256Box.init)
                }.value
            }
            seeded = box?.hasher
        } else {
            seeded = SHA256()
        }
        if let early = takeEarlyReply(id) { return early }
        guard owns(id, run) else { return .interrupted }
        guard var hasher = seeded else { return .failed(.notResumable) }
        let handle: FileHandle
        do {
            handle = try FileHandle(forReadingFrom: url)
            try handle.seek(toOffset: offset)
        } catch {
            return .failed(RemoteLocalFileSystem.reason(error))
        }
        defer { try? handle.close() }
        var position = offset
        while position < size {
            if let early = takeEarlyReply(id) { return early }
            guard owns(id, run) else { return .interrupted }
            let count = Int(min(UInt64(RemoteFileTransferLimits.chunkBytes), size - position))
            guard let payload = try? handle.read(upToCount: count), payload.count == count else {
                // The source shrank while streaming.
                return .failed(.notResumable)
            }
            hasher.update(data: payload)
            guard let frame = try? RemoteFileFrameCodec.encodeChunk(id: id, offset: position, payload: payload) else {
                return .failed(.protocolError)
            }
            guard await sendFrame(frame, epoch: epoch, run: (id, run)) == .sent else {
                return takeEarlyReply(id) ?? .interrupted
            }
            position += UInt64(count)
            if let early = takeEarlyReply(id) { return early }
            guard owns(id, run) else { return .interrupted }
            progress(position)
        }
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard await sendMessage(.eof(id: id, sha256: digest), epoch: epoch) == .sent else { return .interrupted }
        return .sent
    }

    private func owns(_ id: UUID, _ run: UUID) -> Bool { runs[id] == run }

    private func fireAndForget(_ message: RemoteFileMessage) {
        outbox.yield((message, linkEpoch))
    }

    private func sendEncoded(_ data: Data, epoch: UInt64) async -> SendOutcome {
        await sendFrame(data, epoch: epoch, run: nil)
    }

    private func sendMessage(_ message: RemoteFileMessage, epoch: UInt64) async -> SendOutcome {
        guard let data = try? RemoteFileFrameCodec.encode(message) else { return .linkLost }
        return await sendFrame(data, epoch: epoch, run: nil)
    }

    /// Same pacing as v1: backpressure retries every few ms so input
    /// channels never queue behind file data. A superseded run stops retrying.
    private func sendFrame(_ data: Data, epoch: UInt64, run: (UUID, UUID)?) async -> SendOutcome {
        while true {
            guard !closed, let sender, linkEpoch == epoch else { return .linkLost }
            if let run, !owns(run.0, run.1) { return .linkLost }
            do {
                try await sender(data)
                return .sent
            } catch let error as RemoteTransportError where error == .dataChannelBackpressure {
                try? await Task.sleep(for: RemoteFileTransferEngine.backpressureRetry)
            } catch {
                if linkEpoch == epoch { await detach() }
                return .linkLost
            }
        }
    }

    // MARK: Replies

    private func awaitReply(_ id: UUID, timeout: Duration) async -> Reply {
        if let early = earlyReplies.removeValue(forKey: id) { return early }
        let token = UUID()
        return await withCheckedContinuation { continuation in
            waiters.removeValue(forKey: id)?.continuation.resume(returning: .cancelled)
            waiters[id] = Waiter(token: token, continuation: continuation, timeout: timeout, deadline: .now + timeout)
            Task { [weak self] in
                var wake = ContinuousClock.now + timeout
                while true {
                    try? await Task.sleep(until: wake)
                    guard let self, let next = await self.expireReply(id, token: token) else { return }
                    wake = next
                }
            }
        }
    }

    /// Times the waiter out at its deadline; returns a later deadline when a
    /// `hashing` keepalive extended it, `nil` when the waiter is gone.
    private func expireReply(_ id: UUID, token: UUID) -> ContinuousClock.Instant? {
        guard let waiter = waiters[id], waiter.token == token else { return nil }
        if waiter.deadline > .now { return waiter.deadline }
        waiters[id] = nil
        waiter.continuation.resume(returning: .timeout)
        return nil
    }

    /// Peer `hashing`: it is busy re-hashing a resume prefix, restart the timer.
    private func extendReply(_ id: UUID) {
        guard var waiter = waiters[id] else { return }
        waiter.deadline = .now + waiter.timeout
        waiters[id] = waiter
    }

    private func resolveReply(_ id: UUID, _ reply: Reply) {
        if let waiter = waiters.removeValue(forKey: id) {
            waiter.continuation.resume(returning: reply)
        } else if runs[id] != nil {
            earlyReplies[id] = reply
        }
    }

    private func resolveAllWaiters(_ reply: Reply) {
        let pending = waiters
        waiters.removeAll()
        earlyReplies.removeAll()
        for waiter in pending.values { waiter.continuation.resume(returning: reply) }
    }

    // MARK: Controller — browsing

    /// Path a v1 root maps to in `.v1` mode (`/downloads`, `/desktop`, `/documents`).
    public nonisolated static func legacyRootPath(_ root: RemoteFileRoot) -> String { "/" + root.rawValue }

    public func list(path: String, offset: Int = 0) async throws -> RemoteFilePage {
        guard role == .controller else { throw RemoteFileTransferFailure.unsupported }
        if isLegacyController { return try await legacyList(path: path) }
        guard RemoteFilePath.isValidWirePath(path), offset >= 0 else { throw RemoteFileTransferFailure.invalidName }
        guard case .page(let page) = try await request({ .ls(requestId: $0, path: path, offset: offset) }) else {
            throw RemoteFileTransferFailure.protocolError
        }
        if path.isEmpty { rootTargets = Set(page.entries.compactMap(\.target)) }
        return page
    }

    /// Every page of a directory.
    public func listAll(path: String) async throws -> [RemoteFileEntry] {
        var entries: [RemoteFileEntry] = []
        var offset = 0
        while true {
            let page = try await list(path: path, offset: offset)
            entries += page.entries
            guard let next = page.nextOffset, capabilities.canBrowseAnyPath else { return entries }
            offset = next
        }
    }

    /// 上一级: a virtual-root item's target (volume root, home folder) goes to `""`.
    public func parentPath(of path: String) -> String {
        if path.isEmpty || rootTargets.contains(path) || legacyRoots.contains(path) { return "" }
        if isLegacyController {
            let parent = RemoteFilePath.parent(of: path)
            return parent == "/" ? "" : parent
        }
        return RemoteFilePath.parent(of: path)
    }

    public func makeDirectory(in parent: String, name: String) async throws -> String {
        try requireMutation(parent)
        guard RemoteFileNaming.isValidWireName(name) else { throw RemoteFileTransferFailure.invalidName }
        guard case .opDone(let actual) = try await request({ .mkdir(requestId: $0, path: parent, name: name) }) else {
            throw RemoteFileTransferFailure.protocolError
        }
        return actual ?? name
    }

    public func rename(in parent: String, from: String, to: String) async throws {
        try requireMutation(parent)
        guard RemoteFileNaming.isValidWireName(from), RemoteFileNaming.isValidWireName(to) else {
            throw RemoteFileTransferFailure.invalidName
        }
        _ = try await request({ .rename(requestId: $0, path: parent, from: from, to: to) })
    }

    /// Throws `RemoteFileOperationError` (with failed names) on any failure.
    public func delete(paths: [String]) async throws {
        guard capabilities.canMutate else { throw RemoteFileOperationError(reason: .unsupported) }
        guard !paths.isEmpty, paths.allSatisfy({ !$0.isEmpty }) else { throw RemoteFileOperationError(reason: .forbidden) }
        for batch in stride(from: 0, to: paths.count, by: RemoteFileTransferLimits.maximumPageEntries) {
            let slice = Array(paths[batch..<min(paths.count, batch + RemoteFileTransferLimits.maximumPageEntries)])
            do {
                _ = try await request(detailed: true) { .delete(requestId: $0, paths: slice) }
            } catch let error as RemoteFileOperationError {
                throw error
            } catch {
                throw RemoteFileOperationError(reason: RemoteLocalFileSystem.reason(error))
            }
        }
    }

    public func existingNames(in directory: String, names: [String]) async throws -> [String] {
        guard capabilities.canMutate else { throw RemoteFileTransferFailure.unsupported }
        guard !directory.isEmpty else { throw RemoteFileTransferFailure.forbidden }
        var existing: [String] = []
        for batch in stride(from: 0, to: names.count, by: RemoteFileTransferLimits.maximumPageEntries) {
            let slice = Array(names[batch..<min(names.count, batch + RemoteFileTransferLimits.maximumPageEntries)])
            guard case .existing(let found) = try await request({ .exists(requestId: $0, path: directory, names: slice) }) else {
                throw RemoteFileTransferFailure.protocolError
            }
            existing += found
        }
        return existing
    }

    /// Every page of a recursive host enumeration.
    public func scan(path: String) async throws -> [RemoteFileScanItem] {
        guard capabilities.canSendFolders else { throw RemoteFileTransferFailure.unsupported }
        var items: [RemoteFileScanItem] = []
        var offset = 0
        while true {
            let pageOffset = offset
            guard case .scan(let page) = try await request({ .scan(requestId: $0, path: path, offset: pageOffset) }) else {
                throw RemoteFileTransferFailure.protocolError
            }
            items += page.items
            guard let next = page.nextOffset else { return items }
            offset = next
        }
    }

    private func requireMutation(_ parent: String) throws {
        guard capabilities.canMutate else { throw RemoteFileTransferFailure.unsupported }
        guard !parent.isEmpty else { throw RemoteFileTransferFailure.forbidden }
    }

    /// `opFailed` surfaces as `RemoteFileTransferFailure`, or as
    /// `RemoteFileOperationError` (with failed names) when `detailed`.
    private func request(
        detailed: Bool = false, _ make: @escaping @Sendable (UUID) -> RemoteFileMessage
    ) async throws -> OpReply {
        do {
            return try await rawRequest(make)
        } catch let error as RemoteFileOperationError where !detailed {
            throw error.reason
        }
    }

    private func rawRequest(_ make: @escaping @Sendable (UUID) -> RemoteFileMessage) async throws -> OpReply {
        guard !closed, role == .controller else { throw RemoteFileTransferFailure.unsupported }
        guard sender != nil else { throw RemoteFileTransferFailure.connectionLost }
        let requestId = UUID()
        let epoch = linkEpoch
        let timeout = configuration.requestTimeout
        return try await withCheckedThrowingContinuation { continuation in
            opWaiters[requestId] = continuation
            Task { [weak self] in
                guard let self else { return }
                if await self.sendMessage(make(requestId), epoch: epoch) == .linkLost {
                    await self.failOp(requestId, .connectionLost)
                    return
                }
                try? await Task.sleep(for: timeout)
                await self.failOp(requestId, .timeout)
            }
        }
    }

    private func failOp(_ requestId: UUID, _ reason: RemoteFileTransferFailure) {
        opWaiters.removeValue(forKey: requestId)?.resume(throwing: reason)
    }

    // MARK: Controller — tasks

    public func tasks() -> [RemoteFileTask] {
        order.compactMap { taskTable[$0] }
    }

    /// 已传输 N 个文件: files of finished tasks that arrived.
    public func completedFileCount() -> Int {
        tasks().filter { $0.state == .done }.reduce(0) { $0 + $1.doneFileCount }
    }

    @discardableResult
    public func upload(_ requests: [RemoteFileUploadRequest]) -> [UUID] {
        guard role == .controller, !closed else { return [] }
        var ids: [UUID] = []
        for request in requests {
            let url = request.localURL.standardizedFileURL
            // A selected symlink is what the pane shows: its target.
            let values = try? RemoteLocalFileSystem.followingTopLevelSymlink(url)
                .resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey])
            let isDirectory = values?.isDirectory == true
            var state: RemoteFileTaskState = .waiting
            if values == nil { state = .failed(.notFound) }
            if isDirectory, !capabilities.canSendFolders { state = .failed(.unsupported) }
            let size = UInt64(max(0, values?.fileSize ?? 0))
            if !isDirectory, let cap = capabilities.maxFileBytes, size > cap { state = .failed(.tooLarge) }
            if capabilities.canChooseDestination, request.remoteDirectory.isEmpty, !request.usesReceiverDefault {
                state = .failed(.forbidden)
            }
            let destination = capabilities.canChooseDestination
                ? request.remoteDirectory : Self.legacyRootPath(.downloads) + "/Nexting"
            let task = RemoteFileTask(
                id: UUID(), direction: .upload, name: url.lastPathComponent, isDirectory: isDirectory,
                source: .init(side: .local, path: url.path), destination: .init(side: .remote, path: destination),
                conflict: request.conflict, state: state, totalBytes: isDirectory ? 0 : size, transferredBytes: 0,
                fileCount: isDirectory ? 0 : 1, doneFileCount: 0, failedFileCount: state.isTerminal ? 1 : 0,
                skippedFileCount: 0, bytesPerSecond: 0, etaSeconds: nil, savedLocalURL: nil, createdAt: Date(),
                files: [], currentFileID: nil, legacyTransferID: nil)
            add(task)
            ids.append(task.id)
        }
        notify()
        schedule()
        return ids
    }

    @discardableResult
    public func download(_ requests: [RemoteFileDownloadRequest]) -> [UUID] {
        guard role == .controller, !closed else { return [] }
        var ids: [UUID] = []
        for request in requests {
            var state: RemoteFileTaskState = .waiting
            if request.isDirectory, !capabilities.canSendFolders { state = .failed(.unsupported) }
            if request.remotePath.isEmpty || !RemoteFilePath.isValidWirePath(request.remotePath) {
                state = .failed(.forbidden)
            }
            let task = RemoteFileTask(
                id: UUID(), direction: .download, name: RemoteFilePath.lastComponent(of: request.remotePath),
                isDirectory: request.isDirectory, source: .init(side: .remote, path: request.remotePath),
                destination: .init(side: .local, path: request.localDirectory.standardizedFileURL.path),
                conflict: request.conflict, state: state, totalBytes: request.isDirectory ? 0 : request.size,
                transferredBytes: 0, fileCount: request.isDirectory ? 0 : 1, doneFileCount: 0,
                failedFileCount: state.isTerminal ? 1 : 0, skippedFileCount: 0, bytesPerSecond: 0, etaSeconds: nil,
                savedLocalURL: nil, createdAt: Date(),
                files: request.isDirectory || isLegacyController ? [] : [
                    .init(id: UUID(), rel: [RemoteFilePath.lastComponent(of: request.remotePath)], isDirectory: false,
                        sourcePath: request.remotePath, size: request.size, modifiedMs: request.modifiedMs,
                        transferred: 0, state: .pending)
                ],
                currentFileID: nil, legacyTransferID: nil)
            add(task)
            ids.append(task.id)
        }
        notify()
        schedule()
        return ids
    }

    private func add(_ task: RemoteFileTask) {
        taskTable[task.id] = task
        order.append(task.id)
    }

    /// Waiting / active → paused. Partials are kept on both sides.
    public func pause(_ id: UUID) {
        guard capabilities.canPause, let task = taskTable[id], task.state == .waiting || task.state.isActive else { return }
        taskTable[id]?.state = .paused
        interruptCurrentFile(of: task, message: { .pause(id: $0) }, reply: .paused, discardPartial: false)
        meters[id]?.reset()
        notify()
    }

    public func resume(_ id: UUID) {
        guard taskTable[id]?.state == .paused else { return }
        taskTable[id]?.state = .waiting
        notify()
        schedule()
    }

    /// Terminal. The receiver deletes the current partial.
    public func cancel(_ id: UUID) {
        guard let task = taskTable[id], !task.state.isTerminal else { return }
        taskTable[id]?.state = .cancelled
        taskTable[id]?.bytesPerSecond = 0
        taskTable[id]?.etaSeconds = nil
        if isLegacyController, let legacyID = task.legacyTransferID {
            let legacy = legacy
            Task { await legacy?.cancel(legacyID) }
        } else {
            interruptCurrentFile(of: task, message: { .cancel(id: $0) }, reply: .cancelled, discardPartial: true)
        }
        notify()
        schedule()
    }

    /// Failed → waiting; failed files restart from 0 (spec: 重试 = 从头).
    public func retry(_ id: UUID) {
        guard var task = taskTable[id], case .failed = task.state else { return }
        for index in task.files.indices {
            if case .failed = task.files[index].state {
                task.files[index].state = .pending
                task.files[index].transferred = 0
                removePartial(task.files[index].id)
            }
        }
        task.legacyTransferID = nil
        task.state = .waiting
        if task.files.isEmpty { task.failedFileCount = 0 }
        Self.recount(&task)
        taskTable[id] = task
        notify()
        schedule()
    }

    /// 删除记录: terminal rows only; files are kept.
    public func remove(_ id: UUID) {
        guard taskTable[id]?.state.isTerminal == true else { return }
        taskTable[id] = nil
        meters[id] = nil
        order.removeAll { $0 == id }
        notify()
    }

    public func pauseAll() {
        guard capabilities.canPause else { return }
        for id in order { pause(id) }
    }

    /// 全部开始: paused resume, failed retry.
    public func startAll() {
        for id in order {
            switch taskTable[id]?.state {
            case .paused: resume(id)
            case .failed: retry(id)
            default: break
            }
        }
    }

    public func cancelAll() {
        for id in order { cancel(id) }
    }

    /// 清除完结任务: done, failed and cancelled rows.
    public func clearFinished() {
        for id in order where taskTable[id]?.state.isTerminal == true { remove(id) }
    }

    public func snapshot() -> RemoteFileTaskSnapshot {
        RemoteFileTaskSnapshot(tasks: tasks().map { task in
            var copy = task
            copy.bytesPerSecond = 0
            copy.etaSeconds = nil
            if !copy.state.isTerminal { copy.state = .paused }
            return copy
        })
    }

    /// Adds persisted tasks; unfinished ones arrive `paused`. A resumed file
    /// whose source changed fails with `not_resumable`.
    public func restore(_ snapshot: RemoteFileTaskSnapshot) {
        for var task in snapshot.tasks where taskTable[task.id] == nil {
            if !task.state.isTerminal { task.state = .paused }
            task.bytesPerSecond = 0
            task.etaSeconds = nil
            task.legacyTransferID = nil
            add(task)
        }
        notify()
    }

    private func interruptCurrentFile(
        of task: RemoteFileTask, message: (UUID) -> RemoteFileMessage, reply: Reply, discardPartial: Bool
    ) {
        guard let fileID = task.currentFileID else { return }
        let wasRunning = runs[fileID] != nil || incoming[fileID] != nil
        runs[fileID] = nil
        if let record = incoming.removeValue(forKey: fileID) { try? record.handle?.close() }
        if discardPartial, task.direction == .download { removePartial(fileID) }
        if sender != nil, wasRunning || discardPartial { fireAndForget(message(fileID)) }
        resolveReply(fileID, reply)
    }

    // MARK: Scheduler

    private func schedule() {
        guard role == .controller, !closed, sender != nil else { return }
        for direction in [RemoteFileTaskDirection.upload, .download] {
            var running = order.filter { id in
                taskTable[id]?.direction == direction && (runners[id] != nil || taskTable[id]?.state.isActive == true)
            }.count
            for id in order where running < configuration.maximumRunningTasksPerDirection {
                guard let task = taskTable[id], task.direction == direction, task.state == .waiting, runners[id] == nil
                else { continue }
                running += 1
                let token = UUID()
                runners[id] = token
                Task { [weak self] in
                    guard let self else { return }
                    await self.runTask(id)
                    await self.runnerExited(id, token: token)
                }
            }
        }
    }

    private func runnerExited(_ id: UUID, token: UUID) {
        if runners[id] == token { runners[id] = nil }
        schedule()
    }

    private func runTask(_ id: UUID) async {
        if isLegacyController { return await runLegacyTask(id) }
        guard var task = taskTable[id], task.state == .waiting else { return }
        if task.files.isEmpty {
            task.state = .scanning
            taskTable[id] = task
            notify()
            let planned = await plan(task)
            guard var current = taskTable[id], current.state == .scanning else { return }
            switch planned {
            case .failure(let reason):
                current.state = .failed(reason)
                current.failedFileCount = max(1, current.failedFileCount)
                taskTable[id] = current
                notify()
                return
            case .success(let (name, files)):
                current.name = name
                current.files = files
                Self.recount(&current)
                // The top-level folder exists and the policy is skip: done, 1 skipped.
                if files.isEmpty { current.skippedFileCount = 1 }
                taskTable[id] = current
            }
        }
        guard var started = taskTable[id], started.state == .waiting || started.state == .scanning else { return }
        started.state = .transferring
        taskTable[id] = started
        meters[id] = RemoteFileSpeedMeter()
        notify()

        var index = 0
        while let task = taskTable[id], index < task.files.count {
            guard task.state == .transferring, sender != nil else { return }
            let file = task.files[index]
            guard file.state == .pending else {
                index += 1
                continue
            }
            taskTable[id]?.currentFileID = file.id
            let outcome = task.direction == .upload
                ? await uploadFile(taskID: id, index: index) : await downloadFile(taskID: id, index: index)
            guard var current = taskTable[id], index < current.files.count else { return }
            switch outcome {
            case .interrupted:
                // Pause/cancel/link loss already moved the task. Anything else
                // (e.g. an unencodable frame) must not leave it 进行中 forever.
                guard current.state == .transferring, sender != nil else { return }
                current.files[index].state = .failed(.protocolError)
            case .peerCancelled, .peerPaused:
                current.state = outcome.isPeerCancel ? .cancelled : .paused
                current.bytesPerSecond = 0
                current.etaSeconds = nil
                meters[id]?.reset()
                Self.recount(&current)
                taskTable[id] = current
                notify()
                return
            case .done(let savedName):
                current.files[index].state = .done
                current.files[index].transferred = current.files[index].size
                if current.direction == .download, current.files[index].rel.count == 1 {
                    current.name = savedName
                    current.savedLocalURL = URL(fileURLWithPath: current.destination.path).appendingPathComponent(savedName)
                }
                if current.direction == .upload, !current.isDirectory { current.name = savedName }
            case .skipped:
                current.files[index].state = .skipped
            case .failed(let reason):
                current.files[index].state = .failed(reason)
            }
            Self.recount(&current)
            taskTable[id] = current
            notify()
            index += 1
        }
        guard var finished = taskTable[id], finished.state == .transferring else { return }
        let firstFailure = finished.files.lazy.compactMap { file -> RemoteFileTransferFailure? in
            if case .failed(let reason) = file.state { return reason }
            return nil
        }.first
        finished.state = firstFailure.map { .failed($0) } ?? .done
        finished.bytesPerSecond = 0
        finished.etaSeconds = nil
        if finished.direction == .download, finished.isDirectory {
            finished.savedLocalURL = URL(fileURLWithPath: finished.destination.path).appendingPathComponent(finished.name)
        }
        taskTable[id] = finished
        notify()
        // Nothing arrived or failed (e.g. the whole folder was skipped): no 「已接收 0 个文件」.
        if protocolVersion == .v2, finished.doneFileCount + finished.failedFileCount > 0 {
            fireAndForget(.taskEnd(.init(
                task: id, direction: finished.direction.hostDirection, ok: finished.doneFileCount,
                failed: finished.failedFileCount, name: String(finished.name.prefix(255)), count: finished.fileCount,
                dir: finished.direction == .upload ? finished.destination.path : RemoteFilePath.parent(of: finished.source.path))))
        }
    }

    static func recount(_ task: inout RemoteFileTask) {
        let files = task.files.filter { !$0.isDirectory }
        guard !task.files.isEmpty else { return }
        task.fileCount = files.count
        task.totalBytes = files.reduce(0) { $0 + $1.size }
        task.transferredBytes = files.reduce(0) { $0 + ($1.state == .done ? $1.size : min($1.transferred, $1.size)) }
        task.doneFileCount = files.filter { $0.state == .done }.count
        task.skippedFileCount = files.filter { $0.state == .skipped }.count
        task.failedFileCount = task.files.filter { if case .failed = $0.state { true } else { false } }.count
    }

    /// Enumerates a folder task and resolves the top-level name (keepBoth).
    private func plan(_ task: RemoteFileTask) async -> Result<(String, [RemoteFileTaskFile]), RemoteFileTransferFailure> {
        let originalName = RemoteFilePath.lastComponent(of: task.source.path)
        var items: [(item: RemoteFileScanItem, source: String)]
        do {
            if task.direction == .upload {
                let url = URL(fileURLWithPath: task.source.path)
                let enumerated = try await Task.detached { try RemoteLocalFileSystem.enumerate(url, name: originalName) }.value
                items = enumerated.map { ($0.item, $0.url.path) }
            } else {
                let scanned = try await scan(path: task.source.path)
                items = scanned.map { item in
                    (item, item.rel.dropFirst().reduce(task.source.path) { RemoteFilePath.appending($1, to: $0) })
                }
            }
        } catch {
            return .failure(RemoteLocalFileSystem.reason(error))
        }
        guard let top = items.first else { return .failure(.notFound) }
        var name = top.item.rel[0]
        if top.item.isDirectory {
            do {
                switch try await resolveTopName(name, task: task) {
                case .some(let resolved): name = resolved
                case .none: return .success((name, []))
                }
            } catch {
                return .failure(RemoteLocalFileSystem.reason(error))
            }
        }
        // Only empty directories need their own put; others appear with their files.
        var parents = Set<[String]>()
        for (item, _) in items where item.rel.count > 1 { parents.insert(Array(item.rel.dropLast())) }
        let files = items.compactMap { item, source -> RemoteFileTaskFile? in
            if item.isDirectory, parents.contains(item.rel) { return nil }
            var rel = item.rel
            rel[0] = name
            return .init(id: UUID(), rel: rel, isDirectory: item.isDirectory, sourcePath: source, size: item.size,
                modifiedMs: item.modifiedMs, transferred: 0, state: .pending)
        }
        return .success((name, files))
    }

    /// `nil` = skip the whole folder task (it exists and the policy is skip).
    private func resolveTopName(_ name: String, task: RemoteFileTask) async throws -> String? {
        // The host's default receive directory cannot be queried; files
        // inside keep the task policy instead (see `fileConflict`).
        if task.direction == .upload, task.destination.path.isEmpty { return name }
        let candidates = (1...40).map { RemoteFileNaming.indexedName(name, index: $0) }
        let taken: Set<String>
        if task.direction == .upload {
            taken = Set(try await existingNames(in: task.destination.path, names: candidates))
        } else {
            let directory = URL(fileURLWithPath: task.destination.path)
            taken = Set(candidates.filter { RemoteLocalFileSystem.entryExists(directory.appendingPathComponent($0)) })
        }
        guard taken.contains(name) else { return name }
        switch task.conflict {
        case .overwrite: return name
        case .skip: return nil
        case .keepBoth:
            if let free = candidates.first(where: { !taken.contains($0) }) { return free }
            throw RemoteFileTransferFailure.exists
        }
    }

    // MARK: Per-file transfers (controller)

    private func uploadFile(taskID: UUID, index: Int) async -> FileOutcome {
        guard let task = taskTable[taskID] else { return .interrupted }
        var file = task.files[index]
        let run = UUID()
        runs[file.id] = run
        earlyReplies[file.id] = nil
        defer { if runs[file.id] == run { runs[file.id] = nil } }
        let epoch = linkEpoch
        let conflict = Self.fileConflict(file, in: task)
        let dest: String? = task.destination.path.isEmpty ? nil : task.destination.path
        if file.isDirectory {
            let put = RemoteFilePut(id: file.id, task: taskID, dest: dest, rel: file.rel, isDirectory: true,
                size: 0, modifiedMs: file.modifiedMs, conflict: conflict)
            guard await sendMessage(.put(put), epoch: epoch) == .sent else { return .interrupted }
            return mapVerdict(await awaitReply(file.id, timeout: configuration.replyTimeout), run: (file.id, run))
        }
        let path = file.sourcePath
        let info: Result<RemoteFileSourceInfo, RemoteFileTransferFailure> = await Task.detached {
            let url = URL(fileURLWithPath: path)
            do {
                let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey])
                guard values.isRegularFile == true else { return .failure(.notFound) }
                guard FileManager.default.isReadableFile(atPath: path) else { return .failure(.permissionDenied) }
                return .success(.init(url: url, size: UInt64(max(0, values.fileSize ?? 0)),
                    modifiedMs: RemoteLocalFileSystem.milliseconds(values.contentModificationDate)))
            } catch {
                return .failure(RemoteLocalFileSystem.reason(error))
            }
        }.value
        guard owns(file.id, run) else { return .interrupted }
        let source: RemoteFileSourceInfo
        switch info {
        case .failure(let reason): return .failed(reason)
        case .success(let value): source = value
        }
        if source.size != file.size || source.modifiedMs != file.modifiedMs {
            if file.transferred > 0 {
                fireAndForget(.cancel(id: file.id))
                return .failed(.notResumable)
            }
            file.size = source.size
            file.modifiedMs = source.modifiedMs
            updateFile(taskID: taskID, index: index) { $0 = file }
        }
        let put = RemoteFilePut(id: file.id, task: taskID, dest: dest, rel: file.rel, isDirectory: false,
            size: file.size, modifiedMs: file.modifiedMs, conflict: conflict)
        guard await sendMessage(.put(put), epoch: epoch) == .sent else { return .interrupted }
        let offset: UInt64
        switch await awaitReply(file.id, timeout: configuration.replyTimeout) {
        case .accepted(let value):
            guard value <= file.size else {
                fireAndForget(.failed(id: file.id, reason: .protocolError))
                return .failed(.protocolError)
            }
            offset = value
        case let other:
            return mapVerdict(other, run: (file.id, run))
        }
        guard owns(file.id, run) else { return .interrupted }
        addProgress(task: taskID, fileID: file.id, transferred: offset)
        let fileID = file.id
        let outcome = await streamFile(id: fileID, url: source.url, size: file.size, offset: offset, run: run, epoch: epoch) {
            position in addProgress(task: taskID, fileID: fileID, transferred: position)
        }
        switch outcome {
        case .interrupted:
            return .interrupted
        case .peer(let reply):
            return mapVerdict(reply, run: (fileID, run))
        case .failed(let reason):
            fireAndForget(.failed(id: fileID, reason: reason))
            return .failed(reason)
        case .sent:
            return mapVerdict(await awaitReply(fileID, timeout: configuration.stallTimeout), run: (fileID, run))
        }
    }

    /// Inside a folder task the top-level name was already resolved, so
    /// nested files overwrite (or skip). Uploads into the host's default
    /// directory never resolved it: they keep the task policy.
    static func fileConflict(_ file: RemoteFileTaskFile, in task: RemoteFileTask) -> RemoteFileConflictStrategy {
        guard file.rel.count > 1 else { return task.conflict }
        if task.direction == .upload, task.destination.path.isEmpty { return task.conflict }
        return task.conflict == .skip ? .skip : .overwrite
    }

    private func downloadFile(taskID: UUID, index: Int) async -> FileOutcome {
        guard let task = taskTable[taskID] else { return .interrupted }
        let file = task.files[index]
        let conflict = Self.fileConflict(file, in: task)
        if file.isDirectory {
            let local = RemoteFilePut(id: file.id, task: taskID, dest: task.destination.path, rel: file.rel,
                isDirectory: true, size: 0, modifiedMs: file.modifiedMs, conflict: conflict)
            switch await prepareIncoming(local, task: taskID) {
            case .done(let name): return .done(name)
            case .skipped: return .skipped
            case .rejected(let reason): return .failed(reason)
            case .accepted(let record):
                try? record.handle?.close()
                return .failed(.protocolError)
            }
        }
        let run = UUID()
        runs[file.id] = run
        earlyReplies[file.id] = nil
        defer { if runs[file.id] == run { runs[file.id] = nil } }
        let epoch = linkEpoch
        guard await sendMessage(.get(id: file.id, task: taskID, path: file.sourcePath), epoch: epoch) == .sent else {
            return .interrupted
        }
        let remote: RemoteFilePut
        switch await awaitReply(file.id, timeout: configuration.replyTimeout) {
        case .put(let value): remote = value
        case let other: return mapVerdict(other, run: (file.id, run))
        }
        guard owns(file.id, run) else { return .interrupted }
        if remote.size != file.size || remote.modifiedMs != file.modifiedMs {
            if file.transferred > 0 {
                fireAndForget(.cancel(id: file.id))
                removePartial(file.id)
                return .failed(.notResumable)
            }
            updateFile(taskID: taskID, index: index) {
                $0.size = remote.size
                $0.modifiedMs = remote.modifiedMs
            }
        }
        let local = RemoteFilePut(id: file.id, task: taskID, dest: task.destination.path, rel: file.rel,
            isDirectory: false, size: remote.size, modifiedMs: remote.modifiedMs, conflict: conflict)
        let resumable = Self.hasPartialMeta(file.id, in: partials)
        let prepared = await withHashingKeepalive(resumable ? file.id : nil, epoch: epoch) {
            await self.prepareIncoming(local, task: taskID)
        }
        guard owns(file.id, run), epoch == linkEpoch else {
            if case .accepted(let record) = prepared { try? record.handle?.close() }
            return .interrupted
        }
        switch prepared {
        case .skipped:
            fireAndForget(.skipped(id: file.id))
            return .skipped
        case .done(let name):
            fireAndForget(.done(id: file.id, savedName: name))
            return .done(name)
        case .rejected(let reason):
            fireAndForget(.reject(id: file.id, reason: reason))
            return .failed(reason)
        case .accepted(let record):
            incoming[file.id] = record
            addProgress(task: taskID, fileID: file.id, transferred: record.expected)
            fireAndForget(.accept(id: file.id, offset: record.expected))
        }
        // Wait for the verdict; any byte progress extends the stall timeout.
        // Bytes and `hashing` keepalives both move `lastProgress`.
        var lastSeen = incoming[file.id]?.lastProgress ?? .now
        while true {
            let reply = await awaitReply(file.id, timeout: configuration.stallTimeout)
            if case .timeout = reply, let record = incoming[file.id], record.lastProgress != lastSeen, owns(file.id, run) {
                lastSeen = record.lastProgress
                continue
            }
            if case .timeout = reply, let record = incoming.removeValue(forKey: file.id) {
                try? record.handle?.close()
                fireAndForget(.pause(id: file.id))
            }
            return mapVerdict(reply, run: (file.id, run))
        }
    }

    private func mapVerdict(_ reply: Reply, run: (UUID, UUID)) -> FileOutcome {
        switch reply {
        case .done(let name): return .done(name)
        case .skipped: return .skipped
        case .rejected(let reason), .failed(let reason): return .failed(reason)
        case .timeout: return owns(run.0, run.1) ? .failed(.timeout) : .interrupted
        // A local pause/cancel already cleared the run and moved the task.
        case .cancelled: return owns(run.0, run.1) ? .peerCancelled : .interrupted
        case .paused: return owns(run.0, run.1) ? .peerPaused : .interrupted
        case .accepted, .put: return .failed(.protocolError)
        case .linkLost: return .interrupted
        }
    }

    private func updateFile(taskID: UUID, index: Int, _ change: (inout RemoteFileTaskFile) -> Void) {
        guard var task = taskTable[taskID], index < task.files.count else { return }
        change(&task.files[index])
        Self.recount(&task)
        taskTable[taskID] = task
    }

    private func addProgress(task taskID: UUID, fileID: UUID, transferred: UInt64) {
        guard var task = taskTable[taskID], let index = task.files.firstIndex(where: { $0.id == fileID }) else { return }
        let previous = task.files[index].transferred
        task.files[index].transferred = transferred
        task.transferredBytes = task.transferredBytes &- min(previous, task.transferredBytes) &+ transferred
        taskTable[taskID] = task
        notifyProgress()
    }

    // MARK: Legacy (v1 host) controller

    private func legacyList(path: String) async throws -> RemoteFilePage {
        guard let legacy else { throw RemoteFileTransferFailure.unsupported }
        if path.isEmpty {
            let entries = [(RemoteFileRoot.downloads, RemoteFileRootKind.downloads, "Downloads"),
                (.desktop, .desktop, "Desktop"), (.documents, .documents, "Documents")].map { root, kind, name in
                RemoteFileEntry(name: name, isDirectory: true, size: 0, modifiedMs: 0, kind: kind,
                    target: Self.legacyRootPath(root))
            }
            legacyRoots = Set(entries.compactMap(\.target))
            return .init(path: "", entries: entries, offset: 0, total: entries.count)
        }
        let (root, components) = try Self.legacyLocation(path)
        let listing = try await legacy.list(root: root, path: components)
        return .init(path: path, entries: listing.entries, offset: 0, total: listing.entries.count)
    }

    static func legacyLocation(_ path: String) throws -> (RemoteFileRoot, [String]) {
        let parts = path.split(separator: "/").map(String.init)
        guard let first = parts.first, RemoteFileRoot(rawValue: first).isKnown else { throw RemoteFileTransferFailure.notFound }
        return (RemoteFileRoot(rawValue: first), Array(parts.dropFirst()))
    }

    private func runLegacyTask(_ id: UUID) async {
        guard let legacy, var task = taskTable[id], task.state == .waiting else { return }
        task.state = .scanning
        taskTable[id] = task
        notify()
        let transferID: UUID?
        if task.direction == .upload {
            let url = URL(fileURLWithPath: task.source.path)
            transferID = await legacy.send([.init(url: url, name: url.lastPathComponent, removeAfterTransfer: false)]).first
        } else if let (root, components) = try? Self.legacyLocation(task.source.path), !components.isEmpty {
            transferID = await legacy.fetch(root: root, path: components, size: task.totalBytes)
        } else {
            transferID = nil
        }
        guard let transferID else {
            taskTable[id]?.state = .failed(.notFound)
            return notify()
        }
        guard let current = taskTable[id], !current.state.isTerminal else {
            // Cancelled or link lost while the v1 transfer was being created.
            await legacy.cancel(transferID)
            await legacy.dismiss(transferID)
            return
        }
        taskTable[id]?.legacyTransferID = transferID
        while let current = taskTable[id], !current.state.isTerminal {
            guard let item = await legacy.items().first(where: { $0.id == transferID }) else {
                // The v1 item vanished (engine closed/replaced): never leave the row 进行中.
                if var task = taskTable[id], !task.state.isTerminal {
                    Self.failLegacy(&task)
                    taskTable[id] = task
                    notify()
                }
                return
            }
            guard var task = taskTable[id], !task.state.isTerminal else { return }
            task.totalBytes = item.size
            task.transferredBytes = item.transferred
            switch item.state {
            case .queued, .waitingForConnection: task.state = .waiting
            case .preparing: task.state = item.transferred > 0 ? .transferring : .scanning
            case .transferring, .verifying: task.state = .transferring
            case .cancelled: task.state = .cancelled
            case .failed(let reason):
                task.state = .failed(reason)
                task.failedFileCount = 1
            case .done:
                task.state = .done
                task.doneFileCount = 1
                task.transferredBytes = item.size
                if task.direction == .upload {
                    task.name = item.savedName ?? task.name
                } else if let local = item.localURL {
                    switch Self.place(local, into: URL(fileURLWithPath: task.destination.path), conflict: task.conflict) {
                    case .success(let saved):
                        task.savedLocalURL = saved
                        task.name = saved?.lastPathComponent ?? task.name
                        if saved == nil {
                            task.doneFileCount = 0
                            task.skippedFileCount = 1
                        }
                    case .failure(let reason):
                        task.state = .failed(reason)
                        task.doneFileCount = 0
                        task.failedFileCount = 1
                    }
                }
            }
            if task.state.isTerminal { await legacy.dismiss(transferID) }
            taskTable[id] = task
            notifyProgress(force: task.state.isTerminal)
            if task.state.isTerminal { return }
            try? await Task.sleep(for: configuration.progressInterval)
        }
    }

    /// v1 downloads land in the v1 engine's folder; move into the chosen one.
    nonisolated static func place(_ url: URL, into directory: URL, conflict: RemoteFileConflictStrategy) -> Result<URL?, RemoteFileTransferFailure> {
        let manager = FileManager.default
        guard !RemoteLocalFileSystem.isForbiddenWriteDirectory(directory) else { return .failure(.forbidden) }
        do {
            try manager.createDirectory(at: directory, withIntermediateDirectories: true)
            if url.deletingLastPathComponent().standardizedFileURL == directory.standardizedFileURL { return .success(url) }
            var name = url.lastPathComponent
            let target = directory.appendingPathComponent(name)
            if RemoteLocalFileSystem.entryExists(target) {
                switch conflict {
                case .skip:
                    try? manager.removeItem(at: url)
                    return .success(nil)
                case .overwrite:
                    guard Darwin.rename(url.path, target.path) == 0 else {
                        return .failure(RemoteFileSystemBrowser.posixFailure(errno))
                    }
                    return .success(target)
                case .keepBoth:
                    name = RemoteFileNaming.collisionFreeName(for: name) {
                        RemoteLocalFileSystem.entryExists(directory.appendingPathComponent($0))
                    }
                }
            }
            let final = directory.appendingPathComponent(name)
            try manager.moveItem(at: url, to: final)
            return .success(final)
        } catch {
            return .failure(RemoteLocalFileSystem.reason(error))
        }
    }

    // MARK: Notifications

    private func notify() {
        guard role == .controller else { return }
        refreshSpeeds()
        lastNotice = .now
        onChange(tasks())
    }

    private func notifyProgress(force: Bool = false) {
        guard force || ContinuousClock.now - lastNotice >= configuration.progressInterval else { return }
        notify()
    }

    private func refreshSpeeds() {
        let now = Self.seconds(ContinuousClock.now - clockOrigin)
        for id in order {
            guard var task = taskTable[id] else { continue }
            guard task.state == .transferring else {
                if task.bytesPerSecond != 0 || task.etaSeconds != nil {
                    task.bytesPerSecond = 0
                    task.etaSeconds = nil
                    taskTable[id] = task
                }
                continue
            }
            var meter = meters[id] ?? RemoteFileSpeedMeter()
            meter.record(bytes: task.transferredBytes, at: now)
            meters[id] = meter
            task.bytesPerSecond = meter.bytesPerSecond(at: now)
            let remaining = task.totalBytes > task.transferredBytes ? task.totalBytes - task.transferredBytes : 0
            task.etaSeconds = task.bytesPerSecond > 0 ? Double(remaining) / task.bytesPerSecond : nil
            taskTable[id] = task
        }
    }

    static func seconds(_ duration: Duration) -> TimeInterval {
        let parts = duration.components
        return TimeInterval(parts.seconds) + TimeInterval(parts.attoseconds) / 1e18
    }
}
