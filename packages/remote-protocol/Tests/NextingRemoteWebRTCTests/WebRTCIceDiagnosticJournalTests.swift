import Foundation
import Darwin
import Testing
@testable import NextingRemoteWebRTC

@Test func signalLifecycleDiagnosticsKeepOnlySafeMetadata() {
    let now = Date().timeIntervalSince1970
    let entry = WebRTCIceDiagnosticEntry(
        timestamp: now,
        uptime: ProcessInfo.processInfo.systemUptime,
        peer: "controller",
        generation: "attempt",
        record: .init(kind: "connection", fields: [
            "signalEvent": "received",
            "signalType": "description.offer",
            "signalDirection": "controller",
            "signalElapsedMs": "12.5",
            "signalReason": "stale_generation",
            "sdp": "v=0 secret",
            "candidate": "10.0.0.1:1234",
        ])
    )
    let event = RemoteDiagnosticExport.event(entry, now: now)
    if case .text(let value)? = event?.fields["signalEvent"] { #expect(value == "received") }
    else { Issue.record("missing signal event") }
    if case .text(let value)? = event?.fields["signalType"] { #expect(value == "description.offer") }
    else { Issue.record("missing signal type") }
    if case .number(let value)? = event?.fields["signalElapsedMs"] { #expect(value == 12.5) }
    else { Issue.record("missing signal elapsed time") }
    #expect(event?.fields["sdp"] == nil)
    #expect(event?.fields["candidate"] == nil)
}

@Test func iceDiagnosticJournalNeverWaitsForAnotherProcessOrTruncatesHardlinks() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("ice.jsonl")
    let descriptor = open(url.path, O_CREAT | O_WRONLY, 0o600)
    try #require(descriptor >= 0)
    defer { Darwin.close(descriptor) }
    try #require(flock(descriptor, LOCK_EX) == 0)
    let journal = WebRTCIceDiagnosticJournal(url: url)
    let write = Task.detached {
        journal.append(.init(kind: "state", fields: [:]), peer: "peer", generation: "attempt")
    }
    try await Task.sleep(for: .milliseconds(200))
    flock(descriptor, LOCK_UN)
    #expect(await write.value == false)
    let linked = directory.appendingPathComponent("other-file")
    try FileManager.default.linkItem(at: url, to: linked)
    let before = try Data(contentsOf: linked)
    #expect(!journal.append(.init(kind: "state", fields: [:]), peer: "peer", generation: "attempt"))
    #expect(try Data(contentsOf: linked) == before)
}

@Test func iceDiagnosticJournalPersistsBoundedPrivateJSONLines() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("ice.jsonl")
    let journal = WebRTCIceDiagnosticJournal(url: url, maximumBytes: 1024)
    for index in 0..<40 {
        #expect(journal.append(.init(kind: "pair", fields: ["requestsSent": "\(index)"]),
                               peer: "peer", generation: "attempt"))
    }
    let data = try Data(contentsOf: url)
    #expect(data.count <= 1024)
    let lines = data.split(separator: 10)
    #expect(!lines.isEmpty)
    for line in lines {
        let entry = try JSONDecoder().decode(WebRTCIceDiagnosticEntry.self, from: Data(line))
        #expect(entry.peer == "peer")
        #expect(entry.generation == "attempt")
    }
    #expect(String(decoding: data, as: UTF8.self).contains("39"))
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
}

@Test func nativeIceDiagnosticsExistBeforeTransportConnectsAndStopOnClose() async throws {
    let generation = "diagnostic-test-\(UUID().uuidString)"
    let engine = NativeWebRTCEngine()
    try await engine.configure(iceServers: [], generation: .init(rawValue: generation))
    try await Task.sleep(for: .milliseconds(1400))
    await engine.close()
    func entries() -> [WebRTCIceDiagnosticEntry] {
        guard let data = try? Data(contentsOf: WebRTCIceDiagnosticJournal.defaultURL) else { return [] }
        return data.split(separator: 10).compactMap {
            try? JSONDecoder().decode(WebRTCIceDiagnosticEntry.self, from: Data($0))
        }.filter { $0.generation == generation }
    }
    #expect(entries().contains { $0.record.kind == "snapshot" })
    #expect(entries().contains { $0.record.kind == "close" })
    let snapshots = entries().filter { $0.record.kind == "snapshot" }.count
    try await Task.sleep(for: .milliseconds(1200))
    #expect(entries().filter { $0.record.kind == "snapshot" }.count == snapshots)
}

@Test func iceDiagnosticJournalDoesNotFollowFileSymlinks() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let target = directory.appendingPathComponent("target")
    try Data("keep".utf8).write(to: target)
    let url = directory.appendingPathComponent("ice.jsonl")
    try FileManager.default.createSymbolicLink(at: url, withDestinationURL: target)
    #expect(!WebRTCIceDiagnosticJournal(url: url).append(
        .init(kind: "state", fields: [:]), peer: "peer", generation: "attempt"
    ))
    #expect(try String(contentsOf: target, encoding: .utf8) == "keep")
}

