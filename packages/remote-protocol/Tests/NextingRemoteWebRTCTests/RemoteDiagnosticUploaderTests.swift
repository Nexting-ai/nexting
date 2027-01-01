import Foundation
import Testing
@testable import NextingRemoteWebRTC

private let diagnosticSessionID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
private let diagnosticOwnerID = "11111111-2222-3333-4444-555555555555"
private let otherDiagnosticSessionID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"

@Suite(.serialized)
struct RemoteDiagnosticUploaderTests {
    @Test func exportsPresentationAndHostRenewalEvidence() throws {
        let fields = ["presentedFps": "30", "firstFrameMs": "2200", "maxFrameGapMs": "43",
                      "renewalStage": "2", "renewalMs": "100", "renewalTimeout": "0",
                      "encoderCallMaxMs": "650", "encoderCallTotalMs": "1500",
                      "encoderCallSamples": "12", "encoderPrepareTotalMs": "0.04"]
        let now = Date().timeIntervalSince1970
        let entry = WebRTCIceDiagnosticEntry(timestamp: now, uptime: 1, peer: "controller", generation: diagnosticSessionID,
            record: .init(kind: "connection", fields: fields))
        let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
        #expect(Set(event.fields.keys) == Set(fields.keys))
    }

    @Test func exportsStartupQueueAndRoomMeasurements() throws {
        let fields = ["serverQueueMs": "5000", "serverSocketReceivedAtMs": "12345", "signalWriteMs": "2",
                      "startupPingMs": "100", "roomAcquireReason": "warming", "roomWarmState": "handshaking",
                      "roomCredentialMs": "300", "dtlsState": "connecting", "secret": "must-not-export"]
        let now = Date().timeIntervalSince1970
        let entry = WebRTCIceDiagnosticEntry(timestamp: now, uptime: 1, peer: "controller", generation: diagnosticSessionID,
            record: .init(kind: "connection", fields: fields))
        let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
        #expect(event.fields.count == fields.count - 1)
        #expect(event.fields["secret"] == nil)
    }

