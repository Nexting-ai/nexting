import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol

enum WebRTCDataChannelSendDecision: Equatable, Sendable {
    case send
    case dropDisposableMotion
    case failReliable
}

enum WebRTCDataChannelBackpressurePolicy {
    static let motionLimitBytes: UInt64 = 64 * 1_024
    static let reliableLimitBytes: UInt64 = 256 * 1_024
    static let clipboardLimitBytes: UInt64 = 128 * 1_024
    /// File frames stay shallow so input and control never queue behind a
    /// large SCTP backlog; the transfer engine waits and retries.
    static let fileLimitBytes: UInt64 = 256 * 1_024

    static func decision(
        channel: String,
        bufferedAmount: UInt64,
        inputBuffered: Bool = false
    ) -> WebRTCDataChannelSendDecision {
        if channel == WebRTCPeer.fileChannelLabel || channel == WebRTCPeer.wallpaperChannelLabel {
            return inputBuffered || bufferedAmount > fileLimitBytes ? .failReliable : .send
        }
        if channel == WebRTCPeer.agentChannelLabel {
            return bufferedAmount > 0 ? .dropDisposableMotion : .send
        }
        if channel == WebRTCPeer.clipboardChannelLabel {
            return bufferedAmount > clipboardLimitBytes ? .failReliable : .send
        }
        if channel == WebRTCPeer.motionChannelLabel {
            return bufferedAmount > motionLimitBytes
                ? .dropDisposableMotion
                : .send
        }
        return bufferedAmount > reliableLimitBytes ? .failReliable : .send
    }
}

/// Receivers lip-sync tracks that share a stream ID: the video jitter buffer
/// is held to the audio (NetEq) delay and loses low-latency rendering. Native
/// loopback, 40±15 ms each way: video buffer median 35 ms (p90 54 ms) with
/// system audio in the same stream, 0.02 ms (p90 0.12 ms) apart; production relay
/// sessions held a constant ~70–80 ms. Remote desktop video must never wait
/// for system audio. Every controller attaches tracks by kind, not stream ID.
enum WebRTCMediaStreamIDs {
    static let screenVideo = "screen"
    static let systemAudio = "screen-audio"
    static let remoteMic = "remote-mic"
}

private enum NativeDataChannelSendResult {
    case sent
    case droppedDisposableMotion
    case reliableBackpressure
    case unavailable
}

enum NativeWebRTCRuntime {
    static let initializeOnce: Void = {
        // Pinned LiveKitWebRTC 144 supports this receiver-side native trial.
        // Remote desktop should decode complete frames promptly rather than
        // slowly replay a jitter buffer grown during an earlier route outage.
        // This does not bypass frame dependencies, packet recovery or GCC, and
        // is not a bound on network transit or time spent waiting for lost data.
        LKRTCPeerConnectionFactory.configureFieldTrials(
            "Nexting-ScreenTransportRecovery/Enabled/"
                // UU Remote 4.38's sender set (libstreamer): never drop encoded
                // frames to meet a starved budget, probe screenshare bandwidth
                // periodically, recover the estimate quickly after congestion.
                + "WebRTC-FrameDropper/Disabled/"
                + "WebRTC-ProbingScreenshareBwe/1.6,6,85,95,-60,3/"
                + "WebRTC-BweRapidRecoveryExperiment/Enabled/"
                + "WebRTC-VideoRateControl/probe_max_allocation:true/"
                + "WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:100/WebRTC-RtcEventLogNewFormat/Disabled/Nexting-RtpFrameMapping/Enabled/"
        )
        LKRTCInitializeSSL()
    }()
}

enum WebRTCPeerConnectionCondition: Equatable, Sendable {
    case disconnected
    case failed
    case closed
}

enum WebRTCPeerConnectionRecoveryDecision: Equatable, Sendable {
    case waitForConnectivity
    case fail(code: String)
}

enum WebRTCPeerConnectionReadyEvent: Equatable, Sendable {
    case connected
    case reconnected
}

enum WebRTCPeerConnectionRecoveryPolicy {
    /// Native ICE moves disconnected → failed only after its inactive timeout
    /// (~10 s). A path that stays disconnected this long after the shortened
    /// unwritable detection is dead in practice (NAT rebinding, Wi-Fi switch,
    /// lost TURN allocation); the 0.5 s ICE restart is far cheaper than
    /// waiting. Shorter blips self-heal inside the grace and restart nothing.
    static let disconnectedRecoveryGrace: Duration = .milliseconds(1500)

    /// Escalate only the outage that is still current: never before the first
    /// connection (startup owns that), never a closed control channel, never
    /// twice for one round, and — for the disconnected grace — never a peer
    /// that reconnected meanwhile.
    static func shouldEscalate(
        current: Bool, hasConnected: Bool, peerConnected: Bool,
        controlChannelClosed: Bool, alreadyFailed: Bool, requireDisconnected: Bool
    ) -> Bool {
        current && hasConnected && !controlChannelClosed && !alreadyFailed
            && (!requireDisconnected || !peerConnected)
    }

    static func readyEvent(
        hasConnected: Bool,
        recovering: Bool
    ) -> WebRTCPeerConnectionReadyEvent? {
        if recovering, hasConnected {
            return .reconnected
        }
        return hasConnected ? nil : .connected
    }

    static func decision(
        for condition: WebRTCPeerConnectionCondition
    ) -> WebRTCPeerConnectionRecoveryDecision {
        switch condition {
        case .disconnected:
            return .waitForConnectivity
        case .failed:
            return .fail(code: "webrtc_peer_failed")
        case .closed:
            return .fail(code: "webrtc_peer_closed")
        }
    }
}

/// A connected peer always hears from the other side many times per second
/// (video, transport feedback, SCTP). ICE itself needs ~5 s to notice a
/// silently dead path; consecutive silent samples prove it much sooner.
struct WebRTCInboundSilencePolicy: Sendable {
    static let silentSecondsBeforeRecovery = 2.0
    private var silentSeconds = 0.0

    /// True exactly once per silence run, when recovery should start.
    mutating func consume(transportBytesReceived: Int?, interval: Double?) -> Bool {
        guard let transportBytesReceived, let interval else { silentSeconds = 0; return false }
        guard transportBytesReceived == 0 else { silentSeconds = 0; return false }
        let before = silentSeconds
        silentSeconds += interval
        return before < Self.silentSecondsBeforeRecovery && silentSeconds >= Self.silentSecondsBeforeRecovery
    }
}

enum WebRTCIcePolicy {
    // One bundled media transport needs one warm pool; keep UDP/TCP routes
    // inside it without reserving a duplicate set of TURN allocations.
    static let candidatePoolSize = 1
    // Retain UDP/TCP relay transports until native connectivity checks prove
    // which pair can carry live traffic.
    static let pruneTurnPorts = false
    static let presumeWritableWhenFullyRelayed = false
    static let enableDscp = true
    // libwebrtc defaults (5 unanswered checks over 5 s, ~2.5 s receive
    // timeout) took ~9 s to notice a silently dead path. Pings speed up as
    // soon as a check goes unanswered, so 3 checks over 2 s still tolerate
    // relay RTT spikes (production p99 ~0.5 s, max ~0.8 s).
    static let receivingTimeoutMilliseconds: Int32 = 1500
    static let unwritableTimeoutMilliseconds = 2000
    static let unwritableMinimumChecks = 3
}

enum WebRTCVideoCodecPreference {
    /// Host send order for this session's codec choice (see
    /// `RemoteVideoCodecNegotiation.orderedCodecNames`).
    static func ordered<Value>(
        _ values: [Value],
        name: (Value) -> String,
        preferred: RemoteVideoCodec
    ) -> [Value] {
        RemoteVideoCodecNegotiation.orderedCodecNames(values.map(name), preferred: preferred)
            .map { values[$0] }
    }

    /// Receiver order. The host's offer decides the session codec; this only
    /// keeps H.264 first for an offer that lists several codecs.
    static func ordered<Value>(
        _ values: [Value],
        name: (Value) -> String
    ) -> [Value] {
        values.enumerated()
            .sorted { lhs, rhs in
                let leftPriority = priority(name(lhs.element))
                let rightPriority = priority(name(rhs.element))
                return leftPriority == rightPriority
                    ? lhs.offset < rhs.offset
                    : leftPriority < rightPriority
            }
            .map(\.element)
    }

    private static func priority(_ name: String) -> Int {
        RemoteVideoCodec(codecName: name) == .h264 ? 0 : 1
    }
}

private final class DecodedFrameNoticeGate: @unchecked Sendable {
    private let lock = NSLock()
    private var state = RemoteDecodedFrameNoticeState()

    func consume(width: Int, height: Int, accepted: Bool) -> Bool {
        lock.withLock { state.consume(width: width, height: height, accepted: accepted) }
    }
}

final class NativeEventRelay: @unchecked Sendable {
    // Only the queued tail can change, under the relay lock. Once taken by
    // the consumer it can no longer absorb a newer cursor position.
    private final class Delivery: @unchecked Sendable {
        var dragStart: WebRTCPeerEngineEvent?
        var event: WebRTCPeerEngineEvent
        let handler: WebRTCPeerEngineEventHandler

        init(event: WebRTCPeerEngineEvent, handler: @escaping WebRTCPeerEngineEventHandler) {
            self.event = event
            self.handler = handler
        }

        #if os(macOS)
        // Collapse only adjacent, queued absolute positions. A drag must
        // retain its first movement as well as the latest point. Relative
        // deltas, scroll, control copies and button changes stay ordered.
        func absorbMotion(_ next: WebRTCPeerEngineEvent) -> Bool {
            guard case .receivedInput(let generation, let data, let channel) = next,
                channel == WebRTCPeer.motionChannelLabel,
                case .receivedInput(let previousGeneration, let previousData, let previousChannel) = event,
                previousChannel == channel, previousGeneration == generation,
                let previous = Self.position(previousData), let current = Self.position(data),
                previous.pressedButtons == current.pressedButtons,
                previous.inputEpoch == current.inputEpoch, previous.displayId == current.displayId,
                previous.generation == current.generation
            else { return false }
            // Motion is unordered. A late sample cannot replace a newer position.
            if current.sequence > previous.sequence {
                if !current.pressedButtons.isEmpty && dragStart == nil { dragStart = event }
                event = next
            }
            return true
        }

        private static func position(_ data: Data) -> RemoteInputEvent? {
            guard let input = try? RemoteInputCodec.decode(data),
                input.kind == .pointerAbsolute, input.orderSequence == nil
            else { return nil }
            return input
        }
        #endif
    }

    private var tail: Delivery?

    private let lock = NSLock()
    private let continuation: AsyncStream<Delivery>.Continuation
    private var deliveryTask: Task<Void, Never>?
    private var handler: WebRTCPeerEngineEventHandler?

    init() {
        let (stream, continuation) = AsyncStream<Delivery>.makeStream()
        self.continuation = continuation
        // The relay carries live pointer and keyboard input. A host may be
        // created by a background reconnect task while other work is busy.
        #if os(macOS)
        let priority: TaskPriority? = .userInitiated
        #else
        let priority: TaskPriority? = nil
        #endif
        deliveryTask = Task(priority: priority) { [weak self] in
            for await delivery in stream {
                guard !Task.isCancelled, let batch = self?.take(delivery) else { return }
                if let start = batch.dragStart {
                    await delivery.handler(start)
                    guard !Task.isCancelled else { return }
                }
                await delivery.handler(batch.event)
            }
        }
    }

    deinit {
        continuation.finish()
        deliveryTask?.cancel()
    }

    private func take(_ delivery: Delivery) -> (dragStart: WebRTCPeerEngineEvent?, event: WebRTCPeerEngineEvent) {
        lock.withLock {
            if tail === delivery { tail = nil }
            return (delivery.dragStart, delivery.event)
        }
    }

    func setHandler(_ handler: @escaping WebRTCPeerEngineEventHandler) {
        lock.withLock {
            tail = nil
            self.handler = handler
        }
    }

    func emit(_ event: WebRTCPeerEngineEvent) {
        lock.withLock {
            guard let handler else { return }
            #if os(macOS)
            if tail?.absorbMotion(event) == true { return }
            #endif
            let delivery = Delivery(event: event, handler: handler)
            tail = delivery
            continuation.yield(delivery)
        }
    }
}

