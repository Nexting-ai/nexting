import Foundation

/// A controller's account-owned warm signaling room (`/api/v1/remote/rooms/signal`).
///
/// Warmed before the user connects, it removes the post-create WebSocket
/// TCP/TLS/upgrade round trips from startup: a create request that carries the
/// reserved `signalRoomId` is bound by Cloud before the host is woken, so the
/// host's offer arrives on this already-open socket. Sessions borrow one
/// generation-scoped logical channel; every failure leaves the caller on its
/// dedicated-socket fallback. Mirrors the iPhone's `RemoteRoomLink`.
public final class RemoteControllerRoomLink: @unchecked Sendable {
    public typealias Observation = [String: String]

    private let lock = NSLock()
    private var task: (any RemoteSignalSocket)?
    private var room: RemoteSignalRoom?
    private var roomID: String?
    private var reserved: (requestID: String, attemptID: UUID?, sessionID: String?, socket: any RemoteSignalSocket)?
    private var connectionTask: Task<Void, Never>?
    private var epoch = UUID()
    private let makeSocket: @Sendable (URLRequest) -> any RemoteSignalSocket
    private let timeout: Duration
    private var warmStartedAt: Double?
    private var warmFields: Observation = [:]
    private var warmState = "idle"
    private var lastNetworkPathSignature: String?
    /// Device-list refreshes re-warm often; a failed warmup (legacy Cloud,
    /// rejected credential, timeout) must not become a handshake per refresh.
    private var retryNotBefore: Double?
    private let failureBackoff: Double
    private let now: @Sendable () -> Double

