#if os(macOS)
import Darwin
import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

private actor RevocationMemoryKeychain: HostKeychain {
    private var values: [String: Data] = [:]
    func data(account: String) -> Data? { values[account] }
    func setData(_ data: Data, account: String, accessibility: HostKeychainAccessibility) { values[account] = data }
    func delete(account: String) { values.removeValue(forKey: account) }
}
private struct RevocationSigningKey: HostSigningKey {
    let keyReference = Data("synthetic-reference".utf8), publicKey = Data(repeating: 1, count: 32)
    func signature(for challenge: Data) -> Data { Data(repeating: 2, count: 64) }
}
private struct RevocationKeyFactory: HostSigningKeyFactory {
    func create() -> any HostSigningKey { RevocationSigningKey() }
    func restore(reference: Data) -> any HostSigningKey { RevocationSigningKey() }
}
private final class RevocationFixture: @unchecked Sendable {
    let lock = NSLock()
    var rejectedRoute = "", policyOffline = false, stopCount = 0, states: [String] = []
    let confirmed: Bool
    let hostID = "00000000-0000-4000-8000-000000000001"
    init(confirmed: Bool) { self.confirmed = confirmed }
    func response(path: String) throws -> (Int, [String: Any]) {
        try lock.withLock {
            if path.hasSuffix("/auth/start") { return (200, ["id": "synthetic-challenge-1", "challenge": "synthetic", "expiresAt": floor(Date().timeIntervalSince1970 * 1000) + 10000]) }
            if path.hasSuffix("/state") && stopCount > 0 { return (403, ["error": "remote_host_revoked"]) }
            if !rejectedRoute.isEmpty && path.hasSuffix("/" + rejectedRoute) { return (rejectedRoute == "heartbeat" ? 403 : 401, ["error": "invalid_host_credential"]) }
            if rejectedRoute == "invalidTicket" && path.hasSuffix("/consume") { return (401, ["error": "invalid_session_ticket"]) }
            if rejectedRoute == "expiredProof" && path.hasSuffix("/consume") { return (401, ["error": "invalid_host_proof"]) }
            if path.hasSuffix("/policy") {
                if policyOffline { throw URLError(.notConnectedToInternet) }
                return (200, ["policy": ["purpose": "terminal", "enabled": true, "newSessionsAllowed": true, "accessAllowed": true, "policyVersion": "1", "stopGeneration": "0", "managerEpoch": "epoch", "pendingStops": [], "policyValidUntil": floor(Date().timeIntervalSince1970 * 1000) + 15000]])
            }
            if path.hasSuffix("/claim") { return (200, ["session": NSNull()]) }
            throw URLError(.notConnectedToInternet)
        }
    }
}
private final class RevocationURLProtocol: URLProtocol, @unchecked Sendable {
    static let lock = NSLock()
    nonisolated(unsafe) static var fixtures: [String: RevocationFixture] = [:]
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            guard let url = request.url, let fixture = Self.lock.withLock({ Self.fixtures[url.host!] }) else { throw URLError(.badURL) }
            let (status, body) = try fixture.response(path: url.path)
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: try JSONSerialization.data(withJSONObject: body))
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}

