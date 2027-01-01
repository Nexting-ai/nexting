import Foundation
import Testing
@testable import NextingRemoteMac
@testable import NextingRemoteProtocol

struct HostCursorSessionResolverTests {
    let device = "computer-15a60372270a436c8fe5f8712174a965"
    let native = "bcb8f82e-6087-4d5b-bc0b-0e750e479777"

    @Test func keyedGlassSelectionIsTheCurrentConversation() throws {
        let db = try fixtureDB(
            selected: native,
            composerId: native,
            value: #"{"type":"head","composerId":"\#(native)","name":"Testing response request"}"#,
            isSubagent: 0)
        defer { try? FileManager.default.removeItem(at: db) }
        let row = try #require(HostCursorSessionStore.read(from: db))
        #expect(row.selectedAgent == native)
        #expect(row.isSubagent == 0)
        let id = RemoteCursorSessionPolicy.resolvedSessionId(
            selectedAgent: row.selectedAgent, composerValue: row.composerValue,
            isSubagent: row.isSubagent, sourceDeviceId: device)
        #expect(id == RemoteCursorSessionPolicy.catalogSessionId(sourceDeviceId: device, nativeThreadId: native))
        #expect(id?.hasPrefix("desktop:\(device):") == true)
    }

    @Test func missingOrForeignComposersAreNotCurrent() throws {
        let missing = try fixtureDB(selected: native, composerId: nil, value: nil, isSubagent: 0)
        defer { try? FileManager.default.removeItem(at: missing) }
        #expect(HostCursorSessionStore.read(from: missing) == nil)

        let other = "11111111-2222-4333-8444-555555555555"
        let foreign = try fixtureDB(
            selected: native,
            composerId: other,
            value: #"{"composerId":"\#(other)","name":"Testing response request"}"#,
            isSubagent: 0)
        defer { try? FileManager.default.removeItem(at: foreign) }
        #expect(HostCursorSessionStore.read(from: foreign) == nil)
    }

    /// A header larger than the 64KB pipe buffer must still resolve: the
    /// reader drains stdout concurrently, so sqlite never blocks on write.
    @Test func oversizedComposerHeaderSurvivesThePipeBuffer() throws {
        let padding = String(repeating: "p", count: 120_000)
        let value = #"{"type":"head","composerId":"\#(native)","name":"Testing response request","subtitle":"\#(padding)"}"#
        let db = try fixtureDB(selected: native, composerId: native, value: value, isSubagent: 0)
        defer { try? FileManager.default.removeItem(at: db) }
        let row = try #require(HostCursorSessionStore.read(from: db))
        #expect(row.selectedAgent == native)
        #expect(row.composerValue.count > 120_000)
        let id = RemoteCursorSessionPolicy.resolvedSessionId(
            selectedAgent: row.selectedAgent, composerValue: row.composerValue,
            isSubagent: row.isSubagent, sourceDeviceId: device)
        #expect(id?.hasPrefix("desktop:\(device):") == true)
    }

    private func fixtureDB(
        selected: String, composerId: String?, value: String?, isSubagent: Int
    ) throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("cursor-\(UUID().uuidString).vscdb")
        var sql = """
            CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE composerHeaders (
                composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER,
                isArchived INTEGER, isSubagent INTEGER, recency INTEGER, checkpointAt INTEGER,
                value TEXT, subagentTypeName TEXT);
            INSERT INTO ItemTable(key, value) VALUES('cursor/glass.selectedAgent', '\(selected)');
            """
        if let composerId, let value {
            let escaped = value.replacingOccurrences(of: "'", with: "''")
            sql += """
                INSERT INTO composerHeaders(
                    composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent,
                    recency, checkpointAt, value, subagentTypeName)
                VALUES('\(composerId)', 'ws', 1, 1, 0, \(isSubagent), 1, NULL, '\(escaped)', '');
                """
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/sqlite3")
        process.arguments = [url.path, sql]
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
        return url
    }
}