@Test func iceDiagnosticSnapshotRotationKeepsWholeBatch() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("ice.jsonl")
    let journal = WebRTCIceDiagnosticJournal(url: url, maximumBytes: 1024)
    #expect(journal.append(.init(kind: "old", fields: ["padding": String(repeating: "x", count: 600)]), peer: "p", generation: "g"))
    let records = [WebRTCIceDiagnosticRecord(kind: "snapshot", fields: ["sample": "s", "records": "2"]),
                   .init(kind: "local-candidate", fields: ["sample": "s", "id": "a"]),
                   .init(kind: "candidate-pair", fields: ["sample": "s", "localCandidateId": "a"])]
    #expect(journal.appendBatch(records, peer: "p", generation: "g"))
    let lines = try Data(contentsOf: url).split(separator: 10)
    let entries = try lines.map { try JSONDecoder().decode(WebRTCIceDiagnosticEntry.self, from: Data($0)) }
    #expect(entries.map(\.record) == records)
    #expect(entries.allSatisfy { $0.uptime != nil })
    #expect(!journal.appendBatch(Array(repeating: records[0], count: 200), peer: "p", generation: "g"))
    #expect(try Data(contentsOf: url).split(separator: 10).count == 3)
}

@Test func largeIceSnapshotsCannotEvictSanitizedPerformanceEvidence() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let performance = directory.appendingPathComponent("performance.jsonl")
    let journal = WebRTCIceDiagnosticJournal(url: directory.appendingPathComponent("ice.jsonl"),
        maximumBytes: 1024, performanceMirrorURL: performance)
    #expect(journal.append(.init(kind: "controllerStartup", fields: [
        "stage": "video.firstFramePresented", "elapsedMs": "12000", "address": "private-address"
    ]), peer: "controller", generation: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"))
    let before = try Data(contentsOf: performance)
    for _ in 0..<20 {
        #expect(journal.appendBatch([.init(kind: "candidate-pair", fields: ["padding": String(repeating: "x", count: 600)])],
            peer: "controller", generation: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"))
    }
    #expect(try Data(contentsOf: performance) == before)
    let text = String(decoding: before, as: UTF8.self)
    #expect(text.contains("video.firstFramePresented"))
    #expect(!text.contains("private-address"))
}

@Test func cellularWithoutTurnDoesNotEscapeToDirectCandidates() async throws {
    let state = RemoteCellularNetworkState()
    state.update(usesCellular: true)
    let generation = "cellular-candidates-\(UUID().uuidString)"
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(generation)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("ice.jsonl")
    let engine = NativeWebRTCEngine(cellularNetworkState: state, diagnosticJournal: .init(url: url))
    try await engine.configure(iceServers: [], generation: .init(rawValue: generation))
    try await engine.addVideoTransceiver(direction: .receiveOnly)
    _ = try await engine.makeDescription(type: .offer)
    try await Task.sleep(for: .milliseconds(1200))
    await engine.close()
    let data = try Data(contentsOf: url)
    let entries = data.split(separator: 10).compactMap { try? JSONDecoder().decode(WebRTCIceDiagnosticEntry.self, from: Data($0)) }.filter { $0.generation == generation }
    #expect(entries.contains { $0.record.kind == "configured" && $0.record.fields["iceTransportPolicy"] == "relay" })
    #expect(!entries.contains { $0.record.kind == "candidate" && $0.record.fields["direction"] == "localGenerated" && $0.record.fields["candidateType"] != "relay" })
}

@Test func signalDiagnosticBudgetSamplesCandidatesAndBoundsRepeatedStages() {
    let budget = SignalDiagnosticBudget()
    let counts = (1...256).compactMap { _ in budget.admit(generation: "one", kind: "candidate", event: "received") }
    #expect(counts == [1, 2, 4, 8, 16, 32, 64, 128, 256])
    #expect(budget.admit(generation: "two", kind: "candidate", event: "received") == 1)
    #expect((1...100).compactMap { _ in budget.admit(generation: "one", kind: "close", event: "received") }.count == 64)
}

@Test func deferredInputDiagnosticsPreserveObservedTimeAndExportNoCoordinates() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("input.jsonl")
    let mirror = directory.appendingPathComponent("performance.jsonl")
    let journal = WebRTCIceDiagnosticJournal(url: url, performanceMirrorURL: mirror)
    let observedAt = Date().timeIntervalSince1970 - 2
    #expect(journal.append(.init(kind: "connection", fields: [
        "inputStage": "4", "inputSequence": "42", "inputEpoch": "3",
        "inputInjectMs": "0.7", "coordinates": "secret"
    ]), peer: "controller", generation: UUID().uuidString, timestamp: observedAt, uptime: 123))
    let data = try Data(contentsOf: mirror)
    let entry = try JSONDecoder().decode(WebRTCIceDiagnosticEntry.self, from: data)
    #expect(entry.timestamp == observedAt)
    #expect(entry.uptime == 123)
    #expect(entry.record.fields["inputSequence"] == "42.0")
    #expect(entry.record.fields["coordinates"] == nil)
}
