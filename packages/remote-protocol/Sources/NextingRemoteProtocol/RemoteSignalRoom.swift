import Foundation

public protocol RemoteSignalSocket: AnyObject, Sendable {
    var remoteCloseCode: Int? { get }
    func resume()
    func cancel(with: URLSessionWebSocketTask.CloseCode, reason: Data?)
    func receive() async throws -> URLSessionWebSocketTask.Message
    func send(_ message: URLSessionWebSocketTask.Message) async throws
    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void)
}
public extension RemoteSignalSocket { var remoteCloseCode: Int? { nil } }
extension URLSessionWebSocketTask: RemoteSignalSocket {
    public var remoteCloseCode: Int? { closeCode == .invalid ? nil : closeCode.rawValue }
}

/// Owns the only reader of an authenticated room. Sessions borrow a logical
/// channel; closing one never transfers or cancels the physical socket.
/// Requires server-generated scope envelopes, not a client-side timing guess.
public final class RemoteSignalRoom: @unchecked Sendable {
    private let lock = NSLock()
    private let socket: any RemoteSignalSocket
    private var reader: Task<Void, Never>?
    private var heartbeat: Task<Void, Never>?
    private var channel: Channel?
    private let hostClaimRoomID: String?
    private var hostClaim: RemoteHostClaimDelivery?
    private var closed = false
    private var failureCloseCode: Int?
    private var releasing = false
    private let now: @Sendable () -> Double
    private var lastActivity: Double
    // Heartbeat is 15s. Reuse requires recent receive/pong evidence; a stale
    // warm socket must not add another ping round trip to a fresh connection.
    private var fresh: Bool { now() - lastActivity <= 20 }

