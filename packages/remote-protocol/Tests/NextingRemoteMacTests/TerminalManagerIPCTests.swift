#if os(macOS)
import Darwin
import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

private actor TerminalIPCEventGate {
    var count = 0
    var acknowledged = false
    private var released = false
    private var waiting: CheckedContinuation<Void, Never>?
    func receive(_ event: TerminalJSON) async {
        if !released { await withCheckedContinuation { waiting = $0 } }
        count += 1
    }
    func acknowledge(_ result: Result<TerminalJSON, Error>) { if case .success = result { acknowledged = true } }
    func resume() { released = true; waiting?.resume(); waiting = nil }
}
struct TerminalManagerIPCTests {
    @Test func rejectsNonPrivateDirectoryBeforeConnecting() async throws {
        let client = TerminalManagerIPC()
        await #expect(throws: TerminalManagerIPCError.self) {
            try await client.connect(path: "/tmp/nonexistent-terminal-fixture.sock", nonce: String(repeating: "a", count: 64)) { _ in }
        }
    }
    @Test func authenticatesPrivateSameUIDSocketAndCorrelatesIdentity() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("terminal-ipc-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("s").path
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        #expect(listener >= 0)
        defer { Darwin.close(listener) }
        var address = sockaddr_un(); address.sun_family = sa_family_t(AF_UNIX); address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else { throw TerminalManagerIPCError.unsafeEndpoint }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8)+[0]) }
        let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        #expect(bound == 0); #expect(chmod(path, 0o600) == 0); #expect(listen(listener, 1) == 0)
        let task = Task.detached {
            let peer = accept(listener, nil, nil)
            guard peer >= 0 else { throw TerminalManagerIPCError.unavailable }
            defer { Darwin.close(peer) }
            var timeout = timeval(tv_sec: 3, tv_usec: 0)
            setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
            let hello = try Self.read(peer)
            #expect(hello.object?["nonce"] == .string(String(repeating: "a", count: 64)))
            try Self.write(peer, .object(["type": .string("ready")]))
            let first = try Self.read(peer)
            #expect(first.object?["kind"] == .string("frame"))
            let request = try Self.read(peer)
            let id = try #require(request.object?["requestId"])
            let bytes = Data(repeating: 65, count: 8192).base64EncodedString()
            for _ in 0..<1152 {
                try Self.write(peer, .object(["kind": .string("frame"), "transportId": .string("transport"), "channel": .string(TerminalWireCodec.output), "bytes": .string(bytes)]))
            }
            try Self.write(peer, .object(["requestId": id, "identity": .object(["managerEpoch": .string("actual")])]))
            try Self.write(peer, .object(["requestId": try #require(first.object?["requestId"]), "ok": .bool(true)]))
            _ = try? Self.read(peer)
        }
        let client = TerminalManagerIPC(), gate = TerminalIPCEventGate()
        try await client.connect(path: path, nonce: String(repeating: "a", count: 64)) { await gate.receive($0) }
        try await client.enqueue(["kind": .string("frame")]) { result in Task { await gate.acknowledge(result) } }
        let identity = try await client.request(["kind": .string("identity")])
        #expect(identity.object?["identity"]?.object?["managerEpoch"] == .string("actual"))
        await gate.resume()
        let end = ContinuousClock.now + .seconds(3)
        while ContinuousClock.now < end { if await gate.count == 1152 { break }; try await Task.sleep(for: .milliseconds(2)) }
        #expect(await gate.count == 1152)
        #expect(await gate.acknowledged)
        await client.close()
        try await task.value
    }
    @Test func stopRequestsReceiveLongerTimeoutHeadroomThanOrdinaryRequests() {
        #expect(TerminalManagerIPC.timeout(for: ["kind": .string("stopAll")]) == TerminalManagerIPC.stopRequestTimeout)
        #expect(TerminalManagerIPC.timeout(for: ["kind": .string("localStop")]) == TerminalManagerIPC.stopRequestTimeout)
        #expect(TerminalManagerIPC.stopRequestTimeout > .seconds(6))
        #expect(TerminalManagerIPC.timeout(for: ["kind": .string("identity")]) == TerminalManagerIPC.defaultRequestTimeout)
        #expect(TerminalManagerIPC.timeout(for: ["kind": .string("localList")]) == TerminalManagerIPC.defaultRequestTimeout)
    }
    @Test func honorsCustomRequestTimeoutWithoutHangingOrPrematurelyFailingSlowStop() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("tipc-\(UUID().uuidString.prefix(12))")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("s").path
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        #expect(listener >= 0)
        defer { Darwin.close(listener) }
        var address = sockaddr_un(); address.sun_family = sa_family_t(AF_UNIX); address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else { throw TerminalManagerIPCError.unsafeEndpoint }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8)+[0]) }
        let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        #expect(bound == 0); #expect(chmod(path, 0o600) == 0); #expect(listen(listener, 1) == 0)
        let task = Task.detached {
            let peer = accept(listener, nil, nil)
            guard peer >= 0 else { throw TerminalManagerIPCError.unavailable }
            defer { Darwin.close(peer) }
            var timeout = timeval(tv_sec: 3, tv_usec: 0)
            setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
            _ = try Self.read(peer)
            try Self.write(peer, .object(["type": .string("ready")]))
            // First request: never reply so short timeout triggers cleanly.
            _ = try Self.read(peer)
            // Second request: slow stopAll reply after 150ms succeeds within generous timeout.
            let stopReq = try Self.read(peer)
            try await Task.sleep(for: .milliseconds(150))
            try Self.write(peer, .object(["requestId": try #require(stopReq.object?["requestId"]), "receipts": .array([])]))
            _ = try? Self.read(peer)
        }
        let client = TerminalManagerIPC()
        try await client.connect(path: path, nonce: String(repeating: "b", count: 64)) { _ in }
        await #expect(throws: TerminalManagerIPCError.timeout) {
            _ = try await client.request(["kind": .string("localList")], timeout: .milliseconds(50))
        }
        let reply = try await client.request(["kind": .string("stopAll")], timeout: .seconds(2))
        #expect(reply.object?["receipts"] == .array([]))
        await client.close()
        try await task.value
    }
    private static func read(_ fd: Int32) throws -> TerminalJSON {
        func exact(_ count: Int) throws -> Data {
            var data = Data(count: count)
            try data.withUnsafeMutableBytes { b in
                var offset = 0
                while offset < count { let n = Darwin.read(fd, b.baseAddress!.advanced(by: offset), count-offset); guard n > 0 else { throw TerminalManagerIPCError.unavailable }; offset += n }
            }
            return data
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
            while offset < b.count {
                let written = Darwin.write(fd, b.baseAddress!.advanced(by: offset), b.count-offset)
                guard written > 0 else { throw TerminalManagerIPCError.unavailable }; offset += written
            }
        }
    }
}
#endif
