import Foundation
import NextingRemoteProtocol
import Testing

@testable import NextingRemoteWebRTC

private actor RedundancyEngine: WebRTCPeerEngine {
    private(set) var sent: [(channel: String, data: Data)] = []
    private var failingChannel: String?

    func setEventHandler(_ handler: @escaping WebRTCPeerEngineEventHandler) async {}
    func configure(iceServers: [RemoteICEServer], generation: RemoteConnectionGeneration) async throws {}
    func addVideoTransceiver(direction: WebRTCVideoDirection) async throws {}
    func openDataChannel(_ policy: WebRTCDataChannelPolicy) async throws {}
    func makeDescription(type: RemoteSDPType) async throws -> RemoteSessionDescription {
        .init(type: type, sdp: "v=0\r\na=fingerprint:sha-256 owned")
    }
    func setRemoteDescription(_ description: RemoteSessionDescription) async throws {}
    func addRemoteCandidate(_ candidate: RemoteICECandidate) async throws {}
    func restartIce() async throws {}
    func send(_ data: Data, channel: String) async throws {
        if channel == failingChannel { throw RemoteTransportError.dataChannelBackpressure }
        sent.append((channel, data))
    }
    func closeDataChannel(_ label: String) async {}
    func close() async {}
    func fail(channel: String?) { failingChannel = channel }
    func clear() { sent.removeAll() }
}

private actor Inputs {
    private(set) var events: [RemoteTransportEvent] = []
    func append(_ event: RemoteTransportEvent) { events.append(event) }
    var inputs: [RemoteInputEvent] { events.compactMap(\.input) }
    var errors: [String] { events.filter { $0.kind == .error }.compactMap(\.errorCode) }
}

private let generation = RemoteConnectionGeneration(rawValue: "generation")

private func makePeer(_ role: RemoteRole) async throws -> (WebRTCPeer, RedundancyEngine, Inputs) {
    let engine = RedundancyEngine()
    let inputs = Inputs()
    let peer = WebRTCPeer(engine: engine) { await inputs.append($0) }
    try await peer.connect(.init(sessionId: "session", role: role, generation: generation, iceServers: []))
    return (peer, engine, inputs)
}

private func waitForCopies(_ engine: RedundancyEngine, count: Int) async throws {
    for _ in 0..<200 {
        if await engine.sent.filter({ $0.channel == WebRTCPeer.motionChannelLabel }).count >= count { return }
        try await Task.sleep(for: .milliseconds(5))
    }
}

@Test
func hostAnnouncesRedundancyOnlyWhenOfferedAndBeforeControlReady() async throws {
    let (legacyHost, legacyEngine, _) = try await makePeer(.host)
    try await legacyHost.sendHostMessage(.controlReady(inputEpoch: 1))
    #expect(await legacyEngine.sent.count == 1)

    let (host, engine, _) = try await makePeer(.host)
    await host.offerInputRedundancy()
    try await host.sendHostMessage(.controlReady(inputEpoch: 1))
    let sent = await engine.sent
    #expect(sent.map(\.channel) == [WebRTCPeer.controlChannelLabel, WebRTCPeer.controlChannelLabel])
    #expect(RemoteInputRedundancyCodec.isAnnouncement(sent[0].data))
}

@Test
func controllerWithoutAnnouncementKeepsTheLegacyWire() async throws {
    let (controller, engine, _) = try await makePeer(.controller)
    let event = RemoteInputEvent.keyboard(sequence: 1, keyCode: 0, isDown: true).stamped(inputEpoch: 2)
    try await controller.send(event, delivery: .reliableOrdered)
    try await Task.sleep(for: .milliseconds(90))
    let sent = await engine.sent
    #expect(sent.map(\.channel) == [WebRTCPeer.controlChannelLabel])
    #expect(try RemoteInputCodec.decode(sent[0].data).orderSequence == nil)
}

@Test
func announcedControllerSequencesControlInputAndDuplicatesOnlyDiscreteKinds() async throws {
    let (controller, engine, inputs) = try await makePeer(.controller)
    #expect(await controller.handle(.receivedInput(generation: generation,
        data: RemoteInputRedundancyCodec.announcement(), channel: WebRTCPeer.controlChannelLabel)))
    #expect(await inputs.errors.isEmpty)
    let key = RemoteInputEvent.keyboard(sequence: 10, keyCode: 0, isDown: true).stamped(inputEpoch: 2)
    let select = RemoteInputEvent.selectDisplay(sequence: 11, displayId: "2").stamped(inputEpoch: 2)
    let move = RemoteInputEvent.pointerMove(sequence: 12, dx: 1, dy: 1).stamped(inputEpoch: 2)
    try await controller.send(key, delivery: .reliableOrdered)
    try await controller.send(select, delivery: .reliableOrdered)
    try await controller.send(move, delivery: .disposableUnordered)
    let copies = RemoteInputRedundancyPolicy.fastCopyDelays.count
    try await waitForCopies(engine, count: copies + 1)
    let sent = await engine.sent
    let control = try sent.filter { $0.channel == WebRTCPeer.controlChannelLabel }
        .map { try RemoteInputCodec.decode($0.data) }
    #expect(control.map(\.orderSequence) == [1, 2])
    let motion = try sent.filter { $0.channel == WebRTCPeer.motionChannelLabel }
        .map { try RemoteInputCodec.decode($0.data) }
    #expect(motion.filter { $0.kind == .keyboard }.count == copies)
    #expect(motion.filter { $0.kind == .keyboard }.allSatisfy { $0.orderSequence == 1 })
    #expect(!motion.contains { $0.kind == .selectDisplay })
    #expect(motion.filter { $0.kind == .pointerMove }.allSatisfy { $0.orderSequence == nil })
    #expect(await controller.inputRedundancyDiagnostics().fastCopiesSent == copies)
}