    public init(timeout: Duration = .seconds(10), failureBackoffSeconds: Double = 30,
                now: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime },
                makeSocket: @escaping @Sendable (URLRequest) -> any RemoteSignalSocket) {
        self.timeout = timeout
        failureBackoff = failureBackoffSeconds
        self.now = now
        self.makeSocket = makeSocket
    }

    public var isReady: Bool { lock.withLock { room?.isReady == true } }

    /// Reserve before HTTP create so the room's only reader can retain an offer
    /// that arrives before the response. Returns nil when no routing room is open.
    public func reserveForCreation(requestID: String, attemptID: UUID? = nil) -> String? {
        let stale = lock.withLock { () -> (any RemoteSignalSocket)? in
            guard let reserved, reserved.requestID != requestID || room?.isConnected != true else { return nil }
            self.reserved = nil
            return reserved.socket
        }
        stale?.cancel(with: .goingAway, reason: nil)
        return lock.withLock {
            guard let roomID, room?.isConnected == true else { return nil }
            if reserved?.requestID == requestID {
                reserved?.attemptID = attemptID
                return roomID
            }
            guard let socket = room?.acquire(requestID: requestID) else { return nil }
            reserved = (requestID, attemptID, nil, socket)
            return roomID
        }
    }

    public func finishReservation(requestID: String, sessionID: String, attemptID: UUID? = nil) {
        lock.withLock {
            if reserved?.requestID == requestID && reserved?.attemptID == attemptID { reserved?.sessionID = sessionID }
        }
    }

    public func cancelReservation(requestID: String, attemptID: UUID? = nil) {
        let socket = lock.withLock { () -> (any RemoteSignalSocket)? in
            guard reserved?.requestID == requestID, reserved?.attemptID == attemptID else { return nil }
            let socket = reserved?.socket
            reserved = nil
            return socket
        }
        socket?.cancel(with: .goingAway, reason: nil)
    }

    /// The session's reserved channel, or an idle fresh one. An abandoned
    /// create's reservation is released, never lent to another session.
    public func takeReadySocket(sessionID: String? = nil,
                                observe: (Observation) -> Void = { _ in }) -> (any RemoteSignalSocket)? {
        let stale = lock.withLock { () -> (any RemoteSignalSocket)? in
            guard let reserved else { return nil }
            if reserved.sessionID != nil && reserved.sessionID == sessionID { return nil }
            self.reserved = nil
            return reserved.socket
        }
        if let stale { stale.cancel(with: .goingAway, reason: nil); return nil }
        let result = lock.withLock { () -> ((any RemoteSignalSocket)?, Observation) in
            let channel = reserved?.socket ?? room?.acquire()
            reserved = nil
            var fields = warmFields
            fields["roomWarmState"] = warmState
            fields["roomAcquireReason"] = channel != nil ? "acquired"
                : room?.availability ?? (connectionTask != nil ? "warming" : "unavailable")
            if let warmStartedAt {
                fields["roomWarmAgeMs"] = String(max(0, ProcessInfo.processInfo.systemUptime - warmStartedAt) * 1000)
            }
            return (channel, fields)
        }
        observe(result.1)
        return result.0
    }

    /// Coalesced: an open room or an in-flight warmup is reused.
    public func ensureConnected(request: @escaping @Sendable () async throws -> URLRequest) async {
        let work: Task<Void, Never>? = lock.withLock {
            if room?.isConnected == true { return nil }
            if let retryNotBefore, now() < retryNotBefore { return nil }
            if let connectionTask { return connectionTask }
            let id = UUID()
            epoch = id
            warmStartedAt = ProcessInfo.processInfo.systemUptime
            warmFields = [:]
            warmState = "warming"
            let work = Task<Void, Never> { [weak self] in
                await self?.warm(request: request, epoch: id)
            }
            connectionTask = work
            return work
        }
        await work?.value
    }

    private func warm(request: @escaping @Sendable () async throws -> URLRequest, epoch id: UUID) async {
        let deadline = Task { [weak self, timeout] in
            do { try await Task.sleep(for: timeout) } catch { return }
            guard let self else { return }
            invalidate(state: "timedOut") { epoch == id }
        }
        defer {
            deadline.cancel()
            lock.withLock { if epoch == id { connectionTask = nil } }
        }
        do {
            var prepared = try await request()
            if let url = prepared.url, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                components.queryItems = (components.queryItems ?? []) + [.init(name: "routing", value: "1")]
                prepared.url = components.url
            }
            try Task.checkCancellation()
            let credentialAt = ProcessInfo.processInfo.systemUptime
            let socket = makeSocket(prepared)
            let installed = lock.withLock {
                guard epoch == id else { return false }
                task = socket
                warmState = "handshaking"
                warmFields["roomCredentialMs"] = String(max(0, credentialAt - (warmStartedAt ?? credentialAt)) * 1000)
                return true
            }
            guard installed else { socket.cancel(with: .goingAway, reason: nil); return }
            socket.resume()
            let message = try await socket.receive()
            guard RemoteSignalRoom.supportsRouting(message) else { throw URLError(.badServerResponse) }
            let owner = RemoteSignalRoom(socket: socket)
            let ownerInstalled = lock.withLock {
                guard epoch == id else { return false }
                room = owner
                roomID = RemoteSignalRoom.connectionID(message)
                let now = ProcessInfo.processInfo.systemUptime
                warmFields["roomHandshakeMs"] = String(max(0, now - credentialAt) * 1000)
                warmFields["roomWarmMs"] = String(max(0, now - (warmStartedAt ?? now)) * 1000)
                warmState = "ready"
                return true
            }
            if ownerInstalled { owner.start() } else { owner.disconnect() }
        } catch { invalidate(state: "failed") { epoch == id } }
    }

    /// `allowed` runs under the lock, so a superseded warmup cannot reset its successor.
    private func invalidate(state: String = "closed", when allowed: () -> Bool = { true }) {
        let old = lock.withLock { () -> ((any RemoteSignalSocket)?, Task<Void, Never>?, RemoteSignalRoom?) in
            guard allowed() else { return (nil, nil, nil) }
            let old = (task, connectionTask, room)
            warmState = state
            retryNotBefore = ["failed", "timedOut"].contains(state) ? now() + failureBackoff : nil
            epoch = UUID(); task = nil; connectionTask = nil; room = nil; roomID = nil; reserved = nil
            return old
        }
        old.0?.cancel(with: .goingAway, reason: nil)
        old.1?.cancel()
        old.2?.disconnect()
    }

    /// Sign-out or account change.
    public func disconnect() { invalidate() }

    /// After system sleep an idle room can still look fresh (uptime pauses)
    /// although its TCP connection died; drop it unless a session holds it.
    public func invalidateIdle() {
        invalidate { !(reserved == nil && room?.availability == "leased") }
    }

    /// A warm socket follows the route that opened it; after an interface
    /// change its writes can be black-holed while it still looks open. Drop
    /// only an idle room; a leased session keeps its signaling and native ICE
    /// owns media recovery. The first observation is a baseline.
    public func invalidateIdleForNetworkPathChange(observedSignature: String) {
        invalidate {
            let previous = lastNetworkPathSignature
            lastNetworkPathSignature = observedSignature
            guard let previous, previous != observedSignature else { return false }
            return !(reserved == nil && room?.availability == "leased")
        }
    }
}
