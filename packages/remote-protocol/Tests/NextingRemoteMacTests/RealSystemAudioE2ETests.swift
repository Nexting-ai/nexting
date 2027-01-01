#if os(macOS)
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteMac
@testable import NextingRemoteWebRTC

/// Real ScreenCaptureKit system output (spoken by `say`) through the shipping
/// host capture, a video+audio peer and a receiving engine. Requires Screen
/// Recording permission and audible output, so it is opt-in like the loopback.
@Test(.serialized, .enabled(if: ProcessInfo.processInfo.environment["NEXTING_REAL_AUDIO_E2E"] == "1"),
      arguments: ["direct", "relay-udp", "relay-tcp"])
func realSystemAudioReachesControllerWithVideo(path: String) async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("nexting-real-audio-\(UUID().uuidString)")
    let network = RemoteCellularNetworkState()
    network.update(usesCellular: path != "direct")
    var servers: [RemoteICEServer] = []
    if path != "direct" {
        let port = try #require(ProcessInfo.processInfo.environment["NEXTING_AUDIO_TURN_PORT"])
        let transport = path == "relay-udp" ? "udp" : "tcp"
        servers = [.init(urls: ["turn:127.0.0.1:\(port)?transport=\(transport)"], username: "audio-test", credential: "local-test-only")]
    }
    let host = NativeWebRTCEngine(outgoingVideoProfile: .balanced, sendsSystemAudio: true,
        diagnosticJournal: .init(url: directory.appendingPathComponent("host.jsonl")))
    let receiver = NativeWebRTCEngine(cellularNetworkState: network,
        diagnosticJournal: .init(url: directory.appendingPathComponent("receiver.jsonl")))
    let generation = RemoteConnectionGeneration(rawValue: UUID().uuidString)
    await host.setEventHandler { event in
        if case .localCandidate(_, let candidate) = event { Task { try? await receiver.addRemoteCandidate(candidate) } }
    }
    await receiver.setEventHandler { event in
        if case .localCandidate(_, let candidate) = event { Task { try? await host.addRemoteCandidate(candidate) } }
    }
    let capture = HostSystemAudioCapture(source: host.systemAudioSource)
    do {
        try await host.configure(iceServers: servers, generation: generation)
        try await receiver.configure(iceServers: servers, generation: generation)
        try await host.addVideoTransceiver(direction: .sendOnly)
        try await host.addAudioTransceiver(direction: .sendOnly)
        try await receiver.addVideoTransceiver(direction: .receiveOnly)
        try await receiver.addAudioTransceiver(direction: .receiveOnly)
        try await receiver.setRemoteDescription(try await host.makeDescription(type: .offer))
        try await host.setRemoteDescription(try await receiver.makeDescription(type: .answer))
        await capture.start()
        try await Task.sleep(for: .seconds(2))
        let say = Process()
        say.executableURL = URL(fileURLWithPath: "/usr/bin/say")
        say.arguments = ["Nexting remote audio check, one two three four five six seven eight"]
        try say.run()
        try await Task.sleep(for: .seconds(6))
        let receipt = await receiver.audioReceipt()
        print("Real audio \(path): played \(receipt.frames) frames, \(receipt.nonSilentFrames) non-silent")
        #expect(receipt.nonSilentFrames > 9_600)

        struct Entry: Decodable { let record: WebRTCIceDiagnosticRecord }
        func audioRecords(_ name: String) throws -> [[String: String]] {
            let text = try String(contentsOf: directory.appendingPathComponent(name), encoding: .utf8)
            return try text.split(separator: "\n")
                .map { try JSONDecoder().decode(Entry.self, from: Data($0.utf8)).record }
                .filter { $0.kind == "audio" }.map(\.fields)
        }
        let sent = try audioRecords("host.jsonl")
        #expect(sent.contains { Int($0["audioSentPackets"] ?? "") ?? 0 > 0 })
        #expect(sent.contains { Int($0["audioCaptureNonSilentFrames"] ?? "") ?? 0 > 0 })
        let received = try audioRecords("receiver.jsonl")
        #expect(received.contains { Int($0["audioReceivedPackets"] ?? "") ?? 0 > 0 })
        #expect(received.contains { Int($0["audioPlayoutNonSilentFrames"] ?? "") ?? 0 > 0 })
    } catch {
        await capture.stop(); await host.close(); await receiver.close()
        throw error
    }
    await capture.stop(); await host.close(); await receiver.close()
}
#endif
