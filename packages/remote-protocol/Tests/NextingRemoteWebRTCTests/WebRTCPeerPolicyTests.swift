import Foundation
import NextingRemoteProtocol
import Testing

@testable import NextingRemoteWebRTC

@Test func connectionStatisticsReachOnlyTheOwnedLiveSession() async throws {
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: RecordingPeerEngine()) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "current")
    let statistics = RemoteConnectionStatistics(roundTripTimeMs: 45, packetLossFraction: nil, receivedVideoBitrateBps: nil)
    try await peer.connect(.init(sessionId: "session-a", role: .controller, generation: generation, iceServers: []))
    #expect(await peer.handle(.connectionStatistics(generation: generation, snapshot: statistics)))
    #expect(await !peer.handle(.connectionStatistics(generation: .init(rawValue: "stale"), snapshot: statistics)))
    let received = await events.events.filter { $0.kind == .connectionStatistics }
    #expect(received.count == 1)
    #expect(received.first?.connectionStatistics == statistics)
    await peer.close()
    #expect(await !peer.handle(.connectionStatistics(generation: generation, snapshot: statistics)))
}

@Test
func nativePathChangesReachTheSessionAndRejectOldGenerations() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "current")
    try await peer.connect(
        .init(sessionId: "session-a", role: .host, generation: generation, iceServers: [])
    )
    #expect(await peer.handle(.pathChanged(generation: generation, path: .lan)))
    #expect(await !peer.handle(
        .pathChanged(generation: .init(rawValue: "stale"), path: .relay)
    ))
    let paths = await events.events.filter { $0.kind == .pathChanged }
    #expect(paths.map(\.path) == [.lan])
    await peer.close()
    #expect(await !peer.handle(.pathChanged(generation: generation, path: .relay)))
}

@Test
func controlReadyPreservesInputEpochAcrossSignalAndTransportLayers()
    async throws
{
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )

    try await peer.receive(
        .controlReady(inputEpoch: 9),
        generation: generation
    )

    #expect(await events.events.last?.kind == .controlReady)
    #expect(await events.events.last?.inputEpoch == 9)
}

@Test
func transientPeerDisconnectsWaitForNativeConnectivity() {
    #expect(
        WebRTCPeerConnectionRecoveryPolicy.decision(
            for: .disconnected
        ) == .waitForConnectivity
    )
    #expect(
        WebRTCPeerConnectionRecoveryPolicy.decision(
            for: .failed
        ) == .fail(code: "webrtc_peer_failed")
    )
    #expect(
        WebRTCPeerConnectionRecoveryPolicy.decision(
            for: .closed
        ) == .fail(code: "webrtc_peer_closed")
    )
}

@Test
func icePolicyPrefetchesCandidatesAndBundlesTransports() {
    #expect(WebRTCIcePolicy.candidatePoolSize == 1)
    // TURN-TCP candidates must survive as the weak-network fallback.
    #expect(!WebRTCIcePolicy.pruneTurnPorts)
    #expect(!WebRTCIcePolicy.presumeWritableWhenFullyRelayed)
    #expect(WebRTCIcePolicy.enableDscp)
}

@Test
func initialConnectionAfterTransientDisconnectIsStillInitial() {
    #expect(
        WebRTCPeerConnectionRecoveryPolicy.readyEvent(
            hasConnected: false,
            recovering: true
        ) == .connected
    )
    #expect(
        WebRTCPeerConnectionRecoveryPolicy.readyEvent(
            hasConnected: true,
            recovering: true
        ) == .reconnected
    )
}

@Test
func screenSharingPrefersH264WithoutRemovingFallbackCodecs() {
    #expect(
        WebRTCVideoCodecPreference.ordered(
            ["VP8", "rtx", "H264", "VP9", "H264"],
            name: { $0 }
        ) == ["H264", "H264", "VP8", "rtx", "VP9"]
    )
}

@Test
func videoSenderPolicyMatchesEveryProductProfile() {
    #expect(
        WebRTCVideoSenderPolicy(profile: .responsive)
            == .init(
                maximumBitrateBps: 8_000_000,
                startingBitrateBps: 2_000_000,
                minimumBitrateBps: 300_000,
                maximumFramesPerSecond: 60,
                priority: .high,
                degradationPreference: .maintainFramerate
            )
    )
    #expect(
        WebRTCVideoSenderPolicy(profile: .balanced)
            == .init(
                maximumBitrateBps: 16_000_000,
                startingBitrateBps: 2_000_000,
                minimumBitrateBps: 300_000,
                maximumFramesPerSecond: 30,
                priority: .high,
                degradationPreference: .maintainFramerate
            )
    )
    #expect(
        WebRTCVideoSenderPolicy(profile: .sharp)
            == .init(
                maximumBitrateBps: 24_000_000,
                startingBitrateBps: 2_000_000,
                minimumBitrateBps: 300_000,
                maximumFramesPerSecond: 60,
                priority: .high,
                degradationPreference: .maintainFramerate
            )
    )
}

@Test
func screencastMinBitrateIsTheFloorNotTheProfileCeiling() {
    #expect(WebRTCVideoSenderPolicy.screencastMinBitrateKbps(profile: nil) == 0)
    #expect(WebRTCVideoSenderPolicy.screencastMinBitrateKbps(profile: .responsive) == 300)
    #expect(WebRTCVideoSenderPolicy.screencastMinBitrateKbps(profile: .balanced) == 300)
    #expect(WebRTCVideoSenderPolicy.screencastMinBitrateKbps(profile: .sharp) == 300)
}

@Test
func videoSenderPolicySeedsAnEightMegabitStartAndLetsGccGoBelowTheCeiling() {
    let policy = WebRTCVideoSenderPolicy(profile: .balanced)
    #expect(policy.startingBitrateBps == 2_000_000)
    #expect(policy.minimumBitrateBps == 300_000)
    #expect(policy.minimumBitrateBps < policy.maximumBitrateBps)
}

@Test
func adaptiveInputKeepsTheSameRangeWithoutImplicitFrameRateReduction() {
    for profile in RemoteQualityProfile.allCases {
        let modern = WebRTCVideoSenderPolicy(profile: profile, supportsAdaptiveInput: true)
        let legacy = WebRTCVideoSenderPolicy(profile: profile)
        #expect(modern.startingBitrateBps == 2_000_000)
        #expect(legacy.startingBitrateBps == 2_000_000)
        #expect(modern.maximumBitrateBps == legacy.maximumBitrateBps)
        #expect(modern.minimumBitrateBps == 300_000)
        #expect(legacy.minimumBitrateBps == 300_000)
        #expect(modern.degradationPreference == .disabled)
        #expect(legacy.degradationPreference == .maintainFramerate)
    }
}

@Test
func dataChannelBackpressureDropsOnlyDisposableMotion() {
    #expect(
        WebRTCDataChannelBackpressurePolicy.decision(
            channel: WebRTCPeer.motionChannelLabel,
            bufferedAmount: 64 * 1_024
        ) == .send
    )
    #expect(
        WebRTCDataChannelBackpressurePolicy.decision(
            channel: WebRTCPeer.motionChannelLabel,
            bufferedAmount: 64 * 1_024 + 1
        ) == .dropDisposableMotion
    )
    #expect(
        WebRTCDataChannelBackpressurePolicy.decision(
            channel: WebRTCPeer.controlChannelLabel,
            bufferedAmount: 256 * 1_024
        ) == .send
    )
    #expect(
        WebRTCDataChannelBackpressurePolicy.decision(
            channel: WebRTCPeer.controlChannelLabel,
            bufferedAmount: 256 * 1_024 + 1
        ) == .failReliable
    )
}

private enum PeerEngineTestError: Error {
    case configureFailed
}

