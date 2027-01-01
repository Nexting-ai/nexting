import CryptoKit
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

/// Run against an isolated loopback coturn using REST auth; see the remote
/// runbook. The server log proves Allocate before SDP, which getStats cannot.
@Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_TURN_PREWARM_LOG"] != nil))
func nativeTurnPoolSurvivesLaterExpiryBeforeOffer() async throws {
    let environment = ProcessInfo.processInfo.environment
    let log = URL(fileURLWithPath: try #require(environment["NEXTING_TURN_PREWARM_LOG"]))
    let portValue = try #require(environment["NEXTING_TURN_PREWARM_PORT"])
    let port = try #require(Int(portValue))
    let secret = try #require(environment["NEXTING_TURN_PREWARM_SECRET"])
    let scope = UUID().uuidString
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(scope)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let engine = NativeWebRTCEngine(diagnosticJournal: .init(url: directory.appendingPathComponent("ice.jsonl")))
    func server(expiry: Int) -> RemoteICEServer {
        let username = "\(expiry):\(scope)"
        let key = SymmetricKey(data: Data(secret.utf8))
        let digest = HMAC<Insecure.SHA1>.authenticationCode(for: Data(username.utf8), using: key)
        return .init(urls: ["turn:127.0.0.1:\(port)?transport=udp"], username: username,
                     credential: Data(digest).base64EncodedString())
    }
    func allocated(_ server: RemoteICEServer) throws -> Bool {
        try String(contentsOf: log, encoding: .utf8).split(separator: "\n").contains {
            $0.contains("user <\(server.username ?? "")>") && $0.contains("ALLOCATE processed, success")
        }
    }
    let expiry = Int(Date().timeIntervalSince1970) + 600
    let old = server(expiry: expiry)
    let newer = server(expiry: expiry + 60)
    let generation = RemoteConnectionGeneration(rawValue: scope)
    do {
        try await engine.configure(iceServers: [old], generation: generation)
        try await engine.addVideoTransceiver(direction: .receiveOnly)
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while try !allocated(old), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        try #require(try allocated(old), "TURN must authenticate and Allocate before any SDP")
        try await engine.updateIceServers([newer], generation: generation)
        try await Task.sleep(for: .seconds(1))
        #expect(try !allocated(newer), "A later expiry must not discard the warmed pool")

        // A changed scope is an actual credential replacement, even before SDP.
        let replacement = RemoteICEServer(urls: old.urls, username: "\(expiry):replacement-\(scope)",
            credential: Data(HMAC<Insecure.SHA1>.authenticationCode(
                for: Data("\(expiry):replacement-\(scope)".utf8),
                using: SymmetricKey(data: Data(secret.utf8)))).base64EncodedString())
        try await engine.updateIceServers([replacement], generation: generation)
        let replacementDeadline = ContinuousClock.now.advanced(by: .seconds(5))
        while try !allocated(replacement), ContinuousClock.now < replacementDeadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(try allocated(replacement))
    } catch {
        await engine.close()
        throw error
    }
    await engine.close()
}