@Suite(.serialized)
struct TerminalCredentialRevocationTests {
    @Test(arguments: ["claim", "heartbeat", "consume", "network", "invalidTicket", "expiredProof"], [true, false])
    func maintenanceRejectionStopsHostWithoutLaterPolicy(route: String, confirmed: Bool) async throws {
        let fixture = RevocationFixture(confirmed: confirmed)
        let revoked = ["claim", "heartbeat", "consume"].contains(route)
        let domain = UUID().uuidString.lowercased() + ".test"
        RevocationURLProtocol.lock.withLock { RevocationURLProtocol.fixtures[domain] = fixture }
        defer { _ = RevocationURLProtocol.lock.withLock { RevocationURLProtocol.fixtures.removeValue(forKey: domain) } }
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [RevocationURLProtocol.self]
        let session = URLSession(configuration: config); defer { session.invalidateAndCancel() }
        let identity = HostIdentityStore(keychain: RevocationMemoryKeychain(), keyFactory: RevocationKeyFactory(), machineIdProvider: { String(repeating: "a", count: 64) })
        let account = try await identity.activateAccount(ownerAccountHash: String(repeating: "b", count: 64))
        try await identity.bindCredential(.init(hostId: fixture.hostID, credentialVersion: 1, displayName: "Synthetic"), context: account)
        let endpoints = RemoteControlPlaneEndpoints(endpoints: [URL(string: "https://\(domain)")!])
        let cloud = TerminalHostControlPlane(identity: identity, account: account, hostID: fixture.hostID, session: session, endpoints: endpoints)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("tr-" + UUID().uuidString.prefix(8))
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("s").path
        let listener = socket(AF_UNIX, SOCK_STREAM, 0); #expect(listener >= 0); defer { Darwin.close(listener) }
        var address = sockaddr_un(); address.sun_family = sa_family_t(AF_UNIX); address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else { throw TerminalManagerIPCError.unsafeEndpoint }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8) + [0]) }
        let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        #expect(bound == 0); #expect(chmod(path, 0o600) == 0); #expect(listen(listener, 1) == 0)
        let server = Task.detached {
            let peer = accept(listener, nil, nil); guard peer >= 0 else { throw TerminalManagerIPCError.unavailable }; defer { Darwin.close(peer) }
            var timeout = timeval(tv_sec: 4, tv_usec: 0), one: Int32 = 1
            setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
            setsockopt(peer, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout.size(ofValue: one)))
            _ = try Self.read(peer); try Self.write(peer, .object(["type": .string("ready")]))
            while let request = try? Self.read(peer), let object = request.object, let id = object["requestId"] {
                var response: [String: TerminalJSON] = ["requestId": id, "ok": .bool(true)]
                switch object["kind"]?.string {
                case "identity": response["identity"] = .object(["accountId": .string("account"), "hostId": .string(fixture.hostID), "managerEpoch": .string("epoch")])
                case "policy": response["stopReceipts"] = .array([])
                case "stopAll":
                    fixture.lock.withLock { fixture.stopCount += 1 }
                    // Re-enter the same Cloud client while its first rejected
                    // operation awaits host cleanup. This must not await itself.
                    try? await cloud.setState(transportID: "00000000-0000-4000-8000-000000000002", state: "closed")
                    response["receipts"] = .array([.object(["confirmed": .bool(confirmed)])])
                default: break
                }
                do { try Self.write(peer, .object(response)) } catch { break } // runtime may close after confirmed STOP
            }
        }
        let runtime = TerminalHostRuntime(accountID: "account", hostID: fixture.hostID, cloud: cloud, session: session, endpoints: endpoints)
        try await runtime.start(socketPath: path, nonce: String(repeating: "a", count: 64)) { state in fixture.lock.withLock { fixture.states.append(state) } }
        fixture.lock.withLock { fixture.rejectedRoute = route; fixture.policyOffline = true }
        // Concurrent denied requests must share one stop decision, including
        // when the first callback is suspended on manager cleanup.
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<2 { group.addTask {
                do {
                    switch route {
                    case "claim": _ = try await cloud.claim()
                    case "heartbeat": try await cloud.heartbeat(transportID: "00000000-0000-4000-8000-000000000002")
                    default: _ = try await cloud.consume(ticket: "synthetic-ticket")
                    }
                    Issue.record("denial unexpectedly succeeded")
                } catch { if revoked { #expect(error is TerminalHostCloudError) } }
            } }
        }
        if revoked {
            // The background claim can start cleanup before the two test requests return.
            // Observe that cleanup before asserting the count or sending another policy request.
            let deadline = ContinuousClock.now + .seconds(1)
            while !fixture.lock.withLock({ fixture.states.contains(where: { $0.hasPrefix("credentials_revoked_") }) }) && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(2)) }
            #expect(fixture.lock.withLock { fixture.states.contains(confirmed ? "credentials_revoked_stopped" : "credentials_revoked_stop_unconfirmed") })
        }
        else { #expect(fixture.lock.withLock { !fixture.states.contains(where: { $0.hasPrefix("credentials_revoked") }) }) }
        #expect(fixture.lock.withLock { fixture.stopCount } == (revoked ? 1 : 0))
        await #expect(throws: (any Error).self) { _ = try await cloud.policy(managerEpoch: "epoch") }
        await #expect(throws: (any Error).self) { try await runtime.enable() }
        #expect(fixture.lock.withLock { fixture.stopCount } == (revoked ? 1 : 0))
        await runtime.close(); try await server.value
    }
    private static func read(_ fd: Int32) throws -> TerminalJSON {
        func exact(_ count: Int) throws -> Data {
            var data = Data(count: count)
            try data.withUnsafeMutableBytes { bytes in
                var n = 0
                while n < count { let read = Darwin.read(fd, bytes.baseAddress!.advanced(by: n), count-n); guard read > 0 else { throw TerminalManagerIPCError.unavailable }; n += read }
            }; return data
        }
        let count = try exact(4).reduce(0) { ($0 << 8) | Int($1) }
        guard count <= 1048576 else { throw TerminalManagerIPCError.malformed }
        return try TerminalWireCodec.strictJSON(exact(count))
    }
    private static func write(_ fd: Int32, _ value: TerminalJSON) throws {
        let body = try JSONEncoder().encode(value); var count = UInt32(body.count).bigEndian
        var bytes = withUnsafeBytes(of: &count) { Data($0) }; bytes.append(body)
        try bytes.withUnsafeBytes { b in
            var offset = 0
            while offset < b.count { let n = Darwin.write(fd, b.baseAddress!.advanced(by: offset), b.count-offset); guard n > 0 else { throw TerminalManagerIPCError.unavailable }; offset += n }
        }
    }
}
#endif