private actor RecordingPeerEngine: WebRTCPeerEngine {
    private(set) var configuredServers: [RemoteICEServer] = []
    private(set) var directions: [WebRTCVideoDirection] = []
    private(set) var channels: [WebRTCDataChannelPolicy] = []
    private(set) var remoteDescriptions: [RemoteSessionDescription] = []
    private(set) var candidates: [RemoteICECandidate] = []
    private(set) var sent: [(String, Data)] = []
    private(set) var closedChannels: [String] = []
    private(set) var closeCount = 0
    private(set) var restartIceCount = 0
    private var eventHandlers: [WebRTCPeerEngineEventHandler] = []
    private var configuredGenerations: [RemoteConnectionGeneration] = []
    private var resourceOpen = false
    private var sendFailure: RemoteTransportError?
    private(set) var feedbackEnabledGenerations: [RemoteConnectionGeneration] = []
    private(set) var receivedFeedback: [(RemoteConnectionGeneration, RemoteVideoReceiverFeedback)] = []
    private(set) var feedbackSendAttempts: [RemoteVideoFeedbackMessage] = []
    private(set) var activeFeedbackSends = 0
    private(set) var maximumActiveFeedbackSends = 0
    private var feedbackSendGateEnabled = false
    private var feedbackSendContinuations: [Int: CheckedContinuation<Void, Never>] = [:]
    private var feedbackSendWaiters: [(Int, CheckedContinuation<Void, Never>)] = []
    private var restartIceGateEnabled = false
    private var restartIceStarted = false
    private var restartIceStartedWaiters: [CheckedContinuation<Void, Never>] = []
    private var restartIceContinuation: CheckedContinuation<Void, Never>?
    private var configureGateEnabled = false
    private var configureStarted = false
    private var configureStartedWaiters: [CheckedContinuation<Void, Never>] = []
    private var configureContinuation: CheckedContinuation<Void, Error>?
    private var closeGateEnabled = false
    private var closeStarted = false
    private var closeStartedWaiters: [CheckedContinuation<Void, Never>] = []
    private var closeContinuation: CheckedContinuation<Void, Never>?
    private var remoteDescriptionGateEnabled = false
    private var remoteDescriptionCallCount = 0
    private var remoteDescriptionStarted = false
    private var remoteDescriptionStartedWaiters: [
        CheckedContinuation<Void, Never>
    ] = []
    private var remoteDescriptionContinuation: CheckedContinuation<Void, Never>?

    func setEventHandler(
        _ handler: @escaping WebRTCPeerEngineEventHandler
    ) async {
        eventHandlers.append(handler)
    }

    func configure(
        iceServers: [RemoteICEServer],
        generation: RemoteConnectionGeneration
    ) async throws {
        if configureGateEnabled {
            configureStarted = true
            configureStartedWaiters.forEach { $0.resume() }
            configureStartedWaiters.removeAll()
            try await withCheckedThrowingContinuation { continuation in
                configureContinuation = continuation
            }
        }
        configuredServers = iceServers
        configuredGenerations.append(generation)
        resourceOpen = true
    }

    func addVideoTransceiver(direction: WebRTCVideoDirection) async throws {
        directions.append(direction)
    }

    private(set) var audioDirections: [WebRTCVideoDirection] = []
    func addAudioTransceiver(direction: WebRTCVideoDirection) async throws {
        audioDirections.append(direction)
    }

    func openDataChannel(_ policy: WebRTCDataChannelPolicy) async throws {
        channels.append(policy)
    }

    func makeDescription(type: RemoteSDPType) async throws
        -> RemoteSessionDescription
    {
        .init(type: type, sdp: "v=0\r\na=fingerprint:sha-256 owned")
    }

    func setRemoteDescription(
        _ description: RemoteSessionDescription
    ) async throws {
        remoteDescriptionCallCount += 1
        if remoteDescriptionGateEnabled, remoteDescriptionCallCount == 1 {
            remoteDescriptionStarted = true
            remoteDescriptionStartedWaiters.forEach { $0.resume() }
            remoteDescriptionStartedWaiters.removeAll()
            await withCheckedContinuation { continuation in
                remoteDescriptionContinuation = continuation
            }
        }
        remoteDescriptions.append(description)
    }

    func addRemoteCandidate(_ candidate: RemoteICECandidate) async throws {
        candidates.append(candidate)
    }

    func updateIceServers(_ servers: [RemoteICEServer], generation: RemoteConnectionGeneration) async throws {
        guard configuredGenerations.last == generation else { throw RemoteTransportError.closed }
        configuredServers = servers
    }

    func restartIce() async throws {
        restartIceCount += 1
        if restartIceGateEnabled {
            restartIceStarted = true
            restartIceStartedWaiters.forEach { $0.resume() }
            restartIceStartedWaiters.removeAll()
            await withCheckedContinuation { continuation in
                restartIceContinuation = continuation
            }
        }
    }

    func enableVideoReceiverFeedback(generation: RemoteConnectionGeneration) async throws {
        feedbackEnabledGenerations.append(generation)
    }

    func receiveVideoReceiverFeedback(_ feedback: RemoteVideoReceiverFeedback, generation: RemoteConnectionGeneration) async throws {
        receivedFeedback.append((generation, feedback))
    }

    func send(_ data: Data, channel: String) async throws {
        guard resourceOpen else {
            throw RemoteTransportError.closed
        }
        let isFeedback = RemoteVideoFeedbackCodec.isFeedbackFrame(data)
        if isFeedback {
            feedbackSendAttempts.append(try RemoteVideoFeedbackCodec.decode(data))
            let call = feedbackSendAttempts.count
            activeFeedbackSends += 1
            maximumActiveFeedbackSends = max(maximumActiveFeedbackSends, activeFeedbackSends)
            let ready = feedbackSendWaiters.filter { $0.0 <= call }
            feedbackSendWaiters.removeAll { $0.0 <= call }
            ready.forEach { $0.1.resume() }
            if feedbackSendGateEnabled {
                await withCheckedContinuation { feedbackSendContinuations[call] = $0 }
            }
        }
        defer { if isFeedback { activeFeedbackSends -= 1 } }
        if let sendFailure { throw sendFailure }
        sent.append((channel, data))
    }

    func closeDataChannel(_ label: String) async {
        closedChannels.append(label)
    }

    func close() async {
        closeCount += 1
        if closeGateEnabled {
            closeStarted = true
            closeStartedWaiters.forEach { $0.resume() }
            closeStartedWaiters.removeAll()
            await withCheckedContinuation { continuation in
                closeContinuation = continuation
            }
        }
        resourceOpen = false
    }

    func snapshot() -> (
        [WebRTCVideoDirection],
        [WebRTCDataChannelPolicy],
        [(String, Data)],
        [String],
        Int
    ) {
        (directions, channels, sent, closedChannels, closeCount)
    }

    func signalingSnapshot() -> (
        [RemoteSessionDescription],
        [RemoteICECandidate]
    ) {
        (remoteDescriptions, candidates)
    }

    func configuredGenerationSnapshot() -> [RemoteConnectionGeneration] {
        configuredGenerations
    }

    func eventHandler(at index: Int) -> WebRTCPeerEngineEventHandler {
        eventHandlers[index]
    }

    func restartSnapshot() -> Int {
        restartIceCount
    }

    func hasOpenResource() -> Bool {
        resourceOpen
    }

    func failSends(_ error: RemoteTransportError? = .closed) {
        sendFailure = error
    }

    func enableFeedbackSendGate() {
        feedbackSendGateEnabled = true
    }

    func waitUntilFeedbackSendCount(_ count: Int) async {
        guard feedbackSendAttempts.count < count else { return }
        await withCheckedContinuation { feedbackSendWaiters.append((count, $0)) }
    }

    func releaseFeedbackSend(at call: Int) {
        feedbackSendContinuations.removeValue(forKey: call)?.resume()
    }

    func enableRestartIceGate() {
        restartIceGateEnabled = true
    }

    func waitUntilRestartIceStarted() async {
        guard !restartIceStarted else { return }
        await withCheckedContinuation { continuation in
            restartIceStartedWaiters.append(continuation)
        }
    }

    func releaseRestartIce() {
        restartIceGateEnabled = false
        restartIceContinuation?.resume()
        restartIceContinuation = nil
    }

    func enableConfigureGate() {
        configureGateEnabled = true
    }

    func disableConfigureGate() {
        configureGateEnabled = false
    }

    func waitUntilConfigureStarted() async {
        guard !configureStarted else { return }
        await withCheckedContinuation { continuation in
            configureStartedWaiters.append(continuation)
        }
    }

    func releaseConfigure() {
        configureContinuation?.resume()
        configureContinuation = nil
    }

    func failConfigure() {
        configureContinuation?.resume(
            throwing: PeerEngineTestError.configureFailed
        )
        configureContinuation = nil
    }

    func enableCloseGate() {
        closeGateEnabled = true
    }

    func waitUntilCloseStarted() async {
        guard !closeStarted else { return }
        await withCheckedContinuation { continuation in
            closeStartedWaiters.append(continuation)
        }
    }

    func releaseClose() {
        closeGateEnabled = false
        closeContinuation?.resume()
        closeContinuation = nil
    }

    func enableRemoteDescriptionGate() {
        remoteDescriptionGateEnabled = true
    }

    func disableRemoteDescriptionGate() {
        remoteDescriptionGateEnabled = false
    }

    func waitUntilRemoteDescriptionStarted() async {
        guard !remoteDescriptionStarted else { return }
        await withCheckedContinuation { continuation in
            remoteDescriptionStartedWaiters.append(continuation)
        }
    }

    func releaseRemoteDescription() {
        remoteDescriptionContinuation?.resume()
        remoteDescriptionContinuation = nil
    }
}

private actor EventRecorder {
    private(set) var events: [RemoteTransportEvent] = []

    func append(_ event: RemoteTransportEvent) {
        events.append(event)
    }
}

private actor SuspendedErrorEventHandler {
    private var errorStarted = false
    private var errorStartedWaiters: [CheckedContinuation<Void, Never>] = []
    private var errorContinuation: CheckedContinuation<Void, Never>?

    func handle(_ event: RemoteTransportEvent) async {
        guard event.kind == .error else { return }

        errorStarted = true
        errorStartedWaiters.forEach { $0.resume() }
        errorStartedWaiters.removeAll()
        await withCheckedContinuation { continuation in
            errorContinuation = continuation
        }
    }

    func waitUntilErrorStarted() async {
        guard !errorStarted else { return }
        await withCheckedContinuation { continuation in
            errorStartedWaiters.append(continuation)
        }
    }

    func releaseError() {
        errorContinuation?.resume()
        errorContinuation = nil
    }
}

private actor RelayDeliveryProbe {
    private var delivered: [String] = []
    private var deliveryWaiters: [CheckedContinuation<Void, Never>] = []

    func handle(
        _ event: WebRTCPeerEngineEvent,
        label: String = ""
    ) async {
        switch event {
        case .disconnected:
            try? await Task.sleep(for: .milliseconds(50))
            delivered.append("\(label)disconnected")
        case .reconnected:
            delivered.append("\(label)reconnected")
        default:
            return
        }
        if delivered.count == 2 {
            deliveryWaiters.forEach { $0.resume() }
            deliveryWaiters.removeAll()
        }
    }

    func waitUntilDelivered() async {
        guard delivered.count < 2 else { return }
        await withCheckedContinuation { continuation in
            deliveryWaiters.append(continuation)
        }
    }

    func snapshot() -> [String] {
        delivered
    }
}

@Test
func nativeEventRelayDeliversRapidRecoveryEventsInFIFOOrder() async {
    let relay = NativeEventRelay()
    let probe = RelayDeliveryProbe()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    relay.setHandler { event in
        await probe.handle(event)
    }

    relay.emit(.disconnected(generation: generation))
    relay.emit(.reconnected(generation: generation))
    await probe.waitUntilDelivered()

    #expect(await probe.snapshot() == ["disconnected", "reconnected"])
}

@Test
func nativeEventRelayKeepsQueuedEventsBoundToTheirOriginalHandler() async {
    let relay = NativeEventRelay()
    let probe = RelayDeliveryProbe()
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    relay.setHandler { event in
        await probe.handle(event, label: "old-")
    }
    relay.emit(.disconnected(generation: generation))

    relay.setHandler { event in
        await probe.handle(event, label: "new-")
    }
    relay.emit(.reconnected(generation: generation))
    await probe.waitUntilDelivered()

    #expect(
        await probe.snapshot() == ["old-disconnected", "new-reconnected"]
    )
}

@Test
func nativeEventRelayPumpDoesNotRetainTheRelayDuringTeardown() {
    weak var releasedRelay: NativeEventRelay?
    do {
        let relay = NativeEventRelay()
        releasedRelay = relay
        relay.setHandler { _ in
            try? await Task.sleep(for: .seconds(10))
        }
        relay.emit(
            .disconnected(
                generation: .init(rawValue: "teardown-generation")
            )
        )
    }

    #expect(releasedRelay == nil)
}

@Test
func hostCreatesSendOnlyVideoReliableControlAndDisposableMotion() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "host-generation")

    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )

    let snapshot = await engine.snapshot()
    #expect(snapshot.0 == [.sendOnly])
    #expect(
        snapshot.1 == [
            .init(label: "control", ordered: true, maximumRetransmits: nil),
            .init(label: "motion", ordered: false, maximumRetransmits: 0),
            .init(label: "agent-context", ordered: true, maximumRetransmits: 0),
            .init(label: "wallpaper-v1", ordered: true, maximumRetransmits: nil),
            .init(label: "clipboard", ordered: true, maximumRetransmits: nil),
        ]
    )
    #expect(
        await events.events.contains {
            $0.kind == .localDescription && $0.description?.type == .offer
        }
    )
}

@Test
func connectKeepsCloudTurnFallback() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: .init(rawValue: "direct-ice"),
            iceServers: [
                .init(
                    urls: [
                        "stun:stun.cloudflare.com:3478",
                        "turn:turn.example.test:3478?transport=udp",
                    ],
                    username: "u",
                    credential: "c"
                )
            ]
        )
    )
    let servers = await engine.configuredServers
    #expect(servers.count == 2)
    #expect(servers.first?.urls == ["stun:stun.cloudflare.com:3478"])
    #expect(servers.first?.username == nil)
    #expect(servers.first?.credential == nil)
    #expect(servers.last?.urls == ["turn:turn.example.test:3478?transport=udp"])
    #expect(servers.last?.credential == "c")
}

@Test
func closeDuringConnectPreventsLatePeerResources() async {
    let engine = RecordingPeerEngine()
    await engine.enableConfigureGate()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "stopped-generation")
    let connectTask = Task {
        try await peer.connect(
            .init(
                sessionId: "session-a",
                role: .host,
                generation: generation,
                iceServers: []
            )
        )
    }

    await engine.waitUntilConfigureStarted()
    await peer.close()
    await engine.releaseConfigure()

    await #expect(throws: CancellationError.self) {
        try await connectTask.value
    }
    let snapshot = await engine.snapshot()
    #expect(snapshot.0.isEmpty)
    #expect(snapshot.1.isEmpty)
    #expect(snapshot.4 >= 1)
    #expect(await !engine.hasOpenResource())
    #expect(await events.events.isEmpty)
}

@Test
func replacementWaitsForSharedEngineTeardown() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let firstGeneration = RemoteConnectionGeneration(rawValue: "first")
    let replacementGeneration = RemoteConnectionGeneration(rawValue: "replacement")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: firstGeneration,
            iceServers: []
        )
    )
    await engine.enableCloseGate()

    let firstClose = Task { await peer.close() }
    await engine.waitUntilCloseStarted()
    let concurrentClose = Task { await peer.close() }
    let replacementConnect = Task {
        try await peer.connect(
            .init(
                sessionId: "session-b",
                role: .controller,
                generation: replacementGeneration,
                iceServers: []
            )
        )
    }
    for _ in 0..<20 {
        await Task.yield()
    }

    #expect(await engine.configuredGenerationSnapshot() == [firstGeneration])

    await engine.releaseClose()
    await firstClose.value
    await concurrentClose.value
    try await replacementConnect.value

    let offer = RemoteSessionDescription(
        type: .offer,
        sdp: "v=0\r\na=fingerprint:sha-256 replacement"
    )
    let candidate = RemoteICECandidate(
        candidate: "candidate:replacement",
        sdpMid: "0",
        sdpMLineIndex: 0
    )
    try await peer.receive(.candidate(candidate), generation: replacementGeneration)
    try await peer.receive(.description(offer), generation: replacementGeneration)
    try await peer.send(
        .button(sequence: 1, button: .left, isDown: true),
        delivery: .reliableOrdered
    )

    #expect(
        await engine.configuredGenerationSnapshot()
            == [firstGeneration, replacementGeneration]
    )
    #expect(await engine.signalingSnapshot().0 == [offer])
    #expect(await engine.signalingSnapshot().1 == [candidate])
    #expect(await engine.snapshot().2.map(\.0) == ["control"])
}

