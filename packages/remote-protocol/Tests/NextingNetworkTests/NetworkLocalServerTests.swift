import Darwin
import Foundation
import Testing
@testable import NextingNetwork

private struct Echo: NetworkLocalHandler {
    func handle(request: [String: Any], connection: NetworkLocalConnection) async -> Bool {
        if request["op"] as? String == "status" { try? connection.sendLine(["ok": true, "uid": Int(connection.peerUID)]); return false }
        if request["op"] as? String == "connect" {
            try? connection.sendLine(["ok": true])
            Task { for try await chunk in connection.bytes { try connection.write(chunk) } }   // echo after the handshake
            return true
        }
        try? connection.sendLine(["ok": false, "error": "unknown_op"]); return false
    }
}
private func dial(_ path: String) throws -> Int32 {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    var addr = sockaddr_un(); addr.sun_family = sa_family_t(AF_UNIX)
    _ = withUnsafeMutablePointer(to: &addr.sun_path) { $0.withMemoryRebound(to: CChar.self, capacity: 104) { strncpy($0, path, 103) } }
    let rc = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    guard rc == 0 else { throw POSIXError(.ECONNREFUSED) }
    return fd
}
private func line(_ fd: Int32, _ text: String) -> String {
    _ = text.withCString { write(fd, $0, strlen($0)) }
    var buffer = [UInt8](repeating: 0, count: 4096); var out = Data()
    while !out.contains(0x0a) { let n = read(fd, &buffer, buffer.count); if n <= 0 { break }; out.append(contentsOf: buffer[0..<n]) }
    return String(decoding: out, as: UTF8.self)
}

@Suite(.serialized) struct NetworkLocalServerTests {
    @Test func statusAnswersAndTheSocketIsPrivate() throws {
        let dir = "/tmp/nn-\(getpid())-\(UInt32.random(in: 0...99999))", path = dir + "/agent.sock"
        let server = NetworkLocalServer(path: path, handler: Echo()); try server.start(); defer { server.stop() }
        var st = stat(); stat(path, &st)
        #expect(st.st_mode & 0o777 == 0o600)
        let fd = try dial(path); defer { close(fd) }
        #expect(line(fd, #"{"op":"status"}"# + "\n").contains(#""uid":\#(getuid())"#))
    }

    @Test func connectTurnsTheConnectionIntoAByteStream() throws {
        let dir = "/tmp/nn-\(getpid())-\(UInt32.random(in: 0...99999))", path = dir + "/agent.sock"
        let server = NetworkLocalServer(path: path, handler: Echo()); try server.start(); defer { server.stop() }
        let fd = try dial(path); defer { close(fd) }
        #expect(line(fd, #"{"op":"connect","deviceId":"computer-b","service":"device"}"# + "\n").contains(#""ok":true"#))
        #expect(line(fd, "raw bytes\n") == "raw bytes\n")
    }

    @Test func oversizeOrMalformedFirstLinesAreRefused() throws {
        let dir = "/tmp/nn-\(getpid())-\(UInt32.random(in: 0...99999))", path = dir + "/agent.sock"
        let server = NetworkLocalServer(path: path, handler: Echo()); try server.start(); defer { server.stop() }
        let fd = try dial(path); defer { close(fd) }
        #expect(line(fd, "not json\n").contains("invalid_request"))
        let big = try dial(path); defer { close(big) }
        #expect(line(big, String(repeating: "x", count: 17 * 1024) + "\n").contains("request_too_large"))
    }

    @Test func onlyTheSameUserIsAccepted() {
        #expect(NetworkLocalPolicy.accepts(peerUID: 501, ownUID: 501))
        #expect(!NetworkLocalPolicy.accepts(peerUID: 502, ownUID: 501))
        #expect(!NetworkLocalPolicy.accepts(peerUID: 0, ownUID: 501), "not even root: root can read the key anyway, but the socket stays per-user")
    }
}

@Suite(.serialized) struct NetworkLocalServerLifecycleTests {
    @Test func aStaleSocketIsReplacedAndTheDirectoryIsPrivate() throws {
        let dir = "/tmp/nn-\(getpid())-\(UInt32.random(in: 0...99999))", path = dir + "/agent.sock"
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o755])
        FileManager.default.createFile(atPath: path, contents: Data("stale".utf8))
        let server = NetworkLocalServer(path: path, handler: Echo()); try server.start(); defer { server.stop() }
        var st = stat(); stat(dir, &st)
        #expect(st.st_mode & 0o777 == 0o700)
        let fd = try dial(path); defer { close(fd) }
        #expect(line(fd, #"{"op":"nope"}"# + "\n").contains("unknown_op"))
    }

    @Test func stopRemovesTheSocket() throws {
        let dir = "/tmp/nn-\(getpid())-\(UInt32.random(in: 0...99999))", path = dir + "/agent.sock"
        let server = NetworkLocalServer(path: path, handler: Echo()); try server.start()
        server.stop()
        #expect(!FileManager.default.fileExists(atPath: path))
        #expect(throws: (any Error).self) { _ = try dial(path) }
    }
}
