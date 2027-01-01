import CoreVideo
import CryptoKit
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private actor AnswerProbeEvents {
    var connected = false
    var received: [String: Data] = [:]
    var advertised: [RemoteICECandidate] = []
    func record(_ event: WebRTCPeerEngineEvent) {
        switch event {
        case .connected: connected = true
        case .receivedInput(_, let data, let channel): received[channel] = data
        case .localCandidate(_, let candidate): advertised.append(candidate)
        default: break
        }
    }
}

// Native candidates may arrive before setRemoteDescription completes. Preserve
// the same ordering as the product peer instead of losing early candidates.
private actor AnswerProbeCandidates {
    let target: NativeWebRTCEngine
    var ready = false
    var pending: [RemoteICECandidate] = []
    init(_ target: NativeWebRTCEngine) { self.target = target }
    func receive(_ event: WebRTCPeerEngineEvent) async throws {
        guard case .localCandidate(_, let candidate) = event else { return }
        if ready { try await target.addRemoteCandidate(candidate) }
        else { pending.append(candidate) }
    }
    func release() async throws {
        ready = true
        let candidates = pending
        pending = []
        for candidate in candidates { try await target.addRemoteCandidate(candidate) }
    }
}

private final class AnswerProbeFrames: @unchecked Sendable {
    private let lock = NSLock()
    private var times: [Double] = []
    func append() { lock.withLock { times.append(ProcessInfo.processInfo.systemUptime) } }
    var snapshot: [Double] { lock.withLock { times } }
}

