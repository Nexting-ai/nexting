import Foundation
import NextingRemoteProtocol

public enum WebRTCVideoDirection: String, Equatable, Sendable {
    case sendOnly
    case receiveOnly
}

public struct WebRTCDataChannelPolicy: Equatable, Sendable {
    public let label: String
    public let ordered: Bool
    public let maximumRetransmits: Int?

    public init(
        label: String,
        ordered: Bool,
        maximumRetransmits: Int?
    ) {
        self.label = label
        self.ordered = ordered
        self.maximumRetransmits = maximumRetransmits
    }
}

public typealias WebRTCPeerEngineEventHandler =
    @Sendable (
        WebRTCPeerEngineEvent
    ) async -> Void

public protocol WebRTCPeerEngine: Sendable {
    func setEventHandler(
        _ handler: @escaping WebRTCPeerEngineEventHandler
    ) async
    func configure(
        iceServers: [RemoteICEServer],
        generation: RemoteConnectionGeneration
    ) async throws
    func addVideoTransceiver(direction: WebRTCVideoDirection) async throws
    func addAudioTransceiver(direction: WebRTCVideoDirection) async throws
    func addRemoteMicTransceiver() async throws
    func setLocalAudioMuted(_ muted: Bool) async throws
    func setRemoteMicActive(_ active: Bool) async throws
    func setReceiverQuality(
        _ preset: RemoteVideoQualityPreset, viewportLongestEdge: Int?, generation: RemoteConnectionGeneration
    ) async
    func openDataChannel(_ policy: WebRTCDataChannelPolicy) async throws
    func makeDescription(type: RemoteSDPType) async throws
        -> RemoteSessionDescription
    func setRemoteDescription(
        _ description: RemoteSessionDescription
    ) async throws
    func addRemoteCandidate(_ candidate: RemoteICECandidate) async throws
    func restartIce() async throws
    func updateIceServers(_ servers: [RemoteICEServer], generation: RemoteConnectionGeneration) async throws
    func updateNetworkPolicy(generation: RemoteConnectionGeneration) async throws
    func enableVideoReceiverFeedback(generation: RemoteConnectionGeneration) async throws
    func receiveVideoReceiverFeedback(_ feedback: RemoteVideoReceiverFeedback, generation: RemoteConnectionGeneration) async throws
    func send(_ data: Data, channel: String) async throws
    func closeDataChannel(_ label: String) async
    func close() async
}

public extension WebRTCPeerEngine {
    func addAudioTransceiver(direction: WebRTCVideoDirection) async throws {}
    func addRemoteMicTransceiver() async throws {}
    func setLocalAudioMuted(_ muted: Bool) async throws {}
    func setRemoteMicActive(_ active: Bool) async throws {}
    func setReceiverQuality(
        _ preset: RemoteVideoQualityPreset, viewportLongestEdge: Int?, generation: RemoteConnectionGeneration
    ) async {}
    func updateNetworkPolicy(generation: RemoteConnectionGeneration) async throws {}
    func enableVideoReceiverFeedback(generation: RemoteConnectionGeneration) async throws {
        throw RemoteTransportError.adapterUnavailable
    }
    func receiveVideoReceiverFeedback(_ feedback: RemoteVideoReceiverFeedback, generation: RemoteConnectionGeneration) async throws {
        throw RemoteTransportError.adapterUnavailable
    }

    func updateIceServers(_ servers: [RemoteICEServer], generation: RemoteConnectionGeneration) async throws {
        throw RemoteTransportError.adapterUnavailable
    }
}

public enum WebRTCSecurityFailure: String, Equatable, Sendable {
    case fingerprintMismatch = "fingerprint_mismatch"
    case dtlsFailure = "dtls_failure"
}

public enum WebRTCPeerEngineEvent: Sendable {
    case localCandidate(
        generation: RemoteConnectionGeneration,
        candidate: RemoteICECandidate
    )
    case connected(
        generation: RemoteConnectionGeneration,
        path: RemoteTransportPath?
    )
    case disconnected(generation: RemoteConnectionGeneration)
    case reconnected(generation: RemoteConnectionGeneration)
    /// Native ICE disconnected/connected without changing session ownership.
    case connectivityChanged(generation: RemoteConnectionGeneration, interrupted: Bool)
    case recoveryRequired(
        generation: RemoteConnectionGeneration,
        code: String
    )
    case decodedFrame(
        generation: RemoteConnectionGeneration,
        frame: RemoteDecodedFrame
    )
    case receivedInput(
        generation: RemoteConnectionGeneration,
        data: Data,
        channel: String
    )
    case metrics(
        generation: RemoteConnectionGeneration,
        snapshot: RemoteNetworkSnapshot
    )
    case connectionStatistics(generation: RemoteConnectionGeneration, snapshot: RemoteConnectionStatistics)
    case videoStalled(generation: RemoteConnectionGeneration)
    case videoReceiverFeedback(
        generation: RemoteConnectionGeneration,
        feedback: RemoteVideoReceiverFeedback
    )
    case pathChanged(
        generation: RemoteConnectionGeneration,
        path: RemoteTransportPath
    )
    case securityFailure(
        generation: RemoteConnectionGeneration,
        reason: WebRTCSecurityFailure
    )
    case peerFailure(
        generation: RemoteConnectionGeneration,
        code: String
    )
    /// Host only: the engine left HEVC while H.265 is still on the wire and
    /// needs an H.264-only offer (no ICE restart) on this same session.
    case videoCodecRenegotiationRequired(generation: RemoteConnectionGeneration)
    /// Optional channel lifecycle (currently only the `file` channel).
    case dataChannelState(
        generation: RemoteConnectionGeneration,
        label: String,
        isOpen: Bool
    )
    case iceGatheringSummary(
        generation: RemoteConnectionGeneration,
        summary: RemoteIceGatheringSummary
    )
    case remoteMicInterrupted(
        generation: RemoteConnectionGeneration,
        reason: String
    )

    fileprivate var generation: RemoteConnectionGeneration {
        switch self {
        case .localCandidate(let generation, _),
            .connected(let generation, _),
            .disconnected(let generation),
            .reconnected(let generation),
            .connectivityChanged(let generation, _),
            .recoveryRequired(let generation, _),
            .decodedFrame(let generation, _),
            .receivedInput(let generation, _, _),
            .metrics(let generation, _),
            .connectionStatistics(let generation, _),
            .videoStalled(let generation),
            .videoReceiverFeedback(let generation, _),
            .pathChanged(let generation, _),
            .securityFailure(let generation, _),
            .peerFailure(let generation, _),
            .videoCodecRenegotiationRequired(let generation),
            .dataChannelState(let generation, _, _),
            .iceGatheringSummary(let generation, _),
            .remoteMicInterrupted(let generation, _):
            generation
        }
    }
}

