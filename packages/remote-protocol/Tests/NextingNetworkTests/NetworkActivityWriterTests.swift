import Foundation
import Testing
@testable import NextingNetwork

@Suite struct NetworkActivityWriterTests {
    @Test func writesUtcDailyNetworkFilesNextToTheHarnessOnes() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("act-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let writer = NetworkActivityWriter(root: root, now: { Date(timeIntervalSince1970: 1_760_918_400) })   // 2025-10-20T00:00:00Z
        try writer.append(accountId: "u/1", entry: ["v": 1, "kind": "connect", "transport": "p2p", "path": "lan"])
        let file = root.appendingPathComponent("u%2F1/network-2025-10-20.jsonl")
        let text = try String(contentsOf: file, encoding: .utf8)
        #expect(text.hasSuffix("\n") && text.contains(#""kind":"connect""#))
        #expect(throws: (any Error).self) { try writer.append(accountId: "u/1", entry: ["v": 1, "detail": String(repeating: "x", count: 17 * 1024)]) }
        let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
        let directory = try FileManager.default.attributesOfItem(atPath: file.deletingLastPathComponent().path)
        #expect((directory[.posixPermissions] as? NSNumber)?.intValue == 0o700)
    }

    @Test func oldDaysArePrunedAfterThirtyDays() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("act-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let dir = root.appendingPathComponent("u")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data().write(to: dir.appendingPathComponent("network-2025-09-01.jsonl"))
        try Data().write(to: dir.appendingPathComponent("harness-2025-09-01.jsonl"))
        try NetworkActivityWriter(root: root, now: { Date(timeIntervalSince1970: 1_760_918_400) }).append(accountId: "u", entry: ["v": 1])
        let names = try FileManager.default.contentsOfDirectory(atPath: dir.path).sorted()
        #expect(names == ["harness-2025-09-01.jsonl", "network-2025-10-20.jsonl"], "only our own old files go")
    }
}