@Test
func replacedAttemptIgnoresCallbacksFromItsSavedEngineHandler() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "shared-generation")
    let configuration = RemoteTransportConfiguration(
        sessionId: "session-a",
        role: .controller,
        generation: generation,
        iceServers: []
    )
    try await peer.connect(configuration)
    let staleHandler = await engine.eventHandler(at: 0)

    try await peer.connect(
        .init(
            sessionId: "session-b",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    let currentHandler = await engine.eventHandler(at: 1)
    let staleCandidate = RemoteICECandidate(
        candidate: "candidate:stale-handler",
        sdpMid: "0",
        sdpMLineIndex: 0
    )

    await staleHandler(
        .localCandidate(generation: generation, candidate: staleCandidate)
    )
    await staleHandler(.disconnected(generation: generation))
    await staleHandler(
        .recoveryRequired(
            generation: generation,
            code: "stale-recovery-required"
        )
    )

    #expect(await events.events.isEmpty)
    #expect(await engine.snapshot().4 == 1)

    await currentHandler(.connected(generation: generation, path: nil))
    try await peer.receive(
        .description(
            .init(
                type: .offer,
                sdp: "v=0\r\na=fingerprint:sha-256 replacement"
            )
        ),
        generation: generation
    )

    let replacementEvents = await events.events
    #expect(replacementEvents.map(\.kind) == [.connected, .localDescription])
    #expect(replacementEvents.allSatisfy { $0.candidate != staleCandidate })
    #expect(await engine.snapshot().4 == 1)
}

@Test
func suspendedFailureFromReplacedAttemptCannotCloseCurrentPeer() async throws {
    let engine = RecordingPeerEngine()
    let events = SuspendedErrorEventHandler()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.handle(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "shared-generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    let staleHandler = await engine.eventHandler(at: 0)
    let staleFailure = Task {
        await staleHandler(
            .peerFailure(
                generation: generation,
                code: "stale-peer-failure"
            )
        )
    }

    await events.waitUntilErrorStarted()
    await peer.close()
    try await peer.connect(
        .init(
            sessionId: "session-b",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    await events.releaseError()
    await staleFailure.value

    let offer = RemoteSessionDescription(
        type: .offer,
        sdp: "v=0\r\na=fingerprint:sha-256 replacement"
    )
    try await peer.receive(.description(offer), generation: generation)
    try await peer.send(
        .button(sequence: 1, button: .left, isDown: true),
        delivery: .reliableOrdered
    )

    #expect(await engine.hasOpenResource())
    #expect(await engine.snapshot().4 == 1)
    #expect(await engine.signalingSnapshot().0 == [offer])
    #expect(await engine.snapshot().2.map(\.0) == ["control"])
}

@Test
func staleReceiveCannotMutateReplacementSignalingState() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "shared-generation")
    let staleCandidate = RemoteICECandidate(
        candidate: "candidate:stale",
        sdpMid: "0",
        sdpMLineIndex: 0
    )
    let staleOffer = RemoteSessionDescription(
        type: .offer,
        sdp: "v=0\r\na=fingerprint:sha-256 stale"
    )
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    try await peer.receive(.candidate(staleCandidate), generation: generation)
    await engine.enableRemoteDescriptionGate()

    let staleReceive = Task {
        try await peer.receive(.description(staleOffer), generation: generation)
    }
    await engine.waitUntilRemoteDescriptionStarted()
    await peer.close()
    await engine.disableRemoteDescriptionGate()
    try await peer.connect(
        .init(
            sessionId: "session-b",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    let pendingCandidate = RemoteICECandidate(
        candidate: "candidate:pending-replacement",
        sdpMid: "0",
        sdpMLineIndex: 0
    )
    try await peer.receive(.candidate(pendingCandidate), generation: generation)

    await engine.releaseRemoteDescription()
    await #expect(throws: CancellationError.self) {
        try await staleReceive.value
    }
    #expect(await engine.signalingSnapshot().1.isEmpty)

    let replacementOffer = RemoteSessionDescription(
        type: .offer,
        sdp: "v=0\r\na=fingerprint:sha-256 replacement"
    )
    let directCandidate = RemoteICECandidate(
        candidate: "candidate:direct-replacement",
        sdpMid: "0",
        sdpMLineIndex: 0
    )
    try await peer.receive(.description(replacementOffer), generation: generation)
    try await peer.receive(.candidate(directCandidate), generation: generation)

    let signaling = await engine.signalingSnapshot()
    #expect(signaling.0 == [staleOffer, replacementOffer])
    #expect(signaling.1 == [pendingCandidate, directCandidate])
    #expect(
        await events.events.filter {
            $0.kind == .localDescription && $0.description?.type == .answer
        }.count == 1
    )
}

@Test(arguments: [
    RemoteConnectionGeneration(rawValue: "shared-generation"),
    RemoteConnectionGeneration(rawValue: "replacement-generation"),
])
func failedStaleConnectCannotCloseItsReplacement(
    replacementGeneration: RemoteConnectionGeneration
) async throws {
    let engine = RecordingPeerEngine()
    await engine.enableConfigureGate()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let staleGeneration = RemoteConnectionGeneration(rawValue: "shared-generation")
    let staleConnect = Task {
        try await peer.connect(
            .init(
                sessionId: "session-a",
                role: .controller,
                generation: staleGeneration,
                iceServers: []
            )
        )
    }

    await engine.waitUntilConfigureStarted()
    await peer.close()
    await engine.disableConfigureGate()
    try await peer.connect(
        .init(
            sessionId: "session-b",
            role: .controller,
            generation: replacementGeneration,
            iceServers: []
        )
    )

    await engine.failConfigure()
    await #expect(throws: PeerEngineTestError.self) {
        try await staleConnect.value
    }

    let offer = RemoteSessionDescription(
        type: .offer,
        sdp: "v=0\r\na=fingerprint:sha-256 host"
    )
    try await peer.receive(
        .description(offer),
        generation: replacementGeneration
    )
    let candidate = RemoteICECandidate(
        candidate: "candidate:replacement",
        sdpMid: "0",
        sdpMLineIndex: 0
    )
    try await peer.receive(.candidate(candidate), generation: replacementGeneration)
    try await peer.send(
        .button(sequence: 1, button: .left, isDown: true),
        delivery: .reliableOrdered
    )

    let snapshot = await engine.snapshot()
    let signaling = await engine.signalingSnapshot()
    #expect(snapshot.4 == 1)
    #expect(signaling.0 == [offer])
    #expect(signaling.1 == [candidate])
    #expect(snapshot.2.map(\.0) == ["control"])
}

@Test
func controllerCreatesReceiveOnlyVideoAndAnswersAnOffer() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "controller-generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    try await peer.receive(
        .description(
            .init(type: .offer, sdp: "v=0\r\na=fingerprint:sha-256 host")
        ),
        generation: generation
    )

    let snapshot = await engine.snapshot()
    #expect(snapshot.0 == [.receiveOnly])
    #expect(
        await events.events.contains {
            $0.kind == .localDescription && $0.description?.type == .answer
        }
    )
}

@Test
func remoteCandidatesWaitForDescriptionAndFlushInOrder() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    let first = RemoteICECandidate(
        candidate: "candidate:first",
        sdpMid: "0",
        sdpMLineIndex: 0
    )
    let second = RemoteICECandidate(
        candidate: "candidate:second",
        sdpMid: "0",
        sdpMLineIndex: 0
    )
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )

    try await peer.receive(.candidate(first), generation: generation)
    try await peer.receive(.candidate(second), generation: generation)
    #expect(await engine.signalingSnapshot().1.isEmpty)

    try await peer.receive(
        .description(
            .init(type: .offer, sdp: "v=0\r\na=fingerprint:sha-256 host")
        ),
        generation: generation
    )

    #expect(await engine.signalingSnapshot().1 == [first, second])
}

@Test
func deliveryPolicySelectsTheCorrectDataChannel() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: .init(rawValue: "generation"),
            iceServers: []
        )
    )

    try await peer.send(
        .pointerMove(sequence: 1, dx: 1, dy: 2),
        delivery: .disposableUnordered
    )
    try await peer.send(
        .button(sequence: 2, button: .left, isDown: true),
        delivery: .reliableOrdered
    )

    #expect(await engine.snapshot().2.map(\.0) == ["motion", "control"])
}

@Test
func disposableMotionBackpressureDoesNotFailTheSession() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: .init(rawValue: "generation"),
            iceServers: []
        )
    )
    await engine.failSends()

    try await peer.send(
        .pointerMove(sequence: 1, dx: 1, dy: 1),
        delivery: .disposableUnordered
    )
    do {
        try await peer.send(
            .button(sequence: 2, button: .left, isDown: true),
            delivery: .reliableOrdered
        )
        Issue.record("Reliable input must surface a failed send")
    } catch {
        #expect(error as? RemoteTransportError == .closed)
    }
}

@Test
func incomingInputMustArriveOnItsNegotiatedChannel() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )
    let button = try RemoteInputCodec.encode(
        .button(sequence: 1, button: .left, isDown: true)
    )

    #expect(
        await peer.handle(
            .receivedInput(
                generation: generation,
                data: button,
                channel: WebRTCPeer.motionChannelLabel
            )
        )
    )
    #expect(
        await events.events.contains {
            $0.kind == .error
                && $0.errorCode == "webrtc_input_channel_mismatch"
        }
    )
    #expect(await engine.snapshot().4 == 1)
}

@Test
func staleCallbacksAreIgnoredAndSecurityFailuresCloseExactlyOnce() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let current = RemoteConnectionGeneration(rawValue: "current")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: current,
            iceServers: []
        )
    )

    #expect(
        await !peer.handle(
            .localCandidate(
                generation: .init(rawValue: "stale"),
                candidate: .init(
                    candidate: "candidate:stale",
                    sdpMid: "0",
                    sdpMLineIndex: 0
                )
            )
        )
    )
    #expect(
        await peer.handle(
            .securityFailure(
                generation: current,
                reason: .fingerprintMismatch
            )
        )
    )
    _ = await peer.handle(
        .peerFailure(generation: current, code: "dtls_failed")
    )
    await peer.close()

    let snapshot = await engine.snapshot()
    #expect(snapshot.3 == ["control", "motion", "agent-context", "clipboard", "wallpaper-v1", "file", "remote-mic"])
    #expect(snapshot.4 == 1)
    #expect(
        await events.events.contains {
            $0.kind == .error
                && $0.errorCode == "webrtc_fingerprint_mismatch"
        }
    )
}

@Test
func dtlsFailuresCloseTheTransportAndReportAStableCode() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )

    #expect(
        await peer.handle(
            .securityFailure(
                generation: generation,
                reason: .dtlsFailure
            )
        )
    )

    let snapshot = await engine.snapshot()
    #expect(snapshot.4 == 1)
    #expect(
        await events.events.contains {
            $0.kind == .error
                && $0.errorCode == "webrtc_dtls_failure"
        }
    )
}

@Test
func peerFailuresCloseTheTransportAndPreserveTheFailureCode() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )

    #expect(
        await peer.handle(
            .peerFailure(
                generation: generation,
                code: "webrtc_peer_failed"
            )
        )
    )

    #expect(await engine.snapshot().4 == 1)
    #expect(
        await events.events.contains {
            $0.kind == .error
                && $0.errorCode == "webrtc_peer_failed"
        }
    )
}

@Test
func decodedFramesKeepTraceMetadataAndGeneration() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )

    #expect(
        await peer.handle(
            .decodedFrame(
                generation: generation,
                frame: .init(
                    frameId: 42,
                    width: 1_920,
                    height: 1_080,
                    renderTimestampNs: 100,
                    rtpTimestamp: 120,
                    decodeTimestampNs: 160
                )
            )
        )
    )

    let frame = await events.events.last?.frame
    #expect(frame?.frameId == 42)
    #expect(frame?.renderTimestampNs == 100)
    #expect(frame?.rtpTimestamp == 120)
}

