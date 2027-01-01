import CoreVideo
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private final class DiagnosticLoopbackFrames: @unchecked Sendable {
    private let lock = NSLock()
    private var timestamps: [UInt32] = []
    func append(_ timestamp: UInt32) { lock.withLock { timestamps.append(timestamp) } }
    var values: [UInt32] { lock.withLock { timestamps } }
}

/// Isolated real SDK transport: no screen capture, input injection, STUN or TURN.
/// Opt-in keeps network/native codec work out of pure policy test runs.
@Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_DIAGNOSTIC_PROBE_DIRECTORY"] != nil))
func nativeDiagnosticLoopbackProducesFrameAndCapabilityEvidence() async throws {
    let directory = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["NEXTING_DIAGNOSTIC_PROBE_DIRECTORY"]))
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let frames = DiagnosticLoopbackFrames()
    let sender = NativeWebRTCEngine(outgoingVideoProfile: .balanced, diagnosticJournal: .init(url: directory.appendingPathComponent("host-ice.jsonl")))
    // This direct loopback represents Wi-Fi; cellular is exercised with real
    // authenticated TURN in NativeAnswerPoolTests.
    let receiver = NativeWebRTCEngine(onFrame: { frames.append($0.metadata.rtpTimestamp) }, diagnosticJournal: .init(url: directory.appendingPathComponent("controller-ice.jsonl")))
    let generation = RemoteConnectionGeneration(rawValue: UUID().uuidString.lowercased())
    await sender.setEventHandler { event in
        if case .localCandidate(_, let candidate) = event {
            Task { try? await receiver.addRemoteCandidate(candidate) }
        }
    }
    await receiver.setEventHandler { event in
        if case .localCandidate(_, let candidate) = event {
            Task { try? await sender.addRemoteCandidate(candidate) }
        }
    }
    var nativeEvents: [(String, Double, [String: Double])] = []
    var logBounds = (0.0, 0.0)
    do {
        try await sender.configure(iceServers: [], generation: generation)
        try await receiver.configure(iceServers: [], generation: generation)
        let logLower = ProcessInfo.processInfo.systemUptime
        let senderLog = await sender.startNativeDiagnosticLog(at: directory.appendingPathComponent("host.rtc"))
        let receiverLog = await receiver.startNativeDiagnosticLog(at: directory.appendingPathComponent("controller.rtc"))
        let logUpper = ProcessInfo.processInfo.systemUptime
        logBounds = (logLower, logUpper)
        try await sender.addVideoTransceiver(direction: .sendOnly)
        try await receiver.addVideoTransceiver(direction: .receiveOnly)
        let offer = try await sender.makeDescription(type: .offer)
        try await receiver.setRemoteDescription(offer)
        let answer = try await receiver.makeDescription(type: .answer)
        try await sender.setRemoteDescription(answer)
        for tick in 0..<180 {
        var storage: CVPixelBuffer?
        try #require(CVPixelBufferCreate(kCFAllocatorDefault, 640, 360, kCVPixelFormatType_32BGRA, nil, &storage) == kCVReturnSuccess)
        let pixels = try #require(storage)
            CVPixelBufferLockBaseAddress(pixels, [])
            if let address = CVPixelBufferGetBaseAddress(pixels) {
                memset(address, Int32(tick % 255), CVPixelBufferGetDataSize(pixels))
            }
            CVPixelBufferUnlockBaseAddress(pixels, [])
            sender.videoSource.push(pixelBuffer: pixels, timestampNs: Int64(DispatchTime.now().uptimeNanoseconds))
            try await Task.sleep(for: .milliseconds(33))
        }
        await sender.stopNativeDiagnosticLog()
        await receiver.stopNativeDiagnosticLog()
        if ProcessInfo.processInfo.environment["NEXTING_DIAGNOSTIC_WEBRTC_FRAMEWORK"] != nil {
            #expect(senderLog && receiverLog)
            for name in ["host.rtc", "controller.rtc"] {
                let data = try Data(contentsOf: directory.appendingPathComponent(name))
                try NativePacketLog.decode(data, startLower: logLower, startUpper: logUpper) { nativeEvents.append(($0,$1,$2)) }
            }
            #expect(nativeEvents.filter { $0.0 == "nativeRtpSend" }.count > 20)
            #expect(nativeEvents.filter { $0.0 == "nativeRtpReceive" }.count > 20)
            #expect(nativeEvents.contains { $0.0 == "nativeFrameMap" })
            let sanitized = nativeEvents.map { RemotePathEvent(stage: $0.0, time: $0.1, values: $0.2) }
            try JSONEncoder().encode(sanitized).write(to: directory.appendingPathComponent("native-sanitized.json"))
        }
        let values = frames.values
        #expect(values.count > 20)
        #expect(Set(values).count > 20)
        let receipt = ["sdk": "144.7559.11", "sessionID": generation.rawValue, "frames": String(values.count), "uniqueRtpTimestamps": String(Set(values).count), "hostPacketLogAvailable": String(senderLog), "controllerPacketLogAvailable": String(receiverLog), "nativeEvents": String(nativeEvents.count)]
        try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys]).write(to: directory.appendingPathComponent("receipt.json"))
        for (name, supported) in [("host.rtc", senderLog), ("controller.rtc", receiverLog)] {
            let url = directory.appendingPathComponent(name)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            #expect((try Data(contentsOf: url).count > 100) == supported)
        }
    } catch {
        await sender.close(); await receiver.close()
        throw error
    }
    await sender.close(); await receiver.close()
    try await Task.sleep(for: .milliseconds(100))
    let files = try FileManager.default.contentsOfDirectory(at: directory.appendingPathComponent("path-traces"), includingPropertiesForKeys: nil)
    let chunks = try files.filter { $0.pathExtension == "json" }.map { try JSONDecoder().decode(RemotePathChunk.self, from: Data(contentsOf: $0)) }.filter { $0.sessionID == generation.rawValue }
    let events = chunks.flatMap(\.events)
    #expect(events.filter { $0.stage == "encoderOutput" }.count > 20)
    #expect(events.filter { $0.stage == "decoderInput" }.count > 20)
    #expect(events.filter { $0.stage == "decoderOutput" }.count == frames.values.count)
    #expect(chunks.filter(\.terminal).count == 2)
    if !nativeEvents.isEmpty {
        let encoded = Set(chunks.filter { $0.role == "host" }.flatMap(\.events).filter { $0.stage == "encoderOutput" }.compactMap { $0.values["rtp"] })
        let mappings = nativeEvents.filter { $0.0 == "nativeFrameMap" }
        for event in nativeEvents where event.0 == "nativeRtpSend" {
            let mapping = try #require(mappings.first { $0.2["ssrc"] == event.2["ssrc"] })
            let wire = UInt32(try #require(event.2["rtp"]))
            let offset = UInt32(try #require(mapping.2["rtpOffset"]))
            #expect(encoded.contains(Double(wire &- offset)))
        }
        for (role, name) in [("host","host.rtc"),("controller","controller.rtc")] {
            let parent = try #require(chunks.first { $0.role == role })
            NativePacketLog.export(url: directory.appendingPathComponent(name), directory: directory.appendingPathComponent("path-traces"),
                sessionID: generation.rawValue, role: role, parentEpoch: parent.epoch, lower: logBounds.0, upper: logBounds.1)
        }
        try await Task.sleep(for: .milliseconds(200))
        let exported = try FileManager.default.contentsOfDirectory(at: directory.appendingPathComponent("path-traces"), includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }.map { try JSONDecoder().decode(RemotePathChunk.self, from: Data(contentsOf: $0)) }
        #expect(exported.filter { $0.parentEpoch != nil && $0.terminal }.count == 2)
        #expect(exported.filter { $0.parentEpoch != nil }.allSatisfy { $0.packetEventsAvailable && !$0.events.contains { $0.stage == "nativeLogFailure" } })
        #expect(!FileManager.default.fileExists(atPath: directory.appendingPathComponent("host.rtc").path))
    }
}
