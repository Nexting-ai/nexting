import Foundation

/// One authenticated HTTP claim may return through its already-open host room.
/// This races delivery only: it never submits another claim or creates a peer.
public final class RemoteHostClaimDelivery: @unchecked Sendable {
    public let roomID: String
    public let requestID = UUID().uuidString.lowercased()
    private let lock = NSLock()
    private weak var room: RemoteSignalRoom?
    private var result: Result<Data, Error>?
    private var roomWon = false
    public var receivedViaRoom: Bool { lock.withLock { roomWon } }
    private var waiter: CheckedContinuation<Data, Error>?

    init(roomID: String, room: RemoteSignalRoom) {
        self.roomID = roomID
        self.room = room
    }

    public func cancel() {
        complete(.failure(CancellationError()))
        room?.cancelHostClaim(self)
    }

    func complete(_ result: Result<Data, Error>) {
        lock.withLock {
            guard self.result == nil else { return }
            self.result = result
            waiter?.resume(with: result)
            waiter = nil
        }
    }

    private func receive() async throws -> Data {
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                lock.withLock {
                    if let result { continuation.resume(with: result) }
                    else if waiter != nil { continuation.resume(throwing: URLError(.badServerResponse)) }
                    else { waiter = continuation }
                }
            }
        } onCancel: { self.complete(.failure(CancellationError())) }
    }

    public func race<Value: Sendable>(
        http: @escaping @Sendable () async throws -> Value,
        decode: @escaping @Sendable (Data) throws -> Value
    ) async throws -> Value {
        defer { cancel() }
        try Task.checkCancellation()
        return try await withThrowingTaskGroup(of: (Value, Bool)?.self) { group in
            defer { group.cancelAll() }
            group.addTask {
                try Task.checkCancellation()
                return (try await http(), false)
            }
            group.addTask { [self] in
                // A missing/malformed room copy cannot discard a valid HTTP
                // response. HTTP owns failures, including authorization errors.
                do { return (try decode(await receive()), true) }
                catch { return nil }
            }
            while let reply = try await group.next() {
                try Task.checkCancellation()
                if let reply {
                    lock.withLock { roomWon = reply.1 }
                    return reply.0
                }
            }
            throw CancellationError()
        }
    }
}
