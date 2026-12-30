import CryptoKit
import Foundation

public enum RemoteFileTransferDirection: String, Equatable, Sendable {
    /// This side reads a local file and sends it to the peer.
    case outgoing
    /// This side writes a file it receives from the peer.
    case incoming
}

public enum RemoteFileTransferState: Equatable, Sendable {
    /// Accepted locally, waiting for an earlier transfer to finish.
    case queued
    /// Hashing, waiting for the peer to accept or for the host to prepare a fetch.
    case preparing
    /// The file channel is down; resumes from the stored offset when it returns.
    case waitingForConnection
    case transferring
    /// All bytes sent; waiting for the receiver's digest verdict.
    case verifying
    case done
    case failed(RemoteFileTransferFailure)
    case cancelled

    public var isTerminal: Bool {
        switch self {
        case .done, .failed, .cancelled: true
        default: false
        }
    }
}

public struct RemoteFileTransferItem: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let direction: RemoteFileTransferDirection
    public var name: String
    public var size: UInt64
    public var transferred: UInt64
    public var state: RemoteFileTransferState
    /// Name the receiver saved under (collision-safe), when done.
    public var savedName: String?
    /// Incoming only: the verified local file, when done.
    public var localURL: URL?

    public var fractionCompleted: Double {
        size == 0 ? (state == .done ? 1 : 0) : min(1, Double(transferred) / Double(size))
    }
}

public struct RemoteFileTransferSource: Sendable {
    public let url: URL
    public let name: String
    /// Staged copies (photo picker, security-scoped imports) are removed once
    /// the transfer is done, cancelled, dismissed or the engine closes.
    public let removeAfterTransfer: Bool

    public init(url: URL, name: String, removeAfterTransfer: Bool) {
        self.url = url
        self.name = name
        self.removeAfterTransfer = removeAfterTransfer
    }
}

/// Counters only: never names, paths or contents.
public struct RemoteFileTransferDiagnostic: Equatable, Sendable {
    public let direction: RemoteFileTransferDirection
    public let outcome: String
    public let bytes: UInt64
    public let resumedFromBytes: UInt64
    public let durationMs: Int64
}

public struct RemoteFileTransferStorage: Sendable {
    /// Verified files are moved here under a collision-safe name.
    public let destination: URL
    /// `<id>.part` + `<id>.json` for resumable partial files.
    public let partials: URL
    public let availableCapacity: @Sendable (URL) -> UInt64?

    public init(
        destination: URL,
        partials: URL,
        availableCapacity: @escaping @Sendable (URL) -> UInt64? = RemoteFileTransferStorage.volumeAvailableCapacity
    ) {
        self.destination = destination
        self.partials = partials
        self.availableCapacity = availableCapacity
    }

    public static let volumeAvailableCapacity: @Sendable (URL) -> UInt64? = { url in
        var probe = url
        while !FileManager.default.fileExists(atPath: probe.path), probe.pathComponents.count > 1 {
            probe.deleteLastPathComponent()
        }
        #if os(iOS) || os(macOS)
        if let values = try? probe.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
            let capacity = values.volumeAvailableCapacityForImportantUsage, capacity > 0
        {
            return UInt64(capacity)
        }
        #endif
        guard let values = try? probe.resourceValues(forKeys: [.volumeAvailableCapacityKey]),
            let capacity = values.volumeAvailableCapacity
        else { return nil }
        return UInt64(max(0, capacity))
    }
}

public enum RemoteFileTransferRole: Sendable {
    /// Accepts uploads, serves list/fetch from `browser`, reveals on request.
    case host(browser: (any RemoteFileBrowsing)?, reveal: @Sendable (URL) -> Void)
    /// Accepts offers only for files it fetched.
    case controller
}