final class NativePeerDelegate:
    NSObject,
    LKRTCPeerConnectionDelegate,
    LKRTCDataChannelDelegate,
    @unchecked Sendable
{
    let relay: NativeEventRelay
    let frameSink: WebRTCFrameSink
    let generation: RemoteConnectionGeneration
    private let requiredDataChannels: Set<String>
    private let connectionStateHandler:
        @Sendable (Bool, UInt64) -> Void
    private let diagnosticHandler: @Sendable (WebRTCIceDiagnosticRecord) -> Void
    private let transportRecovered: @Sendable () -> Void
    private let lock = NSLock()
    private var channels: [String: LKRTCDataChannel] = [:]
    #if os(macOS)
    let portMapper = RemoteNatPmpClient()
    #endif
    private var selectedPath: RemoteTransportPath?
    var hasSelectedDirectPath: Bool {
        lock.withLock { RemoteIceServerPolicy.isDirectPath(selectedPath) }
    }
    private var peerConnected = false
    private var hasConnected = false
    private var recovering = false
    /// Display-only outage marker; never resets the session or input epoch.
    private var connectivityInterrupted = false
    private var controlChannelClosed = false
    /// Network quality hint; it never excludes native ICE candidates.
    private let cellularNetworkState: RemoteCellularNetworkState?
    // The ObjC track wrapper owns its renderer registrations: its dealloc
    // calls native RemoveSink for every adapter it created. The wrapper must
    // stay retained for as long as we want frames — letting it die (e.g.
    // attaching via a temporary `receiver.track` value) silently unregisters
    // the sink while decoding continues, which presents as "framesDecoded
    // climbs but the renderer is never called".
    private var remoteVideoTrack: LKRTCVideoTrack?
    private var remoteAudioTrack: LKRTCAudioTrack?
    private var remoteAudioMuted = false
    let audioReceiver = WebRTCAudioReceiver()
    // Retain the uplink remote mic track strongly so its ObjC wrapper stays
    // alive and does not unregister `remoteMicSink` on dealloc.
    private var remoteMicTrack: LKRTCAudioTrack?
    private var remoteMicReceiverId: String?
    private var remoteMicTrackId: String?
    let remoteMicSink: WebRTCRemoteMicSink
    private var lastFailure: WebRTCPeerConnectionCondition?
    private var connectionRevision: UInt64 = 0
    /// Fences the disconnected-recovery grace: any newer peer state cancels it.
    private var disconnectEpoch: UInt64 = 0
    private var configuredRelayServers: Bool
    private var gatheringComplete = false
    private var admittedCandidateLines: Set<String> = []
    private var admittedRelayCandidateLines: Set<String> = []
    private var candidateErrorCount = 0
    private var localGatheringStartedAt: ContinuousClock.Instant?
    private var gatheringCheckTask: Task<Void, Never>?
    private var gatheringRound: UInt64 = 0

    init(
        relay: NativeEventRelay,
        frameSink: WebRTCFrameSink,
        remoteMicSink: WebRTCRemoteMicSink = WebRTCRemoteMicSink(),
        generation: RemoteConnectionGeneration,
        requiredDataChannels: Set<String> = [
            WebRTCPeer.controlChannelLabel,
            WebRTCPeer.motionChannelLabel,
        ],
        cellularNetworkState: RemoteCellularNetworkState? = nil,
        configuredRelayServers: Bool = false,
        connectionStateHandler: @escaping @Sendable (Bool, UInt64) -> Void,
        diagnosticHandler: @escaping @Sendable (WebRTCIceDiagnosticRecord) -> Void,
        transportRecovered: @escaping @Sendable () -> Void = {}
    ) {
        self.transportRecovered = transportRecovered
        self.relay = relay
        self.frameSink = frameSink
        self.remoteMicSink = remoteMicSink
        self.generation = generation
        self.requiredDataChannels = requiredDataChannels
        self.cellularNetworkState = cellularNetworkState
        self.configuredRelayServers = configuredRelayServers
        self.connectionStateHandler = connectionStateHandler
        self.diagnosticHandler = diagnosticHandler
    }

    func setRemoteMicIdentity(receiverId: String?, trackId: String?) {
        lock.withLock {
            remoteMicReceiverId = receiverId
            remoteMicTrackId = trackId
        }
    }

    func isRemoteMicTrack(receiverId: String?, trackId: String?) -> Bool {
        lock.withLock {
            if let expectedReceiver = remoteMicReceiverId, let receiverId, expectedReceiver == receiverId {
                return true
            }
            if let expectedTrack = remoteMicTrackId, let trackId, expectedTrack == trackId {
                return true
            }
            return false
        }
    }

    func attachRemoteMic(_ track: LKRTCAudioTrack) {
        let (previous, shouldAttach): (LKRTCAudioTrack?, Bool) = lock.withLock {
            if let existing = remoteMicTrack, existing.trackId == track.trackId {
                existing.isEnabled = true
                existing.source.volume = 1
                return (nil, false)
            }
            let previous = remoteMicTrack
            remoteMicTrack = track
            remoteMicTrackId = track.trackId
            track.isEnabled = true
            track.source.volume = 1
            return (previous, true)
        }
        previous?.remove(remoteMicSink)
        if shouldAttach {
            track.add(remoteMicSink)
            WebRTCDiag.log("remote mic sink attached and track retained")
        }
    }

    func detachRemoteMic() {
        let track = lock.withLock {
            let previous = remoteMicTrack
            remoteMicTrack = nil
            remoteMicReceiverId = nil
            remoteMicTrackId = nil
            return previous
        }
        track?.isEnabled = false
        track?.remove(remoteMicSink)
    }

    func attachAudio(_ track: LKRTCAudioTrack) {
        let previous = lock.withLock {
            let previous = remoteAudioTrack
            remoteAudioTrack = track
            track.isEnabled = !remoteAudioMuted
            track.source.volume = remoteAudioMuted ? 0 : 1
            return previous
        }
        previous?.remove(audioReceiver)
        track.add(audioReceiver)
    }

    func setRemoteAudioMuted(_ muted: Bool) {
        lock.withLock {
            remoteAudioMuted = muted
            remoteAudioTrack?.isEnabled = !muted
            remoteAudioTrack?.source.volume = muted ? 0 : 1
        }
    }

    func attachSink(to track: LKRTCVideoTrack) {
        let previous = lock.withLock {
            let previous = remoteVideoTrack
            remoteVideoTrack = track
            return previous
        }
        previous?.remove(frameSink)
        track.shouldReceive = true
        track.add(frameSink)
        WebRTCDiag.log("sink attached and track retained")
    }

    func detachSink() {
        let track = lock.withLock {
            let track = remoteVideoTrack
            remoteVideoTrack = nil
            return track
        }
        track?.remove(frameSink)
    }

    func register(_ channel: LKRTCDataChannel) {
        lock.withLock {
            channels[channel.label] = channel
            channel.delegate = self
        }
        logDataChannelState(channel)
        emitOptionalChannelState(channel)
        emitConnectedIfReady()
    }

    /// Only optional channels report lifecycle; their closure never ends the session.
    private func emitOptionalChannelState(_ channel: LKRTCDataChannel) {
        guard
            [
                WebRTCPeer.fileChannelLabel,
                WebRTCPeer.wallpaperChannelLabel,
                WebRTCPeer.micChannelLabel,
            ].contains(channel.label),
            lock.withLock({ channels[channel.label] === channel })
        else { return }
        switch channel.readyState {
        case .open:
            relay.emit(.dataChannelState(generation: generation, label: channel.label, isOpen: true))
        case .closing, .closed:
            relay.emit(.dataChannelState(generation: generation, label: channel.label, isOpen: false))
        default:
            break
        }
    }

    fileprivate func send(_ data: Data, label: String) -> NativeDataChannelSendResult {
        let channel = lock.withLock { channels[label] }
        guard let channel else {
            return .unavailable
        }
        let inputBuffered = [WebRTCPeer.agentChannelLabel, WebRTCPeer.fileChannelLabel, WebRTCPeer.wallpaperChannelLabel].contains(label)
            ? lock.withLock {
                (channels[WebRTCPeer.controlChannelLabel]?.bufferedAmount ?? 0) > 0
                    || (channels[WebRTCPeer.motionChannelLabel]?.bufferedAmount ?? 0) > 0
            }
            : false
        if label == WebRTCPeer.agentChannelLabel, inputBuffered { return .droppedDisposableMotion }
        if label == WebRTCPeer.clipboardChannelLabel,
            lock.withLock({ (channels[WebRTCPeer.controlChannelLabel]?.bufferedAmount ?? 0) > 0 }) {
            // Clipboard yields to queued control input; the sender retries.
            return .reliableBackpressure
        }
        switch WebRTCDataChannelBackpressurePolicy.decision(
            channel: label,
            bufferedAmount: channel.bufferedAmount,
            inputBuffered: inputBuffered
        ) {
        case .dropDisposableMotion:
            return .droppedDisposableMotion
        case .failReliable:
            return .reliableBackpressure
        case .send:
            break
        }
        return channel.sendData(
            LKRTCDataBuffer(data: data, isBinary: true)
        ) ? .sent : .unavailable
    }

    func close(label: String) {
        let channel = lock.withLock { channels.removeValue(forKey: label) }
        channel?.delegate = nil
        channel?.close()
    }

    var hasRemoteAudio: Bool { lock.withLock { remoteAudioTrack != nil } }

    func detachAudio() {
        let track = lock.withLock { let previous = remoteAudioTrack; remoteAudioTrack = nil; return previous }
        track?.isEnabled = false
        track?.remove(audioReceiver)
    }

    func closeAll() {
        detachAudio()
        detachRemoteMic()
        reportStatisticsConnection(false)
        detachSink()
        let current = lock.withLock {
            lastFailure = nil
            let current = Array(channels.values)
            channels.removeAll()
            return current
        }
        for channel in current {
            channel.delegate = nil
            channel.close()
        }
        let staleGatheringTask = lock.withLock { () -> Task<Void, Never>? in
            peerConnected = false
            hasConnected = false
            recovering = false
            disconnectEpoch &+= 1
            gatheringRound &+= 1
            let task = gatheringCheckTask
            gatheringCheckTask = nil
            return task
        }
        staleGatheringTask?.cancel()
    }

    func setConfiguredRelayServers(_ hasRelayServers: Bool) {
        lock.withLock {
            configuredRelayServers = hasRelayServers
        }
    }

    func resetGatheringRound() {
        let previousTask = lock.withLock { () -> Task<Void, Never>? in
            gatheringRound &+= 1
            gatheringComplete = false
            admittedCandidateLines.removeAll(keepingCapacity: true)
            admittedRelayCandidateLines.removeAll(keepingCapacity: true)
            candidateErrorCount = 0
            localGatheringStartedAt = nil
            let task = gatheringCheckTask
            gatheringCheckTask = nil
            return task
        }
        previousTask?.cancel()
    }

    private func recordAdmittedCandidateLine(_ rawCandidate: String) {
        let normalized = rawCandidate.hasPrefix("a=")
            ? String(rawCandidate.dropFirst(2))
            : rawCandidate
        guard !normalized.isEmpty else { return }
        let isRelay = RemoteIceCandidateAttributes.type(of: normalized) == "relay"
        lock.withLock {
            admittedCandidateLines.insert(normalized)
            if isRelay {
                admittedRelayCandidateLines.insert(normalized)
            }
        }
    }

    func noteLocalDescriptionSDP(_ sdp: String) {
        for line in sdp.components(separatedBy: "\r\n") where line.hasPrefix("a=candidate:") {
            recordAdmittedCandidateLine(line)
        }
        let roundToSchedule = lock.withLock { () -> UInt64? in
            guard !peerConnected, !hasConnected, localGatheringStartedAt == nil else {
                return nil
            }
            localGatheringStartedAt = .now
            let round = gatheringRound
            return round
        }
        guard let round = roundToSchedule else { return }
        let checkTask = Task { [weak self] in
            let firstWindow = RemoteRelayStartupPolicy.timeoutSeconds
            do { try await Task.sleep(for: .seconds(firstWindow)) } catch { return }
            guard let self, !Task.isCancelled else { return }
            self.emitGatheringSummaryIfPending(round: round)
            let extraWindow = max(1, RemoteRelayStartupPolicy.silentExhaustionSeconds - firstWindow)
            do { try await Task.sleep(for: .seconds(extraWindow)) } catch { return }
            guard !Task.isCancelled else { return }
            self.emitGatheringSummaryIfPending(round: round)
        }
        let cancelNow = lock.withLock { () -> Bool in
            guard gatheringRound == round, !peerConnected, !hasConnected else {
                return true
            }
            gatheringCheckTask?.cancel()
            gatheringCheckTask = checkTask
            return false
        }
        if cancelNow {
            checkTask.cancel()
        }
    }

    private func makeGatheringSummaryLocked(now: ContinuousClock.Instant = .now) -> RemoteIceGatheringSummary? {
        guard !peerConnected, !hasConnected else { return nil }
        let elapsed = localGatheringStartedAt.map {
            max(0, Int($0.duration(to: now).components.seconds))
        } ?? 0
        return RemoteIceGatheringSummary(
            relayOnly: cellularNetworkState?.usesCellular == true,
            configuredRelayServers: configuredRelayServers,
            gatheringComplete: gatheringComplete,
            localAdmittedCount: admittedCandidateLines.count,
            localRelayCount: admittedRelayCandidateLines.count,
            candidateErrorCount: candidateErrorCount,
            elapsedSeconds: elapsed
        )
    }

    private func emitGatheringSummaryIfPending(round: UInt64? = nil) {
        let summary = lock.withLock { () -> RemoteIceGatheringSummary? in
            if let round, gatheringRound != round { return nil }
            return makeGatheringSummaryLocked()
        }
        guard let summary else { return }
        relay.emit(.iceGatheringSummary(generation: generation, summary: summary))
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didChange stateChanged: LKRTCSignalingState
    ) {
        let state: String
        switch stateChanged {
        case .stable: state = "stable"
        case .haveLocalOffer: state = "haveLocalOffer"
        case .haveLocalPrAnswer: state = "haveLocalPrAnswer"
        case .haveRemoteOffer: state = "haveRemoteOffer"
        case .haveRemotePrAnswer: state = "haveRemotePrAnswer"
        case .closed: state = "closed"
        @unknown default: state = "unknown"
        }
        logState("signaling", state)
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didAdd stream: LKRTCMediaStream
    ) {
        WebRTCDiag.log(
            "didAdd stream videoTracks=\(stream.videoTracks.count)"
        )
        if let track = stream.videoTracks.first {
            attachSink(to: track)
        }
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didRemove stream: LKRTCMediaStream
    ) {}

    func peerConnectionShouldNegotiate(
        _ peerConnection: LKRTCPeerConnection
    ) {}

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didChange newState: LKRTCIceConnectionState
    ) {
        let state: String
        switch newState {
        case .new: state = "new"
        case .checking: state = "checking"
        case .connected: state = "connected"
        case .completed: state = "completed"
        case .failed: state = "failed"
        case .disconnected: state = "disconnected"
        case .closed: state = "closed"
        case .count: state = "unknown"
        @unknown default: state = "unknown"
        }
        if newState == .checking { lock.withLock { lastFailure = nil } }
        if newState == .failed { handleConnectionCondition(.failed) }
        // A restart started while the peer still read `connected` (silent
        // path) may never move the aggregate peer state; restored ICE is the
        // readiness evidence then, or the transport would stay unready.
        if newState == .connected || newState == .completed,
            lock.withLock({ recovering && !peerConnected }) {
            markPeerConnected()
        }
        logState("ice", state)
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didChange newState: LKRTCIceGatheringState
    ) {
        let state: String
        switch newState {
        case .new: state = "new"
        case .gathering: state = "gathering"
        case .complete: state = "complete"
        @unknown default: state = "unknown"
        }
        let summary = lock.withLock { () -> RemoteIceGatheringSummary? in
            gatheringComplete = (newState == .complete)
            guard newState == .complete else { return nil }
            return makeGatheringSummaryLocked()
        }
        logState("iceGathering", state)
        if let summary {
            relay.emit(.iceGatheringSummary(generation: generation, summary: summary))
        }
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didGenerate candidate: LKRTCIceCandidate
    ) {
        if let record = WebRTCIceDiagnostics.candidate(candidate.sdp, direction: "localGenerated", serverURL: candidate.serverUrl) {
            diagnosticHandler(record)
        }
        guard RemoteLocalCandidatePolicy.shouldAdvertise(
            candidate: candidate.sdp, relayOnly: cellularNetworkState?.usesCellular == true
        ) else { return }
        recordAdmittedCandidateLine(candidate.sdp)
        #if os(macOS)
        let mappedSource = RemoteICECandidate(candidate: candidate.sdp, sdpMid: candidate.sdpMid,
                                              sdpMLineIndex: Int(candidate.sdpMLineIndex))
        let relay = relay
        let generation = generation
        let cellularNetworkState = cellularNetworkState
        Task { await portMapper.mapHostCandidate(mappedSource) { mapped in
            guard cellularNetworkState?.usesCellular != true else { return }
            relay.emit(.localCandidate(generation: generation, candidate: mapped))
        } }
        #endif
        relay.emit(
            .localCandidate(
                generation: generation,
                candidate: .init(
                    candidate: candidate.sdp,
                    sdpMid: candidate.sdpMid,
                    sdpMLineIndex: Int(candidate.sdpMLineIndex)
                )
            )
        )
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didFailToGatherIceCandidate event: LKRTCIceCandidateErrorEvent
    ) {
        var fields = ["errorCode": String(event.errorCode), "localPort": String(event.port)]
        if event.address.utf8.count <= 253 { fields["localAddress"] = event.address }
        fields["addressFamily"] = event.address.isEmpty ? "unknown" : event.address.contains(":") ? "ipv6" : "ipv4"
        if WebRTCIceDiagnostics.serverEndpoint(event.url) != nil {
            let url = event.url.lowercased()
            fields["serverTransport"] = url.hasPrefix("turns:") || url.hasPrefix("stuns:") ? "tls"
                : url.contains("transport=tcp") ? "tcp" : "udp"
            fields["serverScheme"] = url.hasPrefix("turn") ? "turn" : "stun"
        }
        if let endpoint = WebRTCIceDiagnostics.serverEndpoint(event.url) { fields["serverEndpoint"] = endpoint }
        // Free-form server error text may contain credentials. Keep numeric evidence only.
        diagnosticHandler(.init(kind: "candidateError", fields: fields))
        let lateFailureSummary = lock.withLock { () -> RemoteIceGatheringSummary? in
            candidateErrorCount += 1
            guard let summary = makeGatheringSummaryLocked(),
                  summary.localAdmittedCount == 0,
                  summary.elapsedSeconds >= RemoteRelayStartupPolicy.timeoutSeconds
            else {
                return nil
            }
            return summary
        }
        if let lateFailureSummary {
            relay.emit(.iceGatheringSummary(generation: generation, summary: lateFailureSummary))
        }
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didChangeLocalCandidate local: LKRTCIceCandidate,
        remoteCandidate remote: LKRTCIceCandidate,
        lastReceivedMs: Int32,
        changeReason: String
    ) {
        // Parse only allowlisted candidate fields; never persist SDP credentials
        // or the native free-form change reason. Statistics remain the source
        // for relayProtocol and UI path classification.
        var fields: [String: String] = [:]
        for (side, candidate) in [("local", local), ("remote", remote)] {
            if let record = WebRTCIceDiagnostics.candidate(candidate.sdp, direction: side) {
                for (key, value) in record.fields { fields["\(side).\(key)"] = value }
            }
        }
        diagnosticHandler(.init(kind: "selectedPairChanged", fields: fields))
        let path = RemoteIcePathPolicy.path(localCandidateType: fields["local.candidateType"], remoteCandidateType: fields["remote.candidateType"])
        lock.withLock {
            selectedPath = fields["local.candidateType"] != nil && fields["remote.candidateType"] != nil
                ? path : nil
        }
        emitConnectedIfReady()
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didRemove candidates: [LKRTCIceCandidate]
    ) {
        #if os(macOS)
        let removed = candidates.map {
            RemoteICECandidate(candidate: $0.sdp, sdpMid: $0.sdpMid, sdpMLineIndex: Int($0.sdpMLineIndex))
        }
        Task { for candidate in removed { await portMapper.removeHostCandidate(candidate) } }
        #endif
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didOpen dataChannel: LKRTCDataChannel
    ) {
        register(dataChannel)
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didChange newState: LKRTCPeerConnectionState
    ) {
        let state: String
        switch newState {
        case .new: state = "new"
        case .connecting: state = "connecting"
        case .connected: state = "connected"
        case .disconnected: state = "disconnected"
        case .failed: state = "failed"
        case .closed: state = "closed"
        @unknown default: state = "unknown"
        }
        logState("peerConnection", state)
        switch newState {
        case .connecting:
            // A native restart can emit peer=connecting without emitting
            // ICE=checking again. Re-arm the per-round failure notification;
            // otherwise its next failure is swallowed as a duplicate forever.
            lock.withLock { lastFailure = nil; disconnectEpoch &+= 1 }
        case .connected:
            markPeerConnected()
        case .failed:
            reportStatisticsConnection(false)
            // Failure owns recovery from here; the display marker is retired.
            lock.withLock { connectivityInterrupted = false }
            handleConnectionCondition(.failed)
        case .disconnected:
            reportStatisticsConnection(false)
            handleConnectionCondition(.disconnected)
        case .closed:
            reportStatisticsConnection(false)
            handleConnectionCondition(.closed)
        default:
            break
        }
    }

    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didAdd rtpReceiver: LKRTCRtpReceiver,
        streams mediaStreams: [LKRTCMediaStream]
    ) {
        WebRTCDiag.log(
            "didAdd receiver track=\(rtpReceiver.track == nil ? "nil" : String(describing: type(of: rtpReceiver.track!)))"
        )
        if let track = rtpReceiver.track as? LKRTCAudioTrack {
            if isRemoteMicTrack(receiverId: rtpReceiver.receiverId, trackId: track.trackId) {
                attachRemoteMic(track)
            } else {
                attachAudio(track)
            }
        }
        if let track = rtpReceiver.track as? LKRTCVideoTrack {
            attachSink(to: track)
        }
    }

    func dataChannelDidChangeState(_ dataChannel: LKRTCDataChannel) {
        logDataChannelState(dataChannel)
        emitOptionalChannelState(dataChannel)
        // SCTP stream closure is terminal for this channel, unlike a reversible
        // ICE disconnect. A controller can close its peer while the Cloud close
        // notification is unavailable; do not keep the host occupied until ICE
        // eventually fails. Fence stale callbacks and locally removed channels.
        let endedControl = lock.withLock {
            guard dataChannel.label == WebRTCPeer.controlChannelLabel,
                channels[dataChannel.label] === dataChannel,
                dataChannel.readyState == .closed,
                !controlChannelClosed else { return false }
            controlChannelClosed = true
            peerConnected = false
            return true
        }
        if endedControl {
            reportStatisticsConnection(false)
            relay.emit(.peerFailure(generation: generation, code: "webrtc_control_channel_closed"))
            return
        }
        emitConnectedIfReady()
    }

    private func logDataChannelState(_ dataChannel: LKRTCDataChannel) {
        let state: String
        switch dataChannel.readyState {
        case .connecting: state = "connecting"
        case .open: state = "open"
        case .closing: state = "closing"
        case .closed: state = "closed"
        @unknown default: state = "unknown"
        }
        // Labels originate at the remote peer; only log our known channels.
        let knownLabels = [
            WebRTCPeer.controlChannelLabel, WebRTCPeer.motionChannelLabel, WebRTCPeer.agentChannelLabel,
            WebRTCPeer.clipboardChannelLabel,
            WebRTCPeer.fileChannelLabel, WebRTCPeer.wallpaperChannelLabel, WebRTCPeer.micChannelLabel,
        ]
        let label = knownLabels.contains(dataChannel.label)
            ? dataChannel.label : "unknown"
        logState("dataChannel.\(label)", state)
    }

    private func logState(_ component: String, _ state: String) {
        diagnosticHandler(.init(kind: "state", fields: ["component": component, "state": state]))
        WebRTCDiag.log(
            "webrtc \(component)=\(state) generation=\(generation.rawValue.prefix(12))"
        )
    }

    func dataChannel(
        _ dataChannel: LKRTCDataChannel,
        didReceiveMessageWith buffer: LKRTCDataBuffer
    ) {
        relay.emit(
            .receivedInput(
                generation: generation,
                data: buffer.data,
                channel: dataChannel.label
            )
        )
    }

    private func markPeerConnected() {
        let (restored, staleGatheringTask) = lock.withLock { () -> (Bool, Task<Void, Never>?) in
            lastFailure = nil
            disconnectEpoch &+= 1
            peerConnected = true
            let task = gatheringCheckTask
            gatheringCheckTask = nil
            defer { connectivityInterrupted = false }
            return (connectivityInterrupted, task)
        }
        staleGatheringTask?.cancel()
        reportStatisticsConnection(true)
        if restored {
            relay.emit(.connectivityChanged(generation: generation, interrupted: false))
        }
        emitConnectedIfReady()
    }

    private func emitConnectedIfReady() {
        let readyEvent: WebRTCPeerConnectionReadyEvent? = lock.withLock {
            guard
                !controlChannelClosed,
                peerConnected,
                selectedPath != nil,
                requiredDataChannels.allSatisfy({ channels[$0]?.readyState == .open })
            else {
                return nil
            }
            let event = WebRTCPeerConnectionRecoveryPolicy.readyEvent(
                hasConnected: hasConnected,
                recovering: recovering
            )
            if event != nil {
                recovering = false
                hasConnected = true
            }
            return event
        }
        switch readyEvent {
        case .connected:
            relay.emit(.connected(generation: generation, path: lock.withLock { selectedPath }))
        case .reconnected:
            // The receiver discarded everything since the outage; a fresh
            // keyframe now saves the controller's 3 s stall-then-request wait.
            transportRecovered()
            relay.emit(.reconnected(generation: generation))
        case nil:
            break
        }
    }

    private func handleConnectionCondition(_ condition: WebRTCPeerConnectionCondition) {
        let decision = WebRTCPeerConnectionRecoveryPolicy.decision(
            for: condition
        )
        guard case .fail(let code) = decision else {
            // ICE disconnected is reversible. Native checks keep running;
            // elapsed time alone must not reset the session or input epoch.
            // Failed consent checks are real evidence, so surface them to the
            // UI (display only) instead of showing a frozen "controlling".
            let (interrupted, epoch) = lock.withLock {
                peerConnected = false
                disconnectEpoch &+= 1
                guard hasConnected, !connectivityInterrupted else { return (false, disconnectEpoch) }
                connectivityInterrupted = true
                return (true, disconnectEpoch)
            }
            if interrupted {
                relay.emit(.connectivityChanged(generation: generation, interrupted: true))
            }
            scheduleDisconnectedRecovery(epoch: epoch)
            return
        }
        let shouldEmit = lock.withLock {
            guard lastFailure != condition else { return false }
            lastFailure = condition
            peerConnected = false
            if condition == .failed {
                recovering = true
            }
            return true
        }
        guard shouldEmit else { return }
        if condition == .failed {
            relay.emit(
                .recoveryRequired(generation: generation, code: code)
            )
        } else {
            relay.emit(
                .peerFailure(generation: generation, code: code)
            )
        }
    }

    /// Connected on paper, silent in fact: same recovery as a dead disconnect.
    func recoverSilentPath() {
        let epoch = lock.withLock { () -> UInt64? in
            guard hasConnected, lastFailure == nil else { return nil }
            return disconnectEpoch
        }
        guard let epoch else { return }
        diagnosticHandler(.init(kind: "connection", fields: ["inboundSilenceRecovery": "1"]))
        escalateDisconnected(epoch: epoch, requireDisconnected: false)
    }

    private func scheduleDisconnectedRecovery(epoch: UInt64) {
        Task { [weak self] in
            try? await Task.sleep(for: WebRTCPeerConnectionRecoveryPolicy.disconnectedRecoveryGrace)
            self?.escalateDisconnected(epoch: epoch, requireDisconnected: true)
        }
    }

    /// Still disconnected after the grace: hand the outage to the same
    /// recovery owner as native ICE failure (host restarts ICE; controllers
    /// ask the host to). The later native `failed` is a deduplicated no-op.
    private func escalateDisconnected(epoch: UInt64, requireDisconnected: Bool) {
        let escalate = lock.withLock {
            guard WebRTCPeerConnectionRecoveryPolicy.shouldEscalate(
                current: disconnectEpoch == epoch, hasConnected: hasConnected,
                peerConnected: peerConnected, controlChannelClosed: controlChannelClosed,
                alreadyFailed: lastFailure != nil, requireDisconnected: requireDisconnected
            ) else { return false }
            lastFailure = .failed
            peerConnected = false
            recovering = true
            connectivityInterrupted = false
            return true
        }
        guard escalate else { return }
        diagnosticHandler(.init(kind: "connection", fields: ["disconnectEscalated": "1"]))
        relay.emit(.recoveryRequired(generation: generation, code: "webrtc_peer_failed"))
    }

    private func reportStatisticsConnection(_ connected: Bool) {
        let revision = lock.withLock {
            connectionRevision &+= 1
            return connectionRevision
        }
        connectionStateHandler(connected, revision)
    }
}

