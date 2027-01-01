import CryptoKit
import Darwin
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingNetwork

// MARK: - Test doubles

private final class MemoryKeychain: NetworkKeychain, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]
    func read(account: String) throws -> Data? { lock.withLock { items[account] } }
    func write(_ data: Data, account: String) throws { lock.withLock { items[account] = data } }
    func delete(account: String) throws { _ = lock.withLock { items.removeValue(forKey: account) } }
}
private struct SoftwareFactory: NetworkKeyFactory {
    var isSecureEnclaveAvailable: Bool { false }
    func createSecureEnclave() throws -> Data { throw NetworkIdentityError.secureEnclaveUnavailable }
    func signer(record: Data) throws -> NetworkSigner { try CryptoKitNetworkKeyFactory().signer(record: record) }
}

private actor FakeControl: NetworkControlClientProtocol {
    var creates = 0
    private var create: Result<NetworkSessionGrant, NetworkCloudError> = .failure(.refused(code: "unset", retryAfterSeconds: nil))
    func setCreate(_ result: Result<NetworkSessionGrant, NetworkCloudError>) { create = result }
    func token() async throws -> String { "nt_" + String(repeating: "a", count: 43) }
    func directory() async throws -> [NetworkPeerInfo] { [] }
    func createSession(target: String) async throws -> NetworkSessionGrant { creates += 1; return try create.get() }
    func relay(sessionId: String) async throws -> [RemoteICEServer] { [] }
    func agentSocketRequest() async throws -> URLRequest { URLRequest(url: URL(string: "wss://api.example/api/v1/network/agent")!) }
}

private actor FakePeer: NetworkPeerProtocol {
    let role: NetworkRole
    let sessionId: String
    let ports: NetworkPeerPorts
    var closedWith: String?
    var remoteEnds: [NetworkStream] = []
    init(config: NetworkPeerConfig, ports: NetworkPeerPorts) { role = config.role; sessionId = config.sessionId; self.ports = ports }
    func start() async throws { await ports.event(.ready(.lan)) }
    func receive(_ message: RemoteSignalMessage) async {}
    func openStream(_ open: NetworkStreamOpen) async throws -> (NetworkStream, NetworkPath) {
        let (mine, theirs) = NetworkStream.memoryPair()
        remoteEnds.append(theirs)
        return (mine, .lan)
    }
    func networkChanged() async {}
    func close(_ reason: String) async { if closedWith == nil { closedWith = reason } }
    var path: NetworkPath? { .lan }
    var streamCount: Int { remoteEnds.count }
}

private actor FakePeers {
    var made: [FakePeer] = []
    func add(_ peer: FakePeer) { made.append(peer) }
}
private actor Counter { var value = 0; func bump() { value += 1 } }

private struct FakePorts: NetworkAgentPorts {
    let control: FakeControl
    let peers: FakePeers
    let launchCounter: Counter
    var launches: Int { get async { await launchCounter.value } }
    func control(for account: NetworkAgentAccount) async throws -> NetworkControlClientProtocol { control }
    func makePeer(_ config: NetworkPeerConfig, _ ports: NetworkPeerPorts) async -> NetworkPeerProtocol {
        let peer = FakePeer(config: config, ports: ports)
        await peers.add(peer)
        return peer
    }
    func launchIndicatorApp() async { await launchCounter.bump() }
    func now() -> Date { Date() }
}

private actor OutboundLog {
    var items: [NetworkAgentOutbound] = []
    var consumed = 0
    func add(_ item: NetworkAgentOutbound) { items.append(item) }
    /// The next frame that is not routine traffic (reports, renews, signals).
    func next() -> NetworkAgentOutbound? {
        while consumed < items.count {
            let item = items[consumed]; consumed += 1
            switch item {
            case .sessionReport, .renew, .signal: continue
            default: return item
            }
        }
        return nil
    }
    func all() -> [NetworkAgentOutbound] { items }
}

