import CryptoKit
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingNetwork
@testable import NextingRemoteWebRTC

private func fp(_ byte: String) -> String { "sha-256 " + Array(repeating: byte, count: 32).joined(separator: ":") }
private struct Signer: NetworkSigner {
    let key = P256.Signing.PrivateKey()
    var publicKey: String { key.publicKey.x963Representation.base64URL }
    var keyId: String { NetworkIdentityProof.keyId(publicKey: publicKey) }
    var keyKind: NetworkKeyKind { .software }
    func sign(_ m: Data) throws -> String { try key.signature(for: m).derRepresentation.base64URL }
}
private actor Recorder {
    var signals: [RemoteSignalMessage] = []
    var incoming: [(NetworkStream, NetworkStreamOpen)] = []
    var closed: [String] = []
    func record(_ e: NetworkPeerEvent) {
        if case .incoming(let s, let o) = e { incoming.append((s, o)) }
        if case .closed(let r) = e { closed.append(r) }
    }
    func signal(_ m: RemoteSignalMessage) { signals.append(m) }
}
private func timing() -> NetworkPeerTiming { var t = NetworkPeerTiming(); t.relayEscalation = .seconds(30); t.idle = .seconds(30); t.openTimeout = .milliseconds(300); return t }

@Suite(.serialized) struct NetworkStreamTests {
    @Test func targetHandsAnOpenToTheAgentAndAcceptAnswersOpened() async throws {
        let me = Signer(), them = Signer(), engine = FakeDataChannelEngine(fingerprint: fp("AA")), rec = Recorder()
        let p = NetworkPeer(config: .init(sessionId: "ns_1", role: .target, signer: me, peerKeyId: them.keyId, peerPublicKey: them.publicKey, iceServers: [], relayFirst: false, timing: timing()),
                            engine: engine, ports: .init(sendSignal: { await rec.signal($0) }, requestRelay: { [] }, event: { await rec.record($0) }))
        try await p.start()
        let label = NetworkStreamLabel.stream(UUID())
        await engine.emit(.channelOpened(label))
        await engine.emit(.message(label: label, data: try NetworkStreamCodec.encode(.control(.open(service: "device", initiatorKind: "cli", initiatorLabel: "命令行", via: [])))))
        let (stream, open) = try #require(await rec.incoming.first)
        #expect(open.service == "device" && open.initiatorLabel == "命令行")
        try await stream.accept(path: .lan)
        #expect(try NetworkStreamCodec.decode(await engine.sent.last!.data) == .control(.opened(path: .lan)))
        await engine.emit(.message(label: label, data: try NetworkStreamCodec.encode(.data(Data("hi".utf8)))))
        await engine.emit(.message(label: label, data: try NetworkStreamCodec.encode(.control(.fin))))
        var received = Data()
        for try await chunk in stream.bytes { received.append(chunk) }
        #expect(received == Data("hi".utf8))
        #expect(await p.streamCount == 1)
    }

    @Test func targetRefusesAStreamThatNeverAsksForAService() async throws {
        let engine = FakeDataChannelEngine(fingerprint: fp("AA")), rec = Recorder()
        let p = NetworkPeer(config: .init(sessionId: "ns_1", role: .target, signer: Signer(), peerKeyId: "nk_x", peerPublicKey: "x", iceServers: [], relayFirst: false, timing: timing()),
                            engine: engine, ports: .init(sendSignal: { await rec.signal($0) }, requestRelay: { [] }, event: { await rec.record($0) }))
        try await p.start()
        await engine.emit(.channelOpened(NetworkStreamLabel.stream(UUID())))
        try await Task.sleep(for: .milliseconds(450))
        #expect(try NetworkStreamCodec.decode(await engine.sent.last!.data) == .control(.refused(error: "service_unavailable")))
        #expect(await p.streamCount == 0)
    }

    @Test func aTargetRefusesAnAnswerBeforeTheSourceIdentity() async throws {
        let engine = FakeDataChannelEngine(fingerprint: fp("AA")), rec = Recorder()
        let p = NetworkPeer(config: .init(sessionId: "ns_1", role: .target, signer: Signer(), peerKeyId: "nk_x", peerPublicKey: "x", iceServers: [], relayFirst: false, timing: timing()),
                            engine: engine, ports: .init(sendSignal: { await rec.signal($0) }, requestRelay: { [] }, event: { await rec.record($0) }))
        try await p.start()
        await p.receive(.description(RemoteSessionDescription(type: .answer, sdp: "v=0\r\na=fingerprint:\(fp("BB"))\r\n")))
        #expect(await rec.closed == ["identity_required"])
        #expect(await rec.signals.last == .close(reason: "identity_required"), "the other side learns why")
        #expect(!(await engine.calls.contains("remote:answer")), "nothing unverified is applied")
    }

    @Test func writesWaitForTheChannelToDrain() async throws {
        let engine = FakeDataChannelEngine(fingerprint: fp("AA"))
        let stream = NetworkStream(id: UUID(), transmit: { try await engine.send($0, label: "nn1:x") }, buffered: { await engine.bufferedAmount("nn1:x") })
        await engine.setBuffered((1 << 20) + 1)
        let writer = Task { try await stream.write(Data(count: 100 * 1024)) }
        try await Task.sleep(for: .milliseconds(120))
        #expect(await engine.sent.isEmpty, "paused above 1 MiB")
        await engine.setBuffered(512 << 10)
        try await Task.sleep(for: .milliseconds(120))
        #expect(await engine.sent.isEmpty, "still paused above the low-water mark")
        await engine.setBuffered(0)
        await stream.drained()
        try await writer.value
        #expect(await engine.sent.count == 2)
    }

    @Test func memoryPairCarriesBytesFinAndOpenAnswers() async throws {
        let (a, b) = NetworkStream.memoryPair()
        try await b.accept(path: .tailnet)
        #expect(try await a.waitOpened(timeout: .seconds(1)) == .tailnet)
        try await a.write(Data("ping".utf8))
        await a.finish()
        var got = Data()
        for try await chunk in b.bytes { got.append(chunk) }
        #expect(got == Data("ping".utf8))
        await b.fail("stopped_by_target")
        await #expect(throws: NetworkPeerError.closed("stopped_by_target")) { for try await _ in a.bytes {} }
    }
}