    public static func supportsRouting(_ message: URLSessionWebSocketTask.Message) -> Bool {
        guard let value = try? object(message) else { return false }
        return value["type"] as? String == "roomReady" && value["routingVersion"] as? Int == 1
    }
    public static func supportsStartupHandoff(_ message: URLSessionWebSocketTask.Message) -> Bool {
        guard supportsRouting(message), let value = try? object(message) else { return false }
        return value["startupHandoffVersion"] as? Int == 1
    }
    /// Advertised only by servers supporting HTTP create-and-bind.
    public static func connectionID(_ message: URLSessionWebSocketTask.Message) -> String? {
        guard supportsRouting(message), let value = try? object(message),
              let id = value["roomId"] as? String, UUID(uuidString: id) != nil else { return nil }
        return id
    }
    public static func hostClaimConnectionID(_ message: URLSessionWebSocketTask.Message) -> String? {
        guard let value = try? object(message), value["claimDeliveryVersion"] as? Int == 1 else { return nil }
        return connectionID(message)
    }
    public init(socket: any RemoteSignalSocket, hostClaimRoomID: String? = nil,
                now: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime }) {
        self.socket = socket; self.now = now; self.lastActivity = now()
        self.hostClaimRoomID = hostClaimRoomID
    }
    deinit {
        reader?.cancel(); heartbeat?.cancel()
        socket.cancel(with: .goingAway, reason: nil)
        channel?.finish(URLError(.cancelled))
        hostClaim?.complete(.failure(CancellationError()))
    }
    public var isConnected: Bool { lock.withLock { !closed } }
    public var isReady: Bool { lock.withLock { !closed && !releasing && fresh } }
    public var availability: String {
        lock.withLock { closed ? "closed" : releasing ? "releasing" : !fresh ? "stale" : channel != nil ? "leased" : "ready" }
    }
    public func start() {
        lock.withLock {
            guard reader == nil, !closed else { return }
            reader = Task { [weak self, socket] in
                do {
                    while !Task.isCancelled {
                        let message = try await socket.receive()
                        self?.route(message)
                    }
                } catch { self?.disconnect(error: error) }
            }
            heartbeat = Task { [weak self, socket] in
                do {
                    while !Task.isCancelled {
                        try await Task.sleep(for: .seconds(15))
                        try await RemoteSignalPingOperation().run { socket.sendPing(pongReceiveHandler: $0) }
                        self?.recordActivity()
                    }
                } catch { self?.disconnect(error: error) }
            }
        }
    }
    public func prepareHostClaim() -> RemoteHostClaimDelivery? {
        lock.withLock {
            guard !closed, !releasing, fresh, channel == nil, hostClaim == nil, let hostClaimRoomID else { return nil }
            let delivery = RemoteHostClaimDelivery(roomID: hostClaimRoomID, room: self)
            hostClaim = delivery
            return delivery
        }
    }
    func cancelHostClaim(_ delivery: RemoteHostClaimDelivery) {
        lock.withLock { if hostClaim === delivery { hostClaim = nil } }
    }
    public func acquire(requestID: String? = nil) -> (any RemoteSignalSocket)? {
        lock.withLock {
            guard !closed, !releasing, fresh, channel == nil, hostClaim == nil else { return nil }
            let next = Channel(owner: self, requestID: requestID)
            channel = next
            return next
        }
    }
    public func disconnect() { disconnect(error: URLError(.cancelled)) }
    private var currentCloseCode: Int? { lock.withLock { closed ? failureCloseCode : socket.remoteCloseCode } }
    private func disconnect(error: Error) {
        let closeCode = socket.remoteCloseCode
        let old = lock.withLock { () -> (Task<Void, Never>?, Task<Void, Never>?, Channel?) in
            guard !closed else { return (nil, nil, nil) }
            failureCloseCode = closeCode
            closed = true
            let old = (reader, heartbeat, channel)
            reader = nil; heartbeat = nil; channel = nil
            return old
        }
        old.0?.cancel(); old.1?.cancel()
        old.2?.finish(error)
        let claim = lock.withLock { let current = hostClaim; hostClaim = nil; return current }
        claim?.complete(.failure(error))
        socket.cancel(with: .goingAway, reason: nil)
    }
    private func recordActivity() { lock.withLock { lastActivity = now() } }
    private func route(_ message: URLSessionWebSocketTask.Message) {
        guard let value = try? Self.object(message) else { disconnect(error: URLError(.cannotParseResponse)); return }
        recordActivity()
        if value["type"] as? String == "hostClaim" {
            let target = lock.withLock { hostClaim }
            if let target, value["requestId"] as? String == target.requestID,
               let response = value["response"],
               let data = try? JSONSerialization.data(withJSONObject: response, options: .fragmentsAllowed) {
                target.complete(.success(data))
            }
            return
        }
        if ["roomReady", "session_offered"].contains(value["type"] as? String ?? "") { return }
        let target = lock.withLock { channel }
        if value["type"] as? String == "sessionBound" {
            target?.acceptCreatedBinding(value)
            return
        }
        guard let target, target.matches(value) else { return }
        target.deliver(message)
    }
    private func send(_ message: URLSessionWebSocketTask.Message, from source: Channel) async throws {
        guard lock.withLock({ !closed && channel === source }) else { throw URLError(.cancelled) }
        var value = try Self.object(message)
        if value["type"] as? String == "join" { try source.bind(value) }
        guard let scope = source.scope else { throw URLError(.badServerResponse) }
        value["sessionId"] = scope.0; value["generation"] = scope.1
        do { try await socket.send(.data(try JSONSerialization.data(withJSONObject: value))) }
        catch { disconnect(error: error); throw error }
    }
    private func release(_ source: Channel) {
        // A never-bound channel has no Cloud scope to leave, so the room is
        // immediately reusable (e.g. a create that Cloud did not bind).
        let needsLeave = source.scope != nil
        let accepted = lock.withLock {
            guard channel === source else { return false }
            channel = nil; releasing = needsLeave
            return true
        }
        source.finish(URLError(.cancelled))
        guard accepted, needsLeave else { return }
        // Do not admit a new join before leave has been submitted. A session
        // already starting can use the dedicated signaling compatibility path.
        Task { [weak self, socket] in
            do {
                if let scope = source.scope {
                    let data = try JSONSerialization.data(withJSONObject: ["type": "leave", "sessionId": scope.0, "generation": scope.1])
                    try await RemoteSignalPingOperation(timeout: .seconds(5)).run { completion in
                        Task { do { try await socket.send(.data(data)); completion(nil) } catch { completion(error) } }
                    }
                }
                if let self { lock.withLock { releasing = false } }
            } catch { self?.disconnect(error: error) }
        }
    }
    private static func object(_ message: URLSessionWebSocketTask.Message) throws -> [String: Any] {
        let data: Data
        switch message {
        case .data(let bytes): data = bytes
        case .string(let string): data = Data(string.utf8)
        @unknown default: throw URLError(.cannotParseResponse)
        }
        guard data.count <= 4_194_304, let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw URLError(.cannotParseResponse) }
        return value
    }

    private final class Channel: RemoteSignalSocket, @unchecked Sendable {
        weak var owner: RemoteSignalRoom?
        private let lock = NSLock()
        private var binding: (String, String)?
        private var queue: [URLSessionWebSocketTask.Message] = []
        private var queuedBytes = 0
        private var waiter: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?
        private var failure: Error?
        private let requestID: String?
        init(owner: RemoteSignalRoom, requestID: String?) {
            self.owner = owner; self.requestID = requestID
        }
        func acceptCreatedBinding(_ value: [String: Any]) {
            guard let requestID, value["requestId"] as? String == requestID,
                  let session = value["sessionId"] as? String,
                  !session.isEmpty, value["generation"] as? String == session else { return }
            // A late bootstrap cannot change an already-bound fallback channel.
            do { try bind(value) } catch { return }
        }
        var scope: (String, String)? { lock.withLock { binding } }
        func bind(_ value: [String: Any]) throws {
            guard let session = value["sessionId"] as? String, let generation = value["generation"] as? String else { throw URLError(.badServerResponse) }
            try lock.withLock {
                guard failure == nil, binding == nil || (binding!.0 == session && binding!.1 == generation) else { throw URLError(.cancelled) }
                binding = (session, generation)
            }
        }
        func matches(_ value: [String: Any]) -> Bool {
            guard let scope else { return false }
            return value["sessionId"] as? String == scope.0 && value["generation"] as? String == scope.1
        }
        var remoteCloseCode: Int? { owner?.currentCloseCode }
        func resume() {}
        func cancel(with: URLSessionWebSocketTask.CloseCode, reason: Data?) { owner?.release(self); finish(URLError(.cancelled)) }
        func send(_ message: URLSessionWebSocketTask.Message) async throws {
            guard let owner else { throw URLError(.cancelled) }
            try await owner.send(message, from: self)
        }
        func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) {
            guard let owner, owner.isConnected else { pongReceiveHandler(URLError(.cancelled)); return }
            owner.socket.sendPing(pongReceiveHandler: pongReceiveHandler)
        }
        func receive() async throws -> URLSessionWebSocketTask.Message {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    lock.withLock {
                        if let failure { continuation.resume(throwing: failure) }
                        else if !queue.isEmpty {
                            let message = queue.removeFirst(); queuedBytes -= Self.size(message)
                            continuation.resume(returning: message)
                        } else if waiter != nil { continuation.resume(throwing: URLError(.badServerResponse)) }
                        else { waiter = continuation }
                    }
                }
            } onCancel: {
                // Stop this receive without unbinding: the session owner still
                // needs to send its terminal close before explicitly releasing.
                self.finish(CancellationError())
            }
        }
        func deliver(_ message: URLSessionWebSocketTask.Message) {
            let overflow = lock.withLock {
                guard failure == nil else { return false }
                if let waiter { self.waiter = nil; waiter.resume(returning: message); return false }
                guard queue.count < 128, queuedBytes + Self.size(message) <= 4_194_304 else { return true }
                queue.append(message); queuedBytes += Self.size(message)
                return false
            }
            if overflow { owner?.disconnect(error: URLError(.dataLengthExceedsMaximum)) }
        }
        func finish(_ error: Error) {
            lock.withLock {
                guard failure == nil else { return }
                failure = error; queue.removeAll(); queuedBytes = 0
                waiter?.resume(throwing: error); waiter = nil
            }
        }
        private static func size(_ message: URLSessionWebSocketTask.Message) -> Int {
            switch message { case .data(let d): return d.count; case .string(let s): return s.utf8.count; @unknown default: return 0 }
        }
    }
}
