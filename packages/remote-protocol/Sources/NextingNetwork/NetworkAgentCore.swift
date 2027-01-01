import Foundation
import NextingRemoteProtocol

public struct NetworkAgentAccount: Equatable, Sendable {
    public let accountId: String
    public let deviceId: String
    public let cloud: URL

    public init(accountId: String, deviceId: String, cloud: URL) {
        self.accountId = accountId
        self.deviceId = deviceId
        self.cloud = cloud
    }
}

public protocol NetworkControlClientProtocol: Sendable {
    func token() async throws -> String
    func directory() async throws -> [NetworkPeerInfo]
    func createSession(target: String) async throws -> NetworkSessionGrant
    func relay(sessionId: String) async throws -> [RemoteICEServer]
    func agentSocketRequest() async throws -> URLRequest
}

public protocol NetworkPeerProtocol: Sendable {
    func start() async throws
    func receive(_ message: RemoteSignalMessage) async
    func openStream(_ open: NetworkStreamOpen) async throws -> (NetworkStream, NetworkPath)
    func networkChanged() async
    func close(_ reason: String) async
    var path: NetworkPath? { get async }
    var streamCount: Int { get async }
}

extension NetworkControlClient: NetworkControlClientProtocol {}
extension NetworkPeer: NetworkPeerProtocol {}

public protocol NetworkAgentPorts: Sendable {
    func control(for account: NetworkAgentAccount) async throws -> NetworkControlClientProtocol
    func makePeer(_ config: NetworkPeerConfig, _ ports: NetworkPeerPorts) async -> NetworkPeerProtocol
    /// Opens Nexting with `--menu-bar-only` (no window) so an indicator exists (P9).
    func launchIndicatorApp() async
    func now() -> Date
}

public struct NetworkAgentTiming: Sendable {
    public var leaseGraceMs = 30_000
    public var indicatorWaitMs = 10_000
    public var acceptWaitMs = 10_000
    public var renewMs = 10_000
    /// How long a `connect` waits for the session to become ready.
    public var connectWaitMs = 30_000
    public init() {}
}