public actor NativeWebRTCEngine: WebRTCPeerEngine {
    public nonisolated let videoSource: WebRTCVideoSource

    private let pathTraceSlot = RemotePathTraceSlot()
    private var mediaActivityLease: RemoteMediaActivity.Lease?
    #if os(macOS)
    private var screenActivity: ScreenStreamingActivity?
    #endif
    private var nativeLogArtifact: (url: URL, sessionID: String, role: String, parent: String, lower: Double, upper: Double)?
    private var nativeLogDeadline: Task<Void, Never>?
    private var pathTrace: RemotePathTrace?
    private let pathTraceDirectory: URL
    #if os(macOS)
    public nonisolated let systemAudioSource: WebRTCSystemAudioSource
    #endif
    public nonisolated let remoteMicSink: WebRTCRemoteMicSink
    private let sendsSystemAudio: Bool
    private let receivesRemoteMic: Bool
    private let sendsRemoteMic: Bool
    private let sendsTestRemoteMic: Bool
    private let requiredDataChannels: Set<String>
    private let systemAudioInputReady: Bool
    private let remoteMicInputReady: Bool
    private let testRemoteMicInputReady: Bool
    private var audioTransceiver: LKRTCRtpTransceiver?
    private var remoteMicTransceiver: LKRTCRtpTransceiver?
    private var outboundRemoteMicTransceiver: LKRTCRtpTransceiver?
    private var activeRemoteMicTrack: LKRTCAudioTrack?
    private var testRemoteMicTrack: LKRTCAudioTrack?
    private var audioPlayoutNeedsRestart = false
    private var localAudioMuted = false
    #if os(iOS)
        private var audioPlaybackToken: UUID?
        private var remoteMicAudioToken: UUID?
    #endif
    private let factory: LKRTCPeerConnectionFactory
    private let tlsCertificateVerifier: (any LKRTCSSLCertificateVerifier & Sendable)?
    private var nativeVideoSource: LKRTCVideoSource
    private let videoRetarget: OutgoingVideoRetarget
    private let relay: NativeEventRelay
    private let onFrame: WebRTCFrameSink.FrameHandler
    private let frameStore: LatestVideoFrameStore?
    private var constraints: LKRTCMediaConstraints {
        let kbps = WebRTCVideoSenderPolicy.screencastMinBitrateKbps(
            profile: initialOutgoingProfile
        )
        return LKRTCMediaConstraints(
            mandatoryConstraints: nil,
            optionalConstraints: ["googScreencastMinBitrate": String(kbps)]
        )
    }
    private var peerConnection: LKRTCPeerConnection?
    private var delegate: NativePeerDelegate?
    private var outgoingVideoSender: LKRTCRtpSender?
    private var statisticsTask: Task<Void, Never>?
    private var nativePortProbe = WebRTCNativePortProbe()
    private var nativePortProbeTask: Task<Void, Never>?
    private var nativePortProbeToken = UUID()
    private var remoteIceCredentials: [String] = []
    private var iceDiagnosticTask: Task<Void, Never>?
    private var iceDiagnosticToken = UUID()
    private var diagnosticSelectedPairs: [String] = []
    private let iceDiagnosticPeerID = UUID().uuidString
    private let iceDiagnosticJournal: WebRTCIceDiagnosticJournal
    private var statisticsParser = WebRTCStatisticsParser()
    private var audioStatisticsParser = WebRTCAudioStatisticsParser()
    private var statisticsEventMapper = WebRTCStatisticsEventMapper()
    private var configuredGeneration: RemoteConnectionGeneration?
    private var configuredIceServers: [RemoteICEServer] = []
    private var statisticsGeneration: RemoteConnectionGeneration?
    private var statisticsRevision: UInt64 = 0
    private var adaptiveVideo = WebRTCAdaptiveVideoPolicy()
    private var progressiveAdaptive = WebRTCProgressiveAdaptivePolicy()
    private var videoStartup = WebRTCVideoStartupPolicy()
    private let initialOutgoingProfile: RemoteQualityProfile?
    private let initialOutgoingPreset: RemoteVideoQualityPreset?
    private let initialViewportLongestEdge: Int?
    private let initialSupportsAdaptiveInput: Bool
    private var lastReportedTargetFps: Int?
    private var targetFramesPerSecondHandler: (@Sendable (Int) -> Void)?
    /// Cellular status is retained for quality hints, never to restrict ICE; see
    /// RemoteLocalCandidatePolicy. Shared with each generation's delegate.
    private let cellularNetworkState: RemoteCellularNetworkState?
    private var outgoingProfile: RemoteQualityProfile?
    /// Last selected pair seen by the stats tick; ticks without one keep it.
    private var outgoingPrivateLan = false
    private var validatedBitrateFloor = WebRTCValidatedBitrateFloor()
    private var appliedBweMinimumBps: Int?
    private var supportsAdaptiveInput = false
    private var receiverFeedbackEnabled = false
    private var receiverResourcePolicy = WebRTCReceiverResourcePolicy()
    private var videoDecodeRecovery = WebRTCVideoDecodeRecoveryPolicy()
    private var inboundSilence = WebRTCInboundSilencePolicy()
    private var relayHealth = WebRTCRelayHealthPolicy()
    private var receiverFeedback: (value: RemoteVideoReceiverFeedback, receivedAt: ContinuousClock.Instant)?
    private var sampledStatisticsCount = 0
    private var qualityParameterUpdates = 0
    private var framesSent = 0
    private var previousSourceFrames = 0
    private var pendingVideoContent = WebRTCVideoPendingContentPolicy()
    private var pendingVideoContentObserved = false
    /// This session's codec choice. Sticky H.264 after any fallback, including
    /// across generations rebuilt by recovery.
    private var videoCodec: RemoteVideoCodec
    private let codecCounters = WebRTCVideoCodecCounters()
    private var videoTransceiver: LKRTCRtpTransceiver?
    private var hostCodecPolicy: WebRTCHostVideoCodecPolicy
    private var controllerCodecPolicy = WebRTCControllerVideoCodecPolicy()
    /// Previous tick's totals; policies consume per-tick deltas.
    private var codecBaseline = CodecBaseline()
    private var negotiatedVideoCodec: RemoteVideoCodec?

    /// `videoCodec` is the host's per-session choice from
    /// `RemoteVideoCodecNegotiation`; controllers keep the default.
    public init(
        outgoingVideoProfile: RemoteQualityProfile? = nil,
        outgoingVideoPreset: RemoteVideoQualityPreset? = nil,
        initialViewportLongestEdge: Int? = nil,
        supportsAdaptiveInput: Bool = false,
        sendsSystemAudio: Bool = false,
        receivesRemoteMic: Bool = false,
        sendsRemoteMic: Bool = false,
        requiredDataChannels: Set<String> = [
            WebRTCPeer.controlChannelLabel,
            WebRTCPeer.motionChannelLabel,
        ],
        onRemoteMicPCM: WebRTCRemoteMicSink.PCMBufferHandler? = nil,
        videoCodec: RemoteVideoCodec = .h264,
        frameStore: LatestVideoFrameStore? = nil,
        cellularNetworkState: RemoteCellularNetworkState? = nil,
        onFrame: @escaping WebRTCFrameSink.FrameHandler = { _ in }
    ) {
        self.init(
            outgoingVideoProfile: outgoingVideoProfile,
            outgoingVideoPreset: outgoingVideoPreset,
            initialViewportLongestEdge: initialViewportLongestEdge,
            supportsAdaptiveInput: supportsAdaptiveInput,
            sendsSystemAudio: sendsSystemAudio,
            receivesRemoteMic: receivesRemoteMic,
            sendsRemoteMic: sendsRemoteMic,
            requiredDataChannels: requiredDataChannels,
            onRemoteMicPCM: onRemoteMicPCM,
            videoCodec: videoCodec,
            frameStore: frameStore,
            cellularNetworkState: cellularNetworkState,
            onFrame: onFrame,
            diagnosticJournal: WebRTCIceDiagnosticJournal()
        )
    }

    init(
        outgoingVideoProfile: RemoteQualityProfile? = nil,
        outgoingVideoPreset: RemoteVideoQualityPreset? = nil,
        initialViewportLongestEdge: Int? = nil,
        supportsAdaptiveInput: Bool = false,
        sendsSystemAudio: Bool = false,
        receivesRemoteMic: Bool = false,
        sendsRemoteMic: Bool = false,
        sendsTestRemoteMic: Bool = false,
        manualRemoteMicForTesting: Bool = false,
        requiredDataChannels: Set<String> = [
            WebRTCPeer.controlChannelLabel,
            WebRTCPeer.motionChannelLabel,
        ],
        onRemoteMicPCM: WebRTCRemoteMicSink.PCMBufferHandler? = nil,
        videoCodec: RemoteVideoCodec = .h264,
        frameStore: LatestVideoFrameStore? = nil,
        cellularNetworkState: RemoteCellularNetworkState? = nil,
        onFrame: @escaping WebRTCFrameSink.FrameHandler = { _ in },
        diagnosticJournal: WebRTCIceDiagnosticJournal,
        tlsCertificateVerifier: (any LKRTCSSLCertificateVerifier & Sendable)? = nil,
        innerEncoderFactory: (any LKRTCVideoEncoderFactory & Sendable)? = nil
    ) {
        let resolvedOutgoingProfile = outgoingVideoProfile ?? outgoingVideoPreset?.legacyProfile
        // A controller never sends video; only a host can prefer HEVC.
        let sessionCodec: RemoteVideoCodec = resolvedOutgoingProfile == nil ? .h264 : videoCodec
        self.videoCodec = sessionCodec
        hostCodecPolicy = WebRTCHostVideoCodecPolicy(preferred: sessionCodec)
        self.sendsSystemAudio = sendsSystemAudio
        self.receivesRemoteMic = receivesRemoteMic
        self.sendsRemoteMic = sendsRemoteMic
        self.sendsTestRemoteMic = sendsTestRemoteMic
        self.requiredDataChannels = requiredDataChannels
        self.remoteMicSink = WebRTCRemoteMicSink(onPCMBuffer: onRemoteMicPCM)
        #if os(macOS)
        systemAudioSource = WebRTCSystemAudioSource()
        #endif
        self.tlsCertificateVerifier = tlsCertificateVerifier
        iceDiagnosticJournal = diagnosticJournal
        pathTraceDirectory = diagnosticJournal.url == WebRTCIceDiagnosticJournal.defaultURL
            ? RemotePathTrace.root : diagnosticJournal.url.deletingLastPathComponent().appendingPathComponent("path-traces")
        initialOutgoingProfile = resolvedOutgoingProfile
        self.initialOutgoingPreset = outgoingVideoPreset
        self.initialViewportLongestEdge = initialViewportLongestEdge
        initialSupportsAdaptiveInput = supportsAdaptiveInput
        self.cellularNetworkState = cellularNetworkState
        _ = NativeWebRTCRuntime.initializeOnce
        let markerTracker = OutboundFrameMarkerTracker(pathTraceSlot: pathTraceSlot)
        if let outgoingVideoPreset {
            markerTracker.setRateLimits(
                kbps: UInt32(outgoingVideoPreset.maximumBitrateBps / 1_000),
                fps: UInt32(outgoingVideoPreset.targetFramesPerSecond)
            )
        } else if let outgoingVideoProfile {
            markerTracker.setRateLimits(
                kbps: UInt32(outgoingVideoProfile.maximumBitrateBps / 1_000),
                fps: UInt32(outgoingVideoProfile.targetFramesPerSecond)
            )
        }
        let encoderFactory = FrameMarkerVideoEncoderFactory(
            inner: innerEncoderFactory ?? LKRTCDefaultVideoEncoderFactory(),
            tracker: markerTracker,
            offersHEVC: sessionCodec == .h265,
            codecCounters: codecCounters
        )
        #if os(iOS)
            let bypassVoiceProcessing = !sendsRemoteMic
        #else
            let bypassVoiceProcessing = true
        #endif
        factory = LKRTCPeerConnectionFactory(
            audioDeviceModuleType: .audioEngine,
            bypassVoiceProcessing: bypassVoiceProcessing,
            encoderFactory: encoderFactory,
            decoderFactory: DiagnosticVideoDecoderFactory(slot: pathTraceSlot, counters: codecCounters),
            audioProcessingModule: nil
        )
        #if os(iOS)
            if sendsRemoteMic {
                // Keep hardware input unavailable and VPIO off while muted so connect-time SDP
                // answer negotiation never opens the mic / lights the orange indicator, and
                // listen-only playback stays hi-fi A2DP until the user explicitly speaks.
                _ = factory.audioDeviceModule.setEngineAvailability(
                    .init(isInputAvailable: false, isOutputAvailable: true)
                )
                factory.audioDeviceModule.isVoiceProcessingBypassed = true
                _ = factory.audioDeviceModule.setPlatformVoiceProcessingAllowed(false)
            }
        #endif
        #if os(macOS)
            if sendsSystemAudio || receivesRemoteMic || sendsTestRemoteMic || manualRemoteMicForTesting {
                factory.audioDeviceModule.observer = systemAudioSource
                let manualReady = factory.audioDeviceModule.setManualRenderingMode(true) == 0
                systemAudioInputReady = sendsSystemAudio && manualReady
                remoteMicInputReady = receivesRemoteMic && manualReady
                testRemoteMicInputReady = sendsTestRemoteMic && manualReady
            } else {
                systemAudioInputReady = false
                remoteMicInputReady = false
                testRemoteMicInputReady = false
            }
        #else
            systemAudioInputReady = false
            remoteMicInputReady = false
            testRemoteMicInputReady = false
        #endif
        let factoryOptions = LKRTCPeerConnectionFactoryOptions()
        // Keep VPN interfaces out of the default candidate set. They can have
        // a higher-priority IPv6 route that blackholes TURN checks even when
        // the normal interface and TURN relay are healthy. VPN connectivity
        // remains available through the host's normal routing table; a future
        // explicit fallback can opt into these adapters after this path fails.
        #if os(macOS)
        factoryOptions.ignoreVPNNetworkAdapter = true
        #else
        factoryOptions.ignoreVPNNetworkAdapter = true
        #endif
        factory.setOptions(factoryOptions)
        nativeVideoSource = factory.videoSource(forScreenCast: true)
        let screenSource = WebRTCVideoSource(
            source: nativeVideoSource,
            markerTracker: markerTracker
        )
        videoSource = screenSource
        Self.prepareInitialVideoSource(screenSource, profile: outgoingVideoProfile,
                                       preset: outgoingVideoPreset,
                                       viewportLongestEdge: initialViewportLongestEdge,
                                       supportsAdaptiveInput: supportsAdaptiveInput)
        let retarget = OutgoingVideoRetarget(
            factory: factory,
            videoSource: screenSource
        )
        videoRetarget = retarget
        // Do not replaceTrack on size change. Live traces: 1512×982 →
        // 1920×1080 replace dies after one frame. Capture locks output
        // to the largest display instead.
        let eventRelay = NativeEventRelay()
        relay = eventRelay
        self.onFrame = onFrame
        self.frameStore = frameStore
    }

    /// Capture starts before negotiation. Install the first-picture ceiling
    /// before any frame can reach an encoder, including after reconfigure().
    private static func prepareInitialVideoSource(
        _ source: WebRTCVideoSource, profile: RemoteQualityProfile?,
        preset: RemoteVideoQualityPreset? = nil,
        viewportLongestEdge: Int? = nil,
        supportsAdaptiveInput: Bool
    ) {
        source.setResolutionScale(1)
        if let preset {
            let maxDim = preset.effectiveMaximumDimension(viewportLongestEdge: viewportLongestEdge)
            source.setMinimumDimension(min(maxDim, RemoteVideoQualityPreset.minimumAdaptiveDimension))
            source.setMaximumDimension(maxDim)
            source.setFrameRateLimit(preset.targetFramesPerSecond)
        } else {
            source.setMinimumDimension(supportsAdaptiveInput ? 1280 : 0)
            source.setMaximumDimension(profile?.maximumDimension)
            source.setFrameRateLimit(profile?.targetFramesPerSecond ?? 60)
        }
    }

    public func setTargetFramesPerSecondHandler(
        _ handler: (@Sendable (Int) -> Void)?
    ) async {
        targetFramesPerSecondHandler = handler
        if let fps = lastReportedTargetFps {
            handler?(fps)
        }
    }

    public func setEventHandler(
        _ handler: @escaping WebRTCPeerEngineEventHandler
    ) async {
        relay.setHandler(handler)
    }

    public func configure(
        iceServers: [RemoteICEServer],
        generation: RemoteConnectionGeneration
    ) async throws {
        #if os(macOS)
        screenActivity = nil
        #endif
        if mediaActivityLease == nil { mediaActivityLease = RemoteMediaActivity.shared.begin() }
        resetNativePortProbe()
        remoteIceCredentials = []
        stopStatisticsSampling()
        stopIceDiagnostics()
        finishNativePacketArtifact()
        pathTrace?.stop()
        let trace = RemotePathTrace(sessionID: generation.rawValue, role: initialOutgoingProfile == nil ? "controller" : "host", directory: pathTraceDirectory)
        pathTrace = trace
        pathTraceSlot.set(trace)
        configuredGeneration = generation
        diagnosticSelectedPairs = []
        statisticsRevision = 0
        statisticsParser = WebRTCStatisticsParser()
        audioStatisticsParser = WebRTCAudioStatisticsParser()
        statisticsEventMapper = WebRTCStatisticsEventMapper()
        adaptiveVideo = WebRTCAdaptiveVideoPolicy()
        if let preset = initialOutgoingPreset {
            progressiveAdaptive = WebRTCProgressiveAdaptivePolicy(
                preset: preset,
                viewportLongestEdge: initialViewportLongestEdge
            )
        } else if let profile = initialOutgoingProfile {
            progressiveAdaptive = WebRTCProgressiveAdaptivePolicy(
                preset: RemoteVideoQualityPreset(legacyProfile: profile),
                viewportLongestEdge: initialViewportLongestEdge
            )
        } else {
            progressiveAdaptive = WebRTCProgressiveAdaptivePolicy()
        }
        videoStartup = WebRTCVideoStartupPolicy()
        Self.prepareInitialVideoSource(videoSource, profile: initialOutgoingProfile,
                                       preset: initialOutgoingPreset,
                                       viewportLongestEdge: initialViewportLongestEdge,
                                       supportsAdaptiveInput: initialSupportsAdaptiveInput)
        lastReportedTargetFps = nil
        outgoingProfile = nil
        outgoingPrivateLan = false
        validatedBitrateFloor.reset()
        appliedBweMinimumBps = nil
        supportsAdaptiveInput = false
        receiverFeedbackEnabled = false
        receiverResourcePolicy = WebRTCReceiverResourcePolicy()
        videoDecodeRecovery = WebRTCVideoDecodeRecoveryPolicy()
        relayHealth = WebRTCRelayHealthPolicy()
        hostCodecPolicy = WebRTCHostVideoCodecPolicy(preferred: videoCodec)
        controllerCodecPolicy = WebRTCControllerVideoCodecPolicy()
        negotiatedVideoCodec = nil
        resetCodecBaseline(includingInitialization: true)
        videoTransceiver = nil
        remoteMicTransceiver = nil
        testRemoteMicTrack = nil
        videoSource.clearRefreshRequest()
        receiverFeedback = nil
        sampledStatisticsCount = 0
        qualityParameterUpdates = 0
        framesSent = 0
        previousSourceFrames = videoSource.submittedFrameCount
        pendingVideoContent.reset(to: videoSource.contentDemandSnapshot)
        pendingVideoContentObserved = false
        let eventRelay = relay
        let diagnosticJournal = iceDiagnosticJournal
        let diagnosticPeerID = iceDiagnosticPeerID
        let frameHandler = onFrame
        let frameStore = frameStore
        let notice = DecodedFrameNoticeGate()
        let sink = WebRTCFrameSink(trace: trace) { frame in
            frameStore?.store(frame.pixelBuffer, markerToken: frame.markerToken, metadata: frame.metadata, trace: trace)
            frameHandler(frame)
            // Do not consume a rejected size's notice. A later active-display
            // update may make that same size eligible for presentation.
            guard notice.consume(
                width: frame.metadata.width,
                height: frame.metadata.height,
                accepted: frameStore?.accepts(width: frame.metadata.width, height: frame.metadata.height) ?? true
            ) else {
                return
            }
            eventRelay.emit(
                .decodedFrame(
                    generation: generation,
                    frame: frame.metadata
                )
            )
        }
        let connectionServers = RemoteIceServerPolicy.connectionServers(iceServers)
        let delegate = NativePeerDelegate(
            relay: eventRelay,
            frameSink: sink,
            remoteMicSink: remoteMicSink,
            generation: generation,
            requiredDataChannels: requiredDataChannels,
            cellularNetworkState: cellularNetworkState,
            configuredRelayServers: RemoteRelayCandidateAvailabilityPolicy.hasConfiguredRelayServers(connectionServers),
            connectionStateHandler: { [weak self] connected, revision in
                Task { [weak self] in
                    await self?.setStatisticsSampling(
                        connected: connected,
                        generation: generation,
                        revision: revision
                    )
                }
            },
            diagnosticHandler: { record in
                if !diagnosticJournal.append(record, peer: diagnosticPeerID, generation: generation.rawValue) {
                    WebRTCDiag.log("ice diagnostic write failed")
                }
            },
            transportRecovered: { [videoSource] in videoSource.requestRefreshFrame() }
        )
        let configuration = WebRTCIceConfiguration.make(
            iceServers: iceServers,
            relayOnly: cellularNetworkState?.usesCellular == true
        )
        // Production always uses the native trust store. The internal test
        // initializer can pin an ephemeral fixture certificate without changing
        // machine trust or making a shipped ICE server insecure.
        let preparedConnection: LKRTCPeerConnection?
        if let tlsCertificateVerifier {
            preparedConnection = factory.peerConnection(with: configuration, constraints: constraints,
                certificateVerifier: tlsCertificateVerifier, delegate: delegate)
        } else {
            preparedConnection = factory.peerConnection(with: configuration, constraints: constraints,
                delegate: delegate)
        }
        guard let connection = preparedConnection else {
            mediaActivityLease = nil
            throw RemoteTransportError.adapterUnavailable
        }
        delegate.setRemoteAudioMuted(localAudioMuted)
        self.delegate = delegate
        peerConnection = connection
        if ProcessInfo.processInfo.environment["NEXTING_DIAGNOSTIC_PROBE_DIRECTORY"] == nil, let trace {
            let url = pathTraceDirectory.appendingPathComponent(UUID().uuidString + ".tmp")
            do {
                try FileManager.default.createDirectory(at: pathTraceDirectory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                _ = FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600])
                let lower = ProcessInfo.processInfo.systemUptime
                let available = connection.startRtcEventLog(withFilePath: url.path, maxSizeInBytes: 16 * 1024 * 1024)
                let upper = ProcessInfo.processInfo.systemUptime
                if available {
                    nativeLogArtifact = (url, generation.rawValue, initialOutgoingProfile == nil ? "controller" : "host", trace.epoch, lower, upper)
                    nativeLogDeadline = Task { [weak self] in
                        do { try await Task.sleep(for: .seconds(180)) } catch { return }
                        await self?.finishNativePacketArtifact()
                    }
                } else { try? FileManager.default.removeItem(at: url) }
            } catch { trace.record("nativeLogFailure", values: ["result": 2]) }
        }
        configuredIceServers = connectionServers
        // Pooled candidates are gathered before SDP but are not yet visible in
        // getStats or didGenerate. Zero reported candidates cannot disprove warmup.
        recordIceDiagnostic(.init(kind: "configured", fields: [
            "candidatePoolSize": String(configuration.iceCandidatePoolSize),
            "iceTransportPolicy": configuration.iceTransportPolicy == .relay ? "relay" : "all",
        ]), generation: generation)
        recordIceDiagnostic(.init(kind: "connection", fields: ["peerConfigured": "1"]), generation: generation)
        startIceDiagnostics(generation: generation)
    }

    public func addVideoTransceiver(
        direction: WebRTCVideoDirection
    ) async throws {
        guard let peerConnection else {
            throw RemoteTransportError.closed
        }
        let transceiverInit = LKRTCRtpTransceiverInit()
        let transceiver: LKRTCRtpTransceiver
        switch direction {
        case .sendOnly:
            transceiverInit.direction = .sendOnly
            transceiverInit.streamIds = [WebRTCMediaStreamIDs.screenVideo]
            let track = factory.videoTrack(
                with: nativeVideoSource,
                trackId: "nexting-screen"
            )
            guard let added = peerConnection.addTransceiver(
                    with: track,
                    init: transceiverInit
                )
            else {
                throw RemoteTransportError.adapterUnavailable
            }
            transceiver = added
            outgoingVideoSender = added.sender
            videoRetarget.attach(sender: added.sender)
            if let initialOutgoingProfile {
                try await configureOutgoingVideo(profile: initialOutgoingProfile,
                    supportsAdaptiveInput: initialSupportsAdaptiveInput)
            }
        case .receiveOnly:
            transceiverInit.direction = .recvOnly
            guard let added = peerConnection.addTransceiver(
                    of: .video,
                    init: transceiverInit
                )
            else {
                throw RemoteTransportError.adapterUnavailable
            }
            transceiver = added
        }
        #if os(macOS)
        if direction == .sendOnly, screenActivity == nil { screenActivity = ScreenStreamingActivity() }
        #endif
        videoTransceiver = transceiver
        // Codec preference is an optimization, not a requirement: a
        // setCodecPreferences failure (SDP quirks on some libwebrtc builds)
        // must degrade to the default codec order, not kill the session.
        // The default sender order still lists H.264 first.
        do {
            try applyVideoCodecPreference(on: transceiver, direction: direction)
        } catch {
            WebRTCDiag.log(
                "codec preference failed, using default order: \(error)"
            )
        }
    }

    func audioReceipt() -> WebRTCAudioEvidence {
        delegate?.audioReceiver.evidence ?? .init()
    }

    public nonisolated func setRemoteMicPCMHandler(_ handler: WebRTCRemoteMicSink.PCMBufferHandler?) {
        remoteMicSink.setHandler(handler)
    }

    public func addRemoteMicTransceiver() async throws {
        guard let peerConnection, remoteMicTransceiver == nil else { return }
        guard receivesRemoteMic, remoteMicInputReady else { return }
        let options = LKRTCRtpTransceiverInit()
        options.direction = .recvOnly
        guard let transceiver = peerConnection.addTransceiver(of: .audio, init: options) else {
            throw RemoteTransportError.adapterUnavailable
        }
        remoteMicTransceiver = transceiver
        delegate?.setRemoteMicIdentity(
            receiverId: transceiver.receiver.receiverId,
            trackId: transceiver.receiver.track?.trackId
        )
        if let track = transceiver.receiver.track as? LKRTCAudioTrack {
            delegate?.attachRemoteMic(track)
        }
    }

    public func addAudioTransceiver(direction: WebRTCVideoDirection) async throws {
        guard let peerConnection, audioTransceiver == nil else { return }
        let options = LKRTCRtpTransceiverInit()
        switch direction {
        case .sendOnly:
            guard sendsSystemAudio, systemAudioInputReady else { return }
            options.direction = .sendOnly
            options.streamIds = [WebRTCMediaStreamIDs.systemAudio]
            let source = factory.audioSource(with: LKRTCMediaConstraints(
                mandatoryConstraints: nil,
                optionalConstraints: ["googEchoCancellation": "false", "googAutoGainControl": "false", "googNoiseSuppression": "false", "googHighpassFilter": "false"]))
            let track = factory.audioTrack(with: source, trackId: "nexting-system-audio")
            audioTransceiver = peerConnection.addTransceiver(with: track, init: options)
        case .receiveOnly:
            #if os(iOS)
            guard !localAudioMuted, audioPlaybackToken == nil else { return }
            let token = try RemoteAudioPlaybackSession.acquire()
            guard self.peerConnection === peerConnection else {
                RemoteAudioPlaybackSession.release(token)
                return
            }
            audioPlaybackToken = token
            #endif
            options.direction = .recvOnly
            return // Remote offer creates its matching receiver; never preallocate an unused m-line.
        }
        guard audioTransceiver != nil else { throw RemoteTransportError.adapterUnavailable }
    }

    public func setLocalAudioMuted(_ muted: Bool) async throws {
        #if os(iOS)
        if !muted, peerConnection != nil, audioPlaybackToken == nil {
            audioPlaybackToken = try RemoteAudioPlaybackSession.acquire()
        }
        #endif
        localAudioMuted = muted
        delegate?.setRemoteAudioMuted(muted)
        #if os(iOS)
        if muted, let token = audioPlaybackToken {
            audioPlaybackToken = nil
            RemoteAudioPlaybackSession.release(token)
        }
        #endif
    }

    public func setRemoteMicActive(_ active: Bool) async throws {
        if !active {
            deactivateRemoteMicCapture()
            return
        }
        guard peerConnection != nil,
            sendsRemoteMic,
            let transceiver = outboundRemoteMicTransceiver
        else {
            throw RemoteTransportError.adapterUnavailable
        }
        if activeRemoteMicTrack != nil {
            return
        }
        let adm = factory.audioDeviceModule
        #if os(iOS)
            let generation = configuredGeneration
            let relay = self.relay
            let token = try RemoteAudioPlaybackSession.acquireRemoteMic { reason in
                if let generation {
                    relay.emit(.remoteMicInterrupted(generation: generation, reason: reason.rawValue))
                }
            }
            remoteMicAudioToken = token
            let availResult = adm.setEngineAvailability(
                .init(isInputAvailable: true, isOutputAvailable: true)
            )
            let vpAllowedResult = adm.setPlatformVoiceProcessingAllowed(true)
            adm.isVoiceProcessingBypassed = false
            adm.isVoiceProcessingAGCEnabled = true
            let muteResult = adm.setMicrophoneMuted(false)
        #else
            _ = adm.setMicrophoneMuted(false)
        #endif

        let source = factory.audioSource(
            with: LKRTCMediaConstraints(
                mandatoryConstraints: nil,
                optionalConstraints: [
                    "googEchoCancellation": "true",
                    "googAutoGainControl": "true",
                    "googNoiseSuppression": "true",
                    "googHighpassFilter": "true",
                ]
            )
        )
        let micTrack = factory.audioTrack(
            with: source,
            trackId: "nexting-remote-mic-ios"
        )
        micTrack.isEnabled = true
        transceiver.sender.streamIds = [WebRTCMediaStreamIDs.remoteMic]
        transceiver.sender.track = micTrack
        activeRemoteMicTrack = micTrack

        // Answer SDP negotiated `a=sendonly` with `track == nil` while muted, so WebRTC's
        // connect-time `InitRecording()` was intentionally gated off (`isInputAvailable=false`
        // and non-record AVAudioSession). Because `WebRtcVoiceSendChannel::send_` is already
        // true (and after any prior `stopRecording()` on mute), assigning `sender.track` alone
        // does not re-invoke `InitRecording()` / `StartRecording()` — start it explicitly.
        #if os(iOS)
            var startResult = adm.isRecording ? 0 : adm.initAndStartRecording()
            if startResult != 0 || !adm.isRecording {
                let fallbackVP = adm.setPlatformVoiceProcessingAllowed(false)
                adm.isVoiceProcessingBypassed = true
                startResult = adm.isRecording ? 0 : adm.initAndStartRecording()
                WebRTCDiag.log(
                    "remote mic capture software-apm fallback vp=\(fallbackVP) start=\(startResult) recInit=\(adm.isRecordingInitialized) rec=\(adm.isRecording) running=\(adm.isEngineRunning)"
                )
            } else {
                WebRTCDiag.log(
                    "remote mic capture avail=\(availResult) vp=\(vpAllowedResult) mute=\(muteResult) start=\(startResult) recInit=\(adm.isRecordingInitialized) rec=\(adm.isRecording) running=\(adm.isEngineRunning) muted=\(adm.isMicrophoneMuted)"
                )
            }
            if startResult != 0 || !adm.isRecording {
                deactivateRemoteMicCapture()
                throw RemoteTransportError.adapterUnavailable
            }
        #else
            if !adm.isRecording {
                let startResult = adm.initAndStartRecording()
                if startResult != 0 || !adm.isRecording {
                    deactivateRemoteMicCapture()
                    throw RemoteTransportError.adapterUnavailable
                }
            }
        #endif
    }

    private var hasActiveRemoteMicCapture: Bool {
        #if os(iOS)
            return activeRemoteMicTrack != nil || remoteMicAudioToken != nil
        #else
            return activeRemoteMicTrack != nil
        #endif
    }

    private func deactivateRemoteMicCapture() {
        outboundRemoteMicTransceiver?.sender.track = nil
        activeRemoteMicTrack?.isEnabled = false
        activeRemoteMicTrack = nil
        let adm = factory.audioDeviceModule
        #if os(iOS)
            _ = adm.setMicrophoneMuted(true)
            _ = adm.stopRecording()
            _ = adm.setEngineAvailability(
                .init(isInputAvailable: false, isOutputAvailable: true)
            )
            adm.isVoiceProcessingBypassed = true
            _ = adm.setPlatformVoiceProcessingAllowed(false)
            if let token = remoteMicAudioToken {
                remoteMicAudioToken = nil
                RemoteAudioPlaybackSession.releaseRemoteMic(token)
            }
        #else
            if sendsRemoteMic, !sendsSystemAudio {
                _ = adm.setMicrophoneMuted(true)
                _ = adm.stopRecording()
            }
        #endif
    }

    public func configureOutgoingVideo(
        profile: RemoteQualityProfile,
        supportsAdaptiveInput: Bool = false
    ) async throws {
        guard let peerConnection, let outgoingVideoSender else {
            throw RemoteTransportError.closed
        }
        outgoingProfile = profile
        self.supportsAdaptiveInput = supportsAdaptiveInput
        let activePreset = initialOutgoingPreset ?? RemoteVideoQualityPreset(legacyProfile: profile)
        let sourceSize = videoSource.submittedDimensions
        let sourceLongestEdge = max(sourceSize.width, sourceSize.height)
        progressiveAdaptive = WebRTCProgressiveAdaptivePolicy(
            preset: activePreset,
            hostLongestEdge: sourceLongestEdge > 0 ? sourceLongestEdge : nil,
            viewportLongestEdge: initialViewportLongestEdge
        )
        let progressive = progressiveAdaptive.currentOutput
        let policy = supportsAdaptiveInput
            ? WebRTCVideoSenderPolicy(preset: progressive.preset, supportsAdaptiveInput: true)
            : WebRTCVideoSenderPolicy(profile: profile, supportsAdaptiveInput: false)
        let targetMaxDim = supportsAdaptiveInput ? progressive.maximumDimension : profile.maximumDimension
        let fps = supportsAdaptiveInput ? progressive.targetFramesPerSecond : profile.targetFramesPerSecond
        videoSource.setMinimumDimension(
            supportsAdaptiveInput ? min(targetMaxDim, RemoteVideoQualityPreset.minimumAdaptiveDimension) : 0
        )
        videoStartup = WebRTCVideoStartupPolicy(enabled: false)
        relayHealth = WebRTCRelayHealthPolicy()
        pendingVideoContent.reset(to: videoSource.contentDemandSnapshot)
        pendingVideoContentObserved = false
        videoSource.setEncoderRateLimits(
            kbps: UInt32(policy.maximumBitrateBps / 1_000),
            fps: UInt32(fps)
        )
        videoSource.setResolutionScale(1)
        videoSource.setMaximumDimension(targetMaxDim)
        let configurationStart = ContinuousClock.now
        WebRTCDiag.log("outgoing video configuration begin")
        defer {
            let elapsed = configurationStart.duration(to: .now) / .milliseconds(1)
            WebRTCDiag.log("outgoing video configuration end durationMs=\(elapsed)")
        }
        let parameters = outgoingVideoSender.parameters
        guard let encoding = parameters.encodings.first else {
            throw RemoteTransportError.adapterUnavailable
        }
        encoding.maxBitrateBps = NSNumber(
            value: policy.maximumBitrateBps
        )
        encoding.minBitrateBps = NSNumber(
            value: policy.minimumBitrateBps
        )
        encoding.maxFramerate = NSNumber(value: fps)
        encoding.scaleResolutionDownBy = NSNumber(value: 1)
        encoding.bitratePriority = 2
        encoding.networkPriority = .high
        parameters.degradationPreference = NSNumber(
            value: policy.degradationPreference.rtcRawValue
        )
        outgoingVideoSender.parameters = parameters
        videoSource.setFrameRateLimit(fps)
        notifyTargetFramesPerSecondIfNeeded(fps)
        _ = peerConnection.setBweMinBitrateBps(
            NSNumber(value: policy.minimumBitrateBps),
            currentBitrateBps: policy.startingBitrateBps.map { NSNumber(value: $0) },
            maxBitrateBps: NSNumber(value: policy.maximumBitrateBps)
        )
        appliedBweMinimumBps = policy.minimumBitrateBps
    }

    private func notifyTargetFramesPerSecondIfNeeded(_ fps: Int) {
        guard lastReportedTargetFps != fps else { return }
        lastReportedTargetFps = fps
        targetFramesPerSecondHandler?(fps)
    }

    private func applyProgressiveOutput(
        _ output: WebRTCProgressiveAdaptivePolicy.Output,
        bweFloorOverride: Int? = nil,
        pathLabel: String = "unknown"
    ) {
        guard let sender = outgoingVideoSender else { return }
        let fps = output.targetFramesPerSecond
        let maxDim = output.maximumDimension
        videoSource.setMinimumDimension(min(maxDim, RemoteVideoQualityPreset.minimumAdaptiveDimension))
        videoSource.setFrameRateLimit(fps)
        videoSource.setResolutionScale(1)
        videoSource.setMaximumDimension(maxDim)
        notifyTargetFramesPerSecondIfNeeded(fps)
        let senderPolicy = WebRTCVideoSenderPolicy(
            preset: output.preset,
            supportsAdaptiveInput: supportsAdaptiveInput,
            privateLan: outgoingPrivateLan,
            isRelay: progressiveAdaptive.isRelayPath
        )
        let cap = output.maxBitrateBps
        videoSource.setEncoderRateLimits(
            kbps: UInt32(cap / 1_000),
            fps: UInt32(fps)
        )
        let floorCandidate = max(senderPolicy.minimumBitrateBps, bweFloorOverride ?? senderPolicy.minimumBitrateBps)
        let bweMinimum = min(cap, floorCandidate)
        let parameters = sender.parameters
        guard let encoding = parameters.encodings.first else { return }
        let encodingChanged = encoding.maxFramerate?.intValue != fps
            || encoding.scaleResolutionDownBy?.doubleValue != 1
            || encoding.maxBitrateBps?.intValue != cap
            || encoding.minBitrateBps?.intValue != senderPolicy.minimumBitrateBps
        if encodingChanged {
            pendingVideoContent.reset(to: videoSource.contentDemandSnapshot)
            encoding.maxFramerate = NSNumber(value: fps)
            encoding.scaleResolutionDownBy = NSNumber(value: 1)
            encoding.maxBitrateBps = NSNumber(value: cap)
            encoding.minBitrateBps = NSNumber(value: senderPolicy.minimumBitrateBps)
            sender.parameters = parameters
            qualityParameterUpdates += 1
        }
        let floorChanged = bweMinimum != appliedBweMinimumBps
        if floorChanged {
            WebRTCDiag.log("video budget floor bps=\(bweMinimum) path=\(pathLabel)")
        }
        if encodingChanged || floorChanged {
            appliedBweMinimumBps = bweMinimum
            _ = peerConnection?.setBweMinBitrateBps(
                NSNumber(value: bweMinimum),
                currentBitrateBps: nil,
                maxBitrateBps: NSNumber(value: cap)
            )
        }
    }

    public func updateIceServers(
        _ servers: [RemoteICEServer], generation: RemoteConnectionGeneration
    ) async throws {
        guard configuredGeneration == generation, let peerConnection else {
            throw RemoteTransportError.closed
        }
        if !servers.isEmpty { _ = try RemoteSignalCodec.encode(.iceServers(servers)) }
        // SetConfiguration discards an unconsumed candidate pool when TURN
        // credentials change. Preserve a still-valid same-session lease before
        // SDP as well as on a working path; checking/failed recovery accepts
        // fresh credentials. Endpoint/scope/secret/expiry changes still apply.
        let hasWorkingPath = [.connected, .completed].contains(peerConnection.iceConnectionState)
        let hasUnconsumedPool = peerConnection.iceConnectionState == .new
            && peerConnection.localDescription == nil && peerConnection.remoteDescription == nil
        let refreshed = RemoteIceServerPolicy.refreshedServers(
            current: hasWorkingPath || hasUnconsumedPool ? configuredIceServers : [], proposed: servers
        )
        let configuration = peerConnection.configuration
        let transportPolicy: LKRTCIceTransportPolicy = cellularNetworkState?.usesCellular == true ? .relay : .all
        guard refreshed != configuredIceServers || configuration.iceTransportPolicy != transportPolicy else {
            if hasUnconsumedPool, RemoteIceServerPolicy.connectionServers(servers) != configuredIceServers {
                recordIceDiagnostic(.init(kind: "connection", fields: ["preSDPPoolRetained": "1"]), generation: generation)
            }
            return
        }
        configuration.iceTransportPolicy = transportPolicy
        configuration.iceServers = refreshed.map {
            LKRTCIceServer(urlStrings: $0.urls, username: $0.username, credential: $0.credential)
        }
        guard peerConnection.setConfiguration(configuration) else {
            throw RemoteTransportError.adapterUnavailable
        }
        configuredIceServers = refreshed
        delegate?.setConfiguredRelayServers(
            RemoteRelayCandidateAvailabilityPolicy.hasConfiguredRelayServers(refreshed)
        )
        recordIceDiagnostic(.init(kind: "connection", fields: [
            "iceServersReconfigured": "1", "beforeLocalSDP": peerConnection.localDescription == nil ? "1" : "0",
        ]), generation: generation)
    }

    public func enableVideoReceiverFeedback(generation: RemoteConnectionGeneration) async throws {
        guard configuredGeneration == generation, peerConnection != nil else {
            throw RemoteTransportError.closed
        }
        receiverFeedbackEnabled = true // Repeated invitation must not reset its sequence.
        if let report = receiverResourcePolicy.qualityReport(thermalLimited: Self.thermalLimited, now: .now) {
            relay.emit(.videoReceiverFeedback(generation: generation, feedback: report))
        }
    }

    public func setReceiverQuality(
        _ preset: RemoteVideoQualityPreset, viewportLongestEdge: Int?, generation: RemoteConnectionGeneration
    ) async {
        guard configuredGeneration == generation, peerConnection != nil else { return }
        if let report = receiverResourcePolicy.setQuality(
            preset, viewportLongestEdge: viewportLongestEdge, sendImmediately: receiverFeedbackEnabled,
            thermalLimited: Self.thermalLimited, now: .now
        ) {
            relay.emit(.videoReceiverFeedback(generation: generation, feedback: report))
        }
    }

    public func receiveVideoReceiverFeedback(
        _ feedback: RemoteVideoReceiverFeedback, generation: RemoteConnectionGeneration
    ) async throws {
        guard configuredGeneration == generation, peerConnection != nil else {
            throw RemoteTransportError.closed
        }
        guard supportsAdaptiveInput, feedback.sequence > (receiverFeedback?.value.sequence ?? 0) else { return }
        receiverFeedback = (feedback, .now)
        if let reason = hostCodecPolicy.consume(receiverFallback: feedback.codecFallbackReason) {
            applyHostCodecFallback(reason, generation: generation)
        }
        if feedback.parsedQualityPreset != nil || feedback.viewportLongestEdge != nil {
            let sourceSize = videoSource.submittedDimensions
            let hostEdge = max(sourceSize.width, sourceSize.height)
            let updated = progressiveAdaptive.updatePreferences(
                preset: feedback.parsedQualityPreset,
                viewportLongestEdge: feedback.viewportLongestEdge,
                updateViewport: feedback.viewportLongestEdge != nil,
                hostLongestEdge: hostEdge > 0 ? hostEdge : nil
            )
            if updated.changed {
                applyProgressiveOutput(updated)
                WebRTCDiag.log(
                    "video preference applied preset=\(updated.preset.rawValue) "
                        + "level=\(updated.level.rawValue) fps=\(updated.targetFramesPerSecond) "
                        + "maxDim=\(updated.maximumDimension) maxBps=\(updated.maxBitrateBps)"
                )
            }
        }
        let cancelledRelayRefresh = (feedback.decodedFrames ?? 0) > 0
            && videoSource.receiverDecodedProgress()
        if feedback.refreshRequested == true, !cancelledRelayRefresh {
            videoSource.requestRefreshFrame()
            recordIceDiagnostic(.init(kind: "media", fields: ["refreshRequested": "1"]), generation: generation)
        }
    }

    public func openDataChannel(
        _ policy: WebRTCDataChannelPolicy
    ) async throws {
        guard let peerConnection, let delegate else {
            throw RemoteTransportError.closed
        }
        let configuration = LKRTCDataChannelConfiguration()
        configuration.isOrdered = policy.ordered
        configuration.maxRetransmits = Int32(
            policy.maximumRetransmits ?? -1
        )
        guard
            let channel = peerConnection.dataChannel(
                forLabel: policy.label,
                configuration: configuration
            )
        else {
            throw RemoteTransportError.adapterUnavailable
        }
        delegate.register(channel)
    }

    public func makeDescription(
        type: RemoteSDPType
    ) async throws -> RemoteSessionDescription {
        guard let peerConnection else {
            throw RemoteTransportError.closed
        }
        try applyIceTransportPolicy()
        let cellularNetworkState = cellularNetworkState
        let result: RemoteSessionDescription = try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<RemoteSessionDescription, Error>) in
            let completion:
                @Sendable (
                    LKRTCSessionDescription?,
                    Error?
                ) -> Void = { [peerConnection] description, error in
                    guard let description else {
                        continuation.resume(
                            throwing: error ?? RemoteTransportError.adapterUnavailable
                        )
                        return
                    }
                    peerConnection.setLocalDescription(description) {
                        localError in
                        if let localError {
                            continuation.resume(throwing: localError)
                                } else {
                                    let filteredSDP = RemoteLocalCandidatePolicy.filteringDescription(
                                        description.sdp, relayOnly: cellularNetworkState?.usesCellular == true
                                    )
                                    continuation.resume(
                                        returning: .init(
                                            type: type,
                                            sdp: filteredSDP
                                        )
                                    )
                                }
                    }
                }
            if type == .offer {
                peerConnection.offer(
                    for: constraints,
                    completionHandler: completion
                )
            } else if type == .answer {
                peerConnection.answer(
                    for: constraints,
                    completionHandler: completion
                )
            } else {
                continuation.resume(
                    throwing: RemoteWireError.invalidValue
                )
            }
        }
        if type == .answer, audioPlayoutNeedsRestart, self.peerConnection === peerConnection {
            audioPlayoutNeedsRestart = false
            // LiveKit AudioEngine can remain marked playing after an ICE re-answer
            // while no longer pulling NetEq. Restart only the output device, not
            // the peer or its video/input state. Native PCM loopback covers this.
            let device = factory.audioDeviceModule
            let stopped = device.stopPlayout()
            let initialized = device.initPlayout()
            let started = device.startPlayout()
            WebRTCDiag.log("audio playout recovery stop=\(stopped) init=\(initialized) start=\(started)")
        }
        delegate?.noteLocalDescriptionSDP(result.sdp)
        return result
    }

    public func setRemoteDescription(
        _ description: RemoteSessionDescription
    ) async throws {
        guard let peerConnection, let delegate else {
            throw RemoteTransportError.closed
        }
        let credentials = description.sdp.components(separatedBy: .newlines).filter {
            $0.hasPrefix("a=ice-ufrag:") || $0.hasPrefix("a=ice-pwd:")
        }.sorted()
        if description.type == .offer, !remoteIceCredentials.isEmpty,
           credentials != remoteIceCredentials, description.sdp.contains("m=audio ") {
            audioPlayoutNeedsRestart = true
        }
        if credentials != remoteIceCredentials {
            if !remoteIceCredentials.isEmpty {
                delegate.resetGatheringRound()
            }
            resetNativePortProbe()
            remoteIceCredentials = credentials
        }
        let native = LKRTCSessionDescription(
            type: nativeSDPType(description.type),
            sdp: description.sdp
        )
        let recvOnlyAudioMids =
            description.type == .offer
            ? Self.recvOnlyAudioMids(in: description.sdp)
            : Set<String>()
        let shouldSendTestRemoteMic = sendsTestRemoteMic && testRemoteMicInputReady
        let sendsRemoteMic = self.sendsRemoteMic
        let receivesRemoteMic = self.receivesRemoteMic
        let remoteMicTransceiver = self.remoteMicTransceiver
        let factory = self.factory
        let (assignedTestTrack, assignedOutboundMicTransceiver) = try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<(LKRTCAudioTrack?, LKRTCRtpTransceiver?), Error>) in
            peerConnection.setRemoteDescription(native) { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    var testTrack: LKRTCAudioTrack?
                    var outboundMicTransceiver: LKRTCRtpTransceiver?
                    for transceiver in peerConnection.transceivers {
                        let track = transceiver.receiver.track
                        WebRTCDiag.log(
                            "transceiver mid=\(transceiver.mid) dir=\(transceiver.direction.rawValue) track=\(track == nil ? "nil" : String(describing: type(of: track!))) enabled=\(track?.isEnabled.description ?? "?")"
                        )
                        if description.type == .offer, !transceiver.mid.isEmpty,
                            transceiver.mediaType == .audio
                        {
                            if recvOnlyAudioMids.contains(transceiver.mid) {
                                var directionError: NSError?
                                if shouldSendTestRemoteMic {
                                    let source = factory.audioSource(
                                        with: LKRTCMediaConstraints(
                                            mandatoryConstraints: nil,
                                            optionalConstraints: [
                                                "googEchoCancellation": "false",
                                                "googAutoGainControl": "false",
                                                "googNoiseSuppression": "false",
                                                "googHighpassFilter": "false",
                                            ]
                                        )
                                    )
                                    let micTrack = factory.audioTrack(
                                        with: source,
                                        trackId: "nexting-remote-mic-test"
                                    )
                                    transceiver.sender.track = micTrack
                                    transceiver.sender.streamIds = [WebRTCMediaStreamIDs.remoteMic]
                                    transceiver.setDirection(.sendOnly, error: &directionError)
                                    if directionError == nil {
                                        testTrack = micTrack
                                    } else {
                                        WebRTCDiag.log("test remote mic sendOnly direction unavailable")
                                    }
                                } else if sendsRemoteMic {
                                    // Zero SDP renegotiation: answer sendOnly with track == nil while muted
                                    // so zero mic hardware / permission prompt opens until user triggers PTT/Latch.
                                    transceiver.sender.track = nil
                                    transceiver.sender.streamIds = [WebRTCMediaStreamIDs.remoteMic]
                                    transceiver.setDirection(.sendOnly, error: &directionError)
                                    if directionError == nil {
                                        outboundMicTransceiver = transceiver
                                    } else {
                                        WebRTCDiag.log("remote mic sendOnly direction unavailable")
                                    }
                                } else {
                                    transceiver.setDirection(.inactive, error: &directionError)
                                }
                            } else if let audioTrack = track as? LKRTCAudioTrack {
                                var directionError: NSError?
                                transceiver.setDirection(.recvOnly, error: &directionError)
                                if directionError == nil {
                                    delegate.attachAudio(audioTrack)
                                } else {
                                    audioTrack.isEnabled = false
                                    WebRTCDiag.log("audio receive direction unavailable")
                                }
                            }
                        }
                        if let videoTrack = track as? LKRTCVideoTrack {
                            delegate.attachSink(to: videoTrack)
                            WebRTCDiag.log("sink attached via transceiver mid=\(transceiver.mid)")
                        }
                    }
                    if description.type == .answer, receivesRemoteMic,
                        let remoteMicTrack = remoteMicTransceiver?.receiver.track as? LKRTCAudioTrack
                    {
                        delegate.attachRemoteMic(remoteMicTrack)
                    }
                    continuation.resume(returning: (testTrack, outboundMicTransceiver))
                }
            }
        }
        if let assignedTestTrack {
            testRemoteMicTrack = assignedTestTrack
        }
        if description.type == .offer {
            if hasActiveRemoteMicCapture {
                deactivateRemoteMicCapture()
                if let generation = configuredGeneration {
                    relay.emit(
                        .remoteMicInterrupted(
                            generation: generation,
                            reason: "audio_interrupted"
                        )
                    )
                }
            }
            outboundRemoteMicTransceiver = assignedOutboundMicTransceiver
        }
    }

    static func recvOnlyAudioMids(in sdp: String) -> Set<String> {
        var result = Set<String>()
        var inAudio = false
        var currentMid: String?
        var currentDirection: String?
        func flush() {
            if inAudio, currentDirection == "recvonly", let mid = currentMid, !mid.isEmpty {
                result.insert(mid)
            }
        }
        for rawLine in sdp.components(separatedBy: .newlines) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.hasPrefix("m=") {
                flush()
                inAudio = line.hasPrefix("m=audio ")
                currentMid = nil
                currentDirection = nil
            } else if inAudio {
                if line.hasPrefix("a=mid:") {
                    currentMid = String(line.dropFirst("a=mid:".count))
                } else if line == "a=recvonly" || line == "a=sendonly" || line == "a=sendrecv" || line == "a=inactive" {
                    currentDirection = String(line.dropFirst(2))
                }
            }
        }
        flush()
        return result
    }

    public func addRemoteCandidate(
        _ candidate: RemoteICECandidate
    ) async throws {
        guard let peerConnection else {
            throw RemoteTransportError.closed
        }
        let native = LKRTCIceCandidate(
            sdp: candidate.candidate,
            sdpMLineIndex: Int32(candidate.sdpMLineIndex ?? 0),
            sdpMid: candidate.sdpMid
        )
        let generation = configuredGeneration
        let token = iceDiagnosticToken
        let probeToken = nativePortProbeToken
        if let generation, let record = WebRTCIceDiagnostics.candidate(candidate.candidate, direction: "remoteReceived") {
            recordIceDiagnostic(record, generation: generation)
        }
        do {
            try await withCheckedThrowingContinuation {
                (continuation: CheckedContinuation<Void, Error>) in
                peerConnection.add(native) { error in
                    if let error {
                        continuation.resume(throwing: error)
                    } else {
                        continuation.resume()
                    }
                }
            }
            if let generation, configuredGeneration == generation, iceDiagnosticToken == token,
               let record = WebRTCIceDiagnostics.candidate(candidate.candidate, direction: "remoteAccepted") {
                recordIceDiagnostic(record, generation: generation)
            }
            if configuredGeneration == generation, nativePortProbeToken == probeToken,
               self.peerConnection === peerConnection {
                nativePortProbe.observe(candidate)
                startNativePortProbe()
            }
        } catch {
            if let generation, configuredGeneration == generation, iceDiagnosticToken == token,
               let record = WebRTCIceDiagnostics.candidate(candidate.candidate, direction: "remoteRejected") {
                recordIceDiagnostic(record, generation: generation)
            }
            throw error
        }
    }

    public func updateNetworkPolicy(generation: RemoteConnectionGeneration) async throws {
        guard configuredGeneration == generation else { throw RemoteTransportError.closed }
        try applyIceTransportPolicy()
    }

    private func applyIceTransportPolicy() throws {
        guard let peerConnection else { throw RemoteTransportError.closed }
        let configuration = peerConnection.configuration
        let policy: LKRTCIceTransportPolicy = cellularNetworkState?.usesCellular == true ? .relay : .all
        guard configuration.iceTransportPolicy != policy else { return }
        configuration.iceTransportPolicy = policy
        guard peerConnection.setConfiguration(configuration) else { throw RemoteTransportError.adapterUnavailable }
        if policy == .relay { resetNativePortProbe() }
    }

    public func restartIce() async throws {
        guard let peerConnection else {
            throw RemoteTransportError.closed
        }
        try applyIceTransportPolicy()
        delegate?.resetGatheringRound()
        resetNativePortProbe()
        peerConnection.restartIce()
        if let generation = configuredGeneration {
            recordIceDiagnostic(.init(kind: "iceRestart", fields: [:]), generation: generation)
            recordIceDiagnostic(.init(kind: "connection", fields: ["iceRestart": "1"]), generation: generation)
            startIceDiagnostics(generation: generation)
        }
    }

    public func send(_ data: Data, channel: String) async throws {
        switch delegate?.send(data, label: channel) {
        case .sent, .droppedDisposableMotion:
            return
        case .reliableBackpressure:
            throw RemoteTransportError.dataChannelBackpressure
        case .unavailable, nil:
            throw RemoteTransportError.closed
        }
    }

    // Native logs remain local and bounded; the diagnostic exporter must parse
    // and allowlist fields before any upload. False is an explicit coverage gap.
    func startNativeDiagnosticLog(at url: URL, maximumBytes: Int64 = 16 * 1024 * 1024) -> Bool {
        guard let peerConnection, maximumBytes > 0, maximumBytes <= 16 * 1024 * 1024 else { return false }
        return peerConnection.startRtcEventLog(withFilePath: url.path, maxSizeInBytes: maximumBytes)
    }

    private func finishNativePacketArtifact() {
        nativeLogDeadline?.cancel(); nativeLogDeadline = nil
        guard let artifact = nativeLogArtifact else { return }
        nativeLogArtifact = nil
        peerConnection?.stopRtcEventLog()
        let directory = pathTraceDirectory
        Task.detached(priority: .utility) {
            NativePacketLog.export(url: artifact.url, directory: directory, sessionID: artifact.sessionID,
                role: artifact.role, parentEpoch: artifact.parent, lower: artifact.lower, upper: artifact.upper)
        }
    }

    func stopNativeDiagnosticLog() { peerConnection?.stopRtcEventLog() }

    public func closeDataChannel(_ label: String) async {
        delegate?.close(label: label)
    }

    public func close() async {
        delegate?.detachAudio()
        delegate?.detachRemoteMic()
        deactivateRemoteMicCapture()
        outboundRemoteMicTransceiver = nil
        #if os(macOS)
        await delegate?.portMapper.stop()
        #endif
        if let generation = configuredGeneration {
            recordIceDiagnostic(.init(kind: "close", fields: [:]), generation: generation)
            recordIceDiagnostic(.init(kind: "connection", fields: ["peerClosed": "1"]), generation: generation)
        }
        resetNativePortProbe()
        stopIceDiagnostics()
        stopStatisticsSampling()
        configuredGeneration = nil
        configuredIceServers = []
        delegate?.closeAll()
        peerConnection?.delegate = nil
        finishNativePacketArtifact()
        pathTrace?.stop()
        pathTraceSlot.set(nil)
        peerConnection?.stopRtcEventLog()
        peerConnection?.close()
        audioTransceiver = nil
        remoteMicTransceiver = nil
        testRemoteMicTrack = nil
        audioPlayoutNeedsRestart = false
        #if os(iOS)
        if let token = audioPlaybackToken {
            audioPlaybackToken = nil
            RemoteAudioPlaybackSession.release(token)
        }
        #endif
        #if os(macOS)
        systemAudioSource.stop()
        #endif
        peerConnection = nil
        delegate = nil
        outgoingVideoSender = nil
        #if os(macOS)
        screenActivity = nil
        #endif
        mediaActivityLease = nil
    }

    private func recordIceDiagnostic(_ record: WebRTCIceDiagnosticRecord, generation: RemoteConnectionGeneration) {
        if !iceDiagnosticJournal.append(record, peer: iceDiagnosticPeerID, generation: generation.rawValue) {
            WebRTCDiag.log("ice diagnostic write failed")
        }
    }

    private func resetNativePortProbe() {
        nativePortProbeToken = UUID()
        nativePortProbeTask?.cancel()
        nativePortProbeTask = nil
        nativePortProbe = WebRTCNativePortProbe()
    }

    private func startNativePortProbe() {
        guard nativePortProbeTask == nil, nativePortProbe.hasPending,
              let connection = peerConnection, canProbe(connection) else { return }
        let token = nativePortProbeToken
        nativePortProbeTask = Task { [weak self] in
            // Let the original candidates win first. This task adds endpoints;
            // libwebrtc itself sends authenticated checks from its media socket.
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            while !Task.isCancelled {
                guard await self?.submitNativePortProbe(token: token) == true else { break }
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
            }
            await self?.finishNativePortProbe(token: token)
        }
    }

    private func finishNativePortProbe(token: UUID) {
        guard nativePortProbeToken == token else { return }
        nativePortProbeTask = nil
    }

    private func canProbe(_ connection: LKRTCPeerConnection) -> Bool {
        // A working direct pair ends bounded discovery. A working relay keeps
        // carrying media while native ICE tests the remaining direct hypotheses.
        !Task.isCancelled && cellularNetworkState?.usesCellular != true && delegate?.hasSelectedDirectPath != true
            && connection.connectionState != .closed && connection.connectionState != .failed
            && [.new, .checking, .connected, .completed].contains(connection.iceConnectionState)
    }

    private func submitNativePortProbe(token: UUID) async -> Bool {
        guard !Task.isCancelled, nativePortProbeToken == token,
              let connection = peerConnection, canProbe(connection),
              let generation = configuredGeneration,
              let candidate = nativePortProbe.next() else { return false }
        let native = LKRTCIceCandidate(sdp: candidate.candidate,
            sdpMLineIndex: Int32(candidate.sdpMLineIndex ?? 0), sdpMid: candidate.sdpMid)
        let accepted: Bool = await withCheckedContinuation { continuation in
            connection.add(native) { error in continuation.resume(returning: error == nil) }
        }
        guard !Task.isCancelled, nativePortProbeToken == token,
              configuredGeneration == generation, peerConnection === connection else { return false }
        if let record = WebRTCIceDiagnostics.candidate(candidate.candidate, direction: "nativePortHypothesis") {
            var fields = record.fields
            fields["admitted"] = String(accepted)
            fields["index"] = String(nativePortProbe.submittedCount)
            recordIceDiagnostic(.init(kind: "nativePortProbe", fields: fields), generation: generation)
        }
        // Candidate admission is not a successful connection and never emits
        // a ready/path event. An invalid hypothesis cannot fail the session.
        return nativePortProbe.hasPending && canProbe(connection)
    }

    private func startIceDiagnostics(generation: RemoteConnectionGeneration) {
        stopIceDiagnostics()
        let token = iceDiagnosticToken
        iceDiagnosticTask = Task { [weak self] in
            // Establishment evidence is independent of the connected-only media
            // sampler. Bound its lifetime; never adapt video from these samples.
            for _ in 0..<45 {
                guard !Task.isCancelled,
                      await self?.sampleIceDiagnostics(generation: generation, token: token) == true else { return }
                do { try await Task.sleep(for: .seconds(1)) }
                catch { return }
            }
        }
    }

    private func stopIceDiagnostics() {
        iceDiagnosticToken = UUID()
        iceDiagnosticTask?.cancel()
        iceDiagnosticTask = nil
    }

    private func sampleIceDiagnostics(generation: RemoteConnectionGeneration, token: UUID) async -> Bool {
        guard configuredGeneration == generation, iceDiagnosticToken == token,
              let connection = peerConnection else { return false }
        let report = await connection.statistics()
        guard !Task.isCancelled, configuredGeneration == generation, iceDiagnosticToken == token else { return false }
        let statistics = report.statistics.values.map(Self.makeStatistic)
        recordIceSnapshot(statistics, generation: generation)
        return connection.connectionState != .connected && connection.connectionState != .failed
            && connection.connectionState != .closed
    }

    private func recordIceSnapshot(_ statistics: [WebRTCStatistic], generation: RemoteConnectionGeneration) {
        let records = WebRTCIceDiagnostics.snapshot(statistics)
        let available = statistics.filter {
            ["local-candidate", "remote-candidate", "candidate-pair"].contains($0.type)
        }.count
        let sampleID = UUID().uuidString
        _ = iceDiagnosticJournal.append(WebRTCIceDiagnostics.summary(statistics), peer: iceDiagnosticPeerID, generation: generation.rawValue)
        let batch = [WebRTCIceDiagnosticRecord(kind: "snapshot", fields: [
            "sample": sampleID, "records": "\(records.count)", "available": "\(available)",
            "selectedPairIds": WebRTCIceDiagnostics.selectedPairIDs(statistics).joined(separator: ","),
        ])] + records.map { record in
            var fields = record.fields
            fields["sample"] = sampleID
            return WebRTCIceDiagnosticRecord(kind: record.kind, fields: fields)
        }
        if !iceDiagnosticJournal.appendBatch(batch, peer: iceDiagnosticPeerID, generation: generation.rawValue) {
            WebRTCDiag.log("ice diagnostic snapshot write failed")
        }
    }

    private func setStatisticsSampling(
        connected: Bool,
        generation: RemoteConnectionGeneration,
        revision: UInt64
    ) {
        guard configuredGeneration == generation else { return }
        guard revision > statisticsRevision else { return }
        statisticsRevision = revision
        statisticsTask?.cancel()
        statisticsTask = nil
        guard connected, peerConnection != nil else {
            statisticsGeneration = nil
            return
        }
        // Capture can continue while ICE statistics are stopped. Its backlog
        // and old RTCP counters are not new evidence when sampling resumes.
        previousSourceFrames = videoSource.submittedFrameCount
        pendingVideoContent.reset(to: videoSource.contentDemandSnapshot)
        statisticsParser = WebRTCStatisticsParser()
        audioStatisticsParser = WebRTCAudioStatisticsParser()
        videoDecodeRecovery = WebRTCVideoDecodeRecoveryPolicy()
        inboundSilence = WebRTCInboundSilencePolicy()
        relayHealth = WebRTCRelayHealthPolicy()
        resetCodecBaseline()
        pendingVideoContentObserved = false
        adaptiveVideo.resetObservationWindow()
        progressiveAdaptive.resetObservationWindow()
        videoStartup.resetObservationWindow()
        statisticsGeneration = generation
        statisticsTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(1))
                } catch {
                    return
                }
                guard !Task.isCancelled, let self else { return }
                await self.sampleStatistics(
                    generation: generation, revision: revision
                )
            }
        }
    }

    private func stopStatisticsSampling() {
        statisticsTask?.cancel()
        statisticsTask = nil
        statisticsGeneration = nil
    }

    private func sampleStatistics(
        generation: RemoteConnectionGeneration,
        revision: UInt64
    ) async {
        guard
            statisticsGeneration == generation,
            statisticsRevision == revision,
            let peerConnection
        else {
            return
        }
        let report = await peerConnection.statistics()
        guard statisticsGeneration == generation,
            statisticsRevision == revision
        else { return }
        let statistics = report.statistics.values.map(Self.makeStatistic)
        let selectedPairs = WebRTCIceDiagnostics.selectedPairIDs(statistics)
        if !selectedPairs.isEmpty, selectedPairs != diagnosticSelectedPairs {
            diagnosticSelectedPairs = selectedPairs
            recordIceSnapshot(statistics, generation: generation)
        }
        var sample = statisticsParser.parse(statistics)
        sample.networkPathClass = RemoteNetworkPathClass.current
        sampledStatisticsCount += 1
        framesSent += sample.framesSentDelta ?? 0
        adaptOutgoingVideo(using: sample)
        let relayHealthDecision = relayHealth.consume(
            path: sample.icePath,
            availableBitrateBps: sample.availableOutgoingBitrateBps,
            packetLossFraction: sample.packetLossFraction,
            roundTripTimeMs: sample.roundTripTimeMs,
            sendQueueMs: sample.averagePacketSendDelayMs,
            encodedFrames: sample.framesEncodedDelta,
            pendingContent: pendingVideoContentObserved,
            now: .now
        )
        if relayHealthDecision.action == .requestRefresh {
            videoSource.requestRefreshFrame()
        }
        if let generation = configuredGeneration,
           relayHealthDecision.degraded || relayHealthDecision.action != .none {
            recordIceDiagnostic(.init(kind: "media", fields: [
                "relayHealthDegraded": relayHealthDecision.degraded ? "1" : "0",
                "relayHealthDegradedSamples": String(relayHealthDecision.degradedSamples),
                "relayHealthRefresh": relayHealthDecision.action == .requestRefresh ? "1" : "0",
                "relayHealthRestart": "0"
            ]), generation: generation)
        }
        let wasVideoStalled = videoDecodeRecovery.isStalled
        let recovery = videoDecodeRecovery.consume(
            decodedFrames: sample.framesDecodedDelta, receivedBytes: sample.bytesReceivedDelta,
            interval: sample.sampleIntervalSeconds, path: sample.icePath,
            receivedFrames: sample.framesReceivedDelta, now: .now)
        if receiverFeedbackEnabled, !wasVideoStalled, videoDecodeRecovery.isStalled, recovery == .none {
            relay.emit(.videoStalled(generation: generation))
            recordIceDiagnostic(.init(kind: "media", fields: ["videoStalled": "1", "refreshRequested": "0"]), generation: generation)
        }
        let refreshRequested = receiverFeedbackEnabled && recovery == .requestKeyframe
        let codecFallback = consumeVideoCodecHealth(sample, generation: generation, now: .now)
        if receiverFeedbackEnabled,
            let feedback = receiverResourcePolicy.consume(
                averageDecodeTimeMs: sample.averageDecodeTimeMs,
                decodedFrames: sample.framesDecodedDelta,
                intervalSeconds: sample.sampleIntervalSeconds,
                averageJitterBufferDelayMs: sample.averageJitterBufferDelayMs,
                bytesReceived: sample.bytesReceivedDelta,
                thermalLimited: Self.thermalLimited, refreshRequested: refreshRequested,
                codecFallback: codecFallback, now: .now
            ) {
            relay.emit(.videoReceiverFeedback(generation: generation, feedback: feedback))
        }
        if refreshRequested {
            recordIceDiagnostic(.init(kind: "media", fields: ["refreshRequested": "1"]), generation: generation)
        }
        if inboundSilence.consume(transportBytesReceived: sample.transportBytesReceivedDelta,
                                  interval: sample.sampleIntervalSeconds) {
            delegate?.recoverSilentPath()
        }
        if recovery == .restartTransport {
            recordIceDiagnostic(.init(kind: "connection", fields: ["videoStallRestart": "1"]), generation: generation)
            relay.emit(.recoveryRequired(generation: generation, code: "video_stall"))
        }
        let audio = audioStatisticsParser.parse(statistics, capture: systemAudioCaptureEvidence,
            playout: delegate?.hasRemoteAudio == true ? audioReceipt() : nil)
        Self.log(sample, submittedFrames: previousSourceFrames, audio: audio.logSuffix)
        recordIceDiagnostic(sample.diagnosticRecord, generation: generation)
        if !audio.isEmpty { recordIceDiagnostic(audio.diagnosticRecord, generation: generation) }
        let events = statisticsEventMapper.events(
            for: sample, generation: generation
        )
        for event in events {
            relay.emit(event)
        }
    }

    public func efficiencySnapshot() -> WebRTCNativeEfficiencySnapshot {
        let encoding = outgoingVideoSender?.parameters.encodings.first
        return .init(statisticsSamples: sampledStatisticsCount,
              qualityParameterUpdates: qualityParameterUpdates,
              maximumFramesPerSecond: encoding?.maxFramerate?.intValue ?? 60,
              resolutionScale: supportsAdaptiveInput
                  ? videoSource.cappedResolutionScale : encoding?.scaleResolutionDownBy?.doubleValue ?? 1,
              framesSent: framesSent, startupActive: videoStartup.isActive)
    }

    func senderEncodingParametersForTesting() -> (
        maxBitrateBps: Int?,
        maxFramerate: Int?,
        preset: RemoteVideoQualityPreset,
        maxDimension: Int,
        isRelayPath: Bool
    ) {
        let encoding = outgoingVideoSender?.parameters.encodings.first
        return (
            maxBitrateBps: encoding?.maxBitrateBps?.intValue,
            maxFramerate: encoding?.maxFramerate?.intValue,
            preset: progressiveAdaptive.preset,
            maxDimension: progressiveAdaptive.maximumDimension,
            isRelayPath: progressiveAdaptive.isRelayPath
        )
    }

    func pauseStatisticsSamplingForTesting() {
        stopStatisticsSampling()
    }

    func adaptOutgoingVideo(
        using sample: WebRTCStatisticsSample, now: ContinuousClock.Instant = .now
    ) {
        guard let sender = outgoingVideoSender, let profile = outgoingProfile else { return }
        if let path = sample.icePath {
            videoSource.setRelayRecoveryEnabled(WebRTCVideoStartupPolicy.isRelayPath(path))
            outgoingPrivateLan = path == .lan && sample.privateHostPair
        }
        let sourceFrames = videoSource.submittedFrameCount
        let encoderHasPendingContent = pendingVideoContent.consume(
            source: videoSource.contentDemandSnapshot,
            encodedFrames: sample.framesEncodedDelta
        )
        pendingVideoContentObserved = encoderHasPendingContent
        previousSourceFrames = sourceFrames
        let feedback = receiverFeedback.flatMap { now - $0.receivedAt <= .seconds(15) ? $0.value : nil }
        // Absolute path RTT is not queue growth. Retain it as evidence; native
        // congestion control and measured receiver/resource pressure own demand.
        let networkDelayLimited = WebRTCNetworkDelayPolicy.isLimited(
            roundTripTimeMs: sample.roundTripTimeMs, path: sample.icePath
        )
        let tierUpdate = adaptiveVideo.consume(
                availableBitrate: sample.availableOutgoingBitrateBps,
                loss: sample.packetLossFraction,
                cpuLimited: sample.qualityLimitationReason == .cpu,
                activeFrames: sample.framesEncodedDelta, profile: profile,
                supportsAdaptiveInput: supportsAdaptiveInput,
                startupActive: videoStartup.isActive,
                receiverPressure: feedback?.decodePressure ?? .unknown,
                receiverThermalLimited: feedback?.thermalLimited,
                receiverPlayoutPressure: feedback?.playoutPressure,
                thermalLimited: Self.thermalLimited,
                qualityKnown: sample.qualityLimitationReason != .unknown,
                canProbe: sample.qualityLimitationReason == .none,
                // A confirmed changed picture remains pending until encoded
                // progress. Keepalive replays and unknown stats prove no stall.
                bandwidthStarved: encoderHasPendingContent && (sample.qualityLimitationReason == .bandwidth
                    || sample.availableOutgoingBitrateBps.map { (1..<500_000).contains($0) } == true),
                now: now
            )
        let startupAction = videoStartup.consume(
            availableBitrate: sample.availableOutgoingBitrateBps, loss: sample.packetLossFraction,
            encodedFrames: sample.framesEncodedDelta,
            cpuLimited: sample.qualityLimitationReason == .cpu,
            resourceLimited: Self.thermalLimited || adaptiveVideo.resourceLimited,
            qualityKnown: sample.qualityLimitationReason != .unknown,
            profile: profile,
            icePath: sample.icePath,
            playoutLimited: adaptiveVideo.playoutLimited,
            now: now
        )
        if startupAction == .handoffWithHeadroom || startupAction == .handoff {
            let sourceSize = videoSource.submittedDimensions
            adaptiveVideo.beginStartupRecovery(
                sourceLongestEdge: max(sourceSize.width, sourceSize.height),
                resolutionScale: supportsAdaptiveInput ? videoSource.cappedResolutionScale : nil,
                now: now
            )
        }
        var diagnosticFields = [
            "fpsLimit": String(videoStartup.limitFramesPerSecond(adaptiveVideo.tier.framesPerSecond(profile: profile, supportsAdaptiveInput: supportsAdaptiveInput))),
            "scale": String(adaptiveVideo.resolutionScale(supportsAdaptiveInput: supportsAdaptiveInput)),
            "startup": videoStartup.isActive ? "1" : "0",
            "rttGate": "0",
            "rttHigh": networkDelayLimited ? "1" : "0",
            "playoutGate": adaptiveVideo.playoutLimited ? "1" : "0",
            "submitted": String(sourceFrames)
        ]
        diagnosticFields.merge(videoSource.diagnosticFields) { _, new in new }
        diagnosticFields["pendingContent"] = encoderHasPendingContent ? "1" : "0"
        diagnosticFields["cpuGate"] = sample.qualityLimitationReason == .cpu ? "1" : "0"
        diagnosticFields["thermalGate"] = Self.thermalLimited ? "1" : "0"
        if let received = receiverFeedback?.receivedAt {
            let elapsed = received.duration(to: now).components
            diagnosticFields["feedbackAgeMs"] = String(Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)
        }
        if let generation = configuredGeneration {
            // The new submission timings must not overflow adaptation's 32-field
            // wire limit, or the entire sample disappears during export.
            var encoderWork: [String: String] = [:]
            for key in ["encoderCallSamples", "encoderPrepareTotalMs", "encoderCallTotalMs", "encoderCallMaxMs"] {
                if let value = diagnosticFields.removeValue(forKey: key) { encoderWork[key] = value }
            }
            if !encoderWork.isEmpty {
                recordIceDiagnostic(.init(kind: "connection", fields: encoderWork), generation: generation)
            }
            recordIceDiagnostic(.init(kind: "adaptation", fields: diagnosticFields), generation: generation)
            // Separate record keeps the existing 32-field upload limit intact.
            recordIceDiagnostic(.init(kind: "media", fields: videoSource.refreshDiagnosticFields), generation: generation)
        }
        if supportsAdaptiveInput {
            let sourceSize = videoSource.submittedDimensions
            let hostEdge = max(sourceSize.width, sourceSize.height)
            let progressiveOutput = progressiveAdaptive.consume(
                availableBitrateBps: sample.availableOutgoingBitrateBps,
                lossFraction: sample.packetLossFraction,
                activeFrames: sample.framesEncodedDelta,
                playoutLimited: adaptiveVideo.playoutLimited,
                decodeLimited: feedback?.decodePressure == .limited,
                cpuLimited: sample.qualityLimitationReason == .cpu,
                thermalLimited: Self.thermalLimited || (feedback?.thermalLimited ?? false),
                bandwidthStarved: encoderHasPendingContent && (sample.qualityLimitationReason == .bandwidth
                    || sample.availableOutgoingBitrateBps.map { (1..<500_000).contains($0) } == true),
                hostLongestEdge: hostEdge > 0 ? hostEdge : nil,
                isRelayPath: sample.icePath.map(WebRTCVideoStartupPolicy.isRelayPath),
                now: now
            )
            let earnedFloor = outgoingPrivateLan ? 0 : validatedBitrateFloor.consume(
                availableBps: sample.availableOutgoingBitrateBps, loss: sample.packetLossFraction,
                roundTripTimeMs: sample.roundTripTimeMs, playoutLimited: adaptiveVideo.playoutLimited,
                path: sample.icePath, now: now)
            let senderPolicy = WebRTCVideoSenderPolicy(
                preset: progressiveOutput.preset, supportsAdaptiveInput: true,
                privateLan: outgoingPrivateLan, isRelay: progressiveAdaptive.isRelayPath
            )
            let bweMinimum = min(progressiveOutput.maxBitrateBps, max(senderPolicy.minimumBitrateBps, earnedFloor))
            if let generation = configuredGeneration {
                recordIceDiagnostic(.init(kind: "media", fields: [
                    "sendCapBps": String(progressiveOutput.maxBitrateBps),
                    "sendQueueGate": "0",
                    "bweFloorBps": String(bweMinimum),
                    "qualityPreset": progressiveOutput.preset.rawValue,
                    "adaptiveLevel": progressiveOutput.level.rawValue,
                    "targetMaxDim": String(progressiveOutput.maximumDimension),
                ]), generation: generation)
            }
            applyProgressiveOutput(
                progressiveOutput,
                bweFloorOverride: bweMinimum,
                pathLabel: sample.icePath?.rawValue ?? "unknown"
            )
            if let startupAction { WebRTCDiag.log("video startup completed action=\(startupAction)") }
            if progressiveOutput.changed || tierUpdate != nil {
                WebRTCDiag.log(
                    "video adaptation preset=\(progressiveOutput.preset.rawValue) "
                        + "level=\(progressiveOutput.level.rawValue) fps=\(progressiveOutput.targetFramesPerSecond) "
                        + "maxDim=\(progressiveOutput.maximumDimension) maxBps=\(progressiveOutput.maxBitrateBps)"
                )
            }
            return
        }
        let fps = profile.targetFramesPerSecond
        videoSource.setFrameRateLimit(fps)
        videoSource.setResolutionScale(1)
        videoSource.setMaximumDimension(profile.maximumDimension)
        let senderPolicy = WebRTCVideoSenderPolicy(
            profile: profile, supportsAdaptiveInput: supportsAdaptiveInput,
            privateLan: outgoingPrivateLan
        )
        // Native congestion control owns the instantaneous encoder/pacer rate.
        // Receiver reports are sampled and can describe an earlier delivery
        // stall. Applying another sticky ceiling here also caps native probes,
        // preventing the same controller from discovering that delivery recovered.
        let cap = senderPolicy.maximumBitrateBps
        // Only the BWE minimum moves with the earned floor; the encoding's own
        // minimum stays put so a floor change never reconfigures the encoder.
        let earnedFloor = outgoingPrivateLan ? 0 : validatedBitrateFloor.consume(
            availableBps: sample.availableOutgoingBitrateBps, loss: sample.packetLossFraction,
            roundTripTimeMs: sample.roundTripTimeMs, playoutLimited: adaptiveVideo.playoutLimited,
            path: sample.icePath, now: now)
        let bweMinimum = max(senderPolicy.minimumBitrateBps, earnedFloor)
        if let generation = configuredGeneration {
            // `bweFloorBps` is local journal evidence only (not in the upload allowlist).
            recordIceDiagnostic(.init(kind: "media", fields: [
                "sendCapBps": String(cap), "sendQueueGate": "0", "bweFloorBps": String(bweMinimum)
            ]), generation: generation)
        }
        let parameters = sender.parameters
        guard let encoding = parameters.encodings.first else { return }
        let encodingChanged = encoding.maxFramerate?.intValue != fps
            || encoding.scaleResolutionDownBy?.doubleValue != 1
            || encoding.maxBitrateBps?.intValue != cap
            || encoding.minBitrateBps?.intValue != senderPolicy.minimumBitrateBps
        if encodingChanged {
            pendingVideoContent.reset(to: videoSource.contentDemandSnapshot)
            encoding.maxFramerate = NSNumber(value: fps)
            encoding.scaleResolutionDownBy = NSNumber(value: 1)
            encoding.maxBitrateBps = NSNumber(value: cap)
            encoding.minBitrateBps = NSNumber(value: senderPolicy.minimumBitrateBps)
            sender.parameters = parameters
            qualityParameterUpdates += 1
        }
        let floorChanged = bweMinimum != appliedBweMinimumBps
        if floorChanged {
            WebRTCDiag.log("video budget floor bps=\(bweMinimum) path=\(sample.icePath?.rawValue ?? "unknown")")
        }
        if encodingChanged || floorChanged {
            appliedBweMinimumBps = bweMinimum
            _ = peerConnection?.setBweMinBitrateBps(
                NSNumber(value: bweMinimum),
                // Updating the ceiling must not reseed GCC on every stats tick.
                currentBitrateBps: nil,
                maxBitrateBps: NSNumber(value: cap)
            )
        }
        if let startupAction { WebRTCDiag.log("video startup completed action=\(startupAction)") }
        if encodingChanged || tierUpdate != nil {
            WebRTCDiag.log("video adaptation fps=\(fps) scale=1 maxBps=\(cap)")
        }
    }

    private static var thermalLimited: Bool {
        switch ProcessInfo.processInfo.thermalState {
        case .serious, .critical: true
        default: false
        }
    }

    private nonisolated static func makeStatistic(
        _ source: LKRTCStatistics
    ) -> WebRTCStatistic {
        var values: [String: WebRTCStatisticValue] = [:]
        values.reserveCapacity(source.values.count)
        for (key, value) in source.values {
            if let string = value as? String {
                values[key] = .string(string)
            } else if let number = value as? NSNumber {
                if CFGetTypeID(number) == CFBooleanGetTypeID() {
                    values[key] = .bool(number.boolValue)
                } else {
                    values[key] = .number(number.doubleValue)
                }
            }
        }
        return .init(
            id: source.id,
            type: source.type,
            timestampUs: source.timestamp_us,
            values: values
        )
    }

    private var systemAudioCaptureEvidence: WebRTCAudioEvidence? {
        #if os(macOS)
        audioTransceiver == nil ? nil : systemAudioSource.evidence
        #else
        nil
        #endif
    }

    private nonisolated static func log(_ sample: WebRTCStatisticsSample, submittedFrames: Int, audio: String) {
        func value(_ value: Double?, decimals: Int = 1) -> String {
            guard let value else { return "?" }
            return String(format: "%.*f", decimals, value)
        }
        WebRTCDiag.log(
            "stats rttMs=\(value(sample.roundTripTimeMs, decimals: 0)) "
                + "loss=\(value(sample.packetLossFraction.map { $0 * 100 }))% "
                + "availableBps=\(sample.availableOutgoingBitrateBps.map(String.init) ?? "?") "
                + "encodeMs=\(value(sample.averageEncodeTimeMs)) "
                + "encoded=\(sample.framesEncodedDelta.map(String.init) ?? "?") "
                + "sent=\(sample.framesSentDelta.map(String.init) ?? "?") submitted=\(submittedFrames) "
                + "decodeMs=\(value(sample.averageDecodeTimeMs)) "
                + "processingMs=\(value(sample.averageProcessingDelayMs)) "
                + "jitterMs=\(value(sample.averageJitterBufferDelayMs)) "
                + "fps=\(sample.framesPerSecond.map(String.init) ?? "?") "
                + "size=\(sample.frameWidth.map(String.init) ?? "?")x\(sample.frameHeight.map(String.init) ?? "?") "
                + "dropped=\(sample.framesDroppedDelta.map(String.init) ?? "?") "
                + "limited=\(sample.qualityLimitationReason.rawValue) "
                + "codec=\(sample.videoCodec?.rawValue ?? "?") "
                + "ice=\(sample.icePath?.rawValue ?? "?")"
                + audio
        )
    }

    private func nativeSDPType(_ type: RemoteSDPType) -> LKRTCSdpType {
        type == .offer ? .offer : .answer
    }

    private func applyVideoCodecPreference(
        on transceiver: LKRTCRtpTransceiver,
        direction: WebRTCVideoDirection
    ) throws {
        guard direction == .sendOnly else {
            try transceiver.setCodecPreferences(WebRTCVideoCodecPreference.ordered(
                factory.rtpReceiverCapabilities(forKind: "video").codecs, name: { $0.name }), error: ())
            return
        }
        let codecs = WebRTCVideoCodecPreference.ordered(
            factory.rtpSenderCapabilities(forKind: "video").codecs,
            name: { $0.name }, preferred: videoCodec)
        try transceiver.setCodecPreferences(codecs, error: ())
        WebRTCDiag.log("video codec preference \(videoCodec.rawValue) order=\(codecs.map(\.name).joined(separator: ","))")
    }

    /// Progress counters restart with each sampling window. Initialization
    /// failures count from `configure()`: native WebRTC can create, fail and
    /// replace the HEVC encoder before the first statistics tick.
    private struct CodecBaseline {
        var encoder = (inputs: 0, outputs: 0)
        var hevc = WebRTCVideoCodecCounters.Snapshot()
    }

    private func resetCodecBaseline(includingInitialization: Bool = false) {
        var hevc = codecCounters.snapshot(.h265)
        if !includingInitialization { hevc.encoderInitFailures = codecBaseline.hevc.encoderInitFailures }
        hostCodecPolicy.resetDelayEvidence()
        codecBaseline = .init(encoder: videoSource.encoderTotals, hevc: hevc)
    }

    /// Codec health for one statistics tick. Host: HEVC encoder initialization,
    /// first output and output progress. Controller: HEVC decoder output for
    /// frames actually handed to the decoder. Returns the controller's sticky
    /// receiver-feedback request, if any.
    private func consumeVideoCodecHealth(
        _ sample: WebRTCStatisticsSample, generation: RemoteConnectionGeneration,
        now: ContinuousClock.Instant
    ) -> RemoteVideoCodecFallbackReason? {
        if let codec = sample.videoCodec, codec != negotiatedVideoCodec {
            negotiatedVideoCodec = codec
            WebRTCDiag.log("video codec negotiated=\(codec.rawValue) preferred=\(videoCodec.rawValue)")
        }
        let encoder = videoSource.encoderTotals
        let hevc = codecCounters.snapshot(.h265)
        let baseline = codecBaseline
        codecBaseline = .init(encoder: encoder, hevc: hevc)
        if outgoingVideoSender != nil {
            if let reason = hostCodecPolicy.consume(
                negotiated: sample.videoCodec,
                encoderInputs: max(0, encoder.inputs - baseline.encoder.inputs),
                encoderOutputs: max(0, encoder.outputs - baseline.encoder.outputs),
                hevcInitFailures: max(0, hevc.encoderInitFailures - baseline.hevc.encoderInitFailures),
                averageEncodeMs: sample.averageEncodeTimeMs,
                now: now
            ) {
                applyHostCodecFallback(reason, generation: generation)
            }
            return nil
        }
        if let decision = controllerCodecPolicy.consume(
            negotiated: sample.videoCodec,
            decoderInputs: max(0, hevc.decoderInputs - baseline.hevc.decoderInputs),
            decoderOutputs: max(0, hevc.decoderOutputs - baseline.hevc.decoderOutputs),
            now: now
        ) {
            WebRTCVideoCodecHealth.shared.record(decision)
            WebRTCDiag.log("video codec fallback requested reason=\(decision.rawValue) decoderErrors=\(hevc.decoderErrors)")
            recordIceDiagnostic(.init(kind: "connection", fields: ["videoCodecFallback": decision.rawValue]),
                                generation: generation)
        }
        return controllerCodecPolicy.pendingFallback(negotiated: sample.videoCodec)
    }

    /// Leaves HEVC for the rest of this session. Future offers (including ICE
    /// restarts) are H.264-only; a live H.265 stream is renegotiated now.
    private func applyHostCodecFallback(
        _ reason: RemoteVideoCodecFallbackReason, generation: RemoteConnectionGeneration
    ) {
        videoCodec = .h264
        if reason == .encoderInitFailed || reason == .encoderNoOutput {
            WebRTCVideoCodecHealth.shared.record(reason)
        }
        WebRTCDiag.log("video codec fallback reason=\(reason.rawValue) negotiated=\(negotiatedVideoCodec?.rawValue ?? "?")")
        recordIceDiagnostic(.init(kind: "connection", fields: ["videoCodecFallback": reason.rawValue]),
                            generation: generation)
        if let videoTransceiver {
            do { try applyVideoCodecPreference(on: videoTransceiver, direction: .sendOnly) }
            catch { WebRTCDiag.log("codec fallback preference failed: \(error)") }
        }
        // Native WebRTC already switched after an initialization failure, and
        // a not-negotiated session never sent H.265.
        if negotiatedVideoCodec != .h264, reason != .encoderInitFailed, reason != .notNegotiated {
            relay.emit(.videoCodecRenegotiationRequired(generation: generation))
        }
    }

    /// Last codec observed on this peer's video RTP stream (diagnostics/tests).
    public func currentVideoCodec() -> RemoteVideoCodec? { negotiatedVideoCodec }

    /// This session's codec preference after any fallback (diagnostics/tests).
    public func preferredVideoCodec() -> RemoteVideoCodec { videoCodec }

    /// Whether the underlying ADM is running in device-free manual rendering mode.
    var isManualRenderingModeEnabled: Bool { factory.audioDeviceModule.isManualRenderingMode }
    var isAudioRecordingActive: Bool { factory.audioDeviceModule.isRecording }
}
