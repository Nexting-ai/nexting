import Foundation

/// Bulk diagnostics share the access link with signaling and media. A lease
/// covers preparation through teardown; all peers in this process must finish
/// before backlog uploads resume. No media callback waits for network I/O.
public final class RemoteMediaActivity: @unchecked Sendable {
    public static let shared = RemoteMediaActivity()
    private let lock = NSLock()
    private var peers: Set<UUID> = []
    private var uploads: [UUID: @Sendable () -> Void] = [:]

    public init() {}

    public final class Lease: Sendable {
        private let owner: RemoteMediaActivity
        private let id: UUID
        init(owner: RemoteMediaActivity, id: UUID) { self.owner = owner; self.id = id }
        public func end() { owner.end(id) }
        deinit { end() }
    }

    public func begin() -> Lease {
        let id = UUID()
        let cancellations = lock.withLock {
            peers.insert(id)
            return Array(uploads.values)
        }
        // Cancellation handlers may re-enter this owner; never invoke under lock.
        cancellations.forEach { $0() }
        return Lease(owner: self, id: id)
    }

    private func end(_ id: UUID) { _ = lock.withLock { peers.remove(id) } }
    var isActive: Bool { lock.withLock { !peers.isEmpty } }

    /// Nil means deferred, not acknowledged. Starting a peer cancels an upload
    /// already in flight; its unacknowledged file remains for an idempotent retry.
    func uploadIfIdle<Value: Sendable>(
        _ operation: @escaping @Sendable () async throws -> Value
    ) async throws -> Value? {
        let id = UUID()
        let task: Task<Value, Error>? = lock.withLock {
            guard peers.isEmpty else { return nil }
            let task = Task(priority: .utility) {
                try Task.checkCancellation()
                return try await operation()
            }
            uploads[id] = { task.cancel() }
            return task
        }
        guard let task else { return nil }
        defer { _ = lock.withLock { uploads.removeValue(forKey: id) } }
        return try await withTaskCancellationHandler {
            do {
                let result = try await task.value
                guard !task.isCancelled else { throw CancellationError() }
                return result
            } catch {
                // URLSession and host signing transports have different
                // cancellation errors. Neither is an upload/backoff failure.
                if task.isCancelled { throw CancellationError() }
                throw error
            }
        } onCancel: { task.cancel() }
    }
}
