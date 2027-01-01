import Foundation
import Testing
@testable import NextingRemoteWebRTC

@Test func remotePathTraceBoundsQueueAndPersistsQuality() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let trace = try #require(RemotePathTrace(sessionID: UUID().uuidString, role: "host", directory: directory, maximumPending: 2))
    trace.record("encoderOutput", values: ["rtp": 100])
    trace.record("encoderOutput", values: ["rtp": 200])
    trace.flushForTesting()
    let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
    let first = try #require(files.first { $0.lastPathComponent.hasSuffix("-0.json") })
    let chunk = try JSONDecoder().decode(RemotePathChunk.self, from: Data(contentsOf: first))
    #expect(chunk.events.count == 2)
    #expect(chunk.dropped == 1)
    #expect(!chunk.packetEventsAvailable)
    #expect(!chunk.terminal)
    let attrs = try FileManager.default.attributesOfItem(atPath: first.path)
    #expect((attrs[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    trace.stop(); trace.flushForTesting()
    let finished = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        .map { try JSONDecoder().decode(RemotePathChunk.self, from: Data(contentsOf: $0)) }
    #expect(finished.filter(\.terminal).count == 1)
    #expect(finished.filter { $0.events.isEmpty && !$0.terminal }.count == 1)
    #expect(finished.map(\.index).sorted() == [0, 1, 2])
}
@Test func remotePathTraceRejectsUnscopedOrUnboundedRuns() {
    #expect(RemotePathTrace(sessionID: "latest", role: "host") == nil)
    #expect(RemotePathTrace(sessionID: UUID().uuidString, role: "server") == nil)
    #expect(RemotePathTrace(sessionID: UUID().uuidString, role: "host", duration: 3600) == nil)
}

@Test func remotePathUploadRequiresOwnerAndExactReceipt() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let sessionID = UUID().uuidString.lowercased(), ownerID = UUID().uuidString.lowercased()
    let traceDirectory = directory.appendingPathComponent("path-artifacts")
    let trace = try #require(RemotePathTrace(sessionID: sessionID, role: "host", directory: traceDirectory))
    trace.record("encoderOutput", values: ["rtp": 1]); trace.stop(); trace.flushForTesting()
    let retryClock = PathRetryClock()
    let uploader = RemoteDiagnosticUploader(role: .host, baseURL: URL(string: "https://unused.test")!, directory: directory, mediaActivity: RemoteMediaActivity(), uploadClock: { retryClock.now })
    await uploader.bind(sessionID: sessionID, ownerID: ownerID)
    let sink = PathReceiptSink()
    await uploader.startHost(scope: { ownerID }, upload: { _,_,_ in [] }, pathUpload: { sid, oid, chunk in
        #expect(sid == sessionID); #expect(oid == ownerID)
        return await sink.receipt(chunk)
    })
    for _ in 0..<100 {
        if await sink.count > 0 { break }
        try await Task.sleep(for: .milliseconds(5))
    }
    #expect(try FileManager.default.contentsOfDirectory(atPath: traceDirectory.path).count == 1)
    await sink.accept()
    // The background attempt runs at utility priority. On a busy computer it can
    // take seconds to finish and is then recorded after this clock moved.
    let deadline = ContinuousClock.now + .seconds(20)
    while ContinuousClock.now < deadline {
        retryClock.advance(10)
        await uploader.uploadPathArtifacts()
        if try FileManager.default.contentsOfDirectory(atPath: traceDirectory.path).isEmpty { break }
        try await Task.sleep(for: .milliseconds(5))
    }
    await uploader.stop()
    #expect(try FileManager.default.contentsOfDirectory(atPath: traceDirectory.path).isEmpty)
}
private actor PathReceiptSink {
    private var valid = false
    private let withClock: Bool
    init(withClock: Bool = false) { self.withClock = withClock }
    var count = 0
    func accept() { valid = true }
    func receipt(_ chunk: RemotePathChunk) -> RemotePathArtifactReceipt {
        count += 1
        let now = ProcessInfo.processInfo.systemUptime
        let clock: RemotePathArtifactReceipt.ServerClock? = withClock
            ? .init(s2: now, s3: now, node: String(repeating: "a", count: 64)) : nil
        return .init(clock: clock, ok: true, epoch: valid ? chunk.epoch : UUID().uuidString, index: chunk.index)
    }
}