/// The test side of one local-socket connection.
private final class Client: @unchecked Sendable {
    let fd: Int32
    private var buffer = Data()
    init(fd: Int32) { self.fd = fd }
    deinit { close(fd) }
    func lines(waitMs: Int32 = 100) -> [[String: Any]] {
        var out: [[String: Any]] = []
        var chunk = [UInt8](repeating: 0, count: 65536)
        while true {
            var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            // Wait for the first line; after that take only what is already there.
            guard poll(&p, 1, buffer.contains(0x0a) ? 0 : waitMs) > 0 else { break }
            let n = read(fd, &chunk, chunk.count)
            guard n > 0 else { break }
            buffer.append(contentsOf: chunk[0..<n])
        }
        while let newline = buffer.firstIndex(of: 0x0a) {
            if let object = (try? JSONSerialization.jsonObject(with: buffer[buffer.startIndex..<newline])) as? [String: Any] { out.append(object) }
            buffer = Data(buffer[buffer.index(after: newline)...])
        }
        return out
    }
}

private func socketPair() -> (NetworkLocalConnection, Client) {
    var fds: [Int32] = [0, 0]
    _ = socketpair(AF_UNIX, SOCK_STREAM, 0, &fds)
    _ = fcntl(fds[0], F_SETFL, fcntl(fds[0], F_GETFL) | O_NONBLOCK)
    var on: Int32 = 1
    setsockopt(fds[0], SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    return (NetworkLocalConnection(fd: fds[0], peerUID: getuid(), queue: DispatchQueue(label: "test.conn")), Client(fd: fds[1]))
}

private func peerInfo(_ deviceId: String, name: String) -> NetworkPeerInfo {
    let key = P256.Signing.PrivateKey().publicKey.x963Representation.base64URL
    return NetworkPeerInfo(deviceId: deviceId, name: name, keyId: NetworkIdentityProof.keyId(publicKey: key), publicKey: key, keyKind: "software")
}

private final class Harness: @unchecked Sendable {
    let core: NetworkAgentCore
    let control = FakeControl()
    let peers = FakePeers()
    let ports: FakePorts
    let outbound = OutboundLog()
    let root: URL
    let sourcePeer = peerInfo("computer-a", name: "MacBook Pro")
    let targetPeer = peerInfo("computer-b", name: "Mac mini")
    private var keep: [AnyObject] = []
    private var indicatorClient: Client?

    private init(timing: NetworkAgentTiming) {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("nn-core-\(UUID().uuidString)")
        ports = FakePorts(control: control, peers: peers, launchCounter: Counter())
        core = NetworkAgentCore(identity: NetworkIdentityStore(keychain: MemoryKeychain(), factory: SoftwareFactory()),
                                pins: NetworkPeerPins(file: root.appendingPathComponent("peers.json")),
                                activity: NetworkActivityWriter(root: root.appendingPathComponent("activity")),
                                ports: ports, timing: timing)
        let core = core, outbound = outbound
        Task { for await item in core.outbound { await outbound.add(item) } }
    }

    deinit { try? FileManager.default.removeItem(at: root) }

    static func make(indicatorWaitMs: Int = 10_000, leaseGraceMs: Int = 30_000, acceptWaitMs: Int = 10_000) async throws -> Harness {
        var timing = NetworkAgentTiming()
        timing.indicatorWaitMs = indicatorWaitMs; timing.leaseGraceMs = leaseGraceMs; timing.acceptWaitMs = acceptWaitMs
        let h = Harness(timing: timing)
        _ = try await h.request(["op": "account", "accountId": "user-1", "deviceId": "computer-self", "cloud": "https://api.example", "keyId": NSNull()])
        return h
    }

    /// One request/answer exchange.
    func request(_ object: [String: Any]) async throws -> [String: Any] {
        let (connection, client) = socketPair()
        keep.append(connection); keep.append(client)
        _ = await core.handle(request: object, connection: connection)
        return client.lines(waitMs: 200).first ?? [:]
    }

    func attachIndicator() async throws {
        let (connection, client) = socketPair()
        keep.append(connection)
        #expect(await core.handle(request: ["op": "indicator", "pid": 1], connection: connection))
        indicatorClient = client
    }

    private var events: [[String: Any]] = []
    func indicatorEvents() -> [[String: Any]] {
        events += indicatorClient?.lines() ?? []
        return events
    }

    func attachServe() async throws -> Client {
        let (connection, client) = socketPair()
        keep.append(connection)
        #expect(await core.handle(request: ["op": "serve", "service": "device", "accountId": "user-1", "deviceId": "computer-self"], connection: connection))
        #expect(client.lines().first?["ok"] as? Bool == true)
        return client
    }

    /// Plays one inbound stream through the latest target session; answers
    /// `opened:<path>` or the refusal code the source would see.
    func deliverIncomingStream(service: String, acceptWith harness: Client? = nil) async throws -> String {
        let peer = try #require(await peers.made.last)
        let (core, source) = NetworkStream.memoryPair()
        await peer.ports.event(.incoming(core, NetworkStreamOpen(service: service, initiatorKind: "cli", initiatorLabel: "命令行", via: [])))
        if let harness {
            let incoming = try #require(harness.lines(waitMs: 300).first { $0["event"] as? String == "incoming" })
            let answer = try await request(["op": "accept", "streamId": try #require(incoming["streamId"] as? String)])
            #expect(answer["ok"] as? Bool == true)
        }
        do { return "opened:" + (try await source.waitOpened(timeout: .seconds(1))).rawValue } catch NetworkPeerError.refused(let code) { return code }
    }

    /// Accepts one inbound stream and returns the harness's byte connection
    /// plus the source end of the stream.
    func acceptedStream() async throws -> (Client, NetworkStream) {
        let harness = try await attachServe()
        let peer = try #require(await peers.made.last)
        let (core, source) = NetworkStream.memoryPair()
        await peer.ports.event(.incoming(core, NetworkStreamOpen(service: "device", initiatorKind: "cli", initiatorLabel: "命令行", via: [])))
        let incoming = try #require(harness.lines(waitMs: 300).first { $0["event"] as? String == "incoming" })
        let (connection, client) = socketPair()
        keep.append(connection)
        #expect(await self.core.handle(request: ["op": "accept", "streamId": try #require(incoming["streamId"] as? String)], connection: connection))
        #expect(client.lines().first?["ok"] as? Bool == true)
        _ = try await source.waitOpened(timeout: .seconds(1))
        return (client, source)
    }

    func connect(to deviceId: String) async throws -> [String: Any] {
        try await request(["op": "connect", "deviceId": deviceId, "service": "device", "initiator": ["kind": "cli", "label": "命令行"]])
    }

    func nextOutbound(waitMs: Int = 1_000) async -> NetworkAgentOutbound? {
        let end = Date().addingTimeInterval(Double(waitMs) / 1000)
        while Date() < end {
            if let item = await outbound.next() { return item }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return nil
    }

    func drainOutbound() async -> [NetworkAgentOutbound] {
        try? await Task.sleep(for: .milliseconds(100))
        return await outbound.all()
    }

    func activityLines() throws -> [String] {
        let dir = root.appendingPathComponent("activity/user-1")
        return try FileManager.default.contentsOfDirectory(atPath: dir.path).flatMap { name in
            (try String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8)).split(separator: "\n").map(String.init)
        }
    }
}

// MARK: - Tests

@Suite(.serialized) struct NetworkAgentCoreTests {
    @Test func anOfferWithoutFullAccessIsRefused() async throws {
        let h = try await Harness.make()
        await h.core.receive(.policy(access: "off", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        #expect(await h.nextOutbound() == .closeSession(sessionId: "ns_1", reason: "access_off"))
        #expect(await h.peers.made.isEmpty)
    }

    @Test func noIndicatorLaunchesTheAppAndRefusesIfItNeverConnects() async throws {
        let h = try await Harness.make(indicatorWaitMs: 50)
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        #expect(await h.ports.launches == 1)
        #expect(await h.nextOutbound() == .closeSession(sessionId: "ns_1", reason: "indicator_unavailable"))
        #expect(await h.peers.made.isEmpty)
    }

    @Test func anIndicatorThatArrivesInTimeLetsTheOfferThrough() async throws {
        let h = try await Harness.make(indicatorWaitMs: 2_000)
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        let offer = Task { await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: [])) }
        try await Task.sleep(for: .milliseconds(50))
        try await h.attachIndicator()
        await offer.value
        #expect(await h.peers.made.map(\.role) == [.target])
    }

    @Test func firstSeenSourceIsAcceptedAndAnnouncedChangedKeyIsRefused() async throws {
        let h = try await Harness.make()
        try await h.attachIndicator()
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        #expect(await h.peers.made.map(\.role) == [.target])
        #expect(h.indicatorEvents().contains { $0["event"] as? String == "first_connection" })
        let rotated = NetworkPeerInfo(deviceId: h.sourcePeer.deviceId, name: "MacBook Pro", keyId: "nk_bbbbbbbbbbbbbbbbbbbbbb", publicKey: h.sourcePeer.publicKey, keyKind: "software")
        await h.core.receive(.sessionOffered(sessionId: "ns_2", source: rotated, iceServers: []))
        #expect(await h.nextOutbound() == .closeSession(sessionId: "ns_2", reason: "peer_key_changed"))
        #expect(h.indicatorEvents().contains { $0["event"] as? String == "peer_key_changed" })
        #expect(await h.peers.made.count == 1)
        _ = try await h.request(["op": "trust_peer", "deviceId": rotated.deviceId, "keyId": rotated.keyId])
        await h.core.receive(.sessionOffered(sessionId: "ns_3", source: rotated, iceServers: []))
        #expect(await h.peers.made.count == 2, "trusted on this Mac: accepted")
    }

    @Test func revokeClosesInboundSessionsAndAcknowledges() async throws {
        let h = try await Harness.make()
        try await h.attachIndicator()
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        await h.core.receive(.revoke(sessionIds: nil, reason: "stop_all", revision: 2))
        #expect(await h.peers.made.first?.closedWith == "stop_all")
        #expect(await h.drainOutbound().contains(.revokedAck(revision: 2)))
    }

    @Test func aLeaseThatIsNotRenewedEndsInboundSessionsAsAccessLost() async throws {
        let h = try await Harness.make(leaseGraceMs: 60)
        try await h.attachIndicator()
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        try await Task.sleep(for: .milliseconds(150))
        #expect(await h.peers.made.first?.closedWith == "access_lost")
    }

    @Test func inboundStreamsReachOnlyARegisteredHarness() async throws {
        let h = try await Harness.make(acceptWaitMs: 50)
        try await h.attachIndicator()
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        let refused = try await h.deliverIncomingStream(service: "device")
        #expect(refused == "service_unavailable", "no harness has called serve")
        let harness = try await h.attachServe()
        let accepted = try await h.deliverIncomingStream(service: "device", acceptWith: harness)
        #expect(accepted == "opened:lan")
        #expect(try h.activityLines().contains { $0.contains(#""kind":"connect""#) })
        #expect(try await h.deliverIncomingStream(service: "exec") == "service_unavailable", "only the device service exists")
    }

    @Test func acceptedStreamsBridgeBytesBothWaysAndCountThem() async throws {
        let h = try await Harness.make()
        try await h.attachIndicator()
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        let (client, source) = try await h.acceptedStream()
        try await source.write(Data("request".utf8))
        var p = pollfd(fd: client.fd, events: Int16(POLLIN), revents: 0)
        #expect(poll(&p, 1, 1000) == 1)
        var buffer = [UInt8](repeating: 0, count: 64)
        let n = read(client.fd, &buffer, buffer.count)
        #expect(String(decoding: buffer[0..<max(0, n)], as: UTF8.self) == "request")
        _ = "answer".withCString { write(client.fd, $0, 6) }
        shutdown(client.fd, SHUT_WR)
        var got = Data()
        for try await chunk in source.bytes { got.append(chunk) }
        #expect(got == Data("answer".utf8), "harness EOF arrives as a fin")
    }

    @Test func anUnacceptedStreamIsRefusedAfterTheWait() async throws {
        let h = try await Harness.make(acceptWaitMs: 50)
        try await h.attachIndicator()
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        _ = try await h.attachServe()
        #expect(try await h.deliverIncomingStream(service: "device") == "service_unavailable")
    }

    @Test func connectReusesTheLiveSessionAndPassesCloudRefusalsThrough() async throws {
        let h = try await Harness.make()
        await h.control.setCreate(.success(.init(sessionId: "ns_9", iceServers: [], target: h.targetPeer)))
        #expect(try await h.connect(to: "computer-b")["path"] as? String == "lan")
        #expect(try await h.connect(to: "computer-b")["sessionId"] as? String == "ns_9")
        #expect(await h.control.creates == 1)
        await h.control.setCreate(.failure(.refused(code: "access_off", retryAfterSeconds: nil)))
        #expect(try await h.connect(to: "computer-c")["error"] as? String == "access_off")
        await h.control.setCreate(.failure(.disabled))
        #expect(try await h.connect(to: "computer-c")["error"] as? String == "network_disabled")
    }

    @Test func aTargetWhoseKeyChangedIsRefusedBeforeAnySession() async throws {
        let h = try await Harness.make()
        await h.control.setCreate(.success(.init(sessionId: "ns_1", iceServers: [], target: h.targetPeer)))
        _ = try await h.connect(to: "computer-b")
        await h.core.receive(.sessionClosed(sessionId: "ns_1", reason: "idle"))
        let rotated = NetworkPeerInfo(deviceId: "computer-b", name: "Mac mini", keyId: "nk_cccccccccccccccccccccc", publicKey: h.targetPeer.publicKey, keyKind: "software")
        await h.control.setCreate(.success(.init(sessionId: "ns_2", iceServers: [], target: rotated)))
        try await h.attachIndicator()
        #expect(try await h.connect(to: "computer-b")["error"] as? String == "peer_key_changed")
        #expect(h.indicatorEvents().contains { $0["event"] as? String == "peer_key_changed" && $0["role"] as? String == "target" })
        #expect(await h.peers.made.count == 1)
    }

    @Test func localDisconnectAndCloseAllEndInboundSessionsFirst() async throws {
        let h = try await Harness.make()
        try await h.attachIndicator()
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        let other = peerInfo("computer-z", name: "iMac")
        await h.core.receive(.sessionOffered(sessionId: "ns_2", source: other, iceServers: []))
        #expect(try await h.request(["op": "disconnect", "sourceDeviceId": "computer-a"])["closed"] as? Int == 1)
        #expect(await h.peers.made[0].closedWith == "stopped_by_target")
        #expect(await h.peers.made[1].closedWith == nil)
        #expect(try await h.request(["op": "close_all", "reason": "link_disabled"])["closed"] as? Int == 1)
        #expect(await h.peers.made[1].closedWith == "link_disabled")
        #expect(await h.drainOutbound().contains(.closeSession(sessionId: "ns_2", reason: "link_disabled")))
    }

    @Test func enrollProofSignsTheContractMessageWithTheAccountKey() async throws {
        let h = try await Harness.make()
        let proof = try await h.request(["op": "enroll_proof", "accountId": "user-1", "deviceId": "computer-self"])
        let publicKey = try #require(proof["publicKey"] as? String)
        #expect(proof["keyKind"] as? String == "software")
        #expect(NetworkIdentityProof.verify(publicKey: publicKey, message: NetworkIdentityProof.enrollMessage(deviceId: "computer-self", publicKey: publicKey),
                                            signature: try #require(proof["signature"] as? String)))
        #expect(try await h.request(["op": "enroll_proof", "accountId": "user-2", "deviceId": "computer-self"])["error"] as? String == "account_mismatch")
    }

    @Test func signingOutEndsEverythingAndRefusesConnects() async throws {
        let h = try await Harness.make()
        try await h.attachIndicator()
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        await h.core.receive(.sessionOffered(sessionId: "ns_1", source: h.sourcePeer, iceServers: []))
        _ = try await h.request(["op": "account", "signedOut": true])
        #expect(await h.peers.made.first?.closedWith == "signed_out")
        #expect(try await h.connect(to: "computer-b")["error"] as? String == "signed_out")
        #expect(await h.core.status()["cloud"] as? String == "signed_out")
    }

    @Test func statusReportsWhatIsTrueNow() async throws {
        let h = try await Harness.make()
        await h.core.cloudStateChanged("connected")
        await h.core.receive(.policy(access: "full", revision: 1, leaseMs: 30000))
        let s = await h.core.status()
        #expect(s["cloud"] as? String == "connected")
        #expect((s["policy"] as? [String: Any])?["access"] as? String == "full")
        #expect(s["indicator"] as? Bool == false)
        #expect((s["key"] as? [String: Any])?["keyKind"] as? String == "software")
        #expect((s["account"] as? [String: Any])?["deviceId"] as? String == "computer-self")
    }
}