@Test
func controllerDecodesHostMessagesOnTheControlChannel() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    let data = try RemoteHostMessageCodec.encode(
        .displayList(
            displays: [
                .init(
                    id: "1",
                    frameX: 0,
                    frameY: 0,
                    frameWidth: 1_440,
                    frameHeight: 900,
                    pixelWidth: 2_880,
                    pixelHeight: 1_800,
                    isMain: true
                )
            ],
            activeId: "1"
        )
    )

    #expect(
        await peer.handle(
            .receivedInput(
                generation: generation,
                data: data,
                channel: WebRTCPeer.controlChannelLabel
            )
        )
    )

    let hostMessages = await events.events.compactMap(\.hostMessage)
    #expect(
        hostMessages == [
            .displayList(
                displays: [
                    .init(
                        id: "1",
                        frameX: 0,
                        frameY: 0,
                        frameWidth: 1_440,
                        frameHeight: 900,
                        pixelWidth: 2_880,
                        pixelHeight: 1_800,
                        isMain: true
                    )
                ],
                activeId: "1"
            )
        ]
    )
    // A clean host message must not be misparsed as input and kill the peer.
    #expect(await events.events.allSatisfy { $0.kind != .error })
    #expect(await engine.snapshot().4 == 0)
}

@Test
func hostSendsHostMessagesOnTheOrderedControlChannel() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: .init(rawValue: "generation"),
            iceServers: []
        )
    )

    try await peer.sendHostMessage(.displayActive(displayId: "2"))

    let sent = await engine.snapshot().2
    #expect(sent.map(\.0) == ["control"])
    #expect(
        try RemoteHostMessageCodec.decode(sent[0].1)
            == .displayActive(displayId: "2")
    )
}

@Test
func hostSendsAndControllerReceivesCursorOnTheDisposableMotionChannel() async throws {
    let hostEngine = RecordingPeerEngine()
    let host = WebRTCPeer(engine: hostEngine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await host.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )
    let cursor = RemoteCursorState(
        sequence: 1,
        displayId: "1",
        normalizedX: 0.5,
        normalizedY: 0.5,
        logicalWidth: 1_440,
        logicalHeight: 900,
        isVisible: true
    )

    try await host.sendHostMessage(.cursor(cursor))
    let sent = await hostEngine.snapshot().2
    #expect(sent.map(\.0) == [WebRTCPeer.motionChannelLabel])

    let controllerEngine = RecordingPeerEngine()
    let events = EventRecorder()
    let controller = WebRTCPeer(engine: controllerEngine) { event in
        await events.append(event)
    }
    try await controller.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    #expect(
        await controller.handle(
            .receivedInput(
                generation: generation,
                data: sent[0].1,
                channel: WebRTCPeer.motionChannelLabel
            )
        )
    )
    #expect(await events.events.last?.hostMessage == .cursor(cursor))
}

@Test
func reliableCursorGeometryArrivesBeforeControlReadyOnTheOrderedChannel() async throws {
    let hostEngine = RecordingPeerEngine()
    let host = WebRTCPeer(engine: hostEngine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await host.connect(
        .init(sessionId: "session-a", role: .host, generation: generation, iceServers: [])
    )
    let cursor = RemoteCursorState(
        sequence: 1, displayId: "1", normalizedX: 0.5, normalizedY: 0.5,
        logicalWidth: 2_560, logicalHeight: 1_440, isVisible: true
    )
    try await host.sendReliableCursorState(cursor)
    try await host.sendHostMessage(.controlReady(inputEpoch: 3))
    let sent = await hostEngine.snapshot().2
    #expect(sent.map(\.0) == [WebRTCPeer.controlChannelLabel, WebRTCPeer.controlChannelLabel])

    let controllerEngine = RecordingPeerEngine()
    let events = EventRecorder()
    let controller = WebRTCPeer(engine: controllerEngine) { await events.append($0) }
    try await controller.connect(
        .init(sessionId: "session-a", role: .controller, generation: generation, iceServers: [])
    )
    for (channel, data) in sent {
        #expect(await controller.handle(
            .receivedInput(generation: generation, data: data, channel: channel)
        ))
    }
    #expect(await events.events.compactMap(\.hostMessage) == [
        .cursor(cursor), .controlReady(inputEpoch: 3),
    ])
    #expect(await events.events.allSatisfy { $0.kind != .error })
    #expect(await controllerEngine.snapshot().4 == 0)
}

@Test
func reliableCursorGeometryPropagatesBackpressureWhileRegularCursorRemainsDisposable() async throws {
    let engine = RecordingPeerEngine()
    let host = WebRTCPeer(engine: engine) { _ in }
    try await host.connect(
        .init(sessionId: "session-a", role: .host, generation: .init(rawValue: "generation"), iceServers: [])
    )
    let cursor = RemoteCursorState(
        sequence: 1, displayId: "1", normalizedX: 0.5, normalizedY: 0.5,
        logicalWidth: 2_560, logicalHeight: 1_440, isVisible: true
    )
    await engine.failSends(.dataChannelBackpressure)
    try await host.sendHostMessage(.cursor(cursor))
    await #expect(throws: RemoteTransportError.dataChannelBackpressure) {
        try await host.sendReliableCursorState(cursor)
    }
    #expect(await engine.snapshot().2.isEmpty)
    await host.close()
    await #expect(throws: RemoteTransportError.closed) {
        try await host.sendReliableCursorState(cursor)
    }
}

@Test
func controllersCannotSendReliableCursorGeometry() async throws {
    let engine = RecordingPeerEngine()
    let controller = WebRTCPeer(engine: engine) { _ in }
    try await controller.connect(
        .init(sessionId: "session-a", role: .controller, generation: .init(rawValue: "generation"), iceServers: [])
    )
    let cursor = RemoteCursorState(
        sequence: 1, displayId: "1", normalizedX: 0.5, normalizedY: 0.5,
        logicalWidth: 2_560, logicalHeight: 1_440, isVisible: true
    )
    await #expect(throws: RemoteTransportError.adapterUnavailable) {
        try await controller.sendReliableCursorState(cursor)
    }
    #expect(await engine.snapshot().2.isEmpty)
}

@Test
func reliableCursorExceptionDoesNotPermitOtherHostMessageChannelMismatches() async throws {
    let cursor = RemoteCursorState(
        sequence: 1, displayId: "1", normalizedX: 0.5, normalizedY: 0.5,
        logicalWidth: 2_560, logicalHeight: 1_440, isVisible: true
    )
    let mismatches: [(RemoteHostMessage, String)] = [
        (.cursor(cursor), "unknown"),
        (.displayActive(displayId: "1"), WebRTCPeer.motionChannelLabel),
        (.controlReady(inputEpoch: 3), WebRTCPeer.motionChannelLabel),
        (.controlUnavailable(inputEpoch: 3, reason: "accessibility_revoked"), WebRTCPeer.motionChannelLabel),
    ]
    for (message, channel) in mismatches {
        let engine = RecordingPeerEngine()
        let events = EventRecorder()
        let controller = WebRTCPeer(engine: engine) { await events.append($0) }
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        try await controller.connect(
            .init(sessionId: "session-a", role: .controller, generation: generation, iceServers: [])
        )
        let data = try RemoteHostMessageCodec.encode(message)
        #expect(await controller.handle(
            .receivedInput(generation: generation, data: data, channel: channel)
        ))
        #expect(await events.events.compactMap(\.hostMessage).isEmpty)
        #expect(await events.events.contains {
            $0.kind == .error && $0.errorCode == "webrtc_host_message_channel_mismatch"
        })
        #expect(await engine.snapshot().4 == 1)
    }
}

@Test
func controllersCannotSendHostMessages() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: .init(rawValue: "generation"),
            iceServers: []
        )
    )

    do {
        try await peer.sendHostMessage(.displayActive(displayId: "2"))
        Issue.record("controller must not send host messages")
    } catch {
        #expect(error as? RemoteTransportError == .adapterUnavailable)
    }
    #expect(await engine.snapshot().2.isEmpty)
}

@Test
func hostRoleTreatsHostMessageFramesAsInputAndRejectsThem() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )
    let data = try RemoteHostMessageCodec.encode(
        .displayActive(displayId: "1")
    )

    #expect(
        await peer.handle(
            .receivedInput(
                generation: generation,
                data: data,
                channel: WebRTCPeer.controlChannelLabel
            )
        )
    )
    #expect(
        await events.events.contains {
            $0.kind == .error && $0.errorCode == "webrtc_invalid_input"
        }
    )
}

@Test
func stableHostCoalescesRepeatedRestartUntilAnswered()
    async throws
{
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )
    try await peer.receive(
        .description(
            .init(type: .answer, sdp: "v=0\r\na=fingerprint:sha-256 first")
        ),
        generation: generation
    )

    try await peer.restartIce()
    try await peer.restartIce()

    #expect(await engine.restartSnapshot() == 1)
    #expect(
        await events.events.filter {
            $0.kind == .localDescription && $0.description?.type == .offer
        }.count == 2
    )
}

@Test
func hostBuffersRestartCandidatesUntilItsOfferIsPublished() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )
    try await peer.receive(
        .description(
            .init(type: .answer, sdp: "v=0\r\na=fingerprint:sha-256 first")
        ),
        generation: generation
    )
    await engine.enableRestartIceGate()
    let restart = Task { try await peer.restartIce() }
    await engine.waitUntilRestartIceStarted()
    let candidate = RemoteICECandidate(
        candidate: "candidate:restart",
        sdpMid: "0",
        sdpMLineIndex: 0
    )

    _ = await peer.handle(
        .localCandidate(generation: generation, candidate: candidate)
    )
    #expect(
        await events.events.filter { $0.kind == .localCandidate }.isEmpty
    )

    await engine.releaseRestartIce()
    try await restart.value
    let recoveryEvents = await events.events.suffix(2)
    #expect(recoveryEvents.map(\.kind) == [.localDescription, .localCandidate])
}

@Test
func controllerCannotRestartIce() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: .init(rawValue: "generation"),
            iceServers: []
        )
    )

    await #expect(throws: RemoteTransportError.self) {
        try await peer.restartIce()
    }
    #expect(await engine.restartSnapshot() == 0)
}

@Test
func stableControllerAnswersASecondHostOffer() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )

    for suffix in ["first", "restart"] {
        try await peer.receive(
            .description(
                .init(
                    type: .offer,
                    sdp: "v=0\r\na=fingerprint:sha-256 \(suffix)"
                )
            ),
            generation: generation
        )
    }

    #expect(await engine.signalingSnapshot().0.count == 2)
    #expect(
        await events.events.filter {
            $0.kind == .localDescription && $0.description?.type == .answer
        }.count == 2
    )
}

@Test
func controllerRejectsAnOfferWhileAlreadyAnsweringOne() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )
    await engine.enableRemoteDescriptionGate()
    let firstOffer = Task {
        try await peer.receive(
            .description(
                .init(type: .offer, sdp: "v=0\r\na=fingerprint:sha-256 first")
            ),
            generation: generation
        )
    }
    await engine.waitUntilRemoteDescriptionStarted()

    await #expect(throws: RemoteWireError.self) {
        try await peer.receive(
            .description(
                .init(type: .offer, sdp: "v=0\r\na=fingerprint:sha-256 overlap")
            ),
            generation: generation
        )
    }
    await engine.releaseRemoteDescription()
    try await firstOffer.value
}

@Test
func hostRejectsRemoteOffers() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )

    await #expect(throws: RemoteTransportError.self) {
        try await peer.receive(
            .description(
                .init(type: .offer, sdp: "v=0\r\na=fingerprint:sha-256 glare")
            ),
            generation: generation
        )
    }
}

@Test
func transientDisconnectAndReconnectDoNotCloseThePeer() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )

    _ = await peer.handle(.disconnected(generation: generation))
    _ = await peer.handle(.reconnected(generation: generation))

    #expect(await engine.snapshot().4 == 0)
    #expect(await events.events.map(\.kind).suffix(2) == [.disconnected, .reconnected])
}