/// One file-transfer endpoint. Role-agnostic sending/receiving; the host
/// additionally serves listings and fetches. Exactly one outgoing transfer
/// streams at a time; frames are paced by the channel's buffered amount.
public actor RemoteFileTransferEngine {
    public typealias FrameSender = @Sendable (Data) async throws -> Void
    public typealias ChangeHandler = @Sendable ([RemoteFileTransferItem]) -> Void
    public typealias DiagnosticHandler = @Sendable (RemoteFileTransferDiagnostic) -> Void

    private enum Reply: Sendable {
        case accepted(UInt64)
        case rejected(RemoteFileTransferFailure)
        case done(String)
        case failed(RemoteFileTransferFailure)
        case cancelled
        case linkLost
        case timeout
    }

    private enum SendOutcome { case sent, linkLost }

    private struct Outgoing {
        var item: RemoteFileTransferItem
        let source: URL
        let removeAfterTransfer: Bool
        var sha256: String?
        var startedAt: ContinuousClock.Instant?
        var resumedFrom: UInt64 = 0
        var cancelRequested = false
        /// Identifies the run streaming this transfer; a retry or cancel
        /// clears it so a suspended older run cannot touch the new state.
        var runToken: UUID?
    }

    private struct Incoming {
        var item: RemoteFileTransferItem
        var sha256 = ""
        var expected: UInt64 = 0
        var handle: FileHandle?
        var hasher = SHA256()
        var startedAt: ContinuousClock.Instant?
        var resumedFrom: UInt64 = 0
        /// Controller downloads: re-requested after a link loss.
        var fetch: (root: RemoteFileRoot, path: [String])?
        var fetchEpoch: UInt64 = 0
    }

    private struct PartialMeta: Codable {
        let size: UInt64
        let sha256: String
        let createdMs: Int64
    }

    public static let maximumConcurrentIncoming = 4
    static let backpressureRetry: Duration = .milliseconds(4)
    static let progressInterval: Duration = .milliseconds(120)

    private let role: RemoteFileTransferRole
    private let storage: RemoteFileTransferStorage
    private let onChange: ChangeHandler
    private let onDiagnostic: DiagnosticHandler
    private let acceptTimeout: Duration
    private let verifyTimeout: Duration
    private let fetchTimeout: Duration
    private let listTimeout: Duration

    private let inbox: AsyncStream<Data>.Continuation
    private var inboxStream: AsyncStream<Data>?
    private var inboxTask: Task<Void, Never>?
    private let outbox: AsyncStream<(RemoteFileMessage, UInt64)>.Continuation
    private var outboxStream: AsyncStream<(RemoteFileMessage, UInt64)>?
    private var outboxTask: Task<Void, Never>?

    private var sender: FrameSender?
    private var linkEpoch: UInt64 = 0
    private var closed = false
    private var order: [UUID] = []
    private var outgoing: [UUID: Outgoing] = [:]
    private var incoming: [UUID: Incoming] = [:]
    private var waiters: [UUID: (token: UUID, continuation: CheckedContinuation<Reply, Never>)] = [:]
    private var earlyReplies: [UUID: Reply] = [:]
    private var listWaiters: [UUID: CheckedContinuation<RemoteFileListing, Error>] = [:]
    private var pumpTask: Task<Void, Never>?
    private var lastProgressNotice = ContinuousClock.now
    /// Expired partials are purged lazily on the first incoming offer, so a
    /// session that never receives files never touches a protected folder.
    private var partialsPurged = false
    /// The inbox pauses while detached: a frame that reaches the engine
    /// before its link's `attach` (separate delivery paths) waits for it.
    private var attachWaiters: [CheckedContinuation<Void, Never>] = []

    public init(
        role: RemoteFileTransferRole,
        storage: RemoteFileTransferStorage,
        acceptTimeout: Duration = .seconds(90),
        verifyTimeout: Duration = .seconds(60),
        fetchTimeout: Duration = .seconds(120),
        listTimeout: Duration = .seconds(60),
        onDiagnostic: @escaping DiagnosticHandler = { _ in },
        onChange: @escaping ChangeHandler = { _ in }
    ) {
        self.role = role
        self.storage = storage
        self.acceptTimeout = acceptTimeout
        self.verifyTimeout = verifyTimeout
        self.fetchTimeout = fetchTimeout
        self.listTimeout = listTimeout
        self.onDiagnostic = onDiagnostic
        self.onChange = onChange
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
        pumpTask?.cancel()
    }

    // MARK: Link

    /// The `file` channel is open. Paused transfers resume from their offsets.
    public func attach(sender: @escaping FrameSender) {
        guard !closed else { return }
        startInboxIfNeeded()
        // A replacement link (new peer before the old close arrived) first
        // pauses everything bound to the old one.
        if self.sender != nil { pauseAll() }
        linkEpoch &+= 1
        self.sender = sender
        resumeAttachWaiters()
        for id in order {
            if var record = outgoing[id], record.item.state == .waitingForConnection {
                record.item.state = .queued
                outgoing[id] = record
            }
        }
        let epoch = linkEpoch
        for id in order {
            guard let record = incoming[id], record.fetch != nil, !record.item.state.isTerminal,
                record.handle == nil
            else { continue }
            requestFetch(id, epoch: epoch)
        }
        notify()
        schedulePump()
    }

    /// The `file` channel closed. Nothing is discarded; partials stay on disk.
    public func detach() {
        guard sender != nil else { return }
        linkEpoch &+= 1
        sender = nil
        pauseAll()
        notify()
    }

    /// Permanent end (leaving the remote screen / host session finished).
    public func close() {
        guard !closed else { return }
        closed = true
        linkEpoch &+= 1
        sender = nil
        for id in order {
            if var record = outgoing[id] {
                if !record.item.state.isTerminal { record.item.state = .failed(.connectionLost) }
                if record.removeAfterTransfer { try? FileManager.default.removeItem(at: record.source) }
                outgoing[id] = record
            }
            if var record = incoming[id], !record.item.state.isTerminal {
                try? record.handle?.close()
                record.handle = nil
                record.item.state = .failed(.connectionLost)
                incoming[id] = record
            }
        }
        resolveAllWaiters(.linkLost)
        failListWaiters(.connectionLost)
        resumeAttachWaiters()
        inbox.finish()
        outbox.finish()
        pumpTask?.cancel()
        notify()
    }

    /// Feed one frame received on the `file` channel. Never blocks the caller
    /// on disk or hashing work; frames are processed strictly in order.
    public nonisolated func receive(_ data: Data) {
        inbox.yield(data)
    }

    public func items() -> [RemoteFileTransferItem] {
        order.compactMap { outgoing[$0]?.item ?? incoming[$0]?.item }
    }

    public var isAttached: Bool { sender != nil }

    // MARK: User actions

    @discardableResult
    public func send(_ sources: [RemoteFileTransferSource]) -> [UUID] {
        guard !closed else { return [] }
        var ids: [UUID] = []
        for source in sources.prefix(RemoteFileTransferLimits.maximumFilesPerBatch) {
            let id = UUID()
            let size = (try? source.url.resourceValues(forKeys: [.fileSizeKey]).fileSize).flatMap { $0 }.map(UInt64.init) ?? 0
            var state: RemoteFileTransferState = sender == nil ? .waitingForConnection : .queued
            if size > RemoteFileTransferLimits.maximumFileBytes { state = .failed(.tooLarge) }
            if !FileManager.default.isReadableFile(atPath: source.url.path) { state = .failed(.notFound) }
            let item = RemoteFileTransferItem(
                id: id, direction: .outgoing, name: RemoteFileNaming.sanitized(source.name),
                size: size, transferred: 0, state: state)
            outgoing[id] = .init(item: item, source: source.url, removeAfterTransfer: source.removeAfterTransfer)
            order.append(id)
            ids.append(id)
        }
        notify()
        schedulePump()
        return ids
    }

    /// Controller: ask the host to send `path` under `root` back.
    @discardableResult
    public func fetch(root: RemoteFileRoot, path: [String], size: UInt64) -> UUID? {
        guard !closed, case .controller = role, !path.isEmpty, RemoteFileNaming.isValidPath(path) else { return nil }
        let id = UUID()
        let item = RemoteFileTransferItem(
            id: id, direction: .incoming, name: RemoteFileNaming.sanitized(path.last ?? "file"),
            size: size, transferred: 0, state: sender == nil ? .waitingForConnection : .preparing)
        incoming[id] = .init(item: item, fetch: (root, path))
        order.append(id)
        notify()
        if sender != nil { requestFetch(id, epoch: linkEpoch) }
        return id
    }

    public func list(root: RemoteFileRoot, path: [String]) async throws -> RemoteFileListing {
        guard !closed, case .controller = role else { throw RemoteFileTransferFailure.unsupported }
        guard sender != nil else { throw RemoteFileTransferFailure.connectionLost }
        guard root.isKnown, RemoteFileNaming.isValidPath(path) else { throw RemoteFileTransferFailure.notFound }
        let requestId = UUID()
        let epoch = linkEpoch
        let timeout = listTimeout
        return try await withCheckedThrowingContinuation { continuation in
            listWaiters[requestId] = continuation
            Task { [weak self] in
                guard let self else { return }
                if await self.sendMessage(.list(requestId: requestId, root: root, path: path), epoch: epoch) == .linkLost {
                    await self.failListWaiter(requestId, .connectionLost)
                    return
                }
                try? await Task.sleep(for: timeout)
                await self.failListWaiter(requestId, .timeout)
            }
        }
    }

    public func cancel(_ id: UUID) {
        if var record = outgoing[id], !record.item.state.isTerminal {
            let wasActive = record.item.state != .queued && record.item.state != .waitingForConnection
            record.cancelRequested = true
            record.runToken = nil
            record.item.state = .cancelled
            outgoing[id] = record
            if wasActive, sender != nil { fireAndForget(.cancel(id: id)) }
            resolveReply(id, .cancelled)
            finishOutgoing(id, outcome: "cancelled")
        } else if var record = incoming[id], !record.item.state.isTerminal {
            try? record.handle?.close()
            record.handle = nil
            record.item.state = .cancelled
            incoming[id] = record
            removePartial(id)
            if sender != nil { fireAndForget(.cancel(id: id)) }
            emitDiagnostic(incoming: record, outcome: "cancelled")
        }
        notify()
    }

    /// Failed or cancelled rows can be retried; the receiver resumes any
    /// stored partial for the same transfer id.
    public func retry(_ id: UUID) {
        guard !closed else { return }
        if var record = outgoing[id], Self.isRetryable(record.item.state) {
            guard FileManager.default.isReadableFile(atPath: record.source.path) else {
                record.item.state = .failed(.notFound)
                outgoing[id] = record
                return notify()
            }
            if record.item.state == .failed(.hashMismatch) { record.sha256 = nil }
            record.cancelRequested = false
            record.runToken = nil
            record.item.transferred = 0
            record.item.state = sender == nil ? .waitingForConnection : .queued
            outgoing[id] = record
            earlyReplies[id] = nil
            notify()
            schedulePump()
        } else if var record = incoming[id], record.fetch != nil, Self.isRetryable(record.item.state) {
            record.item.transferred = 0
            record.item.state = sender == nil ? .waitingForConnection : .preparing
            incoming[id] = record
            notify()
            if sender != nil { requestFetch(id, epoch: linkEpoch) }
        }
    }

    static func isRetryable(_ state: RemoteFileTransferState) -> Bool {
        switch state {
        case .failed, .cancelled: true
        default: false
        }
    }

    /// Remove a finished row from the list (its exit).
    public func dismiss(_ id: UUID) {
        if let record = outgoing[id] {
            guard record.item.state.isTerminal else { return }
            if record.removeAfterTransfer { try? FileManager.default.removeItem(at: record.source) }
            outgoing[id] = nil
        } else if let record = incoming[id] {
            guard record.item.state.isTerminal else { return }
            incoming[id] = nil
        } else { return }
        order.removeAll { $0 == id }
        notify()
    }

    /// Controller: ask the host to show an uploaded file in Finder.
    public func reveal(_ id: UUID) {
        guard case .controller = role, outgoing[id]?.item.state == .done, sender != nil else { return }
        fireAndForget(.reveal(id: id))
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

    private func resumeAttachWaiters() {
        let pending = attachWaiters
        attachWaiters.removeAll()
        for waiter in pending { waiter.resume() }
    }

    func process(_ data: Data) async {
        guard !closed else { return }
        let frame: RemoteFileFrame
        do { frame = try RemoteFileFrameCodec.decode(data) } catch { return }
        switch frame {
        case .chunk(let id, let offset, let payload):
            receiveChunk(id: id, offset: offset, payload: payload)
        case .message(let message):
            await handle(message)
        }
    }

    private func handle(_ message: RemoteFileMessage) async {
        switch message {
        case .offer(let id, let name, let size, let sha256):
            await handleOffer(id: id, name: name, size: size, sha256: sha256)
        case .accept(let id, let offset):
            resolveReply(id, .accepted(offset))
        case .reject(let id, let reason):
            if incoming[id]?.fetch != nil {
                failIncoming(id, reason, notifyPeer: false)
            } else {
                resolveReply(id, .rejected(reason))
            }
        case .done(let id, let savedName):
            resolveReply(id, .done(savedName))
        case .failed(let id, let reason):
            if incoming[id] != nil {
                failIncoming(id, reason, notifyPeer: false)
            } else {
                resolveReply(id, .failed(reason))
            }
        case .cancel(let id):
            if var record = incoming[id], !record.item.state.isTerminal {
                try? record.handle?.close()
                record.handle = nil
                record.item.state = .cancelled
                incoming[id] = record
                removePartial(id)
                emitDiagnostic(incoming: record, outcome: "peer_cancelled")
                notify()
            } else if var record = outgoing[id], !record.item.state.isTerminal {
                record.cancelRequested = true
                record.item.state = .cancelled
                outgoing[id] = record
                resolveReply(id, .cancelled)
                finishOutgoing(id, outcome: "peer_cancelled")
                notify()
            }
        case .list(let requestId, let root, let path):
            serveList(requestId: requestId, root: root, path: path)
        case .listing(let requestId, let listing):
            listWaiters.removeValue(forKey: requestId)?.resume(returning: listing)
        case .listFailed(let requestId, let reason):
            listWaiters.removeValue(forKey: requestId)?.resume(throwing: reason)
        case .fetch(let id, let root, let path):
            serveFetch(id: id, root: root, path: path)
        case .reveal(let id):
            if case .host(_, let reveal) = role, let url = incoming[id]?.item.localURL,
                incoming[id]?.item.state == .done
            {
                reveal(url)
            }
        default:
            // `.ignored` and v2 messages (served by `RemoteFileTaskEngine`).
            break
        }
    }

    // MARK: Incoming

    private func handleOffer(id: UUID, name: String, size: UInt64, sha256: String) async {
        let epoch = linkEpoch
        var record: Incoming
        switch role {
        case .controller:
            guard let existing = incoming[id], existing.fetch != nil, !existing.item.state.isTerminal else {
                fireAndForget(.reject(id: id, reason: .unsupported))
                return
            }
            record = existing
        case .host:
            if let existing = incoming[id], existing.item.state == .done, existing.sha256 == sha256,
                existing.item.size == size, let savedName = existing.item.savedName
            {
                // The sender missed our verdict across a link loss.
                fireAndForget(.accept(id: id, offset: size))
                fireAndForget(.done(id: id, savedName: savedName))
                return
            }
            if let existing = incoming[id], !existing.item.state.isTerminal {
                record = existing
            } else {
                let active = incoming.values.filter { !$0.item.state.isTerminal }.count
                guard active < Self.maximumConcurrentIncoming else {
                    fireAndForget(.reject(id: id, reason: .busy))
                    return
                }
                record = .init(item: .init(
                    id: id, direction: .incoming, name: RemoteFileNaming.sanitized(name),
                    size: size, transferred: 0, state: .preparing))
                if !order.contains(id) { order.append(id) }
            }
        }
        try? record.handle?.close()
        record.handle = nil
        record.item.size = size
        record.item.state = .preparing
        if case .host = role { record.item.name = RemoteFileNaming.sanitized(name) }
        record.sha256 = sha256
        incoming[id] = record
        notify()

        guard size <= RemoteFileTransferLimits.maximumFileBytes else {
            return rejectIncoming(id, .tooLarge)
        }
        let storage = storage
        let purge = !partialsPurged
        partialsPurged = true
        let prepared: Result<(FileHandle, SHA256Box, UInt64), RemoteFileTransferFailure> = await Task.detached {
            if purge { Self.purgeExpiredPartials(in: storage.partials) }
            return Self.preparePartial(id: id, size: size, sha256: sha256, storage: storage)
        }.value
        guard linkEpoch == epoch, var current = incoming[id], current.item.state == .preparing else {
            if case .success(let opened) = prepared { try? opened.0.close() }
            // The link changed while preparing: wait for the sender's re-offer.
            if var stale = incoming[id], stale.item.state == .preparing {
                stale.item.state = .waitingForConnection
                incoming[id] = stale
                notify()
            }
            return
        }
        switch prepared {
        case .failure(let reason):
            return rejectIncoming(id, reason)
        case .success(let (handle, hasher, offset)):
            current.handle = handle
            current.hasher = hasher.hasher
            current.expected = offset
            current.resumedFrom = offset
            current.item.transferred = offset
            current.item.state = .transferring
            current.startedAt = .now
            incoming[id] = current
            notify()
            fireAndForget(.accept(id: id, offset: offset))
            if offset == size { finalizeIncoming(id) }
        }
    }

    private func rejectIncoming(_ id: UUID, _ reason: RemoteFileTransferFailure) {
        guard var record = incoming[id] else { return }
        record.item.state = .failed(reason)
        incoming[id] = record
        fireAndForget(.reject(id: id, reason: reason))
        emitDiagnostic(incoming: record, outcome: reason.rawValue)
        notify()
    }

    private func receiveChunk(id: UUID, offset: UInt64, payload: Data) {
        guard var record = incoming[id], record.item.state == .transferring, let handle = record.handle else {
            return
        }
        guard offset == record.expected, offset + UInt64(payload.count) <= record.item.size else {
            return failIncoming(id, .protocolError, notifyPeer: true)
        }
        do {
            try handle.write(contentsOf: payload)
        } catch {
            return failIncoming(id, RemoteFileSystemBrowser.failure(for: error) == .diskFull ? .diskFull : .ioError,
                notifyPeer: true)
        }
        record.hasher.update(data: payload)
        record.expected += UInt64(payload.count)
        record.item.transferred = record.expected
        incoming[id] = record
        if record.expected == record.item.size {
            finalizeIncoming(id)
        } else {
            notifyProgress()
        }
    }

    private func finalizeIncoming(_ id: UUID) {
        guard var record = incoming[id] else { return }
        try? record.handle?.close()
        record.handle = nil
        let digest = record.hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard digest == record.sha256 else {
            incoming[id] = record
            return failIncoming(id, .hashMismatch, notifyPeer: true)
        }
        let manager = FileManager.default
        let destination = storage.destination
        do {
            try manager.createDirectory(at: destination, withIntermediateDirectories: true)
            let finalName = RemoteFileNaming.collisionFreeName(for: record.item.name) {
                manager.fileExists(atPath: destination.appendingPathComponent($0).path)
            }
            let finalURL = destination.appendingPathComponent(finalName)
            try manager.moveItem(at: partialURL(id), to: finalURL)
            try? manager.removeItem(at: metaURL(id))
            record.item.state = .done
            record.item.savedName = finalName
            record.item.localURL = finalURL
            incoming[id] = record
            fireAndForget(.done(id: id, savedName: finalName))
            emitDiagnostic(incoming: record, outcome: "done")
            notify()
        } catch {
            incoming[id] = record
            failIncoming(id, RemoteFileSystemBrowser.failure(for: error), notifyPeer: true)
        }
    }

    private func failIncoming(_ id: UUID, _ reason: RemoteFileTransferFailure, notifyPeer: Bool) {
        guard var record = incoming[id], !record.item.state.isTerminal else { return }
        try? record.handle?.close()
        record.handle = nil
        record.item.state = .failed(reason)
        incoming[id] = record
        removePartial(id)
        if notifyPeer { fireAndForget(.failed(id: id, reason: reason)) }
        emitDiagnostic(incoming: record, outcome: reason.rawValue)
        notify()
    }

    private func requestFetch(_ id: UUID, epoch: UInt64) {
        guard var record = incoming[id], let fetch = record.fetch else { return }
        record.item.state = .preparing
        record.fetchEpoch = epoch
        incoming[id] = record
        fireAndForget(.fetch(id: id, root: fetch.root, path: fetch.path))
        let timeout = fetchTimeout
        Task { [weak self] in
            try? await Task.sleep(for: timeout)
            await self?.expireFetch(id, epoch: epoch)
        }
    }

    private func expireFetch(_ id: UUID, epoch: UInt64) {
        guard let record = incoming[id], record.fetchEpoch == epoch, linkEpoch == epoch,
            record.item.state == .preparing
        else { return }
        failIncoming(id, .timeout, notifyPeer: false)
    }

    // MARK: Host services

    private func serveList(requestId: UUID, root: RemoteFileRoot, path: [String]) {
        guard case .host(let browser, _) = role, let browser else {
            fireAndForget(.listFailed(requestId: requestId, reason: .unsupported))
            return
        }
        let epoch = linkEpoch
        Task.detached { [weak self] in
            let reply: RemoteFileMessage
            do {
                reply = .listing(requestId: requestId, listing: try browser.list(root: root, path: path))
            } catch let reason as RemoteFileTransferFailure {
                reply = .listFailed(requestId: requestId, reason: reason)
            } catch {
                reply = .listFailed(requestId: requestId, reason: RemoteFileSystemBrowser.failure(for: error))
            }
            _ = await self?.sendMessage(reply, epoch: epoch)
        }
    }

    private func serveFetch(id: UUID, root: RemoteFileRoot, path: [String]) {
        guard case .host(let browser, _) = role, let browser else {
            fireAndForget(.reject(id: id, reason: .unsupported))
            return
        }
        if var record = outgoing[id] {
            // Re-request after a link loss: resume (or resend) the same
            // transfer unless it is streaming right now.
            if record.item.state.isTerminal || record.item.state == .waitingForConnection {
                record.item.state = .queued
                record.item.transferred = 0
                record.cancelRequested = false
                record.runToken = nil
                outgoing[id] = record
                earlyReplies[id] = nil
                notify()
                schedulePump()
            }
            return
        }
        let epoch = linkEpoch
        Task.detached { [weak self] in
            do {
                let url = try browser.resolveFile(root: root, path: path)
                await self?.enqueueFetched(id: id, url: url, name: path.last ?? url.lastPathComponent)
            } catch let reason as RemoteFileTransferFailure {
                _ = await self?.sendMessage(.reject(id: id, reason: reason), epoch: epoch)
            } catch {
                _ = await self?.sendMessage(.reject(id: id, reason: RemoteFileSystemBrowser.failure(for: error)), epoch: epoch)
            }
        }
    }

    private func enqueueFetched(id: UUID, url: URL, name: String) {
        guard !closed, outgoing[id] == nil else { return }
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize).flatMap { $0 }.map(UInt64.init) ?? 0
        outgoing[id] = .init(
            item: .init(id: id, direction: .outgoing, name: RemoteFileNaming.sanitized(name), size: size,
                transferred: 0, state: sender == nil ? .waitingForConnection : .queued),
            source: url, removeAfterTransfer: false)
        order.append(id)
        notify()
        schedulePump()
    }

    // MARK: Outgoing pump

    private func schedulePump() {
        guard pumpTask == nil, !closed, sender != nil else { return }
        pumpTask = Task { [weak self] in
            await self?.pump()
        }
    }

    private func pump() async {
        while !closed, sender != nil, let id = order.first(where: { outgoing[$0]?.item.state == .queued }) {
            await runOutgoing(id)
        }
        pumpTask = nil
        // A transfer queued while the last one was finishing.
        if !closed, sender != nil, order.contains(where: { outgoing[$0]?.item.state == .queued }) {
            schedulePump()
        }
    }

    private func runOutgoing(_ id: UUID) async {
        guard var record = outgoing[id] else { return }
        let epoch = linkEpoch
        let run = UUID()
        record.runToken = run
        record.item.state = .preparing
        if record.startedAt == nil { record.startedAt = .now }
        outgoing[id] = record
        notify()

        if record.sha256 == nil {
            let source = record.source
            let hashed: Result<(String, UInt64), RemoteFileTransferFailure> = await Task.detached {
                Self.digest(of: source)
            }.value
            guard owns(id, run), var current = outgoing[id] else { return }
            switch hashed {
            case .failure(let reason):
                return failOutgoing(id, reason, notifyPeer: false, run: run)
            case .success(let (digest, size)):
                guard size <= RemoteFileTransferLimits.maximumFileBytes else {
                    return failOutgoing(id, .tooLarge, notifyPeer: false, run: run)
                }
                current.sha256 = digest
                current.item.size = size
                outgoing[id] = current
                record = current
            }
        }
        guard let digest = record.sha256 else { return }
        guard linkEpoch == epoch else { return pause(id, run: run) }
        earlyReplies[id] = nil
        guard await sendMessage(.offer(id: id, name: record.item.name, size: record.item.size, sha256: digest),
            epoch: epoch) == .sent
        else { return pause(id, run: run) }

        let offset: UInt64
        switch await awaitReply(id, timeout: acceptTimeout) {
        case .accepted(let value):
            guard value <= record.item.size else { return failOutgoing(id, .protocolError, notifyPeer: true, run: run) }
            offset = value
        case .rejected(let reason), .failed(let reason):
            return failOutgoing(id, reason, notifyPeer: false, run: run)
        case .done(let savedName):
            return completeOutgoing(id, savedName: savedName, run: run)
        case .cancelled:
            return
        case .linkLost:
            return pause(id, run: run)
        case .timeout:
            return failOutgoing(id, .timeout, notifyPeer: true, run: run)
        }

        guard owns(id, run), var active = outgoing[id] else { return }
        active.item.state = .transferring
        active.item.transferred = offset
        active.resumedFrom = offset
        outgoing[id] = active
        notify()

        if offset < active.item.size {
            let handle: FileHandle
            do {
                handle = try FileHandle(forReadingFrom: active.source)
                try handle.seek(toOffset: offset)
            } catch {
                return failOutgoing(id, RemoteFileSystemBrowser.failure(for: error), notifyPeer: true, run: run)
            }
            defer { try? handle.close() }
            var position = offset
            while position < active.item.size {
                guard owns(id, run) else { return }
                if let early = earlyReplies[id] {
                    earlyReplies[id] = nil
                    if case .failed(let reason) = early { return failOutgoing(id, reason, notifyPeer: false, run: run) }
                    if case .cancelled = early { return }
                }
                let count = Int(min(UInt64(RemoteFileTransferLimits.chunkBytes), active.item.size - position))
                let payload: Data
                do {
                    guard let read = try handle.read(upToCount: count), read.count == count else {
                        return failOutgoing(id, .ioError, notifyPeer: true, run: run)
                    }
                    payload = read
                } catch {
                    return failOutgoing(id, .ioError, notifyPeer: true, run: run)
                }
                let frame: Data
                do { frame = try RemoteFileFrameCodec.encodeChunk(id: id, offset: position, payload: payload) }
                catch { return failOutgoing(id, .protocolError, notifyPeer: true, run: run) }
                guard await sendFrame(frame, epoch: epoch) == .sent else { return pause(id, run: run) }
                position += UInt64(count)
                guard owns(id, run), var progress = outgoing[id] else { return }
                progress.item.transferred = position
                outgoing[id] = progress
                notifyProgress()
            }
        }

        guard owns(id, run), var sent = outgoing[id] else { return }
        sent.item.state = .verifying
        outgoing[id] = sent
        notify()
        let verdict: Reply
        if let early = earlyReplies.removeValue(forKey: id) { verdict = early }
        else { verdict = await awaitReply(id, timeout: verifyTimeout) }
        switch verdict {
        case .done(let savedName):
            completeOutgoing(id, savedName: savedName, run: run)
        case .failed(let reason), .rejected(let reason):
            if reason == .hashMismatch, owns(id, run) { outgoing[id]?.sha256 = nil }
            failOutgoing(id, reason, notifyPeer: false, run: run)
        case .accepted, .cancelled:
            return
        case .linkLost:
            pause(id, run: run)
        case .timeout:
            failOutgoing(id, .timeout, notifyPeer: false, run: run)
        }
    }

    private func owns(_ id: UUID, _ run: UUID) -> Bool {
        guard let record = outgoing[id] else { return false }
        return record.runToken == run && !record.cancelRequested
    }

    private func completeOutgoing(_ id: UUID, savedName: String, run: UUID) {
        guard owns(id, run), var finished = outgoing[id], !finished.item.state.isTerminal else { return }
        finished.item.state = .done
        finished.item.savedName = savedName
        finished.item.transferred = finished.item.size
        outgoing[id] = finished
        finishOutgoing(id, outcome: "done")
        notify()
    }

    private func pause(_ id: UUID, run: UUID) {
        guard owns(id, run), var record = outgoing[id], !record.item.state.isTerminal else { return }
        record.item.state = sender == nil ? .waitingForConnection : .queued
        outgoing[id] = record
        notify()
    }

    private func failOutgoing(
        _ id: UUID, _ reason: RemoteFileTransferFailure, notifyPeer: Bool, run: UUID? = nil
    ) {
        if let run, !owns(id, run) { return }
        guard var record = outgoing[id], !record.item.state.isTerminal else { return }
        record.item.state = .failed(reason)
        outgoing[id] = record
        if notifyPeer { fireAndForget(.failed(id: id, reason: reason)) }
        finishOutgoing(id, outcome: reason.rawValue)
        notify()
    }

    private func finishOutgoing(_ id: UUID, outcome: String) {
        guard let record = outgoing[id] else { return }
        earlyReplies[id] = nil
        if record.removeAfterTransfer, record.item.state == .done {
            try? FileManager.default.removeItem(at: record.source)
        }
        let duration = record.startedAt.map { Self.milliseconds(ContinuousClock.now - $0) } ?? 0
        onDiagnostic(.init(direction: .outgoing, outcome: outcome, bytes: record.item.transferred,
            resumedFromBytes: record.resumedFrom, durationMs: duration))
    }

    private func pauseAll() {
        for id in order {
            if var record = outgoing[id], !record.item.state.isTerminal {
                record.item.state = .waitingForConnection
                outgoing[id] = record
            }
            if var record = incoming[id], !record.item.state.isTerminal {
                try? record.handle?.close()
                record.handle = nil
                record.item.state = .waitingForConnection
                incoming[id] = record
            }
        }
        resolveAllWaiters(.linkLost)
        failListWaiters(.connectionLost)
    }

    // MARK: Replies

    private func awaitReply(_ id: UUID, timeout: Duration) async -> Reply {
        if let early = earlyReplies.removeValue(forKey: id) { return early }
        let token = UUID()
        return await withCheckedContinuation { continuation in
            // A superseded run's wait ends instead of leaking.
            waiters.removeValue(forKey: id)?.continuation.resume(returning: .cancelled)
            waiters[id] = (token, continuation)
            Task { [weak self] in
                try? await Task.sleep(for: timeout)
                await self?.expireReply(id, token: token)
            }
        }
    }

    private func expireReply(_ id: UUID, token: UUID) {
        guard let waiter = waiters[id], waiter.token == token else { return }
        waiters[id] = nil
        waiter.continuation.resume(returning: .timeout)
    }

    private func resolveReply(_ id: UUID, _ reply: Reply) {
        if let waiter = waiters.removeValue(forKey: id) {
            waiter.continuation.resume(returning: reply)
        } else if let record = outgoing[id], !record.item.state.isTerminal {
            earlyReplies[id] = reply
        }
    }

    private func resolveAllWaiters(_ reply: Reply) {
        let pending = waiters
        waiters.removeAll()
        for waiter in pending.values { waiter.continuation.resume(returning: reply) }
    }

    private func failListWaiter(_ requestId: UUID, _ reason: RemoteFileTransferFailure) {
        listWaiters.removeValue(forKey: requestId)?.resume(throwing: reason)
    }

    private func failListWaiters(_ reason: RemoteFileTransferFailure) {
        let pending = listWaiters
        listWaiters.removeAll()
        for waiter in pending.values { waiter.resume(throwing: reason) }
    }

    // MARK: Sending

    /// Replies leave in the order they were produced (accept before done).
    private func fireAndForget(_ message: RemoteFileMessage) {
        outbox.yield((message, linkEpoch))
    }

    private func sendMessage(_ message: RemoteFileMessage, epoch: UInt64) async -> SendOutcome {
        guard let data = try? RemoteFileFrameCodec.encode(message) else { return .linkLost }
        return await sendFrame(data, epoch: epoch)
    }

    private func sendFrame(_ data: Data, epoch: UInt64) async -> SendOutcome {
        while true {
            guard !closed, let sender, linkEpoch == epoch else { return .linkLost }
            do {
                try await sender(data)
                return .sent
            } catch let error as RemoteTransportError where error == .dataChannelBackpressure {
                try? await Task.sleep(for: Self.backpressureRetry)
            } catch {
                // The channel refused a frame: treat it as closed until a
                // fresh `attach` proves the link again (no hot retry loop).
                if linkEpoch == epoch { detach() }
                return .linkLost
            }
        }
    }

    // MARK: Notifications

    private func notify() {
        lastProgressNotice = .now
        onChange(items())
    }

    private func notifyProgress() {
        guard ContinuousClock.now - lastProgressNotice >= Self.progressInterval else { return }
        notify()
    }

    private func emitDiagnostic(incoming record: Incoming, outcome: String) {
        let duration = record.startedAt.map { Self.milliseconds(ContinuousClock.now - $0) } ?? 0
        onDiagnostic(.init(direction: .incoming, outcome: outcome, bytes: record.item.transferred,
            resumedFromBytes: record.resumedFrom, durationMs: duration))
    }

    static func milliseconds(_ duration: Duration) -> Int64 {
        let parts = duration.components
        return parts.seconds * 1_000 + parts.attoseconds / 1_000_000_000_000_000
    }

    // MARK: Disk

    private func partialURL(_ id: UUID) -> URL { storage.partials.appendingPathComponent("\(id.uuidString).part") }
    private func metaURL(_ id: UUID) -> URL { storage.partials.appendingPathComponent("\(id.uuidString).json") }

    private func removePartial(_ id: UUID) {
        try? FileManager.default.removeItem(at: partialURL(id))
        try? FileManager.default.removeItem(at: metaURL(id))
    }

    /// Discards interrupted partials older than the resume lifetime.
    public nonisolated static func purgeExpiredPartials(in directory: URL, now: Date = Date()) {
        let manager = FileManager.default
        guard let names = try? manager.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasSuffix(".part") || name.hasSuffix(".json") {
            let url = directory.appendingPathComponent(name)
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if now.timeIntervalSince(modified) > RemoteFileTransferLimits.partialLifetime {
                try? manager.removeItem(at: url)
            }
        }
    }

    final class SHA256Box: @unchecked Sendable {
        var hasher: SHA256
        init(_ hasher: SHA256) { self.hasher = hasher }
    }

    nonisolated static func digest(of url: URL) -> Result<(String, UInt64), RemoteFileTransferFailure> {
        do {
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            var hasher = SHA256()
            var total: UInt64 = 0
            while let block = try handle.read(upToCount: 1 << 20), !block.isEmpty {
                hasher.update(data: block)
                total += UInt64(block.count)
                if total > RemoteFileTransferLimits.maximumFileBytes { return .failure(.tooLarge) }
            }
            return .success((hasher.finalize().map { String(format: "%02x", $0) }.joined(), total))
        } catch {
            return .failure(RemoteFileSystemBrowser.failure(for: error))
        }
    }

    /// Opens (or resumes) `<id>.part`. A partial is reused only when its
    /// metadata matches the offer; the hasher is re-seeded from its bytes.
    nonisolated static func preparePartial(
        id: UUID, size: UInt64, sha256: String, storage: RemoteFileTransferStorage
    ) -> Result<(FileHandle, SHA256Box, UInt64), RemoteFileTransferFailure> {
        let manager = FileManager.default
        let part = storage.partials.appendingPathComponent("\(id.uuidString).part")
        let meta = storage.partials.appendingPathComponent("\(id.uuidString).json")
        do {
            try manager.createDirectory(at: storage.partials, withIntermediateDirectories: true)
            try manager.createDirectory(at: storage.destination, withIntermediateDirectories: true)
            var offset: UInt64 = 0
            if let data = try? Data(contentsOf: meta),
                let stored = try? JSONDecoder().decode(PartialMeta.self, from: data),
                stored.size == size, stored.sha256 == sha256,
                let length = (try? manager.attributesOfItem(atPath: part.path)[.size] as? NSNumber)?.uint64Value,
                length <= size
            {
                offset = length
            } else {
                try? manager.removeItem(at: part)
                let stored = PartialMeta(size: size, sha256: sha256,
                    createdMs: Int64(Date().timeIntervalSince1970 * 1_000))
                try JSONEncoder().encode(stored).write(to: meta, options: .atomic)
            }
            let needed = size - offset + RemoteFileTransferLimits.freeSpaceReserveBytes
            if let available = storage.availableCapacity(storage.partials), available < needed {
                return .failure(.diskFull)
            }
            if !manager.fileExists(atPath: part.path) {
                guard manager.createFile(atPath: part.path, contents: nil) else { return .failure(.permissionDenied) }
            }
            var hasher = SHA256()
            if offset > 0 {
                let reader = try FileHandle(forReadingFrom: part)
                defer { try? reader.close() }
                var remaining = offset
                while remaining > 0, let block = try reader.read(upToCount: Int(min(remaining, 1 << 20))), !block.isEmpty {
                    hasher.update(data: block)
                    remaining -= UInt64(block.count)
                }
                guard remaining == 0 else { return .failure(.ioError) }
            }
            let handle = try FileHandle(forWritingTo: part)
            try handle.truncate(atOffset: offset)
            try handle.seek(toOffset: offset)
            return .success((handle, SHA256Box(hasher), offset))
        } catch let reason as RemoteFileTransferFailure {
            return .failure(reason)
        } catch {
            return .failure(RemoteFileSystemBrowser.failure(for: error))
        }
    }
}