@Test(arguments: ["timeout", "http400", "malformed", "wrongRole"])
func remotePathFailureDoesNotBlockAnotherFileOrRetryEveryTick(_ failure: String) async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let sid = UUID().uuidString.lowercased(), owner = UUID().uuidString.lowercased()
    let traces = directory.appendingPathComponent("path-artifacts")
    try FileManager.default.createDirectory(at: traces, withIntermediateDirectories: true)
    let epoch = UUID().uuidString.lowercased()
    for index in 0..<2 {
        let chunk = RemotePathChunk(schema: 1, sessionID: sid, epoch: epoch, role: failure == "wrongRole" && index == 0 ? "controller" : "host", index: index,
            createdAt: Date().timeIntervalSince1970, sdk: "144.7559.11", events: [], dropped: 0,
            writeFailures: 0, terminal: true, packetEventsAvailable: false)
        let data = failure == "malformed" && index == 0 ? Data("{".utf8) : try JSONEncoder().encode(chunk)
        try data.write(to: traces.appendingPathComponent("\(sid)-\(epoch)-\(index).json"))
    }
    let sink = FailingPathSink(permanent: failure == "http400")
    let journal = directory.appendingPathComponent("journal.jsonl")
    let uploader = RemoteDiagnosticUploader(role: .host, baseURL: URL(string: "https://unused.test")!, directory: directory, journalURL: journal, mediaActivity: RemoteMediaActivity())
    await uploader.bind(sessionID: sid, ownerID: owner)
    await uploader.startHost(scope: { owner }, upload: { _, _, _ in [] }, pathUpload: { _, _, chunk in
        try await sink.receive(chunk)
    })
    for _ in 0..<30 { await uploader.uploadPathArtifacts(); try await Task.sleep(for: .milliseconds(5)) }
    await uploader.stop()
    #expect(await sink.failed == (["malformed", "wrongRole"].contains(failure) ? 0 : 1))
    #expect(await sink.accepted == 1)
    let events = try String(contentsOf: journal, encoding: .utf8).split(separator: "\n")
    #expect(events.count == 1)
    #expect(events[0].contains("artifactUpload"))
    #expect(try FileManager.default.contentsOfDirectory(atPath: traces.path).filter { $0.hasSuffix(".json") }.count == 1)
}
private actor FailingPathSink {
    let permanent: Bool
    init(permanent: Bool) { self.permanent = permanent }
    var failed = 0
    var accepted = 0
    func receive(_ chunk: RemotePathChunk) throws -> RemotePathArtifactReceipt {
        if chunk.index == 0 {
            failed += 1
            if permanent { throw RemoteDiagnosticUploadFailure(statusCode: 400) }
            throw URLError(.timedOut)
        }
        accepted += 1
        return .init(clock: nil, ok: true, epoch: chunk.epoch, index: chunk.index)
    }
}

private final class PathRetryClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value: TimeInterval = 100
    var now: TimeInterval { lock.withLock { value } }
    func advance(_ seconds: TimeInterval) { lock.withLock { value += seconds } }
}

@Test func artifactRetryDistinguishesPermanentAuthAndTransientFailures() {
    var retry = RemotePathUploadRetry()
    let permanent = retry.failed("bad", error: RemoteDiagnosticUploadFailure(statusCode: 400), now: 100)
    #expect(permanent.delay == 86400)
    #expect(!retry.canAttempt("bad", now: 101))
    #expect(retry.canAttempt("good", now: 101))
    for attempt in 1...10 {
        let result = retry.failed("transient", error: URLError(.timedOut), now: 100)
        #expect(result.attempt == attempt)
        #expect(result.delay >= 5 && result.delay <= 300)
    }
    _ = retry.failed("auth", error: RemoteDiagnosticUploadFailure(statusCode: 401), now: 100)
    #expect(!retry.canAttempt("good", now: 129))
    #expect(retry.canAttempt("good", now: 130))
    _ = retry.failed("quota", error: RemoteDiagnosticUploadFailure(statusCode: 429, retryAfter: "120"), now: 200)
    #expect(!retry.canAttempt("good", now: 319))
    #expect(retry.canAttempt("good", now: 320))
    retry.retain(["bad"])
    #expect(retry.entries.count == 1)
}