    @Test func exportsOnlyNumericAndEnumeratedFields() throws {
        let entry = WebRTCIceDiagnosticEntry(timestamp: Date().timeIntervalSince1970, uptime: 12,
            peer: "controller", generation: diagnosticSessionID,
            record: .init(kind: "media", fields: ["decoded": "0", "jitterMs": "NaN", "path": "relay", "address": "10.0.0.1", "input": "secret"]))
        let exported = try #require(RemoteDiagnosticExport.event(entry, now: Date().timeIntervalSince1970))
        let text = String(data: try JSONEncoder().encode(exported), encoding: .utf8)!
        #expect(exported.id.count == 64); #expect(exported.fields.count == 2)
        #expect(!text.contains("secret")); #expect(!text.contains("10.0.0.1")); #expect(!text.contains("NaN"))
        #expect(RemoteDiagnosticExport.event(entry, now: entry.timestamp + 8 * 86400) == nil)
        #expect(RemoteDiagnosticExport.event(.init(timestamp: entry.timestamp, uptime: 1, peer: "controller", generation: diagnosticSessionID,
            record: .init(kind: "candidate", fields: ["port": "5000"])), now: entry.timestamp) == nil)
    }

    @Test func exportsMediaPathDowngradeEvidence() throws {
        let now = Date().timeIntervalSince1970
        let entry = WebRTCIceDiagnosticEntry(
            timestamp: now, uptime: 12, peer: "controller", generation: diagnosticSessionID,
            record: .init(kind: "connection", fields: [
                "mediaPathDowngrade": "1", "fromPath": "relay", "toPath": "tcpFallback"
            ])
        )
        let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
        #expect(event.fields["mediaPathDowngrade"] != nil)
        #expect(event.fields["fromPath"] != nil)
        #expect(event.fields["toPath"] != nil)
    }

    @Test func exportsAgentResolutionEvidence() throws {
        let now = Date().timeIntervalSince1970
        let fields = ["engine": "codex", "resolutionOutcome": "targetChanged", "resolutionStep": "foreground_not_codex",
                      "abandonReason": "input", "cancelInput": "pointer.button", "elapsedMs": "35",
                      "resolutionAttempt": "1", "replyMs": "120", "sessionId": "must-not-export"]
        let entry = WebRTCIceDiagnosticEntry(timestamp: now, uptime: 12, peer: "controller",
            generation: diagnosticSessionID, record: .init(kind: "agentResolution", fields: fields))
        let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
        #expect(event.fields.count == fields.count - 1)
        #expect(event.fields["sessionId"] == nil)
        let released = WebRTCIceDiagnosticEntry(timestamp: now, uptime: 12, peer: "controller",
            generation: diagnosticSessionID, record: .init(kind: "agentResolution", fields: ["cancelInput": "input.releasedState"]))
        #expect(RemoteDiagnosticExport.event(released, now: now) == nil)
    }

    @Test func exportsDirectTransportDisconnectEvidence() throws {
        let now = Date().timeIntervalSince1970
        let entry = WebRTCIceDiagnosticEntry(
            timestamp: now, uptime: 12, peer: diagnosticOwnerID, generation: diagnosticSessionID,
            record: .init(kind: "connection", fields: ["transportDisconnected": "1"])
        )

        let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
        #expect(event.fields["transportDisconnected"] != nil)
    }

    @Test func targetedFlushOnlyUploadsTheSessionBeingTornDown() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let journal = folder.appendingPathComponent("journal.jsonl")
        let now = Date().timeIntervalSince1970
        let entries = [
            WebRTCIceDiagnosticEntry(timestamp: now, uptime: 1, peer: "controller", generation: diagnosticSessionID,
                record: .init(kind: "media", fields: ["relayHealthDegraded": "1", "relayHealthDegradedSamples": "6", "relayHealthRestart": "1"])),
            WebRTCIceDiagnosticEntry(timestamp: now, uptime: 2, peer: "controller", generation: otherDiagnosticSessionID,
                record: .init(kind: "media", fields: ["decoded": "1"]))
        ]
        var data = Data()
        for entry in entries { data.append(try JSONEncoder().encode(entry)); data.append(10) }
        try data.write(to: journal)
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [DiagnosticURLProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        DiagnosticURLProtocol.reset(status: 200)
        let uploader = RemoteDiagnosticUploader(role: .controller, baseURL: URL(string: "https://diagnostic.test")!,
            directory: folder, journalURL: journal, session: session, mediaActivity: RemoteMediaActivity())
        await uploader.bind(sessionID: diagnosticSessionID, ownerID: diagnosticOwnerID)
        await uploader.bind(sessionID: otherDiagnosticSessionID, ownerID: diagnosticOwnerID)
        await uploader.start { .init(ownerID: diagnosticOwnerID, token: "test-only-token", deviceID: "test-device") }
        await uploader.flush(sessionID: diagnosticSessionID)
        await uploader.stop()
        #expect(DiagnosticURLProtocol.count == 1)
        let saved = try JSONDecoder().decode([RemoteDiagnosticUploader.Binding].self,
            from: Data(contentsOf: folder.appendingPathComponent("controller.json")))
        #expect(saved.first(where: { $0.sessionID == diagnosticSessionID })?.acknowledged.count == 1)
        #expect(saved.first(where: { $0.sessionID == otherDiagnosticSessionID })?.acknowledged.isEmpty == true)
    }

    @Test func drainsBacklogAcrossBatchesWithoutReuploadingAcknowledgedEvents() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let journal = folder.appendingPathComponent("journal.jsonl")
        let now = Date().timeIntervalSince1970
        var bytes = Data()
        for n in 0..<1600 {
            let entry = WebRTCIceDiagnosticEntry(timestamp: now, uptime: Double(n), peer: "controller",
                generation: diagnosticSessionID, record: .init(kind: "controllerStartup",
                    fields: ["stage": "video.firstFramePresented", "elapsedMs": String(n)]))
            let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
            if case .text(let stage) = event.fields["stage"] { #expect(stage == "video.firstFramePresented") }
            else { Issue.record("startup stage must survive export") }
            bytes.append(try JSONEncoder().encode(entry)); bytes.append(10)
        }
        try bytes.write(to: journal)
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [DiagnosticURLProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        DiagnosticURLProtocol.reset(status: 200)
        let uploader = RemoteDiagnosticUploader(role: .controller, baseURL: URL(string: "https://diagnostic.test")!, directory: folder, journalURL: journal, session: session, mediaActivity: RemoteMediaActivity())
        await uploader.bind(sessionID: diagnosticSessionID, ownerID: diagnosticOwnerID)
        await uploader.start { .init(ownerID: diagnosticOwnerID, token: "test-only-token", deviceID: "test-device") }
        var saved: [RemoteDiagnosticUploader.Binding] = []
        for _ in 0..<40 {
            await uploader.flush()
            try await Task.sleep(for: .milliseconds(10))
            saved = try JSONDecoder().decode([RemoteDiagnosticUploader.Binding].self, from: Data(contentsOf: folder.appendingPathComponent("controller.json")))
            if saved.first?.acknowledged.count == 1600 { break }
        }
        #expect(saved.first?.acknowledged.count == 1600)
        let count = DiagnosticURLProtocol.count
        await uploader.flush(); await uploader.stop()
        #expect(count == 50); #expect(DiagnosticURLProtocol.count == count)
    }

    @Test func failedUploadRetainsEvidenceAndRestartAcknowledgesOnlyBoundOwner() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let journal = folder.appendingPathComponent("journal.jsonl")
        let entry = WebRTCIceDiagnosticEntry(timestamp: Date().timeIntervalSince1970, uptime: 12,
            peer: "controller", generation: diagnosticSessionID,
            record: .init(kind: "media", fields: ["decoded": "0", "path": "relay"]))
        var bytes = try JSONEncoder().encode(entry); bytes.append(10); try bytes.write(to: journal)
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [DiagnosticURLProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        DiagnosticURLProtocol.reset(status: 503)
        let first = RemoteDiagnosticUploader(role: .controller, baseURL: URL(string: "https://diagnostic.test")!, directory: folder, journalURL: journal, session: session, mediaActivity: RemoteMediaActivity())
        await first.bind(sessionID: diagnosticSessionID, ownerID: diagnosticOwnerID)
        await first.start { .init(ownerID: diagnosticOwnerID, token: "test-only-token", deviceID: "test-device") }
        for _ in 0..<100 {
            if DiagnosticURLProtocol.count > 0 { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        await first.stop()
        try await Task.sleep(for: .milliseconds(20))
        #expect(DiagnosticURLProtocol.count == 1)
        let persisted = try JSONDecoder().decode([RemoteDiagnosticUploader.Binding].self, from: Data(contentsOf: folder.appendingPathComponent("controller.json")))
        #expect(persisted.first?.acknowledged.isEmpty == true)
        let restored = RemoteDiagnosticUploader(role: .controller, baseURL: URL(string: "https://diagnostic.test")!, directory: folder, journalURL: journal, session: session, mediaActivity: RemoteMediaActivity())
        await restored.start { .init(ownerID: "99999999-2222-3333-4444-555555555555", token: "other-account", deviceID: "test-device") }
        await restored.flush(); await restored.stop()
        #expect(DiagnosticURLProtocol.count == 1)
        DiagnosticURLProtocol.reset(status: 200)
        await restored.start { .init(ownerID: diagnosticOwnerID, token: "test-only-token", deviceID: "test-device") }
        for _ in 0..<100 {
            let saved = try JSONDecoder().decode([RemoteDiagnosticUploader.Binding].self, from: Data(contentsOf: folder.appendingPathComponent("controller.json")))
            if saved.first?.acknowledged.count == 1 { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        await restored.flush(); await restored.stop()
        #expect(DiagnosticURLProtocol.count == 1)
        let saved = try JSONDecoder().decode([RemoteDiagnosticUploader.Binding].self, from: Data(contentsOf: folder.appendingPathComponent("controller.json")))
        #expect(saved.first?.acknowledged.count == 1)
    }
    @Test func malformedBatchDoesNotBlockLaterEvidenceOrPretendAcknowledgement() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let journal = folder.appendingPathComponent("journal.jsonl")
        var bytes = Data()
        for i in 0..<33 {
            let entry = WebRTCIceDiagnosticEntry(timestamp: Date().timeIntervalSince1970, uptime: Double(i),
                peer: diagnosticOwnerID, generation: diagnosticSessionID,
                record: .init(kind: "media", fields: ["fps": String(i)]))
            bytes.append(try JSONEncoder().encode(entry)); bytes.append(10)
        }
        try bytes.write(to: journal)
        let sink = RejectingDiagnosticSink()
        let uploader = RemoteDiagnosticUploader(role: .host, baseURL: URL(string: "https://unused.test")!,
            directory: folder, journalURL: journal, mediaActivity: RemoteMediaActivity())
        await uploader.bind(sessionID: diagnosticSessionID, ownerID: diagnosticOwnerID)
        await uploader.startHost(scope: { diagnosticOwnerID }, upload: { _, _, batch in try await sink.receive(batch) })
        for _ in 0..<5 { await uploader.flush(); try await Task.sleep(for: .milliseconds(20)) }
        await uploader.stop()
        #expect(await sink.successes == 1)
        #expect(await sink.failures == 1)
        let saved = try JSONDecoder().decode([RemoteDiagnosticUploader.Binding].self,
            from: Data(contentsOf: folder.appendingPathComponent("host.json")))
        #expect(saved.first?.acknowledged.count == 1)
        #expect(try Data(contentsOf: journal) == bytes)
        let restored = RemoteDiagnosticUploader(role: .host, baseURL: URL(string: "https://unused.test")!,
            directory: folder, journalURL: journal, mediaActivity: RemoteMediaActivity())
        await restored.startHost(scope: { diagnosticOwnerID }, upload: { _, _, batch in try await sink.receive(batch) })
        await restored.flush()
        try await Task.sleep(for: .milliseconds(20))
        await restored.stop()
        #expect(await sink.failures == 1)
        #expect(await sink.successes == 1)
    }

    @Test func backgroundHostUploadsWithoutUserJWTAndAcknowledgesOnlyItsScope() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let journal = folder.appendingPathComponent("journal.jsonl")
        let entry = WebRTCIceDiagnosticEntry(timestamp: Date().timeIntervalSince1970, uptime: 1,
            peer: diagnosticOwnerID, generation: diagnosticSessionID,
            record: .init(kind: "adaptation", fields: ["freshTotal": "30", "replayTotal": "0"]))
        var data = try JSONEncoder().encode(entry); data.append(10); try data.write(to: journal)
        let sink = DiagnosticHostSink()
        let uploader = RemoteDiagnosticUploader(role: .host, baseURL: URL(string: "https://unused.test")!,
            directory: folder, journalURL: journal, mediaActivity: RemoteMediaActivity())
        await uploader.bind(sessionID: diagnosticSessionID, ownerID: diagnosticOwnerID)
        await uploader.startHost(scope: { diagnosticOwnerID }, upload: { sessionID, hostID, batch in
            #expect(sessionID == diagnosticSessionID); #expect(hostID == diagnosticOwnerID)
            #expect(batch.role == .host)
            return await sink.receive(batch)
        })
        var saved: [RemoteDiagnosticUploader.Binding] = []
        for _ in 0..<100 {
            await uploader.flush()
            saved = try JSONDecoder().decode([RemoteDiagnosticUploader.Binding].self,
                from: Data(contentsOf: folder.appendingPathComponent("host.json")))
            if saved.first?.acknowledged.count == 1 { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        await uploader.flush(); await uploader.stop()
        #expect(await sink.count == 1)
        #expect(saved.first?.acknowledged.count == 1)
    }

}

private final class DiagnosticURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var requests = 0
    nonisolated(unsafe) private static var status = 503
    static var count: Int { lock.withLock { requests } }
    static func reset(status: Int) { lock.withLock { requests = 0; self.status = status } }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let code = Self.lock.withLock { Self.requests += 1; return Self.status }
        var data = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }; data.append(buffer, count: count)
            }
        }
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let events = body?["events"] as? [[String: Any]] ?? []
        #expect(request.value(forHTTPHeaderField: "X-Device-Id") == "test-device")
        #expect(data.count <= 65536)
        let response = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: ["ok": code == 200, "accepted": events.compactMap { $0["id"] as? String }]))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private actor DiagnosticHostSink {
    private(set) var count = 0
    func receive(_ batch: RemoteDiagnosticBatch) -> [String] {
        count += 1
        return batch.events.map(\.id) + [String(repeating: "f", count: 64)]
    }
}


