import CryptoKit
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingNetwork

private actor StubHTTP: NetworkHTTP {
    var log: [String] = []
    var bodies: [Data] = []
    var failing = false
    func fail() { failing = true }
    var answers: [String: [(Int, String)]] = [:]
    func on(_ path: String, _ status: Int, _ body: String) { answers[path, default: []].append((status, body)) }
    func send(method: String, url: URL, bearer: String?, json: Data?) async throws -> NetworkHTTPResponse {
        log.append("\(method) \(url.path) \(bearer ?? "-")")
        if let json { bodies.append(json) }
        if failing { throw URLError(.notConnectedToInternet) }
        guard var queue = answers[url.path], !queue.isEmpty else { return NetworkHTTPResponse(status: 404, body: Data(#"{"error":"not_found"}"#.utf8)) }
        let (status, body) = queue.removeFirst(); answers[url.path] = queue
        return NetworkHTTPResponse(status: status, body: Data(body.utf8))
    }
}
private struct Signer: NetworkSigner {
    let key = P256.Signing.PrivateKey()
    var publicKey: String { key.publicKey.x963Representation.base64URL }
    var keyId: String { NetworkIdentityProof.keyId(publicKey: publicKey) }
    var keyKind: NetworkKeyKind { .software }
    func sign(_ m: Data) throws -> String { try key.signature(for: m).derRepresentation.base64URL }
}

@Suite struct NetworkControlClientTests {
    @Test func challengeTokenIsCachedUntilTwoMinutesBeforeExpiry() async throws {
        let http = StubHTTP(), clock = Box(Date(timeIntervalSince1970: 1_760_900_000))
        let exp = Int64(1_760_900_000_000 + 600_000)
        for _ in 0..<2 {
            await http.on("/api/v1/network/agent/challenge", 200, #"{"challengeId":"nc_aaaaaaaaaaaaaaaaaaaaaa","challenge":"Y2g","expiresAt":1760900030000}"#)
            await http.on("/api/v1/network/agent/token", 200, "{\"token\":\"nt_\(String(repeating: "a", count: 43))\",\"expiresAt\":\(exp)}")
        }
        let client = NetworkControlClient(base: URL(string: "https://api.example")!, deviceId: "computer-a", signer: Signer(), http: http, now: { clock.value })
        _ = try await client.token(); _ = try await client.token()
        #expect(await http.log.filter { $0.contains("challenge") }.count == 1)
        clock.value = clock.value.addingTimeInterval(500)
        _ = try await client.token()
        #expect(await http.log.filter { $0.contains("challenge") }.count == 2)
    }

    @Test func refusalsKeepTheirCode() async throws {
        let http = StubHTTP()
        await http.on("/api/v1/network/agent/challenge", 200, #"{"challengeId":"nc_aaaaaaaaaaaaaaaaaaaaaa","challenge":"Y2g","expiresAt":1760900030000}"#)
        await http.on("/api/v1/network/agent/token", 200, "{\"token\":\"nt_\(String(repeating: "a", count: 43))\",\"expiresAt\":9999999999999}")
        await http.on("/api/v1/network/sessions", 409, #"{"error":"access_off"}"#)
        await http.on("/api/v1/network/sessions", 503, #"{"error":"network_disabled"}"#)
        let client = NetworkControlClient(base: URL(string: "https://api.example")!, deviceId: "computer-a", signer: Signer(), http: http)
        await #expect(throws: NetworkCloudError.refused(code: "access_off", retryAfterSeconds: nil)) { _ = try await client.createSession(target: "computer-b") }
        await #expect(throws: NetworkCloudError.disabled) { _ = try await client.createSession(target: "computer-b") }
        await #expect(throws: NetworkCloudError.unsupported) { _ = try await client.relay(sessionId: "ns_x") }
    }

    @Test func agentFramesDecodeAndUnknownFramesAreIgnored() throws {
        #expect(NetworkAgentFrameCodec.decode(#"{"v":1,"type":"policy","access":"full","revision":3,"leaseMs":30000}"#) == .policy(access: "full", revision: 3, leaseMs: 30000))
        #expect(NetworkAgentFrameCodec.decode(#"{"v":1,"type":"revoke","sessionIds":"all","reason":"stop_all","revision":4}"#) == .revoke(sessionIds: nil, reason: "stop_all", revision: 4))
        #expect(NetworkAgentFrameCodec.decode(#"{"v":1,"type":"signal","sessionId":"ns_1","frame":{"type":"restartRequest"}}"#) == .signal(sessionId: "ns_1", frame: .restartRequest(reason: nil)))
        #expect(NetworkAgentFrameCodec.decode(#"{"v":1,"type":"teleport"}"#) == nil)
        let out = try NetworkAgentFrameCodec.encode(.sessionReport(sessionId: "ns_1", state: "connected", path: .lan, relay: false, bytesSent: nil, bytesReceived: nil, streams: 1, endReason: nil))
        let object = try #require(JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any])
        #expect(object["type"] as? String == "session_report" && object["path"] as? String == "lan" && object["bytesSent"] == nil)
    }
}

final class Box<T>: @unchecked Sendable { var value: T; init(_ v: T) { value = v } }

@Suite struct NetworkControlClientWireTests {
    @Test func theChallengeIsSignedWithTheDeviceKeyAndTheSocketIsWss() async throws {
        let http = StubHTTP(), signer = Signer()
        await http.on("/api/v1/network/agent/challenge", 200, #"{"challengeId":"nc_aaaaaaaaaaaaaaaaaaaaaa","challenge":"Y2g","expiresAt":1760900030000}"#)
        await http.on("/api/v1/network/agent/token", 200, "{\"token\":\"nt_\(String(repeating: "b", count: 43))\",\"expiresAt\":9999999999999}")
        let client = NetworkControlClient(base: URL(string: "https://api.example")!, deviceId: "computer-a", signer: signer, http: http)
        let request = try await client.agentSocketRequest()
        #expect(request.url?.absoluteString == "wss://api.example/api/v1/network/agent")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer nt_" + String(repeating: "b", count: 43))
        let bodies = await http.bodies
        let challenge = try #require(bodies.first.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        #expect(challenge["keyId"] as? String == signer.keyId && challenge["deviceId"] as? String == "computer-a")
        let token = try #require(bodies.last.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        let message = NetworkIdentityProof.agentAuthMessage(challengeId: "nc_aaaaaaaaaaaaaaaaaaaaaa", challenge: "Y2g", expiresAt: 1_760_900_030_000)
        #expect(NetworkIdentityProof.verify(publicKey: signer.publicKey, message: message, signature: try #require(token["signature"] as? String)))
        #expect(!(await http.log.contains { $0.contains("nt_") && $0.contains("challenge") }), "no bearer on the challenge")
    }

    @Test func anUnknownKeyIsABusinessRefusalAndTransportErrorsAreTransport() async throws {
        let http = StubHTTP()
        await http.on("/api/v1/network/agent/challenge", 404, #"{"error":"network_key_not_found"}"#)
        let client = NetworkControlClient(base: URL(string: "https://api.example")!, deviceId: "computer-a", signer: Signer(), http: http)
        await #expect(throws: NetworkCloudError.refused(code: "network_key_not_found", retryAfterSeconds: nil)) { _ = try await client.token() }
        await http.on("/api/v1/network/agent/challenge", 429, #"{"error":"rate_limited","retryAfterSeconds":12}"#)
        await #expect(throws: NetworkCloudError.refused(code: "rate_limited", retryAfterSeconds: 12)) { _ = try await client.token() }
        await http.fail()
        await #expect(throws: NetworkCloudError.transport) { _ = try await client.token() }
    }

    @Test func sessionGrantsAndOffersCarryTheTargetKey() throws {
        let frame = #"{"v":1,"type":"session_offered","sessionId":"ns_1","source":{"deviceId":"computer-a","name":"MacBook Pro","keyId":"nk_a","publicKey":"PK","keyKind":"secure_enclave"},"services":["device"],"iceServers":[{"urls":["stun:s.example:3478"]},{"urls":"turn:t.example:3478","username":"u","credential":"c"}]}"#
        guard case .sessionOffered(let id, let source, let servers) = try #require(NetworkAgentFrameCodec.decode(frame)) else { Issue.record("shape"); return }
        #expect(id == "ns_1" && source.name == "MacBook Pro" && source.keyId == "nk_a")
        #expect(servers.count == 2 && servers[1].urls == ["turn:t.example:3478"])
        let identity = try NetworkAgentFrameCodec.encode(.signal(sessionId: "ns_1", frame: .identity(.init(keyId: "nk_a", fingerprint: "sha-256 AA", signature: "S"))))
        let object = try #require(JSONSerialization.jsonObject(with: Data(identity.utf8)) as? [String: Any])
        #expect((object["frame"] as? [String: Any])?["type"] as? String == "identity")
        #expect(NetworkAgentFrameCodec.decode(#"{"v":1,"type":"revoke","sessionIds":["ns_1"],"reason":"link_disabled","revision":5}"#) == .revoke(sessionIds: ["ns_1"], reason: "link_disabled", revision: 5))
        #expect(NetworkAgentFrameCodec.decode(#"{"v":2,"type":"directory_changed"}"#) == nil, "unknown protocol versions are ignored")
    }
}
