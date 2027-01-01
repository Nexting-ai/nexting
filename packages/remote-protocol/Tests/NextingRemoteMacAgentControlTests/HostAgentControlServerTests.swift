import Darwin
import Foundation
import XCTest
@testable import NextingRemoteMac
@testable import NextingRemoteProtocol

private struct Fixed: HostAgentPeerVerifier {
    let verdict: HostAgentPeerVerdict
    func verify(socket: Int32) -> HostAgentPeerVerdict { verdict }
}

final class HostAgentControlServerTests: XCTestCase {
    private func tempSocket() -> URL {
        URL(fileURLWithPath: "/tmp/nx-ac-\(UUID().uuidString.prefix(8)).sock")
    }

    func testEchoesFramesAndSetsModes() async throws {
        let path = tempSocket()
        let server = HostAgentControlServer(path: path, verifier: Fixed(verdict: .accepted)) { request in
            Data(#"{"v":1,"id":"1","ok":true,"echo":\#(String(data: request, encoding: .utf8)!)}"#.utf8)
        }
        try await server.start()
        let attrs = try FileManager.default.attributesOfItem(atPath: path.path)
        XCTAssertEqual((attrs[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        let reply = try UnixFrameClient.roundTrip(path: path, json: #"{"v":1,"id":"1","op":"hello"}"#)
        XCTAssertTrue(reply.contains(#""ok":true"#))
        XCTAssertTrue(reply.contains(#""op":"hello""#))
        await server.stop()
    }

    func testPipelinedRequestsOnOneConnectionAllGetAnswers() async throws {
        let path = tempSocket()
        let server = HostAgentControlServer(path: path, verifier: Fixed(verdict: .accepted)) { request in
            let object = try? JSONSerialization.jsonObject(with: request) as? [String: Any]
            let id = object?["id"] as? String ?? ""
            if id == "slow" { try? await Task.sleep(for: .milliseconds(200)) }
            return Data(#"{"v":1,"id":"\#(id)","ok":true}"#.utf8)
        }
        try await server.start()
        let replies = try UnixFrameClient.pipeline(path: path, jsons: [#"{"v":1,"id":"slow","op":"state"}"#, #"{"v":1,"id":"fast","op":"state"}"#])
        // A slow request never blocks a later one (e.g. `end` behind a waiting capture).
        XCTAssertEqual(replies.first, #"{"v":1,"id":"fast","ok":true}"#)
        XCTAssertEqual(Set(replies), [#"{"v":1,"id":"fast","ok":true}"#, #"{"v":1,"id":"slow","ok":true}"#])
        await server.stop()
    }

    func testPushedFramesUseTheConnectionWriter() async throws {
        let path = tempSocket()
        let server = HostAgentControlServer(path: path, verifier: Fixed(verdict: .accepted)) { _, writer in
            writer.send(Data(#"{"v":1,"id":"s","ok":true,"state":1}"#.utf8))
            writer.send(Data(#"{"v":1,"id":"s","ok":true,"event":"state","state":2}"#.utf8))
            return nil
        }
        try await server.start()
        let replies = try UnixFrameClient.pipeline(path: path, jsons: [#"{"v":1,"id":"s","op":"subscribe"}"#], expect: 2)
        XCTAssertEqual(replies.count, 2)
        XCTAssertTrue(replies[1].contains(#""event":"state""#))
        await server.stop()
    }

    func testRejectedPeerGetsOneErrorAndIsClosed() async throws {
        let path = tempSocket()
        let server = HostAgentControlServer(path: path, verifier: Fixed(verdict: .rejected("team"))) { _ in
            XCTFail("handler must not run")
            return Data()
        }
        try await server.start()
        let reply = try UnixFrameClient.roundTrip(path: path, json: #"{"v":1,"id":"1","op":"hello"}"#)
        XCTAssertEqual(reply, #"{"ok":false,"error":"peer_rejected"}"#)
        await server.stop()
    }

    func testOversizedFrameIsBadFrame() async throws {
        let path = tempSocket()
        let server = HostAgentControlServer(path: path, verifier: Fixed(verdict: .accepted)) { _ in Data(#"{"ok":true}"#.utf8) }
        try await server.start()
        let reply = try UnixFrameClient.rawRoundTrip(path: path, header: Data([0, 0x09, 0, 0]), body: Data())
        XCTAssertEqual(reply, #"{"ok":false,"error":"bad_frame"}"#)
        await server.stop()
    }

    func testMalformedJSONIsBadFrame() async throws {
        let path = tempSocket()
        let server = HostAgentControlServer(path: path, verifier: Fixed(verdict: .accepted)) { _ in
            XCTFail("handler must not run")
            return Data()
        }
        try await server.start()
        let body = Data("not json".utf8)
        let reply = try UnixFrameClient.rawRoundTrip(path: path, header: Data([0, 0, 0, UInt8(body.count)]), body: body)
        XCTAssertEqual(reply, #"{"ok":false,"error":"bad_frame"}"#)
        await server.stop()
    }

    func testStaleSocketIsReplacedAndRemovedOnStop() async throws {
        let path = tempSocket()
        FileManager.default.createFile(atPath: path.path, contents: Data("stale".utf8))
        let server = HostAgentControlServer(path: path, verifier: Fixed(verdict: .accepted)) { _ in Data(#"{"ok":true}"#.utf8) }
        try await server.start()
        XCTAssertNoThrow(try UnixFrameClient.roundTrip(path: path, json: #"{"v":1,"id":"1","op":"hello"}"#))
        await server.stop()
        XCTAssertFalse(FileManager.default.fileExists(atPath: path.path))
    }

    func testCreatesPrivateParentDirectory() async throws {
        let dir = URL(fileURLWithPath: "/tmp/nx-ac-dir-\(UUID().uuidString.prefix(6))")
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("agent-control.sock")
        let server = HostAgentControlServer(path: path, verifier: Fixed(verdict: .accepted)) { _ in Data(#"{"ok":true}"#.utf8) }
        try await server.start()
        let attrs = try FileManager.default.attributesOfItem(atPath: dir.path)
        XCTAssertEqual((attrs[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        await server.stop()
    }

    func testRequirementAndPathPolicy() {
        XCTAssertEqual(
            HostAgentPeerPolicy.requirement(teamId: "ABCDE12345", identifiers: ["org.example.desktop", "node"]),
            #"anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345" and (identifier "org.example.desktop" or identifier "node")"#)
        XCTAssertEqual(HostAgentPeerPolicy.teamId, RemoteProductIdentity.signingTeamIdentifier)
        XCTAssertEqual(HostAgentPeerPolicy.identifiers, [RemoteProductIdentity.desktopBundleIdentifier, "node"])
        XCTAssertNil(HostAgentPeerPolicy.socketPath(home: URL(fileURLWithPath: "/Users/" + String(repeating: "x", count: 90))))
        XCTAssertEqual(
            HostAgentPeerPolicy.socketPath(home: URL(fileURLWithPath: "/Users/sample"))?.path,
            "/Users/sample/\(RemoteProductIdentity.stateDirectoryName)/remote-host/agent-control.sock")
    }

    func testUnsignedTestProcessIsRejectedByTheProductionVerifier() throws {
        // This test binary is not signed by the Nexting team, so the real
        // SecCode check must refuse it (no bypass for development builds).
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }
        let verdict = HostCodeSignaturePeerVerifier().verify(socket: fds[0])
        XCTAssertNotEqual(verdict, .accepted)
    }
}

/// Minimal blocking client for the 4-byte length + JSON frame protocol.
enum UnixFrameClient {
    struct Failure: Error {}

    static func connect(_ path: URL) throws -> Int32 {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure() }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.path.utf8)
        withUnsafeMutableBytes(of: &address.sun_path) { raw in
            for (index, byte) in bytes.enumerated() { raw[index] = byte }
        }
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, size) }
        }
        guard result == 0 else {
            close(fd)
            throw Failure()
        }
        var timeout = timeval(tv_sec: 3, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        return fd
    }

    static func writeAll(_ fd: Int32, _ data: Data) throws {
        try data.withUnsafeBytes { raw in
            var offset = 0
            while offset < raw.count {
                let n = write(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset)
                guard n > 0 else { throw Failure() }
                offset += n
            }
        }
    }

    static func readExactly(_ fd: Int32, _ count: Int) throws -> Data {
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: max(count, 1))
        while data.count < count {
            let n = read(fd, &buffer, count - data.count)
            guard n > 0 else { throw Failure() }
            data.append(contentsOf: buffer[0..<n])
        }
        return data
    }

    static func readFrame(_ fd: Int32) throws -> String {
        let header = try readExactly(fd, 4)
        let length = header.reduce(0) { ($0 << 8) | Int($1) }
        return String(decoding: try readExactly(fd, length), as: UTF8.self)
    }

    static func roundTrip(path: URL, json: String) throws -> String {
        try pipeline(path: path, jsons: [json]).first ?? ""
    }

    static func pipeline(path: URL, jsons: [String], expect: Int? = nil) throws -> [String] {
        let fd = try connect(path)
        defer { close(fd) }
        for json in jsons {
            try writeAll(fd, try AgentControlFrameLength.encode(Data(json.utf8)))
        }
        return try (0..<(expect ?? jsons.count)).map { _ in try readFrame(fd) }
    }

    static func rawRoundTrip(path: URL, header: Data, body: Data) throws -> String {
        let fd = try connect(path)
        defer { close(fd) }
        try writeAll(fd, header + body)
        return try readFrame(fd)
    }
}