@Test
func recoveryRequiredIsNonTerminalAtThePeerLayer() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await peer.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )

    _ = await peer.handle(
        .recoveryRequired(
            generation: generation,
            code: "webrtc_peer_failed"
        )
    )

    #expect(await engine.snapshot().4 == 0)
    let recordedEvents = await events.events
    #expect(
        recordedEvents.last?.kind == .recoveryRequired
            && recordedEvents.last?.errorCode
                == "webrtc_peer_failed"
    )
}

@Test
func nativeEngineLoadsThePinnedFrameworkAndClosesWithoutAConnection() async {
    let engine = NativeWebRTCEngine()
    await engine.close()
}

@Test
func refreshingIceServersRejectsStaleGenerationAndKeepsThePeerOpen() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "current-refresh")
    try await peer.connect(.init(sessionId: "s", role: .host, generation: generation, iceServers: []))
    let servers = [RemoteICEServer(urls: ["turn:relay.example:3478"], username: "test", credential: "fresh")]
    try await peer.updateIceServers(servers, generation: generation)
    await #expect(throws: RemoteTransportError.closed) {
        try await peer.updateIceServers(servers, generation: .init(rawValue: "old"))
    }
    await #expect(throws: RemoteWireError.invalidValue) {
        try await peer.updateIceServers([.init(urls: ["https://invalid.example"], username: nil, credential: nil)], generation: generation)
    }
    try await peer.sendHostMessage(.displayActive(displayId: "still-open"))
    await peer.close()
    await #expect(throws: RemoteTransportError.closed) {
        try await peer.updateIceServers(servers, generation: generation)
    }
}

@Test
func duplicateAcceptedAnswerCannotSettleANewerIceOffer() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "answer-replay")
    try await peer.connect(.init(sessionId: "s", role: .host, generation: generation, iceServers: []))
    let old = RemoteSessionDescription(type: .answer, sdp: "v=0\r\na=ice-ufrag:old")
    let fresh = RemoteSessionDescription(type: .answer, sdp: "v=0\r\na=ice-ufrag:fresh")
    try await peer.receive(.description(old), generation: generation)
    try await peer.receive(.description(old), generation: generation)
    try await peer.restartIce()
    try await peer.receive(.description(old), generation: generation)
    try await peer.receive(.description(fresh), generation: generation)
    #expect(await engine.signalingSnapshot().0 == [old, fresh])
    await peer.close()
}

@Test func answerReplaysHostCandidatesLostOnTheControllersPreviousSocket() async throws {
    let engine = RecordingPeerEngine(), events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "candidate-recovery")
    try await peer.connect(.init(sessionId: "s", role: .host, generation: generation, iceServers: []))
    let candidate = RemoteICECandidate(candidate: "candidate:1 1 udp 1 203.0.113.1 50000 typ relay", sdpMid: "0", sdpMLineIndex: 0)
    #expect(await peer.handle(.localCandidate(generation: generation, candidate: candidate)))
    let answer = RemoteSessionDescription(type: .answer, sdp: "v=0\r\na=ice-ufrag:current")
    try await peer.receive(.description(answer), generation: generation)
    #expect(await events.events.filter { $0.kind == .localCandidate }.count == 2)
    // Repeated answers cannot flood candidates or re-apply native SDP.
    for _ in 0..<4 { try await peer.receive(.description(answer), generation: generation) }
    #expect(await events.events.filter { $0.kind == .localCandidate }.count == 2)
    try await Task.sleep(for: .milliseconds(1050))
    try await peer.receive(.description(answer), generation: generation)
    #expect(await events.events.filter { $0.kind == .localCandidate }.count == 3)
    #expect(await engine.signalingSnapshot().0 == [answer])
    try await peer.restartIce()
    try await peer.receive(.description(answer), generation: generation)
    #expect(await events.events.filter { $0.kind == .localCandidate }.count == 3)
    let fresh = RemoteSessionDescription(type: .answer, sdp: "v=0\r\na=ice-ufrag:fresh")
    try await peer.receive(.description(fresh), generation: generation)
    #expect(await events.events.filter { $0.kind == .localCandidate }.count == 3, "old-round candidates cannot be replayed")
    await peer.close()
}

@Test(arguments: [RemoteRole.host, RemoteRole.controller])
func duplicateDescriptionWhileNativeApplyIsPendingIsNotAppliedTwice(role: RemoteRole) async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "pending-description")
    try await peer.connect(.init(sessionId: "s", role: role, generation: generation, iceServers: []))
    await engine.enableRemoteDescriptionGate()
    let description = RemoteSessionDescription(type: role == .host ? .answer : .offer, sdp: "v=0\r\na=ice-ufrag:held")
    let first = Task { try await peer.receive(.description(description), generation: generation) }
    await engine.waitUntilRemoteDescriptionStarted()
    try await peer.receive(.description(description), generation: generation)
    await engine.releaseRemoteDescription()
    try await first.value
    #expect(await engine.signalingSnapshot().0 == [description])
    if role == .controller {
        try await peer.receive(.description(description), generation: generation)
        let answers = await events.events.compactMap(\.description)
        #expect(answers.count == 2)
        #expect(answers.first == answers.last)
        #expect(await engine.signalingSnapshot().0 == [description])
    }
    await peer.close()
}

@Test
func videoReceiverFeedbackNegotiatesOnceAndPreservesOrdinaryTraffic() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback")
    let (host, hostEngine, hostEvents) = try await makeVideoFeedbackPeer(role: .host, generation: generation)
    let (controller, controllerEngine, controllerEvents) = try await makeVideoFeedbackPeer(role: .controller, generation: generation)
    try await host.requestVideoReceiverFeedback()
    try await host.requestVideoReceiverFeedback()
    let invitation = try #require(await hostEngine.snapshot().2.first)
    #expect(invitation.0 == WebRTCPeer.controlChannelLabel)
    #expect(try RemoteVideoFeedbackCodec.decode(invitation.1) == .request)
    #expect(await hostEngine.feedbackSendAttempts == [.request])
    for _ in 0..<2 {
        #expect(await controller.handle(.receivedInput(
            generation: generation, data: invitation.1, channel: invitation.0
        )))
    }
    #expect(await controllerEngine.feedbackEnabledGenerations == [generation])
    let unknown = RemoteVideoReceiverFeedback(sequence: 1, decodePressure: .unknown, thermalLimited: false)
    #expect(await controller.handle(.videoReceiverFeedback(generation: generation, feedback: unknown)))
    let report = try #require(await controllerEngine.snapshot().2.first)
    #expect(report.0 == WebRTCPeer.motionChannelLabel)
    #expect(await host.handle(.receivedInput(generation: generation, data: report.1, channel: report.0)))
    #expect(await hostEngine.receivedFeedback.map(\.1) == [unknown])
    #expect(await hostEngine.receivedFeedback.map(\.0) == [generation])

    let inputs: [RemoteInputEvent] = [
        .pointerMove(sequence: 1, dx: 2, dy: 3),
        .button(sequence: 2, button: .left, isDown: true),
    ]
    for input in inputs {
        #expect(await host.handle(.receivedInput(
            generation: generation, data: try RemoteInputCodec.encode(input),
            channel: input.isReliable ? WebRTCPeer.controlChannelLabel : WebRTCPeer.motionChannelLabel
        )))
    }
    #expect(await hostEvents.events.compactMap(\.input) == inputs)
    #expect(await controller.handle(.receivedInput(
        generation: generation, data: try RemoteHostMessageCodec.encode(.controlReady(inputEpoch: 2)),
        channel: WebRTCPeer.controlChannelLabel
    )))
    #expect(await controllerEvents.events.compactMap(\.hostMessage) == [.controlReady(inputEpoch: 2)])
    #expect(await hostEvents.events.allSatisfy { $0.kind != .error })
    #expect(await controllerEvents.events.allSatisfy { $0.kind != .error })
    await host.close()
    await controller.close()
}

@Test
func videoReceiverFeedbackRequiresTheHostInvitationBeforeAnyReport() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback")
    let (controller, engine, _) = try await makeVideoFeedbackPeer(role: .controller, generation: generation)
    let report = RemoteVideoReceiverFeedback(sequence: 1, decodePressure: .limited, thermalLimited: true)
    #expect(await controller.handle(.videoReceiverFeedback(generation: generation, feedback: report)))
    #expect(await engine.feedbackSendAttempts.isEmpty)
    await #expect(throws: RemoteTransportError.adapterUnavailable) {
        try await controller.requestVideoReceiverFeedback()
    }
    #expect(await engine.feedbackSendAttempts.isEmpty)
    await controller.close()
    await #expect(throws: RemoteTransportError.closed) {
        try await controller.requestVideoReceiverFeedback()
    }
}

@Test
func videoReceiverFeedbackRejectsWrongRolesUnsolicitedReportsAndMotionChannelFrames() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback")
    let report = RemoteVideoFeedbackMessage.report(.init(sequence: 1, decodePressure: .normal, thermalLimited: false))
    let invalid: [(RemoteRole, RemoteVideoFeedbackMessage, String, String)] = [
        (.host, .request, WebRTCPeer.controlChannelLabel, "webrtc_invalid_receiver_feedback"),
        (.controller, report, WebRTCPeer.controlChannelLabel, "webrtc_invalid_receiver_feedback"),
        (.host, report, WebRTCPeer.controlChannelLabel, "webrtc_invalid_receiver_feedback"),
        (.controller, .request, WebRTCPeer.motionChannelLabel, "webrtc_feedback_channel_mismatch"),
        (.host, report, WebRTCPeer.motionChannelLabel, "webrtc_feedback_channel_mismatch"),
    ]
    for (role, message, channel, expectedError) in invalid {
        let (peer, engine, events) = try await makeVideoFeedbackPeer(role: role, generation: generation)
        #expect(await peer.handle(.receivedInput(
            generation: generation, data: try RemoteVideoFeedbackCodec.encode(message), channel: channel
        )))
        #expect(await events.events.contains { $0.kind == .error && $0.errorCode == expectedError })
        #expect(await events.events.compactMap(\.input).isEmpty)
        #expect(await engine.feedbackEnabledGenerations.isEmpty)
        #expect(await engine.receivedFeedback.isEmpty)
        #expect(await engine.snapshot().4 == 1)
    }
}

@Test
func videoReceiverFeedbackMalformedFramesFailClosedWithoutBecomingInput() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback")
    let invalid = [
        Data("NVR1".utf8),
        Data("NVR1{}".utf8),
        Data("NVR1".utf8) + Data(repeating: 0x20, count: 509),
        Data(#"NVR1{"type":"video.receiver.report.v1","feedback":{"sequence":0,"decodePressure":"normal","thermalLimited":false}}"#.utf8),
        Data(#"NVR1{"type":"video.receiver.report.v1","feedback":{"sequence":1,"decodePressure":"healthy","thermalLimited":false}}"#.utf8),
    ]
    for data in invalid {
        let (peer, engine, events) = try await makeVideoFeedbackPeer(role: .host, generation: generation)
        try await peer.requestVideoReceiverFeedback()
        #expect(await peer.handle(.receivedInput(
            generation: generation, data: data, channel: WebRTCPeer.controlChannelLabel
        )))
        #expect(await events.events.contains {
            $0.kind == .error && $0.errorCode == "webrtc_invalid_receiver_feedback"
        })
        #expect(await events.events.compactMap(\.input).isEmpty)
        #expect(await engine.receivedFeedback.isEmpty)
        #expect(await engine.snapshot().4 == 1)
    }
}

@Test
func videoReceiverFeedbackIgnoresReplaysButAcceptsNewerUnknownEvidence() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback")
    let (host, engine, events) = try await makeVideoFeedbackPeer(role: .host, generation: generation)
    try await host.requestVideoReceiverFeedback()
    let reports: [RemoteVideoReceiverFeedback] = [
        .init(sequence: 2, decodePressure: .limited, thermalLimited: true),
        .init(sequence: 2, decodePressure: .normal, thermalLimited: false),
        .init(sequence: 1, decodePressure: .normal, thermalLimited: false),
        .init(sequence: 3, decodePressure: .unknown, thermalLimited: false),
    ]
    for report in reports {
        #expect(await host.handle(.receivedInput(
            generation: generation, data: try RemoteVideoFeedbackCodec.encode(.report(report)),
            channel: WebRTCPeer.controlChannelLabel
        )))
    }
    #expect(await engine.receivedFeedback.map(\.1) == [reports[0], reports[3]])
    #expect(await events.events.allSatisfy { $0.kind != .error })
    #expect(await engine.snapshot().4 == 0)
    await host.close()
}

