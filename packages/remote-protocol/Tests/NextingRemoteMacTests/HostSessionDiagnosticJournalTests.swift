import Foundation
import Testing
@testable import NextingRemoteMac

@Test func diagnosticHistorySurvivesRestartWithoutReplayingOldCommandsOrClaimingSuccess() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("history.json")
    let first = HostSessionDiagnosticJournal(url: url)
    let host = UUID().uuidString
    let open = UUID().uuidString
    let closed = UUID().uuidString
    first.record(sessionId: open, hostId: host, state: "streaming", pathType: "p2p")
    first.record(sessionId: closed, hostId: host, state: "closed", closeReason: "controller_closed")
    await first.flush()
    let restored = HostSessionDiagnosticJournal(url: url).snapshot()
    #expect(restored.count == 2)
    #expect(restored.first?.state == "interrupted")
    #expect(restored.first?.closeReason == "host_process_interrupted")
    #expect(restored.first?.pathType == "p2p")
    #expect(restored.last?.state == "closed")
    let permissions = try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? NSNumber
    #expect(permissions?.intValue == 0o600)
}

@Test func diagnosticHistoryBoundsStorageAndDiscardsUntrustedContentAndExpiredRecords() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("history.json")
    let journal = HostSessionDiagnosticJournal(url: url)
    let host = UUID().uuidString
    for _ in 0..<100 {
        journal.record(sessionId: UUID().uuidString, hostId: host, state: "streaming")
    }
    journal.record(sessionId: UUID().uuidString, hostId: host, state: "closed", closeReason: "Bearer secret")
    #expect(journal.snapshot().count == 32)
    #expect(journal.snapshot().allSatisfy { $0.state == "streaming" })
    await journal.flush()
    #expect(try Data(contentsOf: url).count <= 65_536)
    #expect(HostSessionDiagnosticJournal(url: url, now: Date().addingTimeInterval(8 * 86_400)).snapshot().isEmpty)
    try Data(repeating: 0, count: 65_537).write(to: url)
    #expect(HostSessionDiagnosticJournal(url: url).snapshot().isEmpty)
}

@Test func closedDiagnosticRecordRejectsLatePathAndLifecycleEvents() async {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let journal = HostSessionDiagnosticJournal(url: directory.appendingPathComponent("history.json"))
    let host = UUID().uuidString
    let session = UUID().uuidString
    journal.record(sessionId: session, hostId: host, state: "closed", pathType: "lan", closeReason: "controller_closed")
    journal.record(sessionId: session, hostId: host, state: "streaming", pathType: "relay")
    #expect(journal.snapshot().first?.state == "closed")
    #expect(journal.snapshot().first?.pathType == "lan")
    await journal.flush()
}

@Test func activePresenceFileTracksOpenSessionsForInstallGuard() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let presence = directory.appendingPathComponent("active-session.json")
    let journal = HostSessionDiagnosticJournal(
        url: directory.appendingPathComponent("history.json"), presenceURL: presence)
    let host = UUID().uuidString
    let session = UUID().uuidString
    journal.record(sessionId: session, hostId: host, state: "streaming")
    try await Task.sleep(for: .milliseconds(300))
    let data = try Data(contentsOf: presence)
    let json = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Int])
    #expect(abs(Double(json["updatedAt"] ?? 0) - Date().timeIntervalSince1970) < 5)
    #expect(json["sessions"] == 1)
    journal.record(sessionId: session, hostId: host, state: "closed")
    try await Task.sleep(for: .milliseconds(300))
    #expect(!FileManager.default.fileExists(atPath: presence.path))
}