@Test func answerWriteMilestonesSurviveNumericDiagnosticExport() throws {
    let now = Date().timeIntervalSince1970
    for stage in ["signal.credentialRequested", "webrtc.peerPreparationStarted", "webrtc.peerPreparationFinished", "webrtc.answerPrepared", "webrtc.answerWriteStarted", "webrtc.answerSent", "signal.answerAccepted"] {
        let entry = WebRTCIceDiagnosticEntry(timestamp: now, uptime: 1,
            peer: "controller", generation: diagnosticSessionID,
            record: .init(kind: "controllerStartup", fields: ["stage": stage, "elapsedMs": "100"]))
        let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
        guard case .text(let exported) = event.fields["stage"] else {
            Issue.record("stage missing from export"); continue
        }
        #expect(exported == stage)
    }
}

@Test func rendererAndHandshakeMetricsAreExportedWithoutNetworkIdentity() throws {
    let now = Date().timeIntervalSince1970
    for (kind, fields) in [
        ("media", ["sentFrames": "30", "sentPackets": "120", "receivedPackets": "110", "retransmittedPackets": "10", "nacksReceived": "2", "nacksSent": "1", "receiverReportAgeMs": "420", "mediaRttMs": "300"]),
        ("presentation", ["renderSamples": "2", "decodeToDrawMs": "25", "drawSubmitMs": "3", "submitToCallbackMs": "16", "callbackToMainMs": "5"]),
        ("media", ["refreshRequested": "1", "videoStalled": "1", "receivedFrames": "0", "relayRefreshPending": "1", "relayRefreshAppliedTotal": "2", "relayRefreshSuppressedTotal": "3", "relayRefreshExpiredTotal": "4", "relayRefreshCancelledTotal": "5"]),
        ("adaptation", ["keyframeOutputTotal": "3", "refreshRequestTotal": "2"]),
        ("connection", ["answerApplyMs": "20", "signalReceiptMs": "30", "signalReceiptTimeout": "1", "videoRecoveryTimeout": "1", "socketOpenMs": "200", "dnsMs": "3", "connectMs": "20", "tlsMs": "30", "reusedConnection": "0"])
    ] {
        var raw = fields; raw["url"] = "wss://private.invalid/?token=secret"
        if kind == "presentation" {
            raw["displaySamples"] = "2"
            raw["submitToDisplayMs"] = "12"
            raw["displayToCallbackMs"] = "4"
            raw["submitToDisplayMaxMs"] = "15"
            raw["displayToCallbackMaxMs"] = "6"
        }
        let entry = WebRTCIceDiagnosticEntry(timestamp: now, uptime: 1,
            peer: "controller", generation: diagnosticSessionID, record: .init(kind: kind, fields: raw))
        let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
        #expect(Set(event.fields.keys) == Set(fields.keys))
    }
}

