import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private actor CloseProbeEvents {
    var connected = false
    var failures: [String] = []
    func record(_ event: WebRTCPeerEngineEvent) {
        if case .connected = event { connected = true }
        if case .peerFailure(_, let code) = event { failures.append(code) }
    }
}

private actor CloseProbeCandidates {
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
        let buffered = pending
        pending = []
        for candidate in buffered { try await target.addRemoteCandidate(candidate) }
    }
}

/// Real SCTP stream closure, without HTTP or a signaling-close notification.
/// The other peer remains alive so an ICE failure cannot make this pass.
@Test
func nativeControlChannelCloseEndsSessionWithoutWaitingForIceFailure() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let host = NativeWebRTCEngine(diagnosticJournal: .init(url: root.appendingPathComponent("host.jsonl")))
    let controller = NativeWebRTCEngine(diagnosticJournal: .init(url: root.appendingPathComponent("controller.jsonl")))
    let hostEvents = CloseProbeEvents(), controllerEvents = CloseProbeEvents()
    let toHost = CloseProbeCandidates(host), toController = CloseProbeCandidates(controller)
    await host.setEventHandler { event in
        await hostEvents.record(event)
        do { try await toController.receive(event) } catch { Issue.record(error) }
    }
    await controller.setEventHandler { event in
        await controllerEvents.record(event)
        do { try await toHost.receive(event) } catch { Issue.record(error) }
    }
    do {
        let generation = RemoteConnectionGeneration(rawValue: UUID().uuidString)
        try await host.configure(iceServers: [], generation: generation)
        try await controller.configure(iceServers: [], generation: generation)
        for label in ["control", "motion", "agent-context"] {
            try await host.openDataChannel(.init(label: label, ordered: true, maximumRetransmits: nil))
        }
        try await controller.setRemoteDescription(host.makeDescription(type: .offer))
        try await toController.release()
        try await host.setRemoteDescription(controller.makeDescription(type: .answer))
        try await toHost.release()
        let connectedDeadline = ContinuousClock.now.advanced(by: .seconds(5))
        while await !hostEvents.connected, ContinuousClock.now < connectedDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(await hostEvents.connected)
        // Optional/disposable channels must not terminate the control session.
        await controller.closeDataChannel("agent-context")
        await controller.closeDataChannel("motion")
        try await Task.sleep(for: .milliseconds(150))
        #expect(await hostEvents.failures.isEmpty)
        let closeStarted = ContinuousClock.now
        await controller.closeDataChannel("control")
        let closedDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while await hostEvents.failures.isEmpty, ContinuousClock.now < closedDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await hostEvents.failures == ["webrtc_control_channel_closed"])
        print("Native control close to terminal event: \(closeStarted.duration(to: .now) / .milliseconds(1)) ms")
        #expect(await controllerEvents.failures.isEmpty, "Local teardown must not report a remote failure")
    } catch {
        await host.close(); await controller.close()
        throw error
    }
    await host.close(); await controller.close()
}
