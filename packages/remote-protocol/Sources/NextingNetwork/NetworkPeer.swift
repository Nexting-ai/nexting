import Foundation
import NextingRemoteProtocol
import NextingRemoteWebRTC

public struct NetworkPeerTiming: Sendable {
    /// P6 ①: no selected pair this long after the first offer/answer → ask for TURN.
    public var relayEscalation: Duration = .seconds(4)
    public var disconnectedGrace: Duration = .milliseconds(1500)
    public var restartWindow: Duration = .seconds(30)
    public var maxRestarts = 3
    /// A session without streams closes after this long.
    public var idle: Duration = .seconds(600)
    public var openTimeout: Duration = .seconds(10)
    public init() {}
}

public struct NetworkPeerConfig: Sendable {
    public let sessionId: String
    public let role: NetworkRole
    public let signer: NetworkSigner
    public let peerKeyId: String
    public let peerPublicKey: String
    public let iceServers: [RemoteICEServer]
    public let relayFirst: Bool
    public let timing: NetworkPeerTiming

    public init(sessionId: String, role: NetworkRole, signer: NetworkSigner, peerKeyId: String, peerPublicKey: String,
                iceServers: [RemoteICEServer], relayFirst: Bool, timing: NetworkPeerTiming = .init()) {
        self.sessionId = sessionId
        self.role = role
        self.signer = signer
        self.peerKeyId = peerKeyId
        self.peerPublicKey = peerPublicKey
        self.iceServers = iceServers
        self.relayFirst = relayFirst
        self.timing = timing
    }
}

public struct NetworkPeerPorts: Sendable {
    public var sendSignal: @Sendable (RemoteSignalMessage) async -> Void
    public var requestRelay: @Sendable () async throws -> [RemoteICEServer]
    public var event: @Sendable (NetworkPeerEvent) async -> Void

    public init(sendSignal: @escaping @Sendable (RemoteSignalMessage) async -> Void,
                requestRelay: @escaping @Sendable () async throws -> [RemoteICEServer],
                event: @escaping @Sendable (NetworkPeerEvent) async -> Void) {
        self.sendSignal = sendSignal
        self.requestRelay = requestRelay
        self.event = event
    }
}

public struct NetworkStreamOpen: Equatable, Sendable {
    public let service: String
    public let initiatorKind: String
    public let initiatorLabel: String
    public let via: [String]

    public init(service: String, initiatorKind: String, initiatorLabel: String, via: [String]) {
        self.service = service
        self.initiatorKind = initiatorKind
        self.initiatorLabel = initiatorLabel
        self.via = via
    }
}

public enum NetworkPeerEvent: Sendable {
    case ready(NetworkPath), pathChanged(NetworkPath), relayGranted
    /// Target only: a source opened a stream and asked for a service.
    case incoming(NetworkStream, NetworkStreamOpen)
    case closed(reason: String)
}

public enum NetworkPeerError: Error, Equatable { case closed(String), refused(String), openTimeout, notReady, streamLimit }

// MARK: - Stream