public enum WebRTCIceRestartRequestOutcome: String, Equatable, Sendable {
    case restarted
    case reoffered
    case ignored
}

public actor WebRTCPeer: RemoteTransport {
    public typealias EventHandler =
        @Sendable (
            RemoteTransportEvent
        ) async -> Void

    private struct TeardownState {
        let id: UUID
        var waiters: [CheckedContinuation<Void, Never>] = []
    }

    private enum NegotiationPhase: Sendable {
        case awaitingOffer
        case awaitingAnswer
        case stable
    }

    private struct SignalingState {
        let attemptID: UUID
        var phase: NegotiationPhase
        var hasCurrentRemoteDescription = false
        var canEmitLocalCandidates = false
        var pendingRemoteCandidates: [RemoteICECandidate] = []
        var pendingLocalCandidates: [RemoteICECandidate] = []
        var emittedLocalCandidates: [RemoteICECandidate] = []
        var lastCandidateReplayAt: ContinuousClock.Instant?
        var lastAcceptedRemoteAnswer: RemoteSessionDescription?
        var lastAnsweredRemoteOffer: RemoteSessionDescription?
        var lastLocalAnswer: RemoteSessionDescription?
        var lastLocalOffer: RemoteSessionDescription?
        var pendingRemoteAnswer: RemoteSessionDescription?
        var pendingRemoteOffer: RemoteSessionDescription?
    }

    public static let controlChannelLabel = "control"
    public static let motionChannelLabel = "motion"
    public static let agentChannelLabel = "agent-context"
    public static let clipboardChannelLabel = RemoteClipboardPolicy.channelLabel
    public static let wallpaperChannelLabel = "wallpaper-v1"
    public static let fileChannelLabel = RemoteFileTransferCapability.channelLabel
    public static let micChannelLabel = RemoteMicCapability.channelLabel

    private let engine: any WebRTCPeerEngine
    private let eventHandler: EventHandler
    private var configuration: RemoteTransportConfiguration?
    private var connectionAttemptID: UUID?
    private var teardownState: TeardownState?
    private var signalingState: SignalingState?
    private var isClosed = true
    private var pendingReconnected = false
    private var nativeTransportReady = false
    private var nativeIceFailed = false
    private var selectedTransportPath: RemoteTransportPath?
    private var restartAwaitingAnswer = false
    private var codecRenegotiationPending = false
    private var receiverFeedbackRequested = false
    private var receiverFeedbackEnabled = false
    private var receiverFeedbackLatestOnly = false
    private var lastReceiverFeedbackSequence: UInt64 = 0
    private var receiverFeedbackSendID: UUID?
    /// Host configuration: the controller advertised input.redundant.v1.
    /// Lives for this peer object; the announcement precedes each controlReady.
    private var inputRedundancyOffered = false
    /// Controller state: the current connection's host announced redundancy.
    private var inputRedundancyEnabled = false
    private var inputOrderCounter = RemoteInputOrderCounter()
    private var inputSequencer = RemoteInputSequencer()
    private var controllerRedundancyDiagnostics = RemoteInputRedundancyDiagnostics()
    /// Serializes order stamping with reliable enqueue so the ordered channel
    /// carries order sequences ascending even when callers send concurrently.
    private var reliableInputTail: Task<Void, Never>?
    private var fileChannelOpen = false
    private var micChannelOpen = false

    public init(
        engine: any WebRTCPeerEngine,
        eventHandler: @escaping EventHandler
    ) {
        self.engine = engine
        self.eventHandler = eventHandler
    }

    public func setLocalAudioMuted(_ muted: Bool) async throws {
        try await engine.setLocalAudioMuted(muted)
    }

    public func setRemoteMicActive(_ active: Bool) async throws {
        if active {
            guard !isClosed else { throw RemoteTransportError.closed }
        }
        try await engine.setRemoteMicActive(active)
    }

    public func setReceiverQuality(
        _ preset: RemoteVideoQualityPreset, viewportLongestEdge: Int?, generation: RemoteConnectionGeneration
    ) async {
        guard configuration?.role == .controller, configuration?.sendsMedia == true,
            isCurrent(generation) else { return }
        await engine.setReceiverQuality(preset, viewportLongestEdge: viewportLongestEdge, generation: generation)
    }

    public func connect(
        _ configuration: RemoteTransportConfiguration
    ) async throws {
        while teardownState != nil || !isClosed {
            if teardownState != nil {
                await waitForTeardownCompletion()
            } else {
                await closeCurrent()
            }
        }
        try Task.checkCancellation()
        let attemptID = UUID()
        self.configuration = configuration
        connectionAttemptID = attemptID
        selectedTransportPath = nil
        codecRenegotiationPending = false
        fileChannelOpen = false
        micChannelOpen = false
        signalingState = .init(
            attemptID: attemptID,
            phase: configuration.role == .host ? .awaitingAnswer : .awaitingOffer
        )
        isClosed = false

        do {
            try checkConnectionActive(
                attemptID: attemptID,
                generation: configuration.generation
            )
            await engine.setEventHandler { [weak self] event in
                _ = await self?.handle(event, attemptID: attemptID)
            }
            try checkConnectionActive(
                attemptID: attemptID,
                generation: configuration.generation
            )
            try await engine.configure(
                iceServers: RemoteIceServerPolicy.connectionServers(
                    configuration.iceServers
                ),
                generation: configuration.generation
            )
            try checkConnectionActive(
                attemptID: attemptID,
                generation: configuration.generation
            )
            if configuration.role == .host {
                if configuration.sendsMedia {
                    try await engine.addVideoTransceiver(direction: .sendOnly)
                    do { try await engine.addAudioTransceiver(direction: .sendOnly) }
                    catch { WebRTCDiag.log("audio setup unavailable; video/control continue") }
                }
                if configuration.receivesRemoteMic {
                    do {
                        try await engine.addRemoteMicTransceiver()
                    } catch {
                        WebRTCDiag.log("remote mic transceiver unavailable; video/control continue")
                    }
                }
                try checkConnectionActive(
                    attemptID: attemptID,
                    generation: configuration.generation
                )
                try await engine.openDataChannel(
                    .init(
                        label: Self.controlChannelLabel,
                        ordered: true,
                        maximumRetransmits: nil
                    )
                )
                try checkConnectionActive(
                    attemptID: attemptID,
                    generation: configuration.generation
                )
                try await engine.openDataChannel(
                    .init(
                        label: Self.motionChannelLabel,
                        ordered: false,
                        maximumRetransmits: 0
                    )
                )
                try checkConnectionActive(
                    attemptID: attemptID,
                    generation: configuration.generation
                )
                // A file-only session has no agent metadata or clipboard.
                if configuration.sendsMedia {
                    // Optional metadata never participates in peer readiness.
                    try? await engine.openDataChannel(.init(
                        label: Self.agentChannelLabel, ordered: true, maximumRetransmits: 0))
                    try? await engine.openDataChannel(.init(
                        label: Self.wallpaperChannelLabel, ordered: true, maximumRetransmits: nil))
                    try checkConnectionActive(attemptID: attemptID, generation: configuration.generation)
                    // Optional, reliable and ordered; peers without clipboard
                    // support close or ignore it and closure is never terminal.
                    try? await engine.openDataChannel(.init(
                        label: Self.clipboardChannelLabel, ordered: true, maximumRetransmits: nil))
                    try checkConnectionActive(attemptID: attemptID, generation: configuration.generation)
                }
                // File transfer is optional too: a failure only hides the feature.
                if configuration.opensFileChannel {
                    do {
                        try await engine.openDataChannel(.init(
                            label: Self.fileChannelLabel, ordered: true, maximumRetransmits: nil))
                    } catch {
                        WebRTCDiag.log("file channel unavailable; video/control continue")
                    }
                    try checkConnectionActive(attemptID: attemptID, generation: configuration.generation)
                }
                // Remote mic control channel is optional and never participates in peer readiness.
                if configuration.opensMicChannel {
                    do {
                        try await engine.openDataChannel(
                            .init(
                                label: Self.micChannelLabel, ordered: true, maximumRetransmits: nil))
                    } catch {
                        WebRTCDiag.log("remote mic channel unavailable; video/control continue")
                    }
                    try checkConnectionActive(attemptID: attemptID, generation: configuration.generation)
                }
                let offer = try await engine.makeDescription(type: .offer)
                signalingState?.lastLocalOffer = offer
                try checkConnectionActive(
                    attemptID: attemptID,
                    generation: configuration.generation
                )
                await eventHandler(
                    .init(
                        generation: configuration.generation,
                        kind: .localDescription,
                        description: offer
                    )
                )
                try checkConnectionActive(
                    attemptID: attemptID,
                    generation: configuration.generation
                )
                try await enableLocalCandidatesAndFlush(
                    attemptID: attemptID,
                    generation: configuration.generation
                )
            } else if configuration.role == .controller {
                if configuration.sendsMedia {
                    try await engine.addVideoTransceiver(direction: .receiveOnly)
                    do { try await engine.addAudioTransceiver(direction: .receiveOnly) }
                    catch { WebRTCDiag.log("audio setup unavailable; video/control continue") }
                }
                try checkConnectionActive(
                    attemptID: attemptID,
                    generation: configuration.generation
                )
            } else {
                throw RemoteTransportError.adapterUnavailable
            }
        } catch {
            await closeAfterFailedConnect(
                attemptID: attemptID,
                generation: configuration.generation
            )
            throw error
        }
    }

    private func closeAfterFailedConnect(
        attemptID: UUID,
        generation: RemoteConnectionGeneration
    ) async {
        if
            connectionAttemptID == attemptID,
            configuration?.generation == generation
        {
            await closeCurrent()
            return
        }

        await closeUnownedEngineResources()
    }

    private func checkConnectionActive(
        attemptID: UUID,
        generation: RemoteConnectionGeneration
    ) throws {
        try Task.checkCancellation()
        guard
            !isClosed,
            connectionAttemptID == attemptID,
            configuration?.generation == generation
        else {
            throw CancellationError()
        }
    }

    private func checkReceiveActive(
        attemptID: UUID,
        generation: RemoteConnectionGeneration
    ) throws {
        try checkConnectionActive(
            attemptID: attemptID,
            generation: generation
        )
        guard signalingState?.attemptID == attemptID else {
            throw CancellationError()
        }
    }

    public func receive(
        _ message: RemoteSignalMessage,
        generation: RemoteConnectionGeneration
    ) async throws {
        guard
            isCurrent(generation),
            let configuration,
            let attemptID = connectionAttemptID,
            signalingState?.attemptID == attemptID
        else {
            return
        }

        switch message {
        case .description(let incomingDescription):
            let description = incomingDescription
            // A WS send can succeed remotely before its local completion fails.
            // Replayed accepted answers must not settle a later ICE restart.
            if configuration.role == .host, description.type == .answer,
                signalingState?.lastAcceptedRemoteAnswer == description
                    || signalingState?.pendingRemoteAnswer == description {
                // A rejoined controller replays its answer, but may never have
                // received our earlier trickle candidates. Repair this round
                // without re-applying SDP or restarting a checking native peer.
                if signalingState?.phase == .stable,
                    signalingState?.lastAcceptedRemoteAnswer == description {
                    try await replayHostCandidates(attemptID: attemptID, generation: generation)
                }
                return
            }
            if configuration.role == .controller, description.type == .offer {
                if signalingState?.pendingRemoteOffer == description { return }
                if signalingState?.lastAnsweredRemoteOffer == description,
                    let answer = signalingState?.lastLocalAnswer {
                    await eventHandler(.init(generation: generation, kind: .localDescription, description: answer))
                    try checkReceiveActive(attemptID: attemptID, generation: generation)
                    return
                }
                guard
                    signalingState?.phase == .awaitingOffer
                        || signalingState?.phase == .stable
                else {
                    throw RemoteWireError.invalidValue
                }
                signalingState?.pendingRemoteOffer = description
                defer {
                    if signalingState?.attemptID == attemptID,
                        signalingState?.pendingRemoteOffer == description {
                        signalingState?.pendingRemoteOffer = nil
                    }
                }
                signalingState?.phase = .awaitingAnswer
                signalingState?.hasCurrentRemoteDescription = false
                signalingState?.canEmitLocalCandidates = false
                try await engine.setRemoteDescription(description)
                try checkReceiveActive(
                    attemptID: attemptID,
                    generation: generation
                )
                signalingState?.hasCurrentRemoteDescription = true
                try await flushPendingRemoteCandidates(
                    attemptID: attemptID,
                    generation: generation
                )
                let answer = try await engine.makeDescription(type: .answer)
                try checkReceiveActive(
                    attemptID: attemptID,
                    generation: generation
                )
                signalingState?.lastAnsweredRemoteOffer = description
                signalingState?.lastLocalAnswer = answer
                await eventHandler(
                    .init(
                        generation: generation,
                        kind: .localDescription,
                        description: answer
                    )
                )
                try checkReceiveActive(
                    attemptID: attemptID,
                    generation: generation
                )
                try await enableLocalCandidatesAndFlush(
                    attemptID: attemptID,
                    generation: generation
                )
                signalingState?.phase = .stable
            } else if configuration.role == .host,
                description.type == .answer,
                signalingState?.phase == .awaitingAnswer
            {
                signalingState?.pendingRemoteAnswer = description
                defer {
                    if signalingState?.attemptID == attemptID,
                        signalingState?.pendingRemoteAnswer == description {
                        signalingState?.pendingRemoteAnswer = nil
                    }
                }
                signalingState?.hasCurrentRemoteDescription = false
                try await engine.setRemoteDescription(description)
                try checkReceiveActive(
                    attemptID: attemptID,
                    generation: generation
                )
                signalingState?.lastAcceptedRemoteAnswer = description
                signalingState?.hasCurrentRemoteDescription = true
                try await flushPendingRemoteCandidates(
                    attemptID: attemptID,
                    generation: generation
                )
                signalingState?.phase = .stable
                let recovered = pendingReconnected || (restartAwaitingAnswer && nativeTransportReady)
                restartAwaitingAnswer = false
                try await replayHostCandidates(attemptID: attemptID, generation: generation)
                if recovered {
                    pendingReconnected = false
                    await eventHandler(.init(generation: generation, kind: .reconnected))
                }
                if codecRenegotiationPending {
                    await renegotiateVideoCodec(attemptID: attemptID)
                }
            } else if configuration.role == .host,
                description.type == .offer
            {
                throw RemoteTransportError.adapterUnavailable
            } else {
                throw RemoteWireError.invalidValue
            }
        case .candidate(let candidate):
            if signalingState?.hasCurrentRemoteDescription == true {
                try await admitRemoteCandidate(
                    candidate,
                    attemptID: attemptID,
                    generation: generation
                )
                try checkReceiveActive(
                    attemptID: attemptID,
                    generation: generation
                )
            } else {
                guard
                    var state = signalingState,
                    state.attemptID == attemptID
                else {
                    throw CancellationError()
                }
                guard state.pendingRemoteCandidates.count < 256 else {
                    throw RemoteWireError.messageTooLarge
                }
                state.pendingRemoteCandidates.append(candidate)
                signalingState = state
            }
        case .path(let path):
            await eventHandler(
                .init(
                    generation: generation,
                    kind: .pathChanged,
                    path: path.path
                )
            )
            try checkReceiveActive(
                attemptID: attemptID,
                generation: generation
            )
        case .controlReady(let inputEpoch):
            await eventHandler(
                .init(
                    generation: generation,
                    kind: .controlReady,
                    inputEpoch: inputEpoch
                )
            )
            try checkReceiveActive(
                attemptID: attemptID,
                generation: generation
            )
        case .close:
            await closeCurrent()
        case .iceServers:
            throw RemoteWireError.invalidValue
        case .natPunch, .restartRequest, .controlReadyRequest, .roomReady,
            .join, .leave, .sessionOffered, .identity, .ignored:
            return
        }
    }

    /// Call only with a freshly authenticated configuration for this attempt.
    /// Generation fencing prevents a late refresh from mutating a replacement peer.
    public func updateNetworkPolicy(generation: RemoteConnectionGeneration) async throws {
        guard isCurrent(generation), let attemptID = connectionAttemptID else { throw RemoteTransportError.closed }
        try await engine.updateNetworkPolicy(generation: generation)
        try checkConnectionActive(attemptID: attemptID, generation: generation)
    }

    public func updateIceServers(
        _ servers: [RemoteICEServer], generation: RemoteConnectionGeneration
    ) async throws {
        guard isCurrent(generation), let attemptID = connectionAttemptID else {
            throw RemoteTransportError.closed
        }
        if !servers.isEmpty { _ = try RemoteSignalCodec.encode(.iceServers(servers)) }
        try await engine.updateIceServers(
            RemoteIceServerPolicy.connectionServers(servers), generation: generation
        )
        try checkConnectionActive(attemptID: attemptID, generation: generation)
    }

    public func restartIce() async throws {
        guard
            let configuration,
            configuration.role == .host
        else {
            throw RemoteTransportError.adapterUnavailable
        }
        // Native recovery callbacks and controller nudges can overlap. Keep
        // one offer in flight; a repeat is not malformed wire input.
        if signalingState?.phase == .awaitingAnswer { return }
        guard
            let attemptID = connectionAttemptID,
            signalingState?.attemptID == attemptID,
            signalingState?.phase == .stable
        else {
            throw RemoteWireError.invalidValue
        }

        restartAwaitingAnswer = true
        signalingState?.phase = .awaitingAnswer
        signalingState?.hasCurrentRemoteDescription = false
        signalingState?.canEmitLocalCandidates = false
        signalingState?.emittedLocalCandidates.removeAll(keepingCapacity: true)
        signalingState?.lastCandidateReplayAt = nil
        nativeIceFailed = false
        try await engine.restartIce()
        try checkReceiveActive(
            attemptID: attemptID,
            generation: configuration.generation
        )
        let offer = try await engine.makeDescription(type: .offer)
        signalingState?.lastLocalOffer = offer
        try checkReceiveActive(
            attemptID: attemptID,
            generation: configuration.generation
        )
        await eventHandler(
            .init(
                generation: configuration.generation,
                kind: .localDescription,
                description: offer
            )
        )
        try checkReceiveActive(
            attemptID: attemptID,
            generation: configuration.generation
        )
        try await enableLocalCandidatesAndFlush(
            attemptID: attemptID,
            generation: configuration.generation
        )
    }

    /// Host-only answer to a controller `restartRequest` nudge (the
    /// controller's media path died, e.g. a WiFi↔cellular switch). A restart
    /// already in flight only needs its offer retransmitted — the identical
    /// SDP keeps both sides' replay fences intact; a stable peer restarts
    /// cleanly. Production callers use retryFailedDirectConnection to avoid
    /// resetting a healthy or still-checking native peer.
    @discardableResult
    public func handleIceRestartRequest() async
        -> WebRTCIceRestartRequestOutcome
    {
        guard
            let configuration,
            configuration.role == .host,
            let attemptID = connectionAttemptID,
            signalingState?.attemptID == attemptID
        else {
            return .ignored
        }
        if signalingState?.phase == .awaitingAnswer {
            guard let offer = signalingState?.lastLocalOffer else {
                return .ignored
            }
            await eventHandler(
                .init(
                    generation: configuration.generation,
                    kind: .localDescription,
                    description: offer
                )
            )
            return .reoffered
        }
        guard signalingState?.phase == .stable else { return .ignored }
        do {
            try await restartIce()
        } catch {
            return .ignored
        }
        return .restarted
    }

    /// Host-only HEVC → H.264 fallback on the live session: offer the engine's
    /// updated codec preference without an ICE restart, so transport, DTLS,
    /// data channels and input epoch are untouched. An offer already in flight
    /// defers this until its answer is applied.
    private func renegotiateVideoCodec(attemptID: UUID) async {
        guard let configuration, configuration.role == .host,
            connectionAttemptID == attemptID, signalingState?.attemptID == attemptID
        else { return }
        guard signalingState?.phase == .stable else {
            codecRenegotiationPending = true
            return
        }
        codecRenegotiationPending = false
        signalingState?.phase = .awaitingAnswer
        do {
            let offer = try await engine.makeDescription(type: .offer)
            try checkReceiveActive(attemptID: attemptID, generation: configuration.generation)
            signalingState?.lastLocalOffer = offer
            await eventHandler(.init(generation: configuration.generation,
                kind: .localDescription, description: offer))
        } catch {
            // Keep the healthy HEVC-free transport; a later ICE restart offer
            // already carries the engine's H.264-only preference.
            if connectionAttemptID == attemptID, signalingState?.attemptID == attemptID,
                signalingState?.phase == .awaitingAnswer {
                signalingState?.phase = .stable
            }
            WebRTCDiag.log("video codec renegotiation failed: \(error)")
        }
    }

    public var isDirectTransportReady: Bool { nativeTransportReady }

    /// No wall-clock timer can restart a still-checking or usable peer.
    public func retryFailedDirectConnection(peerReportedFailure: Bool = false) async -> WebRTCIceRestartRequestOutcome {
        guard configuration?.role == .host, !nativeTransportReady || peerReportedFailure else { return .ignored }
        if signalingState?.phase == .awaitingAnswer {
            return await handleIceRestartRequest()
        }
        guard nativeIceFailed || peerReportedFailure else { return .ignored }
        if peerReportedFailure {
            nativeTransportReady = false
            pendingReconnected = false
        }
        return await handleIceRestartRequest()
    }

    /// Host only: the current Offer has no applied Answer yet. Re-sending that
    /// Offer is safe even on a usable transport — the controller answers an
    /// identical Offer by repeating its last Answer, and a duplicate Answer is
    /// ignored here — unlike an ICE restart.
    public var isAwaitingAnswer: Bool {
        configuration?.role == .host && signalingState?.phase == .awaitingAnswer
    }

    public func send(
        _ event: RemoteInputEvent,
        delivery: RemoteInputDelivery
    ) async throws {
        guard !isClosed else {
            throw RemoteTransportError.closed
        }
        let channel = (event.kind == .agentObserve || event.kind == .agentResolve) ? Self.agentChannelLabel :
            delivery == .disposableUnordered
            ? Self.motionChannelLabel
            : Self.controlChannelLabel
        if channel == Self.controlChannelLabel, inputRedundancyEnabled,
            configuration?.role == .controller
        {
            let stamped = inputOrderCounter.stamp(event)
            if stamped.orderSequence != nil {
                try await sendRedundant(stamped)
                return
            }
        }
        let data = try RemoteInputCodec.encode(event)
        do {
            try await engine.send(data, channel: channel)
        } catch where delivery == .disposableUnordered {
            return
        }
    }

    /// Host only: the controller advertised input.redundant.v1. The ordered
    /// announcement is sent before every data-channel controlReady.
    public func offerInputRedundancy() {
        inputRedundancyOffered = true
    }

    /// Numeric counters for this peer's current connection.
    public func inputRedundancyDiagnostics() -> RemoteInputRedundancyDiagnostics {
        var merged = inputSequencer.diagnostics
        merged.fastCopiesSent = controllerRedundancyDiagnostics.fastCopiesSent
        merged.fastCopiesAbandoned = controllerRedundancyDiagnostics.fastCopiesAbandoned
        return merged
    }

    private func sendRedundant(_ stamped: RemoteInputEvent) async throws {
        let data = try RemoteInputCodec.encode(stamped)
        let previous = reliableInputTail
        let engine = engine
        let reliable = Task<Void, Error> {
            await previous?.value
            try await engine.send(data, channel: Self.controlChannelLabel)
        }
        reliableInputTail = Task { _ = try? await reliable.value }
        // Fast copies exist only for order sequences the reliable channel
        // accepted; a failed reliable send leaves a gap the host can skip.
        try await reliable.value
        guard RemoteInputRedundancyPolicy.isFastPathKind(stamped.kind),
            let attemptID = connectionAttemptID
        else { return }
        let epoch = stamped.inputEpoch
        Task { [weak self] in
            var elapsed = Duration.zero
            for delay in RemoteInputRedundancyPolicy.fastCopyDelays {
                if delay > elapsed {
                    try? await Task.sleep(for: delay - elapsed)
                    elapsed = delay
                }
                guard let self,
                    await self.sendFastCopy(data, attemptID: attemptID, epoch: epoch)
                else { return }
            }
        }
    }

    /// False abandons the remaining copies of this event.
    private func sendFastCopy(_ data: Data, attemptID: UUID, epoch: UInt64?) async -> Bool {
        guard !isClosed, connectionAttemptID == attemptID, inputRedundancyEnabled,
            inputOrderCounter.isCurrent(epoch: epoch)
        else {
            controllerRedundancyDiagnostics.fastCopiesAbandoned += 1
            return false
        }
        do {
            try await engine.send(data, channel: Self.motionChannelLabel)
            controllerRedundancyDiagnostics.fastCopiesSent += 1
            return true
        } catch {
            controllerRedundancyDiagnostics.fastCopiesAbandoned += 1
            return false
        }
    }

    /// Called only for controllers that advertised video.adaptive-input.v1.
    /// Negotiation is once per peer; no extra socket or retry timer.
    public func requestVideoReceiverFeedback() async throws {
        guard !isClosed, let configuration, let attemptID = connectionAttemptID else {
            throw RemoteTransportError.closed
        }
        guard configuration.role == .host else { throw RemoteTransportError.adapterUnavailable }
        guard !receiverFeedbackRequested else { return }
        receiverFeedbackRequested = true
        do {
            try await engine.send(RemoteVideoFeedbackCodec.encode(.request, latestOnly: true), channel: Self.controlChannelLabel)
            try checkConnectionActive(attemptID: attemptID, generation: configuration.generation)
        } catch {
            if connectionAttemptID == attemptID { receiverFeedbackRequested = false }
            throw error
        }
    }

    /// Host→controller messages. Display state is ordered and reliable;
    /// cursor state is latest-wins on the disposable motion channel.
    public func sendHostMessage(_ message: RemoteHostMessage) async throws {
        guard !isClosed else {
            throw RemoteTransportError.closed
        }
        guard configuration?.role == .host else {
            throw RemoteTransportError.adapterUnavailable
        }
        let data = try RemoteHostMessageCodec.encode(message)
        if case .controlReady = message, inputRedundancyOffered {
            try await engine.send(
                RemoteInputRedundancyCodec.announcement(),
                channel: Self.controlChannelLabel
            )
        }
        let channel: String
        if case .agentContext = message { channel = Self.agentChannelLabel }
        else { channel = message.isDisposable
            ? Self.motionChannelLabel
            : Self.controlChannelLabel }
        do {
            try await engine.send(data, channel: channel)
        } catch where message.isDisposable {
            return
        }
    }

    /// Clipboard frames travel only on the optional `clipboard` channel, in
    /// either direction. Backpressure surfaces as `dataChannelBackpressure`.
    public func sendWallpaperFrame(_ data: Data) async throws {
        guard !isClosed, configuration?.sendsMedia == true, data.count <= 24_000 else {
            throw RemoteTransportError.closed
        }
        try await engine.send(data, channel: Self.wallpaperChannelLabel)
    }

    public func sendClipboard(_ data: Data) async throws {
        guard !isClosed else { throw RemoteTransportError.closed }
        try await engine.send(data, channel: Self.clipboardChannelLabel)
    }

    /// Establishes the controller's input geometry before controlReady on the
    /// same ordered channel. Call only for peers advertising adaptive input.
    /// Unlike regular cursor updates, a failed send must reach the caller.
    public func sendReliableCursorState(_ cursor: RemoteCursorState) async throws {
        guard !isClosed else {
            throw RemoteTransportError.closed
        }
        guard configuration?.role == .host else {
            throw RemoteTransportError.adapterUnavailable
        }
        let data = try RemoteHostMessageCodec.encode(.cursor(cursor))
        try await engine.send(data, channel: Self.controlChannelLabel)
    }

    @discardableResult
    public func handle(_ event: WebRTCPeerEngineEvent) async -> Bool {
        guard let attemptID = connectionAttemptID else {
            return false
        }
        return await handle(event, attemptID: attemptID)
    }

    private func handle(
        _ event: WebRTCPeerEngineEvent,
        attemptID: UUID
    ) async -> Bool {
        guard
            isCurrent(event.generation),
            connectionAttemptID == attemptID
        else {
            return false
        }

        switch event {
        case .localCandidate(let generation, let candidate):
            guard
                var state = signalingState,
                state.attemptID == connectionAttemptID
            else {
                return false
            }
            if !state.canEmitLocalCandidates {
                guard state.pendingLocalCandidates.count < 256 else {
                    await fail(
                        attemptID: attemptID,
                        generation: generation,
                        code: "webrtc_local_candidate_overflow"
                    )
                    return true
                }
                state.pendingLocalCandidates.append(candidate)
                signalingState = state
                return true
            }
            await emitLocalCandidate(
                candidate,
                attemptID: attemptID,
                generation: generation
            )
        case .connected(let generation, let path):
            selectedTransportPath = path
            nativeIceFailed = false
            nativeTransportReady = true
            await eventHandler(
                .init(
                    generation: generation,
                    kind: .connected,
                    path: path
                )
            )
        case .disconnected(let generation):
            nativeTransportReady = false
            // A disconnected ICE round is no longer usable for a host retry.
            // Keep the event reversible, but allow the host's recovery worker
            // to restart ICE before the resource lease expires. If native
            // connectivity returns on its own, the connected/reconnected
            // event clears this marker before any restart is attempted.
            nativeIceFailed = RemoteIceServerPolicy.isDirectPath(selectedTransportPath)
            pendingReconnected = false
            await eventHandler(
                .init(generation: generation, kind: .disconnected)
            )
        case .connectivityChanged(let generation, let interrupted):
            await eventHandler(.init(generation: generation,
                kind: interrupted ? .connectivityInterrupted : .connectivityRestored))
        case .reconnected(let generation):
            nativeIceFailed = false
            nativeTransportReady = true
            if configuration?.role == .host, signalingState?.phase != .stable {
                pendingReconnected = true
                return true
            }
            await eventHandler(
                .init(generation: generation, kind: .reconnected)
            )
        case .recoveryRequired(let generation, let code):
            nativeIceFailed = true
            nativeTransportReady = false
            pendingReconnected = false
            await eventHandler(
                .init(
                    generation: generation,
                    kind: .recoveryRequired,
                    errorCode: code
                )
            )
        case .decodedFrame(let generation, let frame):
            await eventHandler(
                .init(
                    generation: generation,
                    kind: .decodedFrame,
                    frame: frame
                )
            )
        case .videoStalled(let generation):
            guard configuration?.role == .controller, receiverFeedbackEnabled else { return true }
            await eventHandler(.init(generation: generation, kind: .videoStalled))
            return true
        case .videoReceiverFeedback(let generation, let feedback):
            guard configuration?.role == .controller, receiverFeedbackEnabled,
                receiverFeedbackSendID == nil else { return true }
            if feedback.refreshRequested == true {
                await eventHandler(.init(generation: generation, kind: .videoStalled))
                guard connectionAttemptID == attemptID, isCurrent(generation) else { return true }
            }
            let sendID = UUID()
            receiverFeedbackSendID = sendID
            defer { if receiverFeedbackSendID == sendID { receiverFeedbackSendID = nil } }
            // Feedback is latest state. Backpressure must never tear down media
            // or create a pending queue; the next bounded stats refresh retries.
            try? await engine.send(RemoteVideoFeedbackCodec.encode(.report(feedback)),
                channel: receiverFeedbackLatestOnly ? Self.motionChannelLabel : Self.controlChannelLabel)
            return true
        case .receivedInput(let generation, let data, let channel):
            if channel == Self.wallpaperChannelLabel {
                guard configuration?.sendsMedia == true, data.count <= 24_000 else { return true }
                await eventHandler(.init(generation: generation, kind: .wallpaperFrame, wallpaperFrame: data))
                return true
            }
            // File frames are opaque here; the transfer engine validates them.
            if channel == Self.fileChannelLabel {
                guard fileChannelOpen else { return true }
                await eventHandler(.init(generation: generation, kind: .fileFrame, fileFrame: data))
                return true
            }
            // Remote mic control frames are opaque here; coordinator validates them.
            if channel == Self.micChannelLabel {
                guard micChannelOpen else { return true }
                await eventHandler(.init(generation: generation, kind: .micFrame, micFrame: data))
                return true
            }
            // Invalid, dropped or unsupported optional frames cannot fail media.
            if channel == Self.clipboardChannelLabel {
                guard data.count <= RemoteClipboardPolicy.maxFrameBytes else { return true }
                await eventHandler(.init(generation: generation, kind: .clipboard, clipboardData: data))
                return true
            }
            if channel == Self.agentChannelLabel {
                guard data.count <= 4096 else { return true }
                if configuration?.role == .controller,
                    let message = try? RemoteHostMessageCodec.decode(data),
                    case .agentContext = message {
                    await eventHandler(.init(generation: generation, kind: .hostMessage, hostMessage: message))
                } else if configuration?.role == .host,
                    let input = try? RemoteInputCodec.decode(data), (input.kind == .agentObserve || input.kind == .agentResolve) {
                    await eventHandler(.init(generation: generation, kind: .input, input: input))
                }
                return true
            }
            if RemoteVideoFeedbackCodec.isFeedbackFrame(data) {
                let isDisposableReport = channel == Self.motionChannelLabel && configuration?.role == .host && receiverFeedbackRequested
                guard channel == Self.controlChannelLabel || isDisposableReport else {
                    await fail(attemptID: attemptID, generation: generation, code: "webrtc_feedback_channel_mismatch")
                    return true
                }
                do {
                    let feedback = try RemoteVideoFeedbackCodec.decode(data)
                    switch feedback {
                    case .request:
                        guard configuration?.role == .controller else {
                            throw RemoteWireError.invalidValue
                        }
                        receiverFeedbackLatestOnly = RemoteVideoFeedbackCodec.requestsLatestOnly(data)
                        if !receiverFeedbackEnabled {
                            receiverFeedbackEnabled = true
                            try await engine.enableVideoReceiverFeedback(generation: generation)
                        }
                    case .report(let report):
                        guard configuration?.role == .host, receiverFeedbackRequested else {
                            throw RemoteWireError.invalidValue
                        }
                        guard report.sequence > lastReceiverFeedbackSequence else { return true }
                        lastReceiverFeedbackSequence = report.sequence
                        try await engine.receiveVideoReceiverFeedback(report, generation: generation)
                    }
                } catch {
                    guard connectionAttemptID == attemptID, isCurrent(generation) else { return true }
                    await fail(attemptID: attemptID, generation: generation, code: "webrtc_invalid_receiver_feedback")
                }
                return true
            }
            if RemoteInputRedundancyCodec.isAnnouncement(data) {
                guard configuration?.role == .controller,
                    channel == Self.controlChannelLabel
                else {
                    await fail(attemptID: attemptID, generation: generation,
                        code: "webrtc_input_redundancy_channel_mismatch")
                    return true
                }
                inputRedundancyEnabled = true
                return true
            }
            // The host never receives host messages and the controller never
            // receives input; route by role. On the controller, a control-
            // channel frame that decodes as a RemoteHostMessage is a display
            // update — input decode would misparse it and tear the session.
            if configuration?.role == .controller,
                let hostMessage = try? RemoteHostMessageCodec.decode(data)
            {
                let expectedChannel = hostMessage.isDisposable
                    ? Self.motionChannelLabel
                    : Self.controlChannelLabel
                let isReliableCursor: Bool
                if case .cursor = hostMessage {
                    isReliableCursor = channel == Self.controlChannelLabel
                } else {
                    isReliableCursor = false
                }
                guard channel == expectedChannel || isReliableCursor else {
                    await fail(
                        attemptID: attemptID,
                        generation: generation,
                        code: "webrtc_host_message_channel_mismatch"
                    )
                    return true
                }
                await eventHandler(
                    .init(
                        generation: generation,
                        kind: .hostMessage,
                        hostMessage: hostMessage
                    )
                )
                return true
            }
            if configuration?.role == .controller,
               channel == Self.controlChannelLabel,
               let envelope = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               envelope["type"] as? String == "agentContext" {
                return true
            }
            do {
                let input = try RemoteInputCodec.decode(data)
                if input.orderSequence != nil {
                    let fast = channel == Self.motionChannelLabel
                    guard configuration?.role == .host, input.isReliable,
                        fast
                            ? inputRedundancyOffered
                                && RemoteInputRedundancyPolicy.isFastPathKind(input.kind)
                            : channel == Self.controlChannelLabel
                    else {
                        await fail(
                            attemptID: attemptID,
                            generation: generation,
                            code: "webrtc_input_channel_mismatch"
                        )
                        return true
                    }
                    for ordered in inputSequencer.accept(input, path: fast ? .fast : .reliable) {
                        await eventHandler(
                            .init(generation: generation, kind: .input, input: ordered)
                        )
                        guard connectionAttemptID == attemptID, isCurrent(generation) else {
                            return true
                        }
                    }
                    return true
                }
                let expectedChannel =
                    input.isReliable
                    ? Self.controlChannelLabel
                    : Self.motionChannelLabel
                guard channel == expectedChannel else {
                    await fail(
                        attemptID: attemptID,
                        generation: generation,
                        code: "webrtc_input_channel_mismatch"
                    )
                    return true
                }
                await eventHandler(
                    .init(
                        generation: generation,
                        kind: .input,
                        input: input
                    )
                )
            } catch {
                await fail(
                    attemptID: attemptID,
                    generation: generation,
                    code: "webrtc_invalid_input"
                )
            }
        case .pathChanged(let generation, let path):
            selectedTransportPath = path
            await eventHandler(
                .init(generation: generation, kind: .pathChanged, path: path)
            )
        case .connectionStatistics(let generation, let snapshot):
            await eventHandler(.init(generation: generation, kind: .connectionStatistics, connectionStatistics: snapshot))
        case .metrics(let generation, let snapshot):
            do {
                try snapshot.validate()
                await eventHandler(
                    .init(
                        generation: generation,
                        kind: .metrics,
                        metrics: snapshot
                    )
                )
            } catch {
                await fail(
                    attemptID: attemptID,
                    generation: generation,
                    code: "webrtc_invalid_metrics"
                )
            }
        case .securityFailure(let generation, let reason):
            await fail(
                attemptID: attemptID,
                generation: generation,
                code: "webrtc_\(reason.rawValue)"
            )
        case .peerFailure(let generation, let code):
            await fail(
                attemptID: attemptID,
                generation: generation,
                code: code
            )
        case .videoCodecRenegotiationRequired:
            await renegotiateVideoCodec(attemptID: attemptID)
        case .dataChannelState(let generation, let label, let isOpen):
            if label == Self.wallpaperChannelLabel {
                if isOpen, configuration?.role == .controller, configuration?.sendsMedia == true {
                    await eventHandler(.init(generation: generation, kind: .wallpaperOpened))
                }
                return true
            }
            if label == Self.micChannelLabel {
                guard isOpen != micChannelOpen else { return true }
                micChannelOpen = isOpen
                await eventHandler(.init(generation: generation, kind: isOpen ? .micChannelOpened : .micChannelClosed))
                return true
            }
            guard label == Self.fileChannelLabel, isOpen != fileChannelOpen else { return true }
            fileChannelOpen = isOpen
            await eventHandler(.init(generation: generation, kind: isOpen ? .fileChannelOpened : .fileChannelClosed))
        case .iceGatheringSummary(let generation, let summary):
            await eventHandler(
                .init(
                    generation: generation,
                    kind: .iceGatheringSummary,
                    iceGathering: summary
                )
            )
        case .remoteMicInterrupted(let generation, let reason):
            await eventHandler(
                .init(
                    generation: generation,
                    kind: .micCaptureInterrupted,
                    errorCode: reason
                )
            )
        }
        return true
    }

    /// One frame on the optional `file` channel. Throws
    /// `dataChannelBackpressure` while the channel (or input) is buffered;
    /// the transfer engine retries after a short wait.
    public func sendFileFrame(_ data: Data) async throws {
        guard !isClosed, fileChannelOpen else { throw RemoteTransportError.closed }
        try await engine.send(data, channel: Self.fileChannelLabel)
    }

    /// One control frame on the optional `remote-mic` channel.
    public func sendMicFrame(_ data: Data) async throws {
        guard !isClosed, micChannelOpen else { throw RemoteTransportError.closed }
        try await engine.send(data, channel: Self.micChannelLabel)
    }

    public func close() async {
        await closeCurrent()
    }

    private func fail(
        attemptID: UUID,
        generation: RemoteConnectionGeneration,
        code: String
    ) async {
        await eventHandler(
            .init(
                generation: generation,
                kind: .error,
                errorCode: code
            )
        )
        guard
            isCurrent(generation),
            connectionAttemptID == attemptID,
            signalingState?.attemptID == attemptID
        else {
            return
        }
        await closeCurrent()
    }

    private func closeCurrent() async {
        if teardownState != nil {
            await waitForTeardownCompletion()
            return
        }
        guard !isClosed else {
            return
        }

        let teardownID = UUID()
        teardownState = .init(id: teardownID)
        isClosed = true
        configuration = nil
        connectionAttemptID = nil
        pendingReconnected = false
        nativeTransportReady = false
        nativeIceFailed = false
        selectedTransportPath = nil
        restartAwaitingAnswer = false
        signalingState = nil
        receiverFeedbackRequested = false
        receiverFeedbackEnabled = false
        lastReceiverFeedbackSequence = 0
        receiverFeedbackLatestOnly = false
        receiverFeedbackSendID = nil
        let redundancy = inputRedundancyDiagnostics()
        if !redundancy.isEmpty {
            WebRTCDiag.log("input redundancy \(redundancy.summary)")
        }
        inputRedundancyEnabled = false
        inputOrderCounter.reset()
        inputSequencer = RemoteInputSequencer()
        controllerRedundancyDiagnostics = .init()
        reliableInputTail = nil
        fileChannelOpen = false
        micChannelOpen = false

        await performEngineTeardown()
        finishTeardown(id: teardownID)
    }

    private func closeUnownedEngineResources() async {
        while teardownState != nil {
            await waitForTeardownCompletion()
        }
        guard connectionAttemptID == nil else {
            return
        }

        let teardownID = UUID()
        teardownState = .init(id: teardownID)
        isClosed = true
        await performEngineTeardown()
        finishTeardown(id: teardownID)
    }

    private func performEngineTeardown() async {
        try? await engine.setRemoteMicActive(false)
        await engine.closeDataChannel(Self.controlChannelLabel)
        await engine.closeDataChannel(Self.motionChannelLabel)
        await engine.closeDataChannel(Self.agentChannelLabel)
        await engine.closeDataChannel(Self.clipboardChannelLabel)
        await engine.closeDataChannel(Self.wallpaperChannelLabel)
        await engine.closeDataChannel(Self.fileChannelLabel)
        await engine.closeDataChannel(Self.micChannelLabel)
        await engine.close()
    }

    private func waitForTeardownCompletion() async {
        guard let teardownID = teardownState?.id else {
            return
        }
        await withCheckedContinuation { continuation in
            guard
                var teardown = teardownState,
                teardown.id == teardownID
            else {
                continuation.resume()
                return
            }
            teardown.waiters.append(continuation)
            teardownState = teardown
        }
    }

    private func finishTeardown(id: UUID) {
        guard let teardown = teardownState, teardown.id == id else {
            return
        }
        teardownState = nil
        teardown.waiters.forEach { $0.resume() }
    }

    private func enableLocalCandidatesAndFlush(
        attemptID: UUID,
        generation: RemoteConnectionGeneration
    ) async throws {
        while true {
            try checkReceiveActive(
                attemptID: attemptID,
                generation: generation
            )
            guard
                var state = signalingState,
                state.attemptID == attemptID
            else {
                throw CancellationError()
            }
            guard !state.pendingLocalCandidates.isEmpty else {
                state.canEmitLocalCandidates = true
                signalingState = state
                return
            }
            let candidate = state.pendingLocalCandidates.removeFirst()
            signalingState = state
            await emitLocalCandidate(
                candidate,
                attemptID: attemptID,
                generation: generation
            )
        }
    }

    private func flushPendingRemoteCandidates(
        attemptID: UUID,
        generation: RemoteConnectionGeneration
    ) async throws {
        try checkReceiveActive(
            attemptID: attemptID,
            generation: generation
        )
        guard
            var state = signalingState,
            state.attemptID == attemptID
        else {
            throw CancellationError()
        }
        let candidates = state.pendingRemoteCandidates
        state.pendingRemoteCandidates.removeAll(keepingCapacity: true)
        signalingState = state
        for candidate in candidates {
            try await admitRemoteCandidate(
                candidate,
                attemptID: attemptID,
                generation: generation
            )
            try checkReceiveActive(
                attemptID: attemptID,
                generation: generation
            )
        }
    }

    private func isCurrent(
        _ generation: RemoteConnectionGeneration
    ) -> Bool {
        !isClosed && configuration?.generation == generation
    }

    /// Trickle every candidate as it becomes available. Native ICE checks
    /// reachability and priority while the current selected pair keeps working.
    private func emitLocalCandidate(
        _ candidate: RemoteICECandidate,
        attemptID: UUID,
        generation: RemoteConnectionGeneration
    ) async {
        guard isCurrent(generation), connectionAttemptID == attemptID else { return }
        if configuration?.role == .host,
            signalingState?.emittedLocalCandidates.contains(candidate) == false,
            (signalingState?.emittedLocalCandidates.count ?? 256) < 256 {
            signalingState?.emittedLocalCandidates.append(candidate)
        }
        await eventHandler(.init(generation: generation, kind: .localCandidate,
            candidate: candidate))
    }

    private func replayHostCandidates(
        attemptID: UUID, generation: RemoteConnectionGeneration
    ) async throws {
        guard configuration?.role == .host, !nativeTransportReady,
            let state = signalingState, state.phase == .stable,
            !state.emittedLocalCandidates.isEmpty else { return }
        let now = ContinuousClock.now
        if let previous = state.lastCandidateReplayAt, now - previous < .seconds(1) { return }
        signalingState?.lastCandidateReplayAt = now
        for candidate in state.emittedLocalCandidates {
            try checkReceiveActive(attemptID: attemptID, generation: generation)
            guard !nativeTransportReady, signalingState?.phase == .stable,
                signalingState?.lastLocalOffer == state.lastLocalOffer else { return }
            await eventHandler(.init(generation: generation, kind: .localCandidate, candidate: candidate))
        }
    }

    private func admitRemoteCandidate(
        _ candidate: RemoteICECandidate,
        attemptID: UUID,
        generation: RemoteConnectionGeneration
    ) async throws {
        try checkReceiveActive(attemptID: attemptID, generation: generation)
        try await engine.addRemoteCandidate(candidate)
    }
}