@Test
func videoReceiverFeedbackRejectsStaleGenerationAndResetsInvitationAndSequenceOnNewPeer() async throws {
    let old = RemoteConnectionGeneration(rawValue: "old")
    let current = RemoteConnectionGeneration(rawValue: "current")
    let (host, engine, _) = try await makeVideoFeedbackPeer(role: .host, generation: old)
    try await host.requestVideoReceiverFeedback()
    let oldReport = try RemoteVideoFeedbackCodec.encode(.report(.init(
        sequence: 99, decodePressure: .limited, thermalLimited: true
    )))
    #expect(await host.handle(.receivedInput(generation: old, data: oldReport, channel: WebRTCPeer.controlChannelLabel)))
    await host.close()
    try await host.connect(.init(sessionId: "new", role: .host, generation: current, iceServers: []))
    try await host.requestVideoReceiverFeedback()
    #expect(await engine.feedbackSendAttempts == [.request, .request])
    #expect(await !host.handle(.receivedInput(generation: old, data: oldReport, channel: WebRTCPeer.controlChannelLabel)))
    #expect(await !host.handle(.videoReceiverFeedback(
        generation: old, feedback: .init(sequence: 100, decodePressure: .limited, thermalLimited: true)
    )))
    let freshReport = RemoteVideoReceiverFeedback(sequence: 1, decodePressure: .unknown, thermalLimited: false)
    #expect(await host.handle(.receivedInput(
        generation: current, data: try RemoteVideoFeedbackCodec.encode(.report(freshReport)),
        channel: WebRTCPeer.controlChannelLabel
    )))
    #expect(await engine.receivedFeedback.map(\.1.sequence) == [99, 1])
    #expect(await engine.receivedFeedback.map(\.0) == [old, current])
    await host.close()
    #expect(await !host.handle(.receivedInput(generation: current, data: oldReport, channel: WebRTCPeer.controlChannelLabel)))
}

@Test
func videoReceiverFeedbackInvitationBackpressureIsSingleFlightAndCanRetryWithoutClosingPeer() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback")
    let (host, engine, events) = try await makeVideoFeedbackPeer(role: .host, generation: generation)
    await engine.enableFeedbackSendGate()
    let first = Task { try await host.requestVideoReceiverFeedback() }
    await engine.waitUntilFeedbackSendCount(1)
    for _ in 0..<10 { try await host.requestVideoReceiverFeedback() }
    #expect(await engine.feedbackSendAttempts == [.request])
    #expect(await engine.maximumActiveFeedbackSends == 1)
    await engine.failSends(.dataChannelBackpressure)
    await engine.releaseFeedbackSend(at: 1)
    await #expect(throws: RemoteTransportError.dataChannelBackpressure) { try await first.value }
    #expect(await engine.snapshot().4 == 0)
    #expect(await events.events.allSatisfy { $0.kind != .error })
    await engine.failSends(nil)
    let retry = Task { try await host.requestVideoReceiverFeedback() }
    await engine.waitUntilFeedbackSendCount(2)
    await engine.releaseFeedbackSend(at: 2)
    try await retry.value
    try await host.requestVideoReceiverFeedback()
    #expect(await engine.feedbackSendAttempts == [.request, .request])
    #expect(await engine.snapshot().2.count == 1)
    await host.close()
}

@Test
func videoReceiverFeedbackReportsDropUnderBackpressureWithoutBlockingInputOrGrowingAQueue() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback")
    let (controller, engine, events) = try await makeVideoFeedbackPeer(role: .controller, generation: generation)
    #expect(await controller.handle(.receivedInput(
        generation: generation, data: try RemoteVideoFeedbackCodec.encode(.request), channel: WebRTCPeer.controlChannelLabel
    )))
    await engine.enableFeedbackSendGate()
    let first = Task { await controller.handle(.videoReceiverFeedback(
        generation: generation, feedback: .init(sequence: 1, decodePressure: .limited, thermalLimited: true)
    )) }
    await engine.waitUntilFeedbackSendCount(1)
    for sequence in 2...100 {
        #expect(await controller.handle(.videoReceiverFeedback(
            generation: generation, feedback: .init(sequence: UInt64(sequence), decodePressure: .normal, thermalLimited: false)
        )))
    }
    let button = RemoteInputEvent.button(sequence: 1, button: .left, isDown: true)
    try await controller.send(button, delivery: .reliableOrdered)
    #expect(await controller.handle(.connected(generation: generation, path: .lan)))
    #expect(await events.events.contains { $0.kind == .connected })
    let deliveredWhileFeedbackIsBlocked = await engine.snapshot().2
    #expect(deliveredWhileFeedbackIsBlocked.map(\.0) == [WebRTCPeer.controlChannelLabel])
    // JSON field order is not canonical. Compare the exact decoded event;
    // retaining nil entries also fails if any unexpected payload was sent.
    #expect(deliveredWhileFeedbackIsBlocked.map { try? RemoteInputCodec.decode($0.1) } == [button])
    #expect(await engine.activeFeedbackSends == 1)
    #expect(await engine.feedbackSendAttempts.count == 1)
    #expect(await engine.maximumActiveFeedbackSends == 1)
    await engine.failSends(.dataChannelBackpressure)
    await engine.releaseFeedbackSend(at: 1)
    #expect(await first.value)
    #expect(await engine.snapshot().4 == 0)
    #expect(await events.events.allSatisfy { $0.kind != .error })
    await engine.failSends(nil)
    let fresh = RemoteVideoReceiverFeedback(sequence: 101, decodePressure: .unknown, thermalLimited: false)
    let next = Task { await controller.handle(.videoReceiverFeedback(generation: generation, feedback: fresh)) }
    await engine.waitUntilFeedbackSendCount(2)
    await engine.releaseFeedbackSend(at: 2)
    #expect(await next.value)
    #expect(await engine.feedbackSendAttempts.count == 2)
    #expect(await engine.feedbackSendAttempts.last == .report(fresh))
    #expect(await engine.maximumActiveFeedbackSends == 1)
    #expect(await engine.snapshot().2.count == 2)
    await controller.close()
}

@Test
func videoReceiverFeedbackOldSendCompletionCannotClearNewGenerationSingleFlight() async throws {
    let old = RemoteConnectionGeneration(rawValue: "old")
    let current = RemoteConnectionGeneration(rawValue: "current")
    let (controller, engine, _) = try await makeVideoFeedbackPeer(role: .controller, generation: old)
    let invitation = try RemoteVideoFeedbackCodec.encode(.request)
    #expect(await controller.handle(.receivedInput(generation: old, data: invitation, channel: WebRTCPeer.controlChannelLabel)))
    await engine.enableFeedbackSendGate()
    let oldSend = Task { await controller.handle(.videoReceiverFeedback(
        generation: old, feedback: .init(sequence: 99, decodePressure: .limited, thermalLimited: true)
    )) }
    await engine.waitUntilFeedbackSendCount(1)
    await controller.close()
    try await controller.connect(.init(sessionId: "new", role: .controller, generation: current, iceServers: []))
    // A new connection cannot inherit the previous invitation.
    #expect(await controller.handle(.videoReceiverFeedback(
        generation: current, feedback: .init(sequence: 1, decodePressure: .normal, thermalLimited: false)
    )))
    #expect(await engine.feedbackSendAttempts.count == 1)
    #expect(await controller.handle(.receivedInput(generation: current, data: invitation, channel: WebRTCPeer.controlChannelLabel)))
    let currentSend = Task { await controller.handle(.videoReceiverFeedback(
        generation: current, feedback: .init(sequence: 2, decodePressure: .unknown, thermalLimited: false)
    )) }
    await engine.waitUntilFeedbackSendCount(2)
    await engine.releaseFeedbackSend(at: 1)
    #expect(await oldSend.value)
    #expect(await !controller.handle(.videoReceiverFeedback(
        generation: old, feedback: .init(sequence: 100, decodePressure: .limited, thermalLimited: true)
    )))
    #expect(await controller.handle(.videoReceiverFeedback(
        generation: current, feedback: .init(sequence: 3, decodePressure: .normal, thermalLimited: false)
    )))
    #expect(await engine.feedbackSendAttempts.count == 2)
    #expect(await engine.activeFeedbackSends == 1)
    #expect(await engine.feedbackEnabledGenerations == [old, current])
    await engine.releaseFeedbackSend(at: 2)
    #expect(await currentSend.value)
    await controller.close()
}

private func makeVideoFeedbackPeer(
    role: RemoteRole, generation: RemoteConnectionGeneration
) async throws -> (WebRTCPeer, RecordingPeerEngine, EventRecorder) {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    try await peer.connect(.init(sessionId: "feedback-session", role: role, generation: generation, iceServers: []))
    return (peer, engine, events)
}

@Test
func videoReceiverFeedbackOldInvitationCompletionCannotRearmNewGenerationInvitation() async throws {
    let old = RemoteConnectionGeneration(rawValue: "old")
    let current = RemoteConnectionGeneration(rawValue: "current")
    let (host, engine, _) = try await makeVideoFeedbackPeer(role: .host, generation: old)
    await engine.enableFeedbackSendGate()
    let oldSend = Task { try await host.requestVideoReceiverFeedback() }
    await engine.waitUntilFeedbackSendCount(1)
    await host.close()
    try await host.connect(.init(sessionId: "new", role: .host, generation: current, iceServers: []))
    let currentSend = Task { try await host.requestVideoReceiverFeedback() }
    await engine.waitUntilFeedbackSendCount(2)
    await engine.releaseFeedbackSend(at: 1)
    await #expect(throws: CancellationError.self) { try await oldSend.value }
    try await host.requestVideoReceiverFeedback()
    #expect(await engine.feedbackSendAttempts.count == 2)
    await engine.releaseFeedbackSend(at: 2)
    try await currentSend.value
    try await host.requestVideoReceiverFeedback()
    #expect(await engine.feedbackSendAttempts.count == 2)
    await host.close()
}

@Test
func videoReceiverFeedbackInvalidLocalSamplesAndHostSamplesNeverSendOrCloseMedia() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback")
    let (controller, engine, events) = try await makeVideoFeedbackPeer(role: .controller, generation: generation)
    #expect(await controller.handle(.receivedInput(
        generation: generation, data: try RemoteVideoFeedbackCodec.encode(.request), channel: WebRTCPeer.controlChannelLabel
    )))
    for sequence in [UInt64(0), RemoteInputEpoch.maximumSafeInteger + 1] {
        #expect(await controller.handle(.videoReceiverFeedback(
            generation: generation, feedback: .init(sequence: sequence, decodePressure: .normal, thermalLimited: false)
        )))
    }
    #expect(await engine.feedbackSendAttempts.isEmpty)
    #expect(await engine.snapshot().4 == 0)
    #expect(await events.events.allSatisfy { $0.kind != .error })
    let valid = RemoteVideoReceiverFeedback(sequence: 1, decodePressure: .unknown, thermalLimited: false)
    #expect(await controller.handle(.videoReceiverFeedback(generation: generation, feedback: valid)))
    #expect(await engine.feedbackSendAttempts == [.report(valid)])
    await controller.close()

    let (host, hostEngine, _) = try await makeVideoFeedbackPeer(role: .host, generation: generation)
    #expect(await host.handle(.videoReceiverFeedback(generation: generation, feedback: valid)))
    #expect(await hostEngine.feedbackSendAttempts.isEmpty)
    await host.close()
}

