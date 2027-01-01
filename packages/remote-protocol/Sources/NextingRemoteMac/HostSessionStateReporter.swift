import Foundation
import NextingRemoteProtocol

/// One session's ordered, best-effort Cloud ledger. Enqueue never waits for
/// HTTP: observability cannot hold up controlReady or release of held input.
public actor HostSessionStateReporter {
    public typealias Writer = @Sendable (String?, String?, String?) async -> Void

    private struct Report {
        let state: String?
        var pathType: String?
        let closeReason: String?
    }

    private struct FlushWaiter {
        let continuation: CheckedContinuation<Bool, Never>
        let timeout: Task<Void, Never>
    }

    private let generation: RemoteConnectionGeneration
    private let write: Writer
    private let diagnostic: (@Sendable (String?, String?, String?) -> Void)?
    private var pending: [Report] = []
    private var worker: Task<Void, Never>?
    private var latestPath: String?
    private var closed = false
    private var flushWaiters: [UUID: FlushWaiter] = [:]

    public init(
        generation: RemoteConnectionGeneration,
        diagnostic: (@Sendable (String?, String?, String?) -> Void)? = nil,
        write: @escaping Writer
    ) {
        self.generation = generation
        self.write = write
        self.diagnostic = diagnostic
    }

    public func enqueue(
        generation: RemoteConnectionGeneration,
        state: String? = nil,
        pathType: String? = nil,
        closeReason: String? = nil
    ) {
        guard generation == self.generation, !closed,
            state != nil || pathType != nil
        else { return }
        if let pathType { latestPath = pathType }
        closed = state == "closed"
        diagnostic?(state, latestPath, closeReason)
        // Coalesce unsent path-only changes; the close also carries the last
        // observed path in case an earlier best-effort write failed.
        if state == nil, let last = pending.indices.last {
            pending[last].pathType = latestPath
        } else {
            pending.append(
                .init(state: state, pathType: latestPath, closeReason: closeReason)
            )
        }
        guard worker == nil else { return }
        worker = Task { await self.drain() }
    }

    /// Call after media/input teardown, or after input is fenced (a deliberate
    /// stop announcing its reason first). A slow or cancellation-insensitive
    /// writer may finish later, still bound to this session's immutable writer.
    /// Timeout keeps the queued close while this process lives and never blocks
    /// the next local session; it is not a durable queue across host recycling.
    public func flush(timeout: Duration = .seconds(2)) async -> Bool {
        guard worker != nil else { return true }
        let id = UUID()
        return await withTaskCancellationHandler {
            guard !Task.isCancelled else { return false }
            return await withCheckedContinuation { continuation in
                let timer = Task { [weak self] in
                    do { try await Task.sleep(for: timeout) }
                    catch { return }
                    await self?.finishFlush(id: id, completed: false)
                }
                flushWaiters[id] = .init(continuation: continuation, timeout: timer)
            }
        } onCancel: {
            Task { await self.finishFlush(id: id, completed: false) }
        }
    }

    private func drain() async {
        while !pending.isEmpty {
            let report = pending.removeFirst()
            await write(report.state, report.pathType, report.closeReason)
        }
        worker = nil
        for id in Array(flushWaiters.keys) {
            finishFlush(id: id, completed: true)
        }
    }

    private func finishFlush(id: UUID, completed: Bool) {
        guard let waiter = flushWaiters.removeValue(forKey: id) else { return }
        waiter.timeout.cancel()
        waiter.continuation.resume(returning: completed)
    }
}