/// One reliable, ordered byte stream (`nn1:<uuid>` data channel).
public actor NetworkStream {
    public nonisolated let id: UUID
    /// Received bytes. A peer `fin` ends it normally; an `error` frame or a
    /// lost channel ends it with `NetworkPeerError.closed(code)`.
    public nonisolated let bytes: AsyncThrowingStream<Data, Error>

    private let continuation: AsyncThrowingStream<Data, Error>.Continuation
    private var transmit: (@Sendable (Data) async throws -> Void)?
    private var buffered: @Sendable () async -> UInt64
    private var closeChannel: @Sendable () async -> Void
    private var backpressure = NetworkBackpressure()
    private var drainWaiter: CheckedContinuation<Void, Never>?
    private var terminal: String?
    private var receivedEnd = false
    private var sentFin = false
    private var openResult: Result<NetworkPath, NetworkPeerError>?
    private var openWaiters: [CheckedContinuation<NetworkPath, Error>] = []
    private(set) var pendingOpen: NetworkStreamOpen?
    /// Target: the open request was handed to the agent (accepted or not).
    private(set) var hasBeenDecided = false
    private(set) var bytesSent: Int64 = 0
    private(set) var bytesReceived: Int64 = 0

    init(id: UUID, transmit: (@Sendable (Data) async throws -> Void)?,
         buffered: @escaping @Sendable () async -> UInt64 = { 0 },
         closeChannel: @escaping @Sendable () async -> Void = {}) {
        self.id = id
        (bytes, continuation) = AsyncThrowingStream<Data, Error>.makeStream()
        self.transmit = transmit
        self.buffered = buffered
        self.closeChannel = closeChannel
    }

    /// Two directly connected in-memory ends, for test doubles of the agent.
    static func memoryPair() -> (NetworkStream, NetworkStream) {
        let id = UUID()
        let toA = WeakStream(), toB = WeakStream()
        let a = NetworkStream(id: id, transmit: { await toB.value?.route($0) }, closeChannel: { await toB.value?.channelClosed() })
        let b = NetworkStream(id: id, transmit: { await toA.value?.route($0) }, closeChannel: { await toA.value?.channelClosed() })
        toA.value = a
        toB.value = b
        return (a, b)
    }

    // MARK: Public operations

    /// Splits into ≤ 64 KiB messages and waits while the channel holds more
    /// than 1 MiB until it drains below 256 KiB.
    public func write(_ data: Data) async throws {
        for chunk in NetworkStreamCodec.chunks(data) {
            while true {
                if let terminal { throw NetworkPeerError.closed(terminal) }
                if backpressure.update(buffered: await buffered()) { break }
                await waitForDrain()
            }
            if let terminal { throw NetworkPeerError.closed(terminal) }
            try await send(chunk)
            bytesSent += Int64(chunk.count - 1)
        }
    }

    public func finish() async {
        guard terminal == nil, !sentFin else { return }
        sentFin = true
        try? await send(NetworkStreamCodec.encode(.control(.fin)))
        if receivedEnd { await end(nil) }
    }

    public func fail(_ code: String) async {
        guard terminal == nil else { return }
        try? await send(NetworkStreamCodec.encode(.control(.error(code: code))))
        await end(code)
    }

    public func accept(path: NetworkPath) async throws {
        if let terminal { throw NetworkPeerError.closed(terminal) }
        pendingOpen = nil
        try await send(NetworkStreamCodec.encode(.control(.opened(path: path))))
    }

    public func refuse(_ error: String) async {
        guard terminal == nil else { return }
        pendingOpen = nil
        try? await send(NetworkStreamCodec.encode(.control(.refused(error: error))))
        await end(error)
    }

    // MARK: Peer side

    func markDecided() { hasBeenDecided = true }

    var isTerminated: Bool { terminal != nil }

    /// Decodes one data-channel message and applies it. Returns an `open`
    /// request so the target's peer can decide on it.
    @discardableResult
    func route(_ message: Data) async -> NetworkStreamOpen? {
        guard terminal == nil else { return nil }
        let decoded: NetworkStreamMessage
        do { decoded = try NetworkStreamCodec.decode(message) } catch {
            await fail("malformed")
            return nil
        }
        switch decoded {
        case .data(let data):
            guard !receivedEnd else { return nil }
            bytesReceived += Int64(data.count)
            continuation.yield(data)
        case .control(.open(let service, let kind, let label, let via)):
            let open = NetworkStreamOpen(service: service, initiatorKind: kind, initiatorLabel: label, via: via)
            guard pendingOpen == nil, openResult == nil else { return nil }
            pendingOpen = open
            return open
        case .control(.opened(let path)):
            resolveOpen(.success(path))
        case .control(.refused(let error)):
            resolveOpen(.failure(.refused(error)))
            await end(error, notifyChannel: true)
        case .control(.fin):
            receivedEnd = true
            continuation.finish()
            if sentFin { await end(nil) }
        case .control(.error(let code)):
            resolveOpen(.failure(.closed(code)))
            await end(code, notifyChannel: true)
        }
        return nil
    }

    func waitOpened(timeout: Duration) async throws -> NetworkPath {
        if let openResult { return try openResult.get() }
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            await self?.resolveOpen(.failure(.openTimeout))
        }
        defer { timer.cancel() }
        return try await withCheckedThrowingContinuation { openWaiters.append($0) }
    }

    func drained() { resumeDrain() }

    /// The data channel itself closed (either side).
    func channelClosed() async {
        resolveOpen(.failure(.closed(terminal ?? "stream_closed")))
        if terminal == nil {
            if receivedEnd { await end(nil, notifyChannel: false) } else { await end("stream_closed", notifyChannel: false) }
        }
    }

    /// The session ended: no more frames can travel.
    func terminate(_ reason: String) async {
        guard terminal == nil else { return }
        resolveOpen(.failure(.closed(reason)))
        await end(reason, notifyChannel: false)
    }

    func send(_ encoded: Data) async throws {
        guard let transmit else { throw NetworkPeerError.closed(terminal ?? "stream_closed") }
        try await transmit(encoded)
    }

    // MARK: Private

    private func resolveOpen(_ result: Result<NetworkPath, NetworkPeerError>) {
        guard openResult == nil else { return }
        openResult = result
        let waiters = openWaiters
        openWaiters = []
        for waiter in waiters { waiter.resume(with: result.mapError { $0 as Error }) }
    }

    private func waitForDrain() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            drainWaiter = continuation
            // The low-water event is the fast path; this poll covers a
            // drain that happened between the check and the wait.
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(50))
                await self?.drained()
            }
        }
    }

    private func resumeDrain() {
        let waiter = drainWaiter
        drainWaiter = nil
        waiter?.resume()
    }

    private func end(_ code: String?, notifyChannel: Bool = true) async {
        guard terminal == nil else { return }
        terminal = code ?? "finished"
        resolveOpen(.failure(.closed(terminal!)))
        if let code { continuation.finish(throwing: NetworkPeerError.closed(code)) } else { continuation.finish() }
        resumeDrain()
        let close = closeChannel
        transmit = nil
        if notifyChannel { await close() }
    }
}