@Test func agentMetadataHasItsOwnBoundedChannelAndCannotFailMedia() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "agent-test")
    try await peer.connect(.init(sessionId: "session", role: .host, generation: generation, iceServers: []))
    let channels = await engine.snapshot().1
    let optional = channels.first { $0.label == WebRTCPeer.agentChannelLabel }
    #expect(optional?.ordered == true)
    #expect(optional?.maximumRetransmits == 0)
    try await peer.sendHostMessage(.agentContext(nil))
    #expect(await engine.snapshot().2.last?.0 == WebRTCPeer.agentChannelLabel)
    let before = await events.events.count
    _ = await peer.handle(.receivedInput(generation: generation, data: Data("bad metadata".utf8), channel: WebRTCPeer.agentChannelLabel))
    #expect(await events.events.count == before)
    #expect(await engine.snapshot().4 == 0)
    #expect(WebRTCDataChannelBackpressurePolicy.decision(channel: WebRTCPeer.agentChannelLabel, bufferedAmount: 1) == .dropDisposableMotion)
    #expect(WebRTCDataChannelBackpressurePolicy.decision(channel: WebRTCPeer.controlChannelLabel, bufferedAmount: 1) == .send)
    await peer.close()
}

@Test func clipboardFramesUseTheirOwnReliableChannelAndCannotFailMedia() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "clipboard-test")
    try await peer.connect(.init(sessionId: "session", role: .controller, generation: generation, iceServers: []))
    let hello = try RemoteClipboardCodec.encode(.hello(.init(enabled: true)))
    try await peer.sendClipboard(hello)
    #expect(await engine.snapshot().2.last?.0 == WebRTCPeer.clipboardChannelLabel)
    _ = await peer.handle(.receivedInput(generation: generation, data: hello, channel: WebRTCPeer.clipboardChannelLabel))
    #expect(await events.events.last?.kind == .clipboard)
    #expect(await events.events.last?.clipboardData == hello)
    let before = await events.events.count
    _ = await peer.handle(.receivedInput(generation: generation,
        data: Data(repeating: 1, count: RemoteClipboardPolicy.maxFrameBytes + 1), channel: WebRTCPeer.clipboardChannelLabel))
    #expect(await events.events.count == before)
    #expect(await engine.snapshot().4 == 0)
    #expect(WebRTCDataChannelBackpressurePolicy.decision(channel: WebRTCPeer.clipboardChannelLabel,
        bufferedAmount: WebRTCDataChannelBackpressurePolicy.clipboardLimitBytes + 1) == .failReliable)
    await peer.close()
}

@Test func currentConversationRequestsReachTheHostOnTheOptionalChannel() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let events = EventRecorder()
    let host = WebRTCPeer(engine: RecordingPeerEngine()) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "resolve-test")
    try await peer.connect(.init(sessionId: "session", role: .controller, generation: generation, iceServers: []))
    try await host.connect(.init(sessionId: "session", role: .host, generation: generation, iceServers: []))
    let identity = RemoteAgentResolveRequest(requestId: UUID().uuidString, engine: .codex,
        surfaceId: "app-123", sourceDeviceId: "mac-a")
    let request = RemoteInputEvent(kind: .agentResolve, sequence: 0,
        generation: generation.rawValue, deltaX: nil, deltaY: nil, positionX: nil, positionY: nil,
        button: nil, isDown: true, pressedKeys: [], pressedButtons: [],
        text: try #require(identity.encoded()), displayId: "1", inputEpoch: 1)
    try await peer.send(request, delivery: .reliableOrdered)
    let sent = try #require(await engine.snapshot().2.last)
    #expect(sent.0 == WebRTCPeer.agentChannelLabel)
    _ = await host.handle(.receivedInput(generation: generation, data: sent.1, channel: sent.0))
    let received = try #require(await events.events.last { $0.kind == .input }?.input)
    #expect(received == request)
    #expect(RemoteAgentResolveRequest.decode(received.text) == identity)
    await peer.close()
    await host.close()
}

@Test
func iceRestartRequestIsIgnoredWithoutAHostRole() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let controller = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await controller.connect(
        .init(
            sessionId: "session-a",
            role: .controller,
            generation: generation,
            iceServers: []
        )
    )

    #expect(await controller.handleIceRestartRequest() == .ignored)
    #expect(await engine.restartSnapshot() == 0)
    try await controller.receive(
        .restartRequest(reason: "ice_failed"),
        generation: generation
    )
    #expect(await events.events.allSatisfy { $0.kind != .error })
}

@Test
func stableHostRestartsIceOnControllerRequest() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let host = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await host.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )
    try await host.receive(
        .description(.init(type: .answer, sdp: "v=0\r\na=fingerprint:sha-256 peer")),
        generation: generation
    )

    #expect(await host.handleIceRestartRequest() == .restarted)
    #expect(await engine.restartSnapshot() == 1)
    let offers = await events.events.filter {
        $0.kind == .localDescription && $0.description?.type == .offer
    }
    #expect(offers.count == 2)
}

@Test
func inFlightRestartOnlyRetransmitsTheIdenticalOffer() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let host = WebRTCPeer(engine: engine) { event in
        await events.append(event)
    }
    let generation = RemoteConnectionGeneration(rawValue: "generation")
    try await host.connect(
        .init(
            sessionId: "session-a",
            role: .host,
            generation: generation,
            iceServers: []
        )
    )

    // Phase is still awaitingAnswer: the initial offer never settled. A
    // retransmission must be byte-identical so both replay fences hold.
    #expect(await host.handleIceRestartRequest() == .reoffered)
    #expect(await engine.restartSnapshot() == 0)
    let offers = await events.events.filter {
        $0.kind == .localDescription && $0.description?.type == .offer
    }
    #expect(offers.count == 2)
    #expect(offers[0].description == offers[1].description)
}

@Test
func relayAndDirectCandidatesFlowImmediately() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "parallel-paths")
    try await peer.connect(.init(sessionId: "parallel-paths", role: .controller,
        generation: generation, iceServers: []))
    try await peer.receive(.description(.init(type: .offer,
        sdp: "v=0\r\na=fingerprint:sha-256 offer")), generation: generation)
    // TURN over TCP commonly advertises a UDP relay candidate. Neither this
    // candidate nor a TCP candidate may wait for a timer or ICE failure.
    let candidates = [
        "candidate:3 1 tcp 41885439 203.0.113.10 9 typ relay tcptype active",
        "candidate:4 1 udp 41689087 203.0.113.10 51234 typ relay"
    ].map { RemoteICECandidate(candidate: $0, sdpMid: "0", sdpMLineIndex: 0) }
    for candidate in candidates {
        _ = await peer.handle(.localCandidate(generation: generation, candidate: candidate))
        try await peer.receive(.candidate(candidate), generation: generation)
    }
    #expect(await events.events.filter { $0.kind == .localCandidate }.compactMap(\.candidate) == candidates)
    #expect(await engine.candidates == candidates)
    _ = await peer.handle(.connected(generation: generation, path: .relay))
    let direct = RemoteICECandidate(candidate: "candidate:1 1 udp 2122260223 192.168.1.2 54323 typ host",
        sdpMid: "0", sdpMLineIndex: 0)
    _ = await peer.handle(.localCandidate(generation: generation, candidate: direct))
    try await peer.receive(.candidate(direct), generation: generation)
    #expect(await engine.candidates == candidates + [direct])
    #expect(await events.events.filter { $0.kind == .localCandidate }.compactMap(\.candidate) == candidates + [direct])
    await peer.close()
}

@Test func recoveredOldPathCannotCompletePendingRenegotiation() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "recovery-race")
    try await peer.connect(.init(sessionId: "recovery-race", role: .host,
        generation: generation, iceServers: []))
    try await peer.receive(.description(.init(type: .answer,
        sdp: "v=0\r\na=fingerprint:sha-256 initial")), generation: generation)
    _ = await peer.handle(.connected(generation: generation, path: .p2p))
    _ = await peer.handle(.disconnected(generation: generation))
    try await peer.restartIce()
    _ = await peer.handle(.reconnected(generation: generation))
    #expect(await events.events.filter { $0.kind == .reconnected }.isEmpty)
    try await peer.receive(.description(.init(type: .answer,
        sdp: "v=0\r\na=fingerprint:sha-256 restarted")), generation: generation)
    #expect(await events.events.filter { $0.kind == .reconnected }.count == 1)
}

@Test func lateRestartAnswerCannotRecoverASecondDisconnectedPath() async throws {
    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    let generation = RemoteConnectionGeneration(rawValue: "flapping-path")
    try await peer.connect(.init(sessionId: "flapping-path", role: .host,
        generation: generation, iceServers: []))
    try await peer.receive(.description(.init(type: .answer,
        sdp: "v=0\r\na=fingerprint:sha-256 initial")), generation: generation)
    _ = await peer.handle(.disconnected(generation: generation))
    try await peer.restartIce()
    _ = await peer.handle(.reconnected(generation: generation))
    _ = await peer.handle(.disconnected(generation: generation))
    try await peer.restartIce()
    try await peer.receive(.description(.init(type: .answer,
        sdp: "v=0\r\na=fingerprint:sha-256 new")), generation: generation)
    #expect(await events.events.filter { $0.kind == .reconnected }.isEmpty)
    #expect(await engine.restartSnapshot() == 1)
    _ = await peer.handle(.reconnected(generation: generation))
    #expect(await events.events.filter { $0.kind == .reconnected }.count == 1)
}

@Test func peerPreservesRelayCandidatesInTrickleAndSDPAndRefresh() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let g = RemoteConnectionGeneration(rawValue: "direct-only")
    try await peer.connect(.init(sessionId: "direct-only", role: .controller, generation: g, iceServers: []))
    let relay = "candidate:r 1 udp 100 1.2.3.4 1234 typ relay"
    try await peer.receive(.description(.init(type: .offer, sdp: "v=0\r\na=\(relay)\r\n")), generation: g)
    try await peer.receive(.candidate(.init(candidate: relay, sdpMid: "0", sdpMLineIndex: 0)), generation: g)
    #expect(await engine.candidates.count == 1)
    #expect(await engine.remoteDescriptions.allSatisfy { $0.sdp.contains("typ relay") })
    try await peer.updateIceServers([.init(urls: ["turn:example.com:3478"], username: "u", credential: "c")], generation: g)
    #expect(await engine.configuredServers.first?.credential == "c")
    await peer.close()
}

@Test func directRetryPreservesCheckingAndHealthyPeerAndRetriesAnotherFailedRound() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let g = RemoteConnectionGeneration(rawValue: "direct-retry")
    try await peer.connect(.init(sessionId: "direct-retry", role: .host, generation: g, iceServers: []))
    try await peer.receive(.description(.init(type: .answer, sdp: "first-answer")), generation: g)
    #expect(await peer.retryFailedDirectConnection() == .ignored)
    _ = await peer.handle(.recoveryRequired(generation: g, code: "webrtc_peer_failed"))
    #expect(await peer.retryFailedDirectConnection() == .restarted)
    #expect(await peer.retryFailedDirectConnection() == .reoffered)
    #expect(await engine.restartIceCount == 1)
    try await peer.receive(.description(.init(type: .answer, sdp: "second-answer")), generation: g)
    #expect(await peer.retryFailedDirectConnection() == .ignored)
    _ = await peer.handle(.recoveryRequired(generation: g, code: "webrtc_peer_failed"))
    #expect(await peer.retryFailedDirectConnection() == .restarted)
    #expect(await engine.restartIceCount == 2)
    try await peer.receive(.description(.init(type: .answer, sdp: "third-answer")), generation: g)
    _ = await peer.handle(.connected(generation: g, path: .p2p))
    #expect(await peer.retryFailedDirectConnection() == .ignored)
    await peer.close()
    #expect(await peer.retryFailedDirectConnection() == .ignored)
}