@Test func newConnectionEvidenceExportsOnlySafeFields() throws {
    for kind in ["iceSummary", "candidate", "candidateError", "signalFailure", "state"] {
        let entry = WebRTCIceDiagnosticEntry(timestamp: Date().timeIntervalSince1970, uptime: 1,
            peer: "controller", generation: diagnosticSessionID, record: .init(kind: kind,
            fields: ["localCandidates": "0", "errorCode": "701", "protocol": "udp", "address": "203.0.113.1", "sdp": "SECRET", "errorText": "SECRET"]))
        let result = try #require(RemoteDiagnosticExport.event(entry, now: entry.timestamp))
        let json = String(decoding: try JSONEncoder().encode(result), as: UTF8.self)
        #expect(result.fields.count == 3)
        #expect(!json.contains("SECRET") && !json.contains("203.0.113.1"))
    }
}

@Test func artifactFailureCanBeReadFromCloudWithoutRawErrorText() throws {
    let now = Date().timeIntervalSince1970
    let entry = WebRTCIceDiagnosticEntry(timestamp: now, uptime: 1, peer: "controller", generation: diagnosticSessionID,
        record: .init(kind: "artifactUpload", fields: ["httpStatus": "400", "retrySeconds": "86400", "attempt": "1", "reason": "secret response body"]))
    let event = try #require(RemoteDiagnosticExport.event(entry, now: now))
    #expect(event.fields["httpStatus"] != nil)
    #expect(event.fields["retrySeconds"] != nil)
    #expect(event.fields["reason"] == nil)
}

private actor RejectingDiagnosticSink {
    var successes = 0
    var failures = 0
    func receive(_ batch: RemoteDiagnosticBatch) throws -> [String] {
        if batch.events.count > 1 { failures += 1; throw RemoteDiagnosticUploadFailure(statusCode: 400) }
        successes += 1
        return batch.events.map(\.id)
    }
}
