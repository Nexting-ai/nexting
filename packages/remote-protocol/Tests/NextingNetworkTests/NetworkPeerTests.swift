import CryptoKit
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingNetwork
@testable import NextingRemoteWebRTC

private func fp(_ byte: String) -> String { "sha-256 " + Array(repeating: byte, count: 32).joined(separator: ":") }
private struct TestSigner: NetworkSigner {
    let key = P256.Signing.PrivateKey()
    var publicKey: String { key.publicKey.x963Representation.base64URL }
    var keyId: String { NetworkIdentityProof.keyId(publicKey: publicKey) }
    var keyKind: NetworkKeyKind { .software }
    func sign(_ m: Data) throws -> String { try key.signature(for: m).derRepresentation.base64URL }
}
private actor Log {
    var signals: [RemoteSignalMessage] = []; var events: [String] = []; var relayRequests = 0
    func signal(_ m: RemoteSignalMessage) { signals.append(m) }
    func event(_ e: NetworkPeerEvent) {
        switch e {
        case .ready(let p): events.append("ready:\(p.rawValue)")
        case .pathChanged(let p): events.append("path:\(p.rawValue)")
        case .relayGranted: events.append("relay")
        case .incoming(_, let o): events.append("incoming:\(o.service)")
        case .closed(let r): events.append("closed:\(r)")
        }
    }
    func relay() -> [RemoteICEServer] { relayRequests += 1; return [RemoteICEServer(urls: ["turn:t.example:3478"], username: "u", credential: "c")] }
}
private func fast() -> NetworkPeerTiming { var t = NetworkPeerTiming(); t.relayEscalation = .milliseconds(60); t.disconnectedGrace = .milliseconds(20); t.idle = .milliseconds(120); t.openTimeout = .milliseconds(200); return t }
private func peer(_ role: NetworkRole, me: TestSigner, them: TestSigner, engine: FakeDataChannelEngine, log: Log, relayFirst: Bool = false) -> NetworkPeer {
    NetworkPeer(config: .init(sessionId: "ns_1", role: role, signer: me, peerKeyId: them.keyId, peerPublicKey: them.publicKey, iceServers: [], relayFirst: relayFirst, timing: fast()),
                engine: engine, ports: .init(sendSignal: { await log.signal($0) }, requestRelay: { await log.relay() }, event: { await log.event($0) }))
}
private func identity(_ s: TestSigner, role: NetworkRole, fingerprint: String) throws -> RemoteSignalMessage {
    .identity(RemoteNetworkIdentity(keyId: s.keyId, fingerprint: fingerprint, signature: try s.sign(NetworkIdentityProof.dtlsMessage(sessionId: "ns_1", role: role, fingerprint: fingerprint))))
}
private func settle() async { try? await Task.sleep(for: .milliseconds(10)) }

@Suite(.serialized) struct NetworkPeerTests {
    @Test func targetSendsSignedIdentityBeforeItsOffer() async throws {
        let me = TestSigner(), them = TestSigner(), engine = FakeDataChannelEngine(fingerprint: fp("AA")), log = Log()
        try await peer(.target, me: me, them: them, engine: engine, log: log).start()
        let signals = await log.signals
        guard case .identity(let id) = signals.first, case .description(let offer) = signals.last else { Issue.record("order"); return }
        #expect(offer.type == .offer)
        #expect(id.fingerprint == fp("AA"))
        #expect(NetworkIdentityProof.verify(publicKey: me.publicKey, message: NetworkIdentityProof.dtlsMessage(sessionId: "ns_1", role: .target, fingerprint: id.fingerprint), signature: id.signature))
        let calls = await engine.calls
        #expect(calls.firstIndex(of: "create:nn-ctl")! < calls.firstIndex(of: "make:offer")!)
    }