@Test func hostReportsAnUnansweredOfferEvenOnAUsableTransport() async throws {
    // A restart Offer lost with the phone's old signaling socket
    // left the host awaiting an Answer while media still flowed.
    let engine = RecordingPeerEngine()
    let host = WebRTCPeer(engine: engine) { _ in }
    let g = RemoteConnectionGeneration(rawValue: "unanswered-offer")
    try await host.connect(.init(sessionId: "unanswered-offer", role: .host, generation: g, iceServers: []))
    #expect(await host.isAwaitingAnswer)
    try await host.receive(.description(.init(type: .answer, sdp: "first-answer")), generation: g)
    _ = await host.handle(.connected(generation: g, path: .p2p))
    #expect(!(await host.isAwaitingAnswer))
    _ = await host.handle(.recoveryRequired(generation: g, code: "webrtc_peer_failed"))
    #expect(await host.retryFailedDirectConnection() == .restarted)
    _ = await host.handle(.reconnected(generation: g))
    #expect(await host.isDirectTransportReady)
    #expect(await host.isAwaitingAnswer)
    try await host.receive(.description(.init(type: .answer, sdp: "restart-answer")), generation: g)
    #expect(!(await host.isAwaitingAnswer))

    let controller = WebRTCPeer(engine: RecordingPeerEngine()) { _ in }
    try await controller.connect(.init(sessionId: "unanswered-offer", role: .controller, generation: g, iceServers: []))
    #expect(!(await controller.isAwaitingAnswer))
}

@Test func disconnectedHostAllowsDirectRetryBeforeLeaseExpiry() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "disconnected-direct-retry")
    try await peer.connect(.init(
        sessionId: "disconnected-direct-retry",
        role: .host,
        generation: generation,
        iceServers: []
    ))
    try await peer.receive(
        .description(.init(type: .answer, sdp: "first-answer")),
        generation: generation
    )
    _ = await peer.handle(.connected(generation: generation, path: .lan))
    _ = await peer.handle(.disconnected(generation: generation))

    #expect(await peer.retryFailedDirectConnection() == .restarted)
    #expect(await engine.restartIceCount == 1)
    await peer.close()
}

@Test func disconnectedRelayDoesNotEnableDirectRetry() async throws {
    let engine = RecordingPeerEngine()
    let peer = WebRTCPeer(engine: engine) { _ in }
    let generation = RemoteConnectionGeneration(rawValue: "disconnected-relay")
    try await peer.connect(.init(
        sessionId: "disconnected-relay",
        role: .host,
        generation: generation,
        iceServers: []
    ))
    try await peer.receive(
        .description(.init(type: .answer, sdp: "first-answer")),
        generation: generation
    )
    _ = await peer.handle(.connected(generation: generation, path: .relay))
    _ = await peer.handle(.disconnected(generation: generation))

    #expect(await peer.retryFailedDirectConnection() == .ignored)
    #expect(await engine.restartIceCount == 0)
    await peer.close()
}

@Test func negotiatedFeedbackUsesDisposableChannelAndAcceptsReordering() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "feedback-latest")
    let (controller, engine, _) = try await makeVideoFeedbackPeer(role: .controller, generation: generation)
    let invite = Data(#"NVR1{"type":"video.receiver.request.v1","latestOnly":true}"#.utf8)
    _ = await controller.handle(.receivedInput(generation: generation, data: invite, channel: WebRTCPeer.controlChannelLabel))
    let report = RemoteVideoReceiverFeedback(sequence: 2, decodePressure: .normal, thermalLimited: false)
    _ = await controller.handle(.videoReceiverFeedback(generation: generation, feedback: report))
    #expect(await engine.snapshot().2.last?.0 == WebRTCPeer.motionChannelLabel)
    let (host, hostEngine, events) = try await makeVideoFeedbackPeer(role: .host, generation: generation)
    try await host.requestVideoReceiverFeedback()
    for seq: UInt64 in [2, 1, 2, 3] {
        _ = await host.handle(.receivedInput(generation: generation, data: try RemoteVideoFeedbackCodec.encode(.report(
            .init(sequence: seq, decodePressure: .normal, thermalLimited: false))), channel: WebRTCPeer.motionChannelLabel))
    }
    #expect(await hostEngine.receivedFeedback.map(\.1.sequence) == [2, 3])
    #expect(await events.events.allSatisfy { $0.kind != .error })
    await controller.close(); await host.close()
}

@Test func videoStallObservationPreservesUISafetyWithoutRequestingAnotherKeyframe() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "stall-observation")
    let (controller, engine, events) = try await makeVideoFeedbackPeer(role: .controller, generation: generation)
    #expect(await controller.handle(.videoStalled(generation: generation)))
    #expect(await events.events.allSatisfy { $0.kind != .videoStalled })
    #expect(await controller.handle(.receivedInput(generation: generation,
        data: try RemoteVideoFeedbackCodec.encode(.request), channel: WebRTCPeer.controlChannelLabel)))
    #expect(await controller.handle(.videoStalled(generation: generation)))
    #expect(await events.events.filter { $0.kind == .videoStalled }.count == 1)
    #expect(await engine.feedbackSendAttempts.isEmpty)
    #expect(await engine.snapshot().4 == 0)
    #expect(await controller.handle(.videoStalled(generation: .init(rawValue: "old"))) == false)
    await controller.close()
    #expect(await controller.handle(.videoStalled(generation: generation)) == false)
    let (host, hostEngine, hostEvents) = try await makeVideoFeedbackPeer(role: .host, generation: generation)
    #expect(await host.handle(.videoStalled(generation: generation)))
    #expect(await hostEvents.events.allSatisfy { $0.kind != .videoStalled })
    #expect(await hostEngine.feedbackSendAttempts.isEmpty)
    await host.close()
}

/// Live 0.1.7(38) Mac→Mac on LAN (RTT 7 ms, 0% loss): an application-limited
/// static desktop let one delay spike reset GCC to ~0.85× its tiny acked rate,
/// 14 Mbps → 70–200 kbps, starving 30 fps motion for 10–30 s. A verified
/// host↔host pair keeps a usable floor; other paths may still go low.
@Test
func privateLanKeepsAUsableBitrateFloor() {
    let lan = WebRTCVideoSenderPolicy(profile: .balanced, privateLan: true)
    #expect(lan.minimumBitrateBps == 3_000_000)
    #expect(lan.maximumBitrateBps == 16_000_000)
    #expect(WebRTCVideoSenderPolicy(profile: .balanced).minimumBitrateBps == 300_000)
}

@Test func fileChannelOpensOnlyWhenTheClaimCarriesFileScope() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "file-test")
    let legacyEngine = RecordingPeerEngine()
    let legacy = WebRTCPeer(engine: legacyEngine) { _ in }
    try await legacy.connect(.init(sessionId: "session", role: .host, generation: generation, iceServers: []))
    #expect(await legacyEngine.snapshot().1.contains { $0.label == WebRTCPeer.fileChannelLabel } == false)
    await legacy.close()

    let engine = RecordingPeerEngine()
    let events = EventRecorder()
    let peer = WebRTCPeer(engine: engine) { await events.append($0) }
    try await peer.connect(.init(sessionId: "session", role: .host, generation: generation, iceServers: [],
        opensFileChannel: true))
    let file = try #require(await engine.snapshot().1.first { $0.label == WebRTCPeer.fileChannelLabel })
    #expect(file.ordered == true)
    #expect(file.maximumRetransmits == nil)

    // Frames before the channel reports open, and sends, are refused.
    _ = await peer.handle(.receivedInput(generation: generation, data: Data([0x01]), channel: WebRTCPeer.fileChannelLabel))
    #expect(await events.events.contains { $0.kind == .fileFrame } == false)
    await #expect(throws: RemoteTransportError.closed) { try await peer.sendFileFrame(Data([0x02])) }

    _ = await peer.handle(.dataChannelState(generation: generation, label: WebRTCPeer.fileChannelLabel, isOpen: true))
    _ = await peer.handle(.dataChannelState(generation: generation, label: WebRTCPeer.fileChannelLabel, isOpen: true))
    #expect(await events.events.filter { $0.kind == .fileChannelOpened }.count == 1)
    _ = await peer.handle(.receivedInput(generation: generation, data: Data("garbage".utf8), channel: WebRTCPeer.fileChannelLabel))
    #expect(await events.events.last?.fileFrame == Data("garbage".utf8))
    #expect(await engine.snapshot().4 == 0, "opaque file bytes never fail media")
    try await peer.sendFileFrame(Data([0x02, 0x03]))
    #expect(await engine.snapshot().2.last?.0 == WebRTCPeer.fileChannelLabel)

    _ = await peer.handle(.dataChannelState(generation: generation, label: WebRTCPeer.fileChannelLabel, isOpen: false))
    #expect(await events.events.last?.kind == .fileChannelClosed)
    await #expect(throws: RemoteTransportError.closed) { try await peer.sendFileFrame(Data([0x02])) }
    #expect(await engine.snapshot().4 == 0, "a closed file channel does not end the session")
    await peer.close()

    #expect(WebRTCDataChannelBackpressurePolicy.decision(channel: WebRTCPeer.fileChannelLabel, bufferedAmount: 1) == .send)
    #expect(WebRTCDataChannelBackpressurePolicy.decision(channel: WebRTCPeer.fileChannelLabel,
        bufferedAmount: WebRTCDataChannelBackpressurePolicy.fileLimitBytes + 1) == .failReliable)
    #expect(WebRTCDataChannelBackpressurePolicy.decision(channel: WebRTCPeer.fileChannelLabel, bufferedAmount: 0,
        inputBuffered: true) == .failReliable)
}

@Test func fileOnlySessionsNegotiateNoMediaAndOnlyRequiredChannels() async throws {
    let generation = RemoteConnectionGeneration(rawValue: "file-only")
    let hostEngine = RecordingPeerEngine()
    let host = WebRTCPeer(engine: hostEngine) { _ in }
    try await host.connect(.init(sessionId: "session", role: .host, generation: generation, iceServers: [],
        opensFileChannel: true, sendsMedia: false))
    let hostSnapshot = await hostEngine.snapshot()
    #expect(hostSnapshot.0.isEmpty, "no video transceiver")
    #expect(await hostEngine.audioDirections.isEmpty, "no audio transceiver")
    #expect(hostSnapshot.1.map(\.label) == [
        WebRTCPeer.controlChannelLabel, WebRTCPeer.motionChannelLabel, WebRTCPeer.fileChannelLabel,
    ], "control + motion keep readiness; no agent-context or clipboard")
    await host.close()

    let controllerEngine = RecordingPeerEngine()
    let controller = WebRTCPeer(engine: controllerEngine) { _ in }
    try await controller.connect(.init(sessionId: "session", role: .controller, generation: generation,
        iceServers: [], sendsMedia: false))
    #expect(await controllerEngine.snapshot().0.isEmpty)
    #expect(await controllerEngine.audioDirections.isEmpty)
    await controller.close()

    // Default stays a media session on both roles.
    let mediaEngine = RecordingPeerEngine()
    let media = WebRTCPeer(engine: mediaEngine) { _ in }
    try await media.connect(.init(sessionId: "session", role: .host, generation: generation, iceServers: []))
    #expect(await mediaEngine.snapshot().0 == [.sendOnly])
    #expect(await mediaEngine.audioDirections == [.sendOnly])
    #expect(await mediaEngine.snapshot().1.contains { $0.label == WebRTCPeer.clipboardChannelLabel })
    await media.close()
}

@Test
func deadPathEscalatesOnlyTheCurrentConnectedRound() {
    func escalate(current: Bool = true, hasConnected: Bool = true, peerConnected: Bool = false,
                  closed: Bool = false, failed: Bool = false, requireDisconnected: Bool = true) -> Bool {
        WebRTCPeerConnectionRecoveryPolicy.shouldEscalate(
            current: current, hasConnected: hasConnected, peerConnected: peerConnected,
            controlChannelClosed: closed, alreadyFailed: failed, requireDisconnected: requireDisconnected)
    }
    #expect(escalate(), "Still disconnected after the grace: restart now, not after native failure")
    #expect(!escalate(current: false), "A newer peer state cancels the grace")
    #expect(!escalate(peerConnected: true), "Self-healed blips restart nothing")
    #expect(!escalate(hasConnected: false), "Startup owns a first connection")
    #expect(!escalate(closed: true), "A closed control channel is terminal, not recoverable")
    #expect(!escalate(failed: true), "One recovery per round")
    #expect(escalate(peerConnected: true, requireDisconnected: false),
            "Inbound silence escalates a peer that still reads connected")
    #expect(WebRTCPeerConnectionRecoveryPolicy.disconnectedRecoveryGrace <= .seconds(2))
    #expect(WebRTCIcePolicy.unwritableTimeoutMilliseconds <= 2_000 && WebRTCIcePolicy.unwritableMinimumChecks <= 3)
}
