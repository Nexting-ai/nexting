#if os(macOS)
import AVFoundation
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

@Test(.serialized, .enabled(if: ProcessInfo.processInfo.environment["NEXTING_AUDIO_LOOPBACK"] == "1"), arguments: ["direct", "relay-udp", "relay-tcp"])
func nativeSystemAudioReachesReceiverAndSurvivesIceRestart(path: String) async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("nexting-audio-\(UUID().uuidString)")
    let network = RemoteCellularNetworkState()
    network.update(usesCellular: path != "direct")
    let servers: [RemoteICEServer]
    if path == "direct" { servers = [] } else {
        let port = try #require(ProcessInfo.processInfo.environment["NEXTING_AUDIO_TURN_PORT"])
        let transport = path == "relay-udp" ? "udp" : "tcp"
        servers = [.init(urls: ["turn:127.0.0.1:\(port)?transport=\(transport)"], username: "audio-test", credential: "local-test-only")]
    }
    let host = NativeWebRTCEngine(outgoingVideoProfile: .balanced, sendsSystemAudio: true,
        diagnosticJournal: .init(url: directory.appendingPathComponent("host.jsonl")))
    let receiver = NativeWebRTCEngine(cellularNetworkState: network, diagnosticJournal: .init(url: directory.appendingPathComponent("receiver.jsonl")))
    let generation = RemoteConnectionGeneration(rawValue: UUID().uuidString)
    await host.setEventHandler { event in
        if case .localCandidate(_, let candidate) = event { Task { try? await receiver.addRemoteCandidate(candidate) } }
    }
    await receiver.setEventHandler { event in
        if case .localCandidate(_, let candidate) = event { Task { try? await host.addRemoteCandidate(candidate) } }
    }
    do {
        try await host.configure(iceServers: servers, generation: generation)
        try await receiver.configure(iceServers: servers, generation: generation)
        try await host.addAudioTransceiver(direction: .sendOnly)
        try await receiver.addAudioTransceiver(direction: .receiveOnly)
        let offer = try await host.makeDescription(type: .offer)
        #expect(offer.sdp.contains("m=audio"))
        #expect(offer.sdp.contains("opus/48000"))
        #expect(offer.sdp.contains("a=sendonly"))
        try await receiver.setRemoteDescription(offer)
        let answer = try await receiver.makeDescription(type: .answer)
        #expect(answer.sdp.contains("a=recvonly"))
        try await host.setRemoteDescription(answer)
        try await feedTone(host.systemAudioSource)
        let before = await receiver.audioReceipt()
        #expect(before.nonSilentFrames > 4_800)
        try await host.restartIce()
        let restart = try await host.makeDescription(type: .offer)
        try await receiver.setRemoteDescription(restart)
        let secondAnswer = try await receiver.makeDescription(type: .answer)
        try await host.setRemoteDescription(secondAnswer)
        try await feedTone(host.systemAudioSource)
        let after = await receiver.audioReceipt()
        #expect(after.nonSilentFrames > before.nonSilentFrames + 4_800)
        if path != "direct" {
            let journal = try String(contentsOf: directory.appendingPathComponent("receiver.jsonl"), encoding: .utf8)
            struct Entry: Decodable { let record: WebRTCIceDiagnosticRecord }
            let records = try journal.split(separator: "\n").map { try JSONDecoder().decode(Entry.self, from: Data($0.utf8)).record }
            #expect(records.contains { $0.kind == "iceSummary" && $0.fields["candidateType"] == "relay" && $0.fields["dtlsState"] == "connected" })
        }
        print("Audio \(path) loopback non-silent frames: \(before.nonSilentFrames) before restart; \(after.nonSilentFrames) after restart")
    } catch {
        await host.close(); await receiver.close()
        throw error
    }
    await host.close(); await receiver.close()
}

@Test func audioScopeAbsentDoesNotOfferSystemAudio() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let host = NativeWebRTCEngine(outgoingVideoProfile: .balanced, sendsSystemAudio: false,
        diagnosticJournal: .init(url: root.appendingPathComponent("host.jsonl")))
    let controller = NativeWebRTCEngine(diagnosticJournal: .init(url: root.appendingPathComponent("controller.jsonl")))
    let generation = RemoteConnectionGeneration(rawValue: UUID().uuidString)
    do {
        try await host.configure(iceServers: [], generation: generation)
        try await controller.configure(iceServers: [], generation: generation)
        try await host.addVideoTransceiver(direction: .sendOnly)
        try await host.addAudioTransceiver(direction: .sendOnly)
        try await controller.addAudioTransceiver(direction: .receiveOnly)
        let offer = try await host.makeDescription(type: .offer)
        #expect(!offer.sdp.contains("m=audio"))
        try await controller.setRemoteDescription(offer)
        let answer = try await controller.makeDescription(type: .answer)
        #expect(!answer.sdp.contains("m=audio"))
    } catch {
        await host.close(); await controller.close()
        throw error
    }
    await host.close(); await controller.close()
}

private func feedTone(_ source: WebRTCSystemAudioSource) async throws {
    let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
    for tick in 0..<300 {
        let pcm = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480))
        pcm.frameLength = 480
        let samples = try #require(pcm.floatChannelData?[0])
        for i in 0..<480 { samples[i] = Float(sin(Double(tick * 480 + i) * 2 * .pi * 440 / 48_000)) * 0.1 }
        source.push(pcm)
        try await Task.sleep(for: .milliseconds(10))
    }
}
#endif