private final class WeakStream: @unchecked Sendable {
    weak var value: NetworkStream?
}

// MARK: - Peer

/// One session between an ordered pair of computers (P2): signed DTLS
/// identity both ways, fingerprint pinned on every description, streams over
/// one peer connection, bounded ICE recovery with on-demand TURN, idle close.
public actor NetworkPeer {
    private enum Phase { case idle, awaitingPeerIdentity, negotiating, closed }

    private let config: NetworkPeerConfig
    private let engine: DataChannelEngine
    private let ports: NetworkPeerPorts
    private var phase = Phase.idle
    private var peerFingerprint: String?
    private var localFingerprint: String?
    private var descriptionSent = false
    private var heldCandidates: [RemoteICECandidate] = []
    private var peerConnected = false, controlOpen = false, readyAnnounced = false
    public private(set) var path: NetworkPath?
    private var relayAttempted = false
    private var restarts: [ContinuousClock.Instant] = []
    private var streams: [String: NetworkStream] = [:]
    private var escalation: Task<Void, Never>?, idleTimer: Task<Void, Never>?, graceTimer: Task<Void, Never>?

    public var streamCount: Int { streams.count }
    static let maxStreams = 64

    public init(config: NetworkPeerConfig, engine: DataChannelEngine, ports: NetworkPeerPorts) {
        self.config = config
        self.engine = engine
        self.ports = ports
    }

    /// Target: identity → offer. Source: waits for the target's identity.
    public func start() async throws {
        guard phase == .idle else { return }
        await engine.setEventHandler { [weak self] event in await self?.handle(event) }
        try await engine.configure(iceServers: config.iceServers)
        if config.relayFirst { await escalateToRelay(restart: false) }
        guard phase != .closed else { return }
        phase = .awaitingPeerIdentity
        armIdle()
        guard config.role == .target else { return }
        do {
            try await engine.createChannel(NetworkStreamLabel.control)
            let offer = try await engine.makeDescription(type: .offer)
            try await sendIdentity(for: offer)
            await sendDescription(offer)
            armEscalation()
        } catch {
            await close("network_lost")
            throw error
        }
    }

    public func receive(_ message: RemoteSignalMessage) async {
        guard phase != .closed else { return }
        switch message {
        case .identity(let identity):
            let peerRole: NetworkRole = config.role == .source ? .target : .source
            guard identity.keyId == config.peerKeyId,
                  NetworkIdentityProof.keyId(publicKey: config.peerPublicKey) == config.peerKeyId,
                  NetworkIdentityProof.verify(
                    publicKey: config.peerPublicKey,
                    message: NetworkIdentityProof.dtlsMessage(sessionId: config.sessionId, role: peerRole, fingerprint: identity.fingerprint),
                    signature: identity.signature)
            else { return await close("identity_invalid") }
            let fingerprint = identity.fingerprint.uppercased().replacingOccurrences(of: "SHA-256 ", with: "sha-256 ")
            if let known = peerFingerprint, known != fingerprint { return await close("fingerprint_mismatch") }
            peerFingerprint = fingerprint
        case .description(let description):
            // Nothing from the peer is applied before its identity is
            // verified, and every description must carry the signed fingerprint.
            guard let signed = peerFingerprint else { return await close("identity_required") }
            guard NetworkIdentityProof.fingerprint(sdp: description.sdp) == signed else {
                return await close("fingerprint_mismatch")
            }
            let expected: RemoteSDPType = config.role == .source ? .offer : .answer
            guard description.type == expected else { return }
            do {
                try await engine.setRemoteDescription(description)
                guard phase != .closed else { return }
                if description.type == .offer {
                    let answer = try await engine.makeDescription(type: .answer)
                    if localFingerprint == nil {
                        try await sendIdentity(for: answer)
                    } else if NetworkIdentityProof.fingerprint(sdp: answer.sdp) != localFingerprint {
                        return await close("fingerprint_mismatch")
                    }
                    await sendDescription(answer)
                    if !readyAnnounced { armEscalation() }
                }
                phase = .negotiating
            } catch {
                await close("network_lost")
            }
        case .candidate(let candidate):
            try? await engine.addRemoteCandidate(candidate)
        case .restartRequest:
            if config.role == .target { await recover() }
        case .close(let reason):
            await close(reason, notifyPeer: false)
        default:
            break
        }
    }

    /// Source only: opens one stream and waits for the target's answer.
    public func openStream(_ open: NetworkStreamOpen) async throws -> (NetworkStream, NetworkPath) {
        guard phase != .closed else { throw NetworkPeerError.closed("closed") }
        guard config.role == .source, readyAnnounced else { throw NetworkPeerError.notReady }
        guard streams.count < Self.maxStreams else { throw NetworkPeerError.streamLimit }
        let id = UUID(), label = NetworkStreamLabel.stream(id)
        let stream = makeStream(id: id, label: label)
        streams[label] = stream
        pendingOpenRequests[label] = open
        idleTimer?.cancel()
        do {
            try await engine.createChannel(label)
            let path = try await stream.waitOpened(timeout: config.timing.openTimeout)
            return (stream, path)
        } catch {
            pendingOpenRequests[label] = nil
            await stream.terminate("refused")
            await dropStream(label)
            if let peerError = error as? NetworkPeerError { throw peerError }
            throw NetworkPeerError.closed("network_lost")
        }
    }

    private var pendingOpenRequests: [String: NetworkStreamOpen] = [:]

    /// The local network changed (NWPathMonitor). Recover only a negotiated session.
    public func networkChanged() async {
        guard phase == .negotiating, readyAnnounced else { return }
        await recover()
    }

    public func close(_ reason: String) async { await close(reason, notifyPeer: true) }

    // MARK: Events

    private func handle(_ event: DataChannelEngineEvent) async {
        guard phase != .closed else { return }
        switch event {
        case .localCandidate(let candidate):
            if descriptionSent { await ports.sendSignal(.candidate(candidate)) } else { heldCandidates.append(candidate) }
        case .state(.connected):
            peerConnected = true
            graceTimer?.cancel(); graceTimer = nil
            await maybeReady()
        case .state(.disconnected):
            guard graceTimer == nil else { return }
            graceTimer = after(config.timing.disconnectedGrace) { peer in await peer.graceExpired() }
        case .state(.failed):
            graceTimer?.cancel(); graceTimer = nil
            await recover()
        case .state:
            break
        case .selectedPair(let pair):
            guard let next = NetworkPathClassifier.path(.init(localType: pair.localType, remoteType: pair.remoteType,
                                                              localAddress: pair.localAddress, remoteAddress: pair.remoteAddress)) else { return }
            let previous = path
            path = next
            if readyAnnounced {
                if previous != next { await ports.event(.pathChanged(next)) }
            } else {
                await maybeReady()
            }
        case .channelOpened(let label):
            if label == NetworkStreamLabel.control {
                controlOpen = true
                await maybeReady()
            } else if NetworkStreamLabel.streamId(label) != nil {
                await streamChannelOpened(label)
            }
        case .channelClosed(let label):
            if label == NetworkStreamLabel.control {
                if readyAnnounced { await close("network_lost") }
                return
            }
            if let stream = streams[label] { await stream.channelClosed() }
            await dropStream(label)
        case .message(let label, let data):
            guard let stream = streams[label] else { return }
            if let open = await stream.route(data) { await incomingOpen(open, stream: stream, label: label) }
        case .bufferedAmountLow(let label):
            await streams[label]?.drained()
        }
    }

    private func streamChannelOpened(_ label: String) async {
        switch config.role {
        case .source:
            guard let stream = streams[label], let open = pendingOpenRequests.removeValue(forKey: label) else { return }
            do {
                try await stream.send(NetworkStreamCodec.encode(.control(.open(
                    service: open.service, initiatorKind: open.initiatorKind, initiatorLabel: open.initiatorLabel, via: open.via))))
            } catch {
                await stream.terminate("network_lost")
            }
        case .target:
            guard streams[label] == nil, let id = NetworkStreamLabel.streamId(label) else { return }
            let stream = makeStream(id: id, label: label)
            streams[label] = stream
            idleTimer?.cancel()
            // A stream that never asks for a service must not pin the session.
            let timeout = config.timing.openTimeout
            Task { [weak self, weak stream] in
                try? await Task.sleep(for: timeout)
                guard let stream, await !stream.hasBeenDecided, await !stream.isTerminated else { return }
                await stream.refuse("service_unavailable")
                await self?.dropStream(label)
            }
        }
    }

    private func incomingOpen(_ open: NetworkStreamOpen, stream: NetworkStream, label: String) async {
        guard config.role == .target else { return }
        await stream.markDecided()
        if streams.count > Self.maxStreams {
            await stream.refuse("stream_limit")
            await dropStream(label)
            return
        }
        await ports.event(.incoming(stream, open))
    }

    private func makeStream(id: UUID, label: String) -> NetworkStream {
        let engine = engine
        return NetworkStream(
            id: id,
            transmit: { data in try await engine.send(data, label: label) },
            buffered: { await engine.bufferedAmount(label) },
            closeChannel: { [weak self] in
                await engine.closeChannel(label)
                await self?.dropStream(label)
            }
        )
    }

    private func dropStream(_ label: String) async {
        guard streams.removeValue(forKey: label) != nil else { return }
        pendingOpenRequests[label] = nil
        if streams.isEmpty, phase != .closed { armIdle() }
    }

    private func maybeReady() async {
        guard peerConnected, controlOpen, let path, !readyAnnounced, phase != .closed else { return }
        readyAnnounced = true
        escalation?.cancel(); escalation = nil
        await ports.event(.ready(path))
    }

    // MARK: Recovery

    private func graceExpired() async {
        graceTimer = nil
        await recover()
    }

    /// Bounded: at most `maxRestarts` within `restartWindow`, then `network_lost`.
    private func recover() async {
        guard phase != .closed else { return }
        let now = ContinuousClock.now
        restarts.removeAll { $0.duration(to: now) > config.timing.restartWindow }
        guard restarts.count < config.timing.maxRestarts else { return await close("network_lost") }
        restarts.append(now)
        if !relayAttempted { await escalateToRelay(restart: false) }
        guard phase != .closed else { return }
        switch config.role {
        case .source: await ports.sendSignal(.restartRequest(reason: "network_changed"))
        case .target: await restart()
        }
    }

    /// Target only (the offerer): new ICE credentials, same certificate.
    private func restart() async {
        guard config.role == .target, phase != .closed else { return }
        do {
            try await engine.restartIce()
            let offer = try await engine.makeDescription(type: .offer)
            guard NetworkIdentityProof.fingerprint(sdp: offer.sdp) == localFingerprint else {
                return await close("fingerprint_mismatch")
            }
            await sendDescription(offer)
        } catch {
            await close("network_lost")
        }
    }

    /// P6: one TURN request per session. A refusal (relay_capacity,
    /// relay_unconfigured) does not end the session; ICE continues.
    private func escalateToRelay(restart: Bool) async {
        guard !relayAttempted, phase != .closed else { return }
        relayAttempted = true
        do {
            let servers = try await ports.requestRelay()
            guard phase != .closed, !servers.isEmpty else { return }
            try await engine.updateIceServers(config.iceServers + servers)
            await ports.event(.relayGranted)
            guard restart, phase != .closed else { return }
            switch config.role {
            case .target: await self.restart()
            case .source: await ports.sendSignal(.restartRequest(reason: "relay_granted"))
            }
        } catch {
            return
        }
    }

    private func armEscalation() {
        escalation?.cancel()
        escalation = after(config.timing.relayEscalation) { peer in await peer.escalationFired() }
    }

    private func escalationFired() async {
        escalation = nil
        guard !readyAnnounced else { return }
        await escalateToRelay(restart: true)
    }

    private func armIdle() {
        idleTimer?.cancel()
        idleTimer = after(config.timing.idle) { peer in await peer.idleFired() }
    }

    private func idleFired() async {
        idleTimer = nil
        if streams.isEmpty { await close("idle") }
    }

    private func after(_ delay: Duration, _ work: @escaping @Sendable (NetworkPeer) async -> Void) -> Task<Void, Never> {
        Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self else { return }
            await work(self)
        }
    }

    // MARK: Signals

    private func sendIdentity(for description: RemoteSessionDescription) async throws {
        guard let fingerprint = NetworkIdentityProof.fingerprint(sdp: description.sdp) else {
            throw NetworkPeerError.closed("fingerprint_missing")
        }
        localFingerprint = fingerprint
        let signature = try config.signer.sign(NetworkIdentityProof.dtlsMessage(sessionId: config.sessionId, role: config.role, fingerprint: fingerprint))
        await ports.sendSignal(.identity(RemoteNetworkIdentity(keyId: config.signer.keyId, fingerprint: fingerprint, signature: signature)))
    }

    private func sendDescription(_ description: RemoteSessionDescription) async {
        await ports.sendSignal(.description(description))
        descriptionSent = true
        let held = heldCandidates
        heldCandidates = []
        for candidate in held { await ports.sendSignal(.candidate(candidate)) }
    }

    private func close(_ reason: String, notifyPeer: Bool) async {
        guard phase != .closed else { return }
        phase = .closed
        for timer in [escalation, idleTimer, graceTimer] { timer?.cancel() }
        escalation = nil; idleTimer = nil; graceTimer = nil
        let open = streams
        streams = [:]
        pendingOpenRequests = [:]
        for stream in open.values { await stream.fail(reason) }
        if notifyPeer { await ports.sendSignal(.close(reason: reason)) }
        await engine.close()
        await ports.event(.closed(reason: reason))
    }
}