/// The network agent's state machine: account and key, Cloud policy lease,
/// session invitations, TOFU pins, the indicator rule, the session table,
/// target-side activity, and status. It never executes commands or
/// touches files: inbound streams are handed to the harness's `serve`.
public actor NetworkAgentCore: NetworkLocalHandler {
    private struct Session {
        let id: String
        let role: NetworkRole
        let peerInfo: NetworkPeerInfo
        let peer: NetworkPeerProtocol
        let startedAt: Date
        var state = "connecting"
        var path: NetworkPath?
        var relay = false
        var ready = false
        var readyWaiters: [CheckedContinuation<NetworkPath, Error>] = []
        var bytesSent: Int64 = 0
        var bytesReceived: Int64 = 0
        var streamsOpened = 0
        var connectRecorded: [String: Any]?
    }

    private struct PendingAccept {
        let stream: NetworkStream
        let sessionId: String
        let path: NetworkPath
    }

    private let identity: NetworkIdentityStore
    private let pins: NetworkPeerPins
    private let activity: NetworkActivityWriter
    private let ports: NetworkAgentPorts
    private let timing: NetworkAgentTiming
    private let release: String?
    private let forceRelay: Bool
    private let pathsFile: URL?
    private let log: @Sendable (String) -> Void

    private var account: NetworkAgentAccount?
    private var enrolledKeyId: String?
    private var signer: NetworkSigner?
    private var control: NetworkControlClientProtocol?
    private var cloud = "signed_out"
    private var policy: (access: String, revision: Int, at: Date)?
    private var leaseTimer: Task<Void, Never>?
    private var renewTimer: Task<Void, Never>?
    private var indicator: NetworkLocalConnection?
    private var indicatorWaiters: [CheckedContinuation<Void, Never>] = []
    private var serve: NetworkLocalConnection?
    private var sessions: [String: Session] = [:]
    private var outgoing: [String: String] = [:]          // target deviceId → sessionId
    private var creating: [String: Task<String, Error>] = [:]
    private var pendingAccepts: [String: PendingAccept] = [:]
    private var lastPath: [String: NetworkPath] = [:]

    public nonisolated let outbound: AsyncStream<NetworkAgentOutbound>
    private let outboundContinuation: AsyncStream<NetworkAgentOutbound>.Continuation
    /// Yields whenever the account (or its enrolled key) changes, so the
    /// WebSocket loop reconnects at once instead of waiting out a backoff.
    public nonisolated let accountUpdates: AsyncStream<NetworkAgentAccount?>
    private let accountContinuation: AsyncStream<NetworkAgentAccount?>.Continuation

    public init(identity: NetworkIdentityStore, pins: NetworkPeerPins, activity: NetworkActivityWriter, ports: NetworkAgentPorts,
                timing: NetworkAgentTiming = .init(), release: String? = nil, forceRelay: Bool = false, pathsFile: URL? = nil,
                log: @escaping @Sendable (String) -> Void = { _ in }) {
        self.identity = identity
        self.pins = pins
        self.activity = activity
        self.ports = ports
        self.timing = timing
        self.release = release
        self.forceRelay = forceRelay
        self.pathsFile = pathsFile
        self.log = log
        (outbound, outboundContinuation) = AsyncStream<NetworkAgentOutbound>.makeStream()
        (accountUpdates, accountContinuation) = AsyncStream<NetworkAgentAccount?>.makeStream(bufferingPolicy: .bufferingNewest(1))
        if let pathsFile, let data = try? Data(contentsOf: pathsFile),
           let stored = try? JSONDecoder().decode([String: NetworkPath].self, from: data) {
            lastPath = stored
        }
    }

    public var currentAccount: NetworkAgentAccount? { account }
    public var currentControl: NetworkControlClientProtocol? { control }
    public var cloudState: String { cloud }
    public var liveStreams: Int { sessions.values.reduce(0) { $0 + $1.streamsOpened } }

    // MARK: Cloud WebSocket

    public func receive(_ frame: NetworkAgentFrame) async {
        switch frame {
        case .policy(let access, let revision, _):
            // Frames arrive in order on one socket; a restarted Cloud may restart revisions.
            policy = (access, revision, ports.now())
            armLease()
            if access != "full" { await closeInbound(reason: "access_lost") { _ in true } }
            pushStatus()
        case .revoke(let ids, let reason, let revision):
            await closeInbound(reason: reason) { ids?.contains($0.id) ?? true }
            emit(.revokedAck(revision: revision))
            log("revoke reason=\(reason)")
        case .sessionOffered(let sessionId, let source, let iceServers):
            await offered(sessionId: sessionId, source: source, iceServers: iceServers)
        case .signal(let sessionId, let message):
            guard let session = sessions[sessionId] else { return }
            await session.peer.receive(message)
        case .sessionClosed(let sessionId, let reason):
            guard let session = sessions[sessionId] else { return }
            await end(sessionId, reason: reason, notifyCloud: false)
            await session.peer.close(reason)
        case .directoryChanged:
            break
        case .error(let code, let sessionId):
            if let sessionId, sessions[sessionId]?.ready == false {
                await end(sessionId, reason: code, notifyCloud: true)
            }
        }
    }

    public func cloudStateChanged(_ state: String) async {
        guard state != cloud else { return }
        cloud = state
        log("cloud state=\(state)")
        renewTimer?.cancel(); renewTimer = nil
        if state == "connected" {
            let interval = timing.renewMs
            renewTimer = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(interval))
                    guard !Task.isCancelled else { return }
                    await self?.emit(.renew)
                }
            }
        }
        pushStatus()
    }

    public func networkChanged() async {
        for session in sessions.values { await session.peer.networkChanged() }
    }

    // MARK: Status

    public func status() async -> sending [String: Any] {
        var outgoingViews: [[String: Any]] = [], incomingViews: [[String: Any]] = []
        for session in sessions.values.sorted(by: { $0.startedAt < $1.startedAt }) {
            var view: [String: Any] = ["deviceId": session.peerInfo.deviceId, "name": (session.peerInfo.name as Any?) ?? NSNull(),
                                       "sessionId": session.id, "state": session.state, "path": session.path?.rawValue ?? NSNull(),
                                       "streams": await session.peer.streamCount]
            if session.role == .source {
                view["bytesSent"] = session.bytesSent
                view["bytesReceived"] = session.bytesReceived
                outgoingViews.append(view)
            } else {
                incomingViews.append(view)
            }
        }
        var result: [String: Any] = ["ok": true, "pid": Int(getpid()), "release": release ?? NSNull(), "cloud": cloud,
                                     "indicator": indicator != nil, "outgoing": outgoingViews, "incoming": incomingViews]
        if let account { result["account"] = ["accountId": account.accountId, "deviceId": account.deviceId] } else { result["account"] = NSNull() }
        if let signer {
            result["key"] = ["keyId": signer.keyId, "keyKind": signer.keyKind.rawValue,
                             "enrolled": cloud == "connected" || enrolledKeyId == signer.keyId]
        } else {
            result["key"] = NSNull()
        }
        if let policy {
            let remaining = max(0, timing.leaseGraceMs - Int(ports.now().timeIntervalSince(policy.at) * 1000))
            result["policy"] = ["access": policy.access, "leaseRemainingMs": remaining]
        } else {
            result["policy"] = NSNull()
        }
        return result
    }

    // MARK: Local socket

    /// The request crosses into the actor as JSON bytes (`[String: Any]` is not Sendable).
    public nonisolated func handle(request: [String: Any], connection: NetworkLocalConnection) async -> Bool {
        guard let data = try? JSONSerialization.data(withJSONObject: request) else {
            try? connection.sendLine(["ok": false, "error": "invalid_request"])
            return false
        }
        return await handle(requestData: data, connection: connection)
    }

    private func handle(requestData: Data, connection: NetworkLocalConnection) async -> Bool {
        let request = (try? JSONSerialization.jsonObject(with: requestData)) as? [String: Any] ?? [:]
        let op = request["op"] as? String ?? ""
        switch op {
        case "status":
            try? connection.sendLine(await status())
            return false
        case "account":
            await setAccount(request)
            try? connection.sendLine(["ok": true])
            return false
        case "enroll_proof":
            reply(connection, await enrollProof(request))
            return false
        case "connect":
            return await connect(request, connection: connection)
        case "serve":
            guard request["service"] as? String == "device", let account,
                  request["accountId"] as? String == account.accountId, request["deviceId"] as? String == account.deviceId else {
                reply(connection, ["ok": false, "error": account == nil ? "signed_out" : "account_mismatch"])
                return false
            }
            serve?.close()
            serve = connection
            try? connection.sendLine(["ok": true])
            watchClose(connection) { core in await core.serveClosed(connection) }
            return true
        case "accept":
            return await accept(request, connection: connection)
        case "indicator":
            indicator?.close()
            indicator = connection
            try? connection.sendLine(["ok": true])
            let waiters = indicatorWaiters
            indicatorWaiters = []
            for waiter in waiters { waiter.resume() }
            pushStatus()
            watchClose(connection) { core in await core.indicatorClosed(connection) }
            return true
        case "disconnect":
            guard let source = request["sourceDeviceId"] as? String else { reply(connection, ["ok": false, "error": "invalid_request"]); return false }
            let closed = await closeInbound(reason: "stopped_by_target") { $0.peerInfo.deviceId == source }
            reply(connection, ["ok": true, "closed": closed])
            return false
        case "close_all":
            let reason = (request["reason"] as? String).flatMap { Self.isReason($0) ? $0 : nil } ?? "link_disabled"
            let closed = await closeInbound(reason: reason) { _ in true }
            reply(connection, ["ok": true, "closed": closed])
            return false
        case "trust_peer":
            guard let account, let deviceId = request["deviceId"] as? String, let keyId = request["keyId"] as? String, keyId.hasPrefix("nk_") else {
                reply(connection, ["ok": false, "error": "invalid_request"]); return false
            }
            do {
                try pins.trust(accountId: account.accountId, deviceId: deviceId, keyId: keyId)
                reply(connection, ["ok": true])
            } catch {
                reply(connection, ["ok": false, "error": "pins_unavailable"])
            }
            return false
        default:
            reply(connection, ["ok": false, "error": "unknown_op"])
            return false
        }
    }

    // MARK: Account and key

    private func setAccount(_ request: [String: Any]) async {
        if request["signedOut"] as? Bool == true {
            guard account != nil else { return }
            await signOut()
            return
        }
        guard let accountId = request["accountId"] as? String, !accountId.isEmpty,
              let deviceId = request["deviceId"] as? String, !deviceId.isEmpty,
              let cloudString = request["cloud"] as? String, let cloudURL = URL(string: cloudString),
              cloudURL.scheme == "https" || cloudURL.host == "127.0.0.1" || cloudURL.host == "localhost" else { return }
        let next = NetworkAgentAccount(accountId: accountId, deviceId: deviceId, cloud: cloudURL)
        let keyId = request["keyId"] as? String
        if next != account {
            if account != nil { await signOut() }
            account = next
            do {
                signer = try await identity.signer(accountId: accountId)
            } catch {
                signer = nil
                log("key unavailable")
            }
            control = nil
            if signer != nil { control = try? await ports.control(for: next) }
            await cloudStateChanged(signer == nil ? "offline" : "connecting")
            enrolledKeyId = keyId
            accountContinuation.yield(next)
        } else if keyId != enrolledKeyId {
            enrolledKeyId = keyId
            // Just enrolled: reconnect now rather than waiting out the unenrolled backoff.
            accountContinuation.yield(next)
            pushStatus()
        }
    }

    private func signOut() async {
        await closeAll(reason: "signed_out")
        account = nil
        signer = nil
        control = nil
        enrolledKeyId = nil
        policy = nil
        leaseTimer?.cancel(); leaseTimer = nil
        serve?.close(); serve = nil
        await cloudStateChanged("signed_out")
        accountContinuation.yield(nil)
    }

    private func enrollProof(_ request: [String: Any]) async -> [String: Any] {
        guard let accountId = request["accountId"] as? String, let deviceId = request["deviceId"] as? String,
              !accountId.isEmpty, !deviceId.isEmpty else { return ["ok": false, "error": "invalid_request"] }
        if let account, account.accountId != accountId || account.deviceId != deviceId { return ["ok": false, "error": "account_mismatch"] }
        do {
            let signer = try await identity.signer(accountId: accountId)
            let signature = try signer.sign(NetworkIdentityProof.enrollMessage(deviceId: deviceId, publicKey: signer.publicKey))
            return ["ok": true, "publicKey": signer.publicKey, "keyKind": signer.keyKind.rawValue, "keyId": signer.keyId, "signature": signature]
        } catch {
            return ["ok": false, "error": "key_unavailable"]
        }
    }

    // MARK: Lease

    private var leaseValid: Bool {
        guard let policy else { return false }
        return policy.access == "full" && ports.now().timeIntervalSince(policy.at) * 1000 < Double(timing.leaseGraceMs)
    }

    private func armLease() {
        leaseTimer?.cancel()
        let grace = timing.leaseGraceMs
        leaseTimer = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(grace))
            guard !Task.isCancelled else { return }
            await self?.leaseExpired()
        }
    }

    private func leaseExpired() async {
        leaseTimer = nil
        log("lease expired")
        await closeInbound(reason: "access_lost") { _ in true }
        pushStatus()
    }

    // MARK: Inbound (target)

    private func offered(sessionId: String, source: NetworkPeerInfo, iceServers: [RemoteICEServer]) async {
        guard let account, sessions[sessionId] == nil else { return }
        guard leaseValid else { return emit(.closeSession(sessionId: sessionId, reason: "access_off")) }
        let verdict: NetworkPinVerdict
        do { verdict = try pins.check(accountId: account.accountId, deviceId: source.deviceId, keyId: source.keyId) } catch {
            log("pins unreadable")
            return emit(.closeSession(sessionId: sessionId, reason: "peer_key_changed"))
        }
        if case .changed = verdict {
            log("refused reason=peer_key_changed role=source")
            pushEvent(["event": "peer_key_changed", "peer": ["deviceId": source.deviceId, "name": source.name ?? ""], "role": "source", "keyId": source.keyId])
            return emit(.closeSession(sessionId: sessionId, reason: "peer_key_changed"))
        }
        if indicator == nil {
            await ports.launchIndicatorApp()
            await waitForIndicator(ms: timing.indicatorWaitMs)
        }
        guard indicator != nil else {
            log("refused reason=indicator_unavailable")
            return emit(.closeSession(sessionId: sessionId, reason: "indicator_unavailable"))
        }
        guard leaseValid, self.account == account else { return emit(.closeSession(sessionId: sessionId, reason: "access_off")) }
        if verdict == .firstSeen {
            pushEvent(["event": "first_connection", "source": ["deviceId": source.deviceId, "name": source.name ?? ""]])
        }
        await startSession(id: sessionId, role: .target, peerInfo: source, iceServers: iceServers)
    }

    private func waitForIndicator(ms: Int) async {
        guard indicator == nil else { return }
        let timer = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(ms))
            await self?.releaseIndicatorWaiters()
        }
        await withCheckedContinuation { indicatorWaiters.append($0) }
        timer.cancel()
    }

    private func releaseIndicatorWaiters() {
        let waiters = indicatorWaiters
        indicatorWaiters = []
        for waiter in waiters { waiter.resume() }
    }

    private func incoming(_ stream: NetworkStream, _ open: NetworkStreamOpen, sessionId: String) async {
        guard var session = sessions[sessionId] else { return await stream.refuse("service_unavailable") }
        guard leaseValid else { return await stream.refuse("access_off") }
        guard open.service == "device", let serve, !serve.isClosed else { return await stream.refuse("service_unavailable") }
        let path = session.path ?? .direct
        if session.connectRecorded == nil, let account {
            let entry = activityEntry(session, open: open, kind: "connect", detail: ["sessionId": session.id, "keyId": session.peerInfo.keyId])
            session.connectRecorded = ["kind": open.initiatorKind, "label": open.initiatorLabel]
            try? activity.append(accountId: account.accountId, entry: entry)
        }
        session.streamsOpened += 1
        sessions[sessionId] = session
        let streamId = stream.id.uuidString.lowercased()
        pendingAccepts[streamId] = PendingAccept(stream: stream, sessionId: sessionId, path: path)
        do {
            try serve.sendLine(["event": "incoming", "streamId": streamId, "sessionId": sessionId, "path": path.rawValue,
                                "source": ["deviceId": session.peerInfo.deviceId, "name": (session.peerInfo.name as Any?) ?? NSNull(), "keyId": session.peerInfo.keyId],
                                "initiator": ["kind": open.initiatorKind, "label": open.initiatorLabel]])
        } catch {
            pendingAccepts[streamId] = nil
            return await stream.refuse("service_unavailable")
        }
        let wait = timing.acceptWaitMs
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(wait))
            await self?.acceptExpired(streamId)
        }
    }

    private func acceptExpired(_ streamId: String) async {
        guard let pending = pendingAccepts.removeValue(forKey: streamId) else { return }
        await pending.stream.refuse("service_unavailable")
    }

    private func accept(_ request: [String: Any], connection: NetworkLocalConnection) async -> Bool {
        guard let streamId = request["streamId"] as? String, let pending = pendingAccepts.removeValue(forKey: streamId) else {
            reply(connection, ["ok": false, "error": "unknown_stream"])
            return false
        }
        guard leaseValid, sessions[pending.sessionId] != nil else {
            await pending.stream.refuse("access_off")
            reply(connection, ["ok": false, "error": "access_off"])
            return false
        }
        do {
            try await pending.stream.accept(path: pending.path)
            try connection.sendLine(["ok": true])
        } catch {
            await pending.stream.fail("service_unavailable")
            return false
        }
        bridge(connection, pending.stream, sessionId: pending.sessionId)
        return true
    }

    // MARK: Outbound (source)

    private func connect(_ request: [String: Any], connection: NetworkLocalConnection) async -> Bool {
        guard let target = request["deviceId"] as? String, !target.isEmpty, request["service"] as? String == "device" else {
            reply(connection, ["ok": false, "error": "invalid_request"]); return false
        }
        let initiator = request["initiator"] as? [String: Any] ?? [:]
        let open = NetworkStreamOpen(service: "device", initiatorKind: initiator["kind"] as? String ?? "unknown",
                                     initiatorLabel: initiator["label"] as? String ?? "", via: [])
        guard let account else { reply(connection, ["ok": false, "error": "signed_out"]); return false }
        if let refusal = Self.cloudRefusal(cloud) { reply(connection, ["ok": false, "error": refusal]); return false }
        guard target != account.deviceId else { reply(connection, ["ok": false, "error": "self_target"]); return false }
        do {
            let sessionId = try await outgoingSession(to: target)
            _ = try await waitReady(sessionId)
            guard let session = sessions[sessionId] else { throw NetworkPeerError.closed("network_lost") }
            // The harness gives up after 8 s and uses the relay; the session stays
            // up for its next request, but no stream is opened for nobody.
            guard !connection.isClosed else { return false }
            let (stream, streamPath) = try await session.peer.openStream(open)
            sessions[sessionId]?.streamsOpened += 1
            do {
                try connection.sendLine(["ok": true, "sessionId": sessionId, "path": (sessions[sessionId]?.path ?? streamPath).rawValue,
                                         "target": ["deviceId": session.peerInfo.deviceId, "name": (session.peerInfo.name as Any?) ?? NSNull()]])
            } catch {
                await stream.fail("source_closed")
                return false
            }
            bridge(connection, stream, sessionId: sessionId)
            return true
        } catch let error as NetworkCloudError {
            reply(connection, Self.answer(for: error))
        } catch let error as NetworkPeerError {
            reply(connection, ["ok": false, "error": Self.code(for: error)])
        } catch {
            reply(connection, ["ok": false, "error": "network_lost"])
        }
        return false
    }

    private func outgoingSession(to target: String) async throws -> String {
        if let id = outgoing[target], sessions[id] != nil { return id }
        if let inFlight = creating[target] { return try await inFlight.value }
        let task = Task { try await self.createOutgoing(to: target) }
        creating[target] = task
        defer { creating[target] = nil }
        return try await task.value
    }

    private func createOutgoing(to target: String) async throws -> String {
        guard let account, let control else { throw NetworkCloudError.refused(code: "cloud_offline", retryAfterSeconds: nil) }
        let grant = try await control.createSession(target: target)
        let verdict: NetworkPinVerdict
        do { verdict = try pins.check(accountId: account.accountId, deviceId: grant.target.deviceId, keyId: grant.target.keyId) } catch {
            emit(.closeSession(sessionId: grant.sessionId, reason: "peer_key_changed"))
            throw NetworkPeerError.refused("peer_key_changed")
        }
        if case .changed = verdict {
            log("refused reason=peer_key_changed role=target")
            pushEvent(["event": "peer_key_changed", "peer": ["deviceId": grant.target.deviceId, "name": grant.target.name ?? ""], "role": "target", "keyId": grant.target.keyId])
            emit(.closeSession(sessionId: grant.sessionId, reason: "peer_key_changed"))
            throw NetworkPeerError.refused("peer_key_changed")
        }
        if let previous = outgoing[target], previous != grant.sessionId { await end(previous, reason: "replaced", notifyCloud: false) }
        outgoing[target] = grant.sessionId
        await startSession(id: grant.sessionId, role: .source, peerInfo: grant.target, iceServers: grant.iceServers)
        return grant.sessionId
    }

    private func waitReady(_ sessionId: String) async throws -> NetworkPath {
        guard let session = sessions[sessionId] else { throw NetworkPeerError.closed("network_lost") }
        if session.ready, let path = session.path { return path }
        let wait = timing.connectWaitMs
        let timer = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(wait))
            await self?.failReadyWaiters(sessionId, NetworkPeerError.openTimeout)
        }
        defer { timer.cancel() }
        return try await withCheckedThrowingContinuation { continuation in
            guard let current = sessions[sessionId] else { return continuation.resume(throwing: NetworkPeerError.closed("network_lost")) }
            if current.ready, let path = current.path { return continuation.resume(returning: path) }
            sessions[sessionId]?.readyWaiters.append(continuation)
        }
    }

    private func failReadyWaiters(_ sessionId: String, _ error: Error) {
        guard let waiters = sessions[sessionId]?.readyWaiters else { return }
        sessions[sessionId]?.readyWaiters = []
        for waiter in waiters { waiter.resume(throwing: error) }
    }

    // MARK: Sessions

    private func startSession(id: String, role: NetworkRole, peerInfo: NetworkPeerInfo, iceServers: [RemoteICEServer]) async {
        guard let signer, let control else { return emit(.closeSession(sessionId: id, reason: "unenrolled")) }
        let relayFirst = forceRelay || lastPath[peerInfo.deviceId] == .turn
        let config = NetworkPeerConfig(sessionId: id, role: role, signer: signer, peerKeyId: peerInfo.keyId,
                                       peerPublicKey: peerInfo.publicKey, iceServers: iceServers, relayFirst: relayFirst)
        let peerPorts = NetworkPeerPorts(
            sendSignal: { [weak self] message in await self?.emit(.signal(sessionId: id, frame: message)) },
            requestRelay: { try await control.relay(sessionId: id) },
            event: { [weak self] event in await self?.peerEvent(id, event) }
        )
        let peer = await ports.makePeer(config, peerPorts)
        sessions[id] = Session(id: id, role: role, peerInfo: peerInfo, peer: peer, startedAt: ports.now())
        log("session start role=\(role.rawValue)")
        emit(.sessionReport(sessionId: id, state: "connecting", path: nil, relay: nil, bytesSent: nil, bytesReceived: nil, streams: nil, endReason: nil))
        pushStatus()
        do { try await peer.start() } catch {
            await end(id, reason: "network_lost", notifyCloud: true)
            await peer.close("network_lost")
        }
    }

    private func peerEvent(_ id: String, _ event: NetworkPeerEvent) async {
        guard sessions[id] != nil else {
            if case .incoming(let stream, _) = event { await stream.refuse("service_unavailable") }
            return
        }
        switch event {
        case .ready(let path):
            sessions[id]?.ready = true
            sessions[id]?.state = "connected"
            sessions[id]?.path = path
            remember(path, for: sessions[id]!.peerInfo.deviceId)
            log("session ready path=\(path.rawValue)")
            emit(.sessionReport(sessionId: id, state: "connected", path: path, relay: sessions[id]?.relay, bytesSent: nil, bytesReceived: nil, streams: nil, endReason: nil))
            let waiters = sessions[id]?.readyWaiters ?? []
            sessions[id]?.readyWaiters = []
            for waiter in waiters { waiter.resume(returning: path) }
            pushStatus()
        case .pathChanged(let path):
            sessions[id]?.path = path
            remember(path, for: sessions[id]!.peerInfo.deviceId)
            log("path changed path=\(path.rawValue)")
            emit(.sessionReport(sessionId: id, state: "connected", path: path, relay: sessions[id]?.relay, bytesSent: nil, bytesReceived: nil, streams: nil, endReason: nil))
            pushStatus()
        case .relayGranted:
            sessions[id]?.relay = true
            log("relay granted")
        case .incoming(let stream, let open):
            await incoming(stream, open, sessionId: id)
        case .closed(let reason):
            await end(id, reason: reason, notifyCloud: false)
        }
    }

    /// Removes a session and records its end. The caller closes the peer.
    private func end(_ id: String, reason: String, notifyCloud: Bool) async {
        guard let session = sessions.removeValue(forKey: id) else { return }
        if outgoing[session.peerInfo.deviceId] == id { outgoing[session.peerInfo.deviceId] = nil }
        for (streamId, pending) in pendingAccepts where pending.sessionId == id {
            pendingAccepts[streamId] = nil
            await pending.stream.terminate(reason)
        }
        for waiter in session.readyWaiters { waiter.resume(throwing: NetworkPeerError.closed(reason)) }
        let reportReason = Self.isReason(reason) ? reason : "network_lost"
        if notifyCloud { emit(.closeSession(sessionId: id, reason: reportReason)) }
        emit(.sessionReport(sessionId: id, state: "closed", path: session.path, relay: session.relay, bytesSent: session.bytesSent,
                            bytesReceived: session.bytesReceived, streams: session.streamsOpened, endReason: reportReason))
        if session.role == .target, let initiator = session.connectRecorded, let account {
            let ms = Int(ports.now().timeIntervalSince(session.startedAt) * 1000)
            let entry: [String: Any] = [
                "v": 1, "at": Int64(ports.now().timeIntervalSince1970 * 1000),
                "source": ["deviceId": session.peerInfo.deviceId, "name": session.peerInfo.name ?? ""],
                "initiator": initiator, "via": [String](), "transport": "p2p", "path": session.path?.rawValue ?? "direct",
                "kind": "disconnect",
                "detail": ["sessionId": id, "ms": ms, "bytesIn": session.bytesReceived, "bytesOut": session.bytesSent,
                           "streams": session.streamsOpened, "reason": reportReason],
            ]
            try? activity.append(accountId: account.accountId, entry: entry)
        }
        log("session end role=\(session.role.rawValue) reason=\(reportReason) streams=\(session.streamsOpened)")
        pushStatus()
    }

    /// Ends inbound sessions matching `filter` locally first, then tells Cloud.
    @discardableResult
    private func closeInbound(reason: String, where filter: (Session) -> Bool) async -> Int {
        let matching = sessions.values.filter { $0.role == .target && filter($0) }
        for session in matching {
            await end(session.id, reason: reason, notifyCloud: true)
            await session.peer.close(reason)
        }
        return matching.count
    }

    private func closeAll(reason: String) async {
        for session in Array(sessions.values) {
            await end(session.id, reason: reason, notifyCloud: true)
            await session.peer.close(reason)
        }
    }

    private func remember(_ path: NetworkPath, for deviceId: String) {
        guard lastPath[deviceId] != path else { return }
        lastPath[deviceId] = path
        guard let pathsFile, let data = try? JSONEncoder().encode(lastPath) else { return }
        try? FileManager.default.createDirectory(at: pathsFile.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let temporary = pathsFile.deletingLastPathComponent().appendingPathComponent(".paths.\(UUID().uuidString).tmp")
        if FileManager.default.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]) {
            if rename(temporary.path, pathsFile.path) != 0 { try? FileManager.default.removeItem(at: temporary) }
        }
    }

    // MARK: Bridging

    /// harness bytes ⇄ stream bytes. Either side ending ends the other.
    private func bridge(_ connection: NetworkLocalConnection, _ stream: NetworkStream, sessionId: String) {
        Task { [weak self] in
            do {
                for try await chunk in connection.bytes {
                    try await stream.write(chunk)
                    await self?.count(sessionId, sent: chunk.count)
                }
                await stream.finish()
            } catch {
                await stream.fail("stream_closed")
                connection.close()
            }
        }
        Task { [weak self] in
            do {
                for try await chunk in stream.bytes {
                    try connection.write(chunk)
                    await self?.count(sessionId, received: chunk.count)
                }
                connection.finishWriting()
            } catch {
                connection.close()
                await stream.fail("stream_closed")
            }
        }
    }

    private func count(_ id: String, sent: Int = 0, received: Int = 0) {
        sessions[id]?.bytesSent += Int64(sent)
        sessions[id]?.bytesReceived += Int64(received)
    }

    // MARK: Indicator and serve lifetimes

    private nonisolated func watchClose(_ connection: NetworkLocalConnection, _ handler: @escaping @Sendable (NetworkAgentCore) async -> Void) {
        Task { [weak self] in
            do { for try await _ in connection.bytes {} } catch {}
            connection.close()
            guard let self else { return }
            await handler(self)
        }
    }

    private func indicatorClosed(_ connection: NetworkLocalConnection) {
        guard indicator === connection else { return }
        // Existing sessions stay (risk R6); new invitations need a new indicator.
        indicator = nil
        pushStatus()
    }

    private func serveClosed(_ connection: NetworkLocalConnection) async {
        guard serve === connection else { return }
        serve = nil
        let pending = pendingAccepts
        pendingAccepts = [:]
        for item in pending.values { await item.stream.refuse("service_unavailable") }
    }

    private func pushEvent(_ event: [String: Any]) {
        guard let indicator else { return }
        try? indicator.sendLine(event)
    }

    private func pushStatus() {
        guard indicator != nil else { return }
        Task { [weak self] in await self?.pushStatusNow() }
    }

    private func pushStatusNow() async {
        var event = await status()
        event["event"] = "status"
        pushEvent(event)
    }

    // MARK: Helpers

    private func emit(_ message: NetworkAgentOutbound) { outboundContinuation.yield(message) }

    private func reply(_ connection: NetworkLocalConnection, _ object: [String: Any]) { try? connection.sendLine(object) }

    static func isReason(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 40 && value.allSatisfy { ("a"..."z").contains($0) || $0 == "_" }
    }

    static func cloudRefusal(_ state: String) -> String? {
        switch state {
        case "signed_out": "signed_out"
        case "unenrolled": "unenrolled"
        case "disabled": "network_disabled"
        case "unsupported": "network_unsupported"
        default: nil
        }
    }

    static func answer(for error: NetworkCloudError) -> [String: Any] {
        switch error {
        case .refused(let code, let retry):
            var answer: [String: Any] = ["ok": false, "error": code]
            if let retry { answer["retryAfterSeconds"] = retry }
            return answer
        case .unsupported: return ["ok": false, "error": "network_unsupported"]
        case .disabled: return ["ok": false, "error": "network_disabled"]
        case .unauthorized: return ["ok": false, "error": "unenrolled"]
        case .transport: return ["ok": false, "error": "cloud_offline"]
        }
    }

    static func code(for error: NetworkPeerError) -> String {
        switch error {
        case .closed(let code), .refused(let code): code
        case .openTimeout: "connect_timeout"
        case .notReady: "network_lost"
        case .streamLimit: "stream_limit"
        }
    }

    private func activityEntry(_ session: Session, open: NetworkStreamOpen, kind: String, detail: [String: Any]) -> [String: Any] {
        ["v": 1, "at": Int64(ports.now().timeIntervalSince1970 * 1000),
         "source": ["deviceId": session.peerInfo.deviceId, "name": session.peerInfo.name ?? ""],
         "initiator": ["kind": open.initiatorKind, "label": open.initiatorLabel],
         "via": open.via, "transport": "p2p", "path": (session.path ?? .direct).rawValue, "kind": kind, "detail": detail]
    }
}