    @Test func sourceRefusesAnOfferBeforeIdentity() async throws {
        let engine = FakeDataChannelEngine(fingerprint: fp("BB")), log = Log()
        let p = peer(.source, me: TestSigner(), them: TestSigner(), engine: engine, log: log)
        try await p.start()
        await p.receive(.description(RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=fingerprint:\(fp("AA"))\r\n")))
        #expect(await log.events == ["closed:identity_required"])
        #expect(await engine.calls.contains("close"))
    }

    @Test func sourceRefusesForgedOrForeignIdentity() async throws {
        let them = TestSigner(), stranger = TestSigner()
        for bad in [try identity(stranger, role: .target, fingerprint: fp("AA")),                                                        // other key
                    .identity(RemoteNetworkIdentity(keyId: them.keyId, fingerprint: fp("AA"), signature: try them.sign(Data("x".utf8)))),  // wrong message
                    try identity(them, role: .source, fingerprint: fp("AA"))] {                                                          // wrong role
            let log = Log(), p = peer(.source, me: TestSigner(), them: them, engine: FakeDataChannelEngine(fingerprint: fp("BB")), log: log)
            try await p.start(); await p.receive(bad)
            #expect(await log.events == ["closed:identity_invalid"])
        }
    }

    @Test func fingerprintMustMatchTheSignedOneOnEveryDescription() async throws {
        let them = TestSigner(), log = Log(), engine = FakeDataChannelEngine(fingerprint: fp("BB"))
        let p = peer(.source, me: TestSigner(), them: them, engine: engine, log: log)
        try await p.start()
        await p.receive(try identity(them, role: .target, fingerprint: fp("AA")))
        await p.receive(.description(RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=fingerprint:\(fp("AA"))\r\n")))
        #expect(await log.events.isEmpty)
        await p.receive(.description(RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=fingerprint:\(fp("CC"))\r\n")))   // ICE restart with a new certificate
        #expect(await log.events == ["closed:fingerprint_mismatch"])
    }

    @Test func sourceAnswersWithItsOwnIdentityAndBecomesReadyOnRealEvidence() async throws {
        let me = TestSigner(), them = TestSigner(), log = Log(), engine = FakeDataChannelEngine(fingerprint: fp("BB"))
        let p = peer(.source, me: me, them: them, engine: engine, log: log)
        try await p.start()
        await p.receive(try identity(them, role: .target, fingerprint: fp("AA")))
        await p.receive(.description(RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=fingerprint:\(fp("AA"))\r\n")))
        let out = await log.signals
        guard case .identity(let mine) = out.first, case .description(let answer) = out.last else { Issue.record("order"); return }
        #expect(answer.type == .answer && mine.fingerprint == fp("BB"))
        await engine.emit(.state(.connected)); await settle()
        #expect(await log.events.isEmpty, "connected alone is not ready")
        await engine.emit(.selectedPair(.init(localType: "host", remoteType: "host", localAddress: "192.168.1.5", remoteAddress: "192.168.1.9")))
        await engine.emit(.channelOpened("nn-ctl")); await settle()
        #expect(await log.events == ["ready:lan"])
        await engine.emit(.selectedPair(.init(localType: "relay", remoteType: "host", localAddress: "203.0.113.1", remoteAddress: "192.168.1.9"))); await settle()
        #expect(await log.events == ["ready:lan", "path:turn"])
        #expect(await p.path == .turn)
    }

    @Test func noSelectedPairInTimeAsksForTurnOnceAndTheTargetRestartsIce() async throws {
        let log = Log(), engine = FakeDataChannelEngine(fingerprint: fp("AA"))
        let p = peer(.target, me: TestSigner(), them: TestSigner(), engine: engine, log: log)
        try await p.start()
        try await Task.sleep(for: .milliseconds(150))
        #expect(await log.relayRequests == 1)
        let calls = await engine.calls
        #expect(calls.contains("update:1") && calls.contains("restart"))
        #expect(await log.events.contains("relay"))
    }

    @Test func relayFirstAsksBeforeTheFirstOffer() async throws {
        let log = Log(), engine = FakeDataChannelEngine(fingerprint: fp("AA"))
        try await peer(.target, me: TestSigner(), them: TestSigner(), engine: engine, log: log, relayFirst: true).start()
        #expect(await log.relayRequests == 1)
        #expect(await engine.calls.firstIndex(of: "update:1")! < engine.calls.firstIndex(of: "make:offer")!)
    }

    @Test func sourceAsksTheTargetToRestartAfterAChangedNetwork() async throws {
        let them = TestSigner(), log = Log(), engine = FakeDataChannelEngine(fingerprint: fp("BB"))
        let p = peer(.source, me: TestSigner(), them: them, engine: engine, log: log)
        try await p.start()
        await p.receive(try identity(them, role: .target, fingerprint: fp("AA")))
        await p.receive(.description(RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=fingerprint:\(fp("AA"))\r\n")))
        await engine.emit(.state(.disconnected)); try await Task.sleep(for: .milliseconds(60))
        #expect(await log.signals.contains { if case .restartRequest = $0 { return true }; return false })
    }

    @Test func repeatedFailureEndsTheSessionAsNetworkLost() async throws {
        let log = Log(), engine = FakeDataChannelEngine(fingerprint: fp("AA"))
        let p = peer(.target, me: TestSigner(), them: TestSigner(), engine: engine, log: log)
        try await p.start()
        for _ in 0..<4 { await engine.emit(.state(.failed)); try await Task.sleep(for: .milliseconds(30)) }
        #expect(await log.events.last == "closed:network_lost")
        #expect(await engine.calls.filter { $0 == "restart" }.count <= 3 + 1, "at most maxRestarts restarts, plus at most one relay escalation")
    }

    @Test func idleSessionsCloseOnlyWithoutStreams() async throws {
        let log = Log(), engine = FakeDataChannelEngine(fingerprint: fp("AA"))
        let p = peer(.target, me: TestSigner(), them: TestSigner(), engine: engine, log: log)
        try await p.start()
        await engine.emit(.channelOpened("nn1:00000000-0000-0000-0000-000000000009")); await settle()
        try await Task.sleep(for: .milliseconds(200))
        #expect(!(await log.events.contains("closed:idle")), "an open stream keeps the session")
        await engine.emit(.channelClosed("nn1:00000000-0000-0000-0000-000000000009"))
        try await Task.sleep(for: .milliseconds(200))
        #expect(await log.events.contains("closed:idle"))
    }

    @Test func openStreamReturnsThePathOrTheRefusal() async throws {
        let them = TestSigner(), log = Log(), engine = FakeDataChannelEngine(fingerprint: fp("BB"))
        let p = peer(.source, me: TestSigner(), them: them, engine: engine, log: log)
        try await p.start()
        await p.receive(try identity(them, role: .target, fingerprint: fp("AA")))
        await p.receive(.description(RemoteSessionDescription(type: .offer, sdp: "v=0\r\na=fingerprint:\(fp("AA"))\r\n")))
        await engine.emit(.state(.connected))
        await engine.emit(.selectedPair(.init(localType: "host", remoteType: "host", localAddress: "100.100.1.1", remoteAddress: "100.100.1.2")))
        await engine.emit(.channelOpened("nn-ctl")); await settle()
        let open = NetworkStreamOpen(service: "device", initiatorKind: "cli", initiatorLabel: "命令行", via: [])
        async let opened = p.openStream(open)
        try await Task.sleep(for: .milliseconds(20))
        let label = try #require(await engine.calls.compactMap { $0.hasPrefix("create:nn1:") ? String($0.dropFirst("create:".count)) : nil }.first)
        await engine.emit(.channelOpened(label)); try await Task.sleep(for: .milliseconds(20))
        #expect(try NetworkStreamCodec.decode(await engine.sent.last!.data) == .control(.open(service: "device", initiatorKind: "cli", initiatorLabel: "命令行", via: [])))
        await engine.emit(.message(label: label, data: try NetworkStreamCodec.encode(.control(.opened(path: .tailnet)))))
        let (_, path) = try await opened
        #expect(path == .tailnet)

        let refused = Task { try await p.openStream(open) }
        try await Task.sleep(for: .milliseconds(20))
        let second = try #require(await engine.calls.compactMap { $0.hasPrefix("create:nn1:") ? String($0.dropFirst("create:".count)) : nil }.last)
        await engine.emit(.channelOpened(second)); try await Task.sleep(for: .milliseconds(20))
        await engine.emit(.message(label: second, data: try NetworkStreamCodec.encode(.control(.refused(error: "access_off")))))
        await #expect(throws: NetworkPeerError.refused("access_off")) { _ = try await refused.value }
    }
}
