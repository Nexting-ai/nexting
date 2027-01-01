import CryptoKit
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingNetwork
@testable import NextingRemoteWebRTC

private struct Signer: NetworkSigner {
    let key = P256.Signing.PrivateKey()
    var publicKey: String { key.publicKey.x963Representation.base64URL }
    var keyId: String { NetworkIdentityProof.keyId(publicKey: publicKey) }
    var keyKind: NetworkKeyKind { .software }
    func sign(_ m: Data) throws -> String { try key.signature(for: m).derRepresentation.base64URL }
}
private final class PeerSlot: @unchecked Sendable { var peer: NetworkPeer? }
private actor Events {
    var all: [String] = []
    var incoming: [NetworkStream] = []
    func add(_ e: NetworkPeerEvent) {
        switch e {
        case .ready(let p): all.append("ready:\(p.rawValue)")
        case .pathChanged(let p): all.append("path:\(p.rawValue)")
        case .relayGranted: all.append("relay")
        case .incoming(let s, _): incoming.append(s)
        case .closed(let r): all.append("closed:\(r)")
        }
    }
    func has(_ prefix: String) -> Bool { all.contains { $0.hasPrefix(prefix) } }
}

/// Two `NetworkPeer`s over two real LiveKitWebRTC engines, with signaling
/// passed in memory the way Cloud forwards it.
@Suite(.serialized) struct NetworkPeerLoopbackTests {
    private func until(_ seconds: Double = 15, _ check: () async -> Bool) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end { if await check() { return true }; try? await Task.sleep(for: .milliseconds(20)) }
        return false
    }
    private func engine() -> NativeDataChannelEngine {
        NativeDataChannelEngine(options: .init(diagnosticsDirectory: FileManager.default.temporaryDirectory.appendingPathComponent("nn-ice-\(UUID().uuidString)").path))
    }
    private func pair(targetKey: Signer, sourceKey: Signer, sourceBelievesTarget: Signer) -> (NetworkPeer, NetworkPeer, Events, Events) {
        let toTarget = PeerSlot(), toSource = PeerSlot(), et = Events(), es = Events()
        var t = NetworkPeerTiming(); t.relayEscalation = .seconds(60)
        let target = NetworkPeer(config: .init(sessionId: "ns_loop", role: .target, signer: targetKey, peerKeyId: sourceKey.keyId, peerPublicKey: sourceKey.publicKey, iceServers: [], relayFirst: false, timing: t),
                                 engine: engine(), ports: .init(sendSignal: { m in await toSource.peer?.receive(m) }, requestRelay: { [] }, event: { await et.add($0) }))
        let source = NetworkPeer(config: .init(sessionId: "ns_loop", role: .source, signer: sourceKey, peerKeyId: sourceBelievesTarget.keyId, peerPublicKey: sourceBelievesTarget.publicKey, iceServers: [], relayFirst: false, timing: t),
                                 engine: engine(), ports: .init(sendSignal: { m in await toTarget.peer?.receive(m) }, requestRelay: { [] }, event: { await es.add($0) }))
        toTarget.peer = target
        toSource.peer = source
        return (target, source, et, es)
    }

    @Test func signedSessionCarriesAStreamEndToEnd() async throws {
        let tk = Signer(), sk = Signer()
        let (target, source, et, es) = pair(targetKey: tk, sourceKey: sk, sourceBelievesTarget: tk)
        try await source.start()
        try await target.start()
        #expect(await until { await es.has("ready:") })
        #expect(await until { await et.has("ready:") })
        let open = NetworkStreamOpen(service: "device", initiatorKind: "cli", initiatorLabel: "命令行", via: [])
        async let opened = source.openStream(open)
        #expect(await until { await !et.incoming.isEmpty })
        let inbound = try #require(await et.incoming.first)
        try await inbound.accept(path: .lan)
        let (outbound, path) = try await opened
        #expect([.lan, .direct, .tailnet].contains(path))
        let payload = Data((0..<(1 << 20)).map { UInt8(truncatingIfNeeded: $0 &* 7) })
        try await outbound.write(payload)
        await outbound.finish()
        var got = Data()
        for try await chunk in inbound.bytes { got.append(chunk) }
        #expect(SHA256.hash(data: got) == SHA256.hash(data: payload))
        await source.close("source_closed")
        #expect(await until { await et.has("closed:source_closed") })
    }

    @Test func aSourceThatWasGivenAnotherTargetKeyRefusesTheSession() async throws {
        let tk = Signer(), sk = Signer(), impostor = Signer()
        let (target, source, et, es) = pair(targetKey: tk, sourceKey: sk, sourceBelievesTarget: impostor)
        try await source.start()
        try await target.start()
        #expect(await until { await es.has("closed:identity_invalid") })
        #expect(await until { await et.has("closed:identity_invalid") }, "the target is told and ends too")
        #expect(!(await es.has("ready:")))
    }
}
