import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private actor LoopbackSide {
    var connected = false
    var failures: [String] = []
    var session: RemoteClipboardSession?
    var applied: [RemoteClipboardContent] = []
    var events: [RemoteClipboardEvent] = []
    var pending: [RemoteICECandidate] = []
    var ready = false
    var peer: NativeWebRTCEngine?

    func attach(_ session: RemoteClipboardSession, peer: NativeWebRTCEngine) {
        self.session = session
        self.peer = peer
    }
    func apply(_ content: RemoteClipboardContent) { applied.append(content) }
    func event(_ event: RemoteClipboardEvent) { events.append(event) }

    func handle(_ event: WebRTCPeerEngineEvent) async {
        switch event {
        case .connected: connected = true
        case .peerFailure(_, let code): failures.append(code)
        case .receivedInput(_, let data, let channel) where channel == RemoteClipboardPolicy.channelLabel:
            await session?.receive(data)
        default: break
        }
    }

    /// Candidates produced by the other side.
    func addRemote(_ candidate: RemoteICECandidate) async throws {
        if ready { try await peer?.addRemoteCandidate(candidate) } else { pending.append(candidate) }
    }

    func release() async throws {
        ready = true
        for candidate in pending { try await peer?.addRemoteCandidate(candidate) }
        pending = []
    }
}

/// Real LiveKitWebRTC SCTP: both directions, chunked PNG beyond the reliable
/// buffer limit, SHA-256 verification, delivery receipts, and optional channel
/// closure that must not end the session.
@Test
func nativeClipboardSyncCrossesRealDataChannelBothWays() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let host = NativeWebRTCEngine(diagnosticJournal: .init(url: root.appendingPathComponent("host.jsonl")))
    let controller = NativeWebRTCEngine(diagnosticJournal: .init(url: root.appendingPathComponent("controller.jsonl")))
    let hostSide = LoopbackSide(), controllerSide = LoopbackSide()
    let hostSession = RemoteClipboardSession(role: .host, localEnabled: true,
        send: { try await host.send($0, channel: RemoteClipboardPolicy.channelLabel) },
        apply: { await hostSide.apply($0); return true },
        onEvent: { await hostSide.event($0) })
    let controllerSession = RemoteClipboardSession(role: .controller, localEnabled: true,
        send: { try await controller.send($0, channel: RemoteClipboardPolicy.channelLabel) },
        apply: { await controllerSide.apply($0); return true },
        onEvent: { await controllerSide.event($0) })
    await hostSide.attach(hostSession, peer: host)
    await controllerSide.attach(controllerSession, peer: controller)
    await host.setEventHandler { event in
        await hostSide.handle(event)
        if case .localCandidate(_, let candidate) = event {
            do { try await controllerSide.addRemote(candidate) } catch { Issue.record(error) }
        }
    }
    await controller.setEventHandler { event in
        await controllerSide.handle(event)
        if case .localCandidate(_, let candidate) = event {
            do { try await hostSide.addRemote(candidate) } catch { Issue.record(error) }
        }
    }
    func waitFor(_ what: String, _ condition: () async -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while !(await condition()), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await condition(), "\(what)")
    }
    do {
        let generation = RemoteConnectionGeneration(rawValue: UUID().uuidString)
        try await host.configure(iceServers: [], generation: generation)
        try await controller.configure(iceServers: [], generation: generation)
        try await host.openDataChannel(.init(label: "control", ordered: true, maximumRetransmits: nil))
        try await host.openDataChannel(.init(label: "motion", ordered: false, maximumRetransmits: 0))
        try await host.openDataChannel(.init(label: RemoteClipboardPolicy.channelLabel, ordered: true, maximumRetransmits: nil))
        try await controller.setRemoteDescription(host.makeDescription(type: .offer))
        try await controllerSide.release()
        try await host.setRemoteDescription(controller.makeDescription(type: .answer))
        try await hostSide.release()
        try await waitFor("connected") { await hostSide.connected }

        await hostSession.start(attempts: 40, interval: .milliseconds(50))
        try await waitFor("negotiated") { await hostSession.isAvailable }

        // Computer → controller: PNG-sized payload larger than the 128 KiB limit.
        let image = RemoteClipboardContent(uniformType: RemoteClipboardPolicy.pngType,
                                           data: Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 &* 31) }))
        let started = ContinuousClock.now
        await hostSession.localClipboardChanged(image)
        try await waitFor("image applied") { await controllerSide.applied == [image] }
        print("Native clipboard 3 MB transfer: \(started.duration(to: .now) / .milliseconds(1)) ms")
        try await waitFor("image delivered") {
            await hostSide.events.contains { if case .delivered = $0 { true } else { false } }
        }

        // Controller → computer explicit text, then no echo.
        await controllerSession.sendExplicit(.text("你好 clipboard"))
        try await waitFor("text applied") { await hostSide.applied == [.text("你好 clipboard")] }
        await hostSession.localClipboardChanged(.text("你好 clipboard"))
        try await Task.sleep(for: .milliseconds(150))
        #expect(await controllerSide.applied == [image])

        // Optional clipboard channel closure is not terminal.
        await controller.closeDataChannel(RemoteClipboardPolicy.channelLabel)
        try await Task.sleep(for: .milliseconds(200))
        #expect(await hostSide.failures.isEmpty)
        #expect(await controllerSide.failures.isEmpty)
    } catch {
        await host.close(); await controller.close()
        throw error
    }
    await host.close(); await controller.close()
}