@Test
func failedReliableSendProducesNoFastCopies() async throws {
    let (controller, engine, _) = try await makePeer(.controller)
    _ = await controller.handle(.receivedInput(generation: generation,
        data: RemoteInputRedundancyCodec.announcement(), channel: WebRTCPeer.controlChannelLabel))
    await engine.fail(channel: WebRTCPeer.controlChannelLabel)
    let key = RemoteInputEvent.keyboard(sequence: 10, keyCode: 0, isDown: true).stamped(inputEpoch: 2)
    await #expect(throws: RemoteTransportError.dataChannelBackpressure) {
        try await controller.send(key, delivery: .reliableOrdered)
    }
    try await Task.sleep(for: .milliseconds(90))
    #expect(await engine.sent.isEmpty)
}

@Test
func pendingFastCopiesStopWhenThePeerCloses() async throws {
    let (controller, engine, _) = try await makePeer(.controller)
    _ = await controller.handle(.receivedInput(generation: generation,
        data: RemoteInputRedundancyCodec.announcement(), channel: WebRTCPeer.controlChannelLabel))
    let key = RemoteInputEvent.keyboard(sequence: 10, keyCode: 0, isDown: true).stamped(inputEpoch: 2)
    try await controller.send(key, delivery: .reliableOrdered)
    await controller.close()
    try await Task.sleep(for: .milliseconds(90))
    #expect(await engine.sent.filter { $0.channel == WebRTCPeer.motionChannelLabel }.count <= 1)
}

@Test
func hostAppliesFirstCopyInOrderAndRejectsFastCopiesUnlessOffered() async throws {
    let first = RemoteInputEvent.keyboard(sequence: 10, keyCode: 0, isDown: true)
        .stamped(inputEpoch: 2).withOrderSequence(1)
    let second = RemoteInputEvent.keyboard(sequence: 11, keyCode: 0, isDown: false)
        .stamped(inputEpoch: 2).withOrderSequence(2)
    let motion = WebRTCPeer.motionChannelLabel
    let control = WebRTCPeer.controlChannelLabel

    let (legacyHost, _, legacyInputs) = try await makePeer(.host)
    _ = await legacyHost.handle(.receivedInput(generation: generation,
        data: try RemoteInputCodec.encode(first), channel: motion))
    #expect(await legacyInputs.errors == ["webrtc_input_channel_mismatch"])

    let (host, _, inputs) = try await makePeer(.host)
    await host.offerInputRedundancy()
    for (event, channel) in [(second, motion), (second, motion), (first, control), (first, motion), (second, control)] {
        _ = await host.handle(.receivedInput(generation: generation,
            data: try RemoteInputCodec.encode(event), channel: channel))
    }
    #expect(await inputs.errors.isEmpty)
    #expect(await inputs.inputs.map(\.orderSequence) == [1, 2])
    #expect(await inputs.inputs.map(\.isDown) == [true, false])
    let diagnostics = await host.inputRedundancyDiagnostics()
    #expect(diagnostics.reorderWaits == 1)
    #expect(diagnostics.duplicatesDropped == 3)
    #expect(diagnostics.reliablePathWins == 1)
    #expect(diagnostics.fastPathWins == 1)

    // Non-discrete kinds may not take the fast path even when sequenced.
    let select = RemoteInputEvent.selectDisplay(sequence: 12, displayId: "2")
        .stamped(inputEpoch: 2).withOrderSequence(3)
    _ = await host.handle(.receivedInput(generation: generation,
        data: try RemoteInputCodec.encode(select), channel: motion))
    #expect(await inputs.errors == ["webrtc_input_channel_mismatch"])
}

@Test
func announcementOnTheWrongChannelOrRoleFails() async throws {
    let (host, _, hostInputs) = try await makePeer(.host)
    _ = await host.handle(.receivedInput(generation: generation,
        data: RemoteInputRedundancyCodec.announcement(), channel: WebRTCPeer.controlChannelLabel))
    #expect(await hostInputs.errors == ["webrtc_input_redundancy_channel_mismatch"])
    let (controller, _, inputs) = try await makePeer(.controller)
    _ = await controller.handle(.receivedInput(generation: generation,
        data: RemoteInputRedundancyCodec.announcement(), channel: WebRTCPeer.motionChannelLabel))
    #expect(await inputs.errors == ["webrtc_input_redundancy_channel_mismatch"])
}