/// Real pinned SDK + disposable authenticated coturn. Opt-in runner and native
/// build instructions are in the remote runbook; no device or Cloud is used.
@Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_ANSWER_PROBE"] != nil), arguments: ["udp", "tcp"])
func nativeAnswerConsumesPrewarmedTurnAllocation(transport: String) async throws {
    let environment = ProcessInfo.processInfo.environment
    let parent = URL(fileURLWithPath: try #require(environment["NEXTING_ANSWER_PROBE"]))
    let logURL = URL(fileURLWithPath: try #require(environment["NEXTING_TURN_PREWARM_LOG"]))
    let port = try #require(environment["NEXTING_TURN_PREWARM_PORT"].flatMap(Int.init))
    let secret = try #require(environment["NEXTING_TURN_PREWARM_SECRET"])
    let scope = UUID().uuidString
    let root = parent.appendingPathComponent(transport + "-" + scope)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let user = "\(Int(Date().timeIntervalSince1970) + 600):\(scope)"
    let key = SymmetricKey(data: Data(secret.utf8))
    let credential = Data(HMAC<Insecure.SHA1>.authenticationCode(for: Data(user.utf8), using: key)).base64EncodedString()
    let server = RemoteICEServer(urls: ["turn:127.0.0.1:\(port)?transport=\(transport)"], username: user, credential: credential)
    let frames = AnswerProbeFrames()
    let cellular = RemoteCellularNetworkState()
    cellular.update(usesCellular: true)
    let host = NativeWebRTCEngine(outgoingVideoProfile: .balanced, diagnosticJournal: .init(url: root.appendingPathComponent("host.jsonl")))
    let phone = NativeWebRTCEngine(cellularNetworkState: cellular, onFrame: { _ in frames.append() }, diagnosticJournal: .init(url: root.appendingPathComponent("phone.jsonl")))
    let generation = RemoteConnectionGeneration(rawValue: scope)
    let hostEvents = AnswerProbeEvents(), phoneEvents = AnswerProbeEvents()
    let toHost = AnswerProbeCandidates(host), toPhone = AnswerProbeCandidates(phone)
    await host.setEventHandler { event in
        await hostEvents.record(event)
        do { try await toPhone.receive(event) } catch { Issue.record(error) }
    }
    await phone.setEventHandler { event in
        await phoneEvents.record(event)
        do { try await toHost.receive(event) } catch { Issue.record(error) }
    }
    func log() throws -> String { try String(contentsOf: logURL, encoding: .utf8) }
    func allocations(_ text: String) -> Int {
        text.components(separatedBy: .newlines).filter {
            $0.contains("user <\(user)>") && $0.contains("ALLOCATE processed, success")
        }.count
    }
    func snapshot(_ name: String) throws {
        try Data(log().utf8).write(to: root.appendingPathComponent(name + ".log"))
    }
    func bothConnected() async -> Bool {
        let hostReady = await hostEvents.connected
        let phoneReady = await phoneEvents.connected
        return hostReady && phoneReady
    }
    let started = ProcessInfo.processInfo.systemUptime
    do {
        try await phone.configure(iceServers: [server], generation: generation)
        try await phone.addVideoTransceiver(direction: .receiveOnly)
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while try allocations(log()) == 0, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        try #require(try allocations(log()) > 0)
        // Let all interfaces finish prewarming before comparing allocation counts.
        try await Task.sleep(for: .milliseconds(200))
        try snapshot("01-prewarmed")
        try await host.configure(iceServers: [], generation: generation)
        try await host.addVideoTransceiver(direction: .sendOnly)
        try await host.openDataChannel(.init(label: "control", ordered: true, maximumRetransmits: nil))
        try await host.openDataChannel(.init(label: "motion", ordered: false, maximumRetransmits: 0))
        let offer = try await host.makeDescription(type: .offer)
        try await phone.setRemoteDescription(offer)
        try await toPhone.release()
        let before = try log()
        try snapshot("02-offer-applied")
        let answer = try await phone.makeDescription(type: .answer)
        #expect(answer.sdp.components(separatedBy: "\r\n").filter { $0.hasPrefix("a=candidate:") }.allSatisfy {
            RemoteLocalCandidatePolicy.shouldAdvertise(candidate: $0, relayOnly: true)
        })
        try await host.setRemoteDescription(answer)
        try await toHost.release()
        let connectionDeadline = ContinuousClock.now.advanced(by: .seconds(5))
        while await !bothConnected(), ContinuousClock.now < connectionDeadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        try #require(await hostEvents.connected)
        try #require(await phoneEvents.connected)
        let connectedMs = (ProcessInfo.processInfo.systemUptime - started) * 1_000
        try snapshot("03-answer-applied")
        #expect(try allocations(log()) == allocations(before), "Answer must consume the warmed allocation without allocating again")
        #expect(try !log().components(separatedBy: .newlines).contains {
            $0.contains("username=<\(user)>") && $0.contains("lifetime=0")
        }, "Answer must not release the warmed relay sockets")
        let advertised = await phoneEvents.advertised
        #expect(!advertised.isEmpty)
        #expect(advertised.allSatisfy { RemoteLocalCandidatePolicy.shouldAdvertise(candidate: $0.candidate, relayOnly: true) })
        for channel in ["control", "motion"] {
            try await phone.send(Data("phone-\(channel)".utf8), channel: channel)
            try await host.send(Data("host-\(channel)".utf8), channel: channel)
        }
        var returnedToCellularAt: Double?
        for tick in 0..<180 {
            if tick == 60 || tick == 90 {
                cellular.update(usesCellular: tick == 90)
                try await phone.updateNetworkPolicy(generation: generation)
                if tick == 90 { returnedToCellularAt = ProcessInfo.processInfo.systemUptime }
            }
            if tick == 120 {
                for channel in ["control", "motion"] {
                    #expect(await hostEvents.received[channel] == Data("phone-\(channel)".utf8))
                    #expect(await phoneEvents.received[channel] == Data("host-\(channel)".utf8))
                    try await phone.send(Data("phone-handoff-\(channel)".utf8), channel: channel)
                    try await host.send(Data("host-handoff-\(channel)".utf8), channel: channel)
                }
            }
            var storage: CVPixelBuffer?
            try #require(CVPixelBufferCreate(kCFAllocatorDefault, 640, 360, kCVPixelFormatType_32BGRA, nil, &storage) == kCVReturnSuccess)
            let pixels = try #require(storage)
            CVPixelBufferLockBaseAddress(pixels, [])
            if let address = CVPixelBufferGetBaseAddress(pixels) { memset(address, Int32(tick % 255), CVPixelBufferGetDataSize(pixels)) }
            CVPixelBufferUnlockBaseAddress(pixels, [])
            host.videoSource.push(pixelBuffer: pixels, timestampNs: Int64(DispatchTime.now().uptimeNanoseconds))
            try await Task.sleep(for: .milliseconds(33))
        }
        for channel in ["control", "motion"] {
            #expect(await hostEvents.received[channel] == Data("phone-handoff-\(channel)".utf8))
            #expect(await phoneEvents.received[channel] == Data("host-handoff-\(channel)".utf8))
        }
        let received = frames.snapshot
        #expect(received.count > 20)
        let handoff = try #require(returnedToCellularAt)
        #expect(received.filter { $0 > handoff }.count > 20,
                "Frames must keep arriving after returning to cellular")
        let elapsed = (received.last ?? started) - (received.first ?? started)
        let gap = zip(received, received.dropFirst()).map { $1 - $0 }.max() ?? 0
        let receipt: [String: Double] = ["connectedMs": connectedMs, "frames": Double(received.count),
            "firstFrameMs": ((received.first ?? started) - started) * 1_000,
            "receivedFps": elapsed > 0 ? Double(received.count - 1) / elapsed : 0,
            "maximumFrameGapMs": gap * 1_000]
        try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys]).write(to: root.appendingPathComponent("receipt.json"))
        // ICE's selected local type, not just advertised candidates, proves TURN.
        let journal = try String(contentsOf: root.appendingPathComponent("phone.jsonl"), encoding: .utf8)
        struct JournalEntry: Decodable { let record: WebRTCIceDiagnosticRecord }
        let records = try journal.split(separator: "\n").map {
            try JSONDecoder().decode(JournalEntry.self, from: Data($0.utf8)).record
        }
        #expect(records.contains {
            $0.kind == "iceSummary" && $0.fields["candidateType"] == "relay" && $0.fields["dtlsState"] == "connected"
        })
        #expect(records.filter { $0.kind == "configured" }.count == 1,
                "Interface changes must keep the existing peer")
    } catch {
        await host.setEventHandler { _ in }; await phone.setEventHandler { _ in }
        await host.close(); await phone.close(); throw error
    }
    await host.setEventHandler { _ in }; await phone.setEventHandler { _ in }
    await host.close(); await phone.close()
    try await Task.sleep(for: .milliseconds(200))
    try snapshot("04-closed")
}