@Test func artifactRetryAfterIsBoundedAndDoesNotAcceptNonFiniteAdvice() {
    #expect(RemoteDiagnosticUploadFailure(statusCode: 429, retryAfter: "infinity").retryAfterSeconds == nil)
    #expect(RemoteDiagnosticUploadFailure(statusCode: 429, retryAfter: "NaN").retryAfterSeconds == nil)
    #expect(RemoteDiagnosticUploadFailure(statusCode: 429, retryAfter: "999999").retryAfterSeconds == 3600)
    #expect(RemoteDiagnosticUploadFailure(statusCode: 429, retryAfter: "Thu, 01 Jan 1970 00:02:00 GMT", now: Date(timeIntervalSince1970: 0)).retryAfterSeconds == 120)
}

@Test func activeMediaKeepsPreviousSessionArtifactsLocalThenResumesExactReceipts() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let sessionID = UUID().uuidString.lowercased(), ownerID = UUID().uuidString.lowercased()
    let traces = directory.appendingPathComponent("path-artifacts")
    let trace = try #require(RemotePathTrace(sessionID: sessionID, role: "host", directory: traces))
    trace.record("encoderOutput", values: ["rtp": 1])
    trace.stop()
    trace.flushForTesting()
    let activity = RemoteMediaActivity()
    let media = activity.begin()
    let sink = PathReceiptSink()
    await sink.accept()
    let uploader = RemoteDiagnosticUploader(role: .host, baseURL: URL(string: "https://unused.test")!,
        directory: directory, mediaActivity: activity)
    await uploader.bind(sessionID: sessionID, ownerID: ownerID)
    await uploader.startHost(scope: { ownerID }, upload: { _, _, _ in [] }, pathUpload: { _, _, chunk in
        await sink.receipt(chunk)
    })
    await uploader.uploadPathArtifacts()
    #expect(await sink.count == 0)
    #expect(try FileManager.default.contentsOfDirectory(atPath: traces.path).count == 1)
    media.end()
    for _ in 0..<100 {
        await uploader.uploadPathArtifacts()
        if await sink.count > 0 { break }
        try await Task.sleep(for: .milliseconds(5))
    }
    await uploader.stop()
    #expect(await sink.count == 1)
    #expect(try FileManager.default.contentsOfDirectory(atPath: traces.path).isEmpty)
}

@Test func activeMediaStillMeasuresClocksWithoutUploadingFrameEvents() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let sessionID = UUID().uuidString.lowercased(), ownerID = UUID().uuidString.lowercased()
    let traces = directory.appendingPathComponent("path-artifacts")
    let trace = try #require(RemotePathTrace(sessionID: sessionID, role: "host", directory: traces))
    trace.record("encoderOutput", values: ["rtp": 1])
    trace.flushForTesting() // Frame chunk plus one tiny clock probe.
    trace.stop()
    trace.flushForTesting()
    let activity = RemoteMediaActivity()
    let media = activity.begin()
    defer { media.end() }
    let sink = PathReceiptSink(withClock: true)
    await sink.accept()
    let uploader = RemoteDiagnosticUploader(role: .host, baseURL: URL(string: "https://unused.test")!,
        directory: directory, mediaActivity: activity)
    await uploader.bind(sessionID: sessionID, ownerID: ownerID)
    await uploader.startHost(scope: { ownerID }, upload: { _, _, _ in [] }, pathUpload: { _, _, chunk in
        #expect(chunk.events.isEmpty && !chunk.terminal)
        return await sink.receipt(chunk)
    })
    for _ in 0..<100 {
        await uploader.uploadPathArtifacts()
        if await sink.count > 0 { break }
        try await Task.sleep(for: .milliseconds(5))
    }
    await uploader.stop()
    let retained = try FileManager.default.contentsOfDirectory(at: traces, includingPropertiesForKeys: nil)
        .map { try JSONDecoder().decode(RemotePathChunk.self, from: Data(contentsOf: $0)) }
    #expect(await sink.count == 1)
    #expect(retained.filter { $0.clock != nil }.count == 1)
    #expect(retained.contains { !$0.events.isEmpty })
    #expect(retained.contains { $0.clock == nil && $0.terminal })
}
