import Foundation

public struct RemoteConnectionGeneration:
    RawRepresentable, Codable, Equatable, Hashable, Sendable
{
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }
}

public struct RemoteTransportConfiguration: Equatable, Sendable {
    public let sessionId: String
    public let role: RemoteRole
    public let generation: RemoteConnectionGeneration
    public let iceServers: [RemoteICEServer]
    /// Host only: open the optional `file` data channel. Set only when the
    /// claim carries the `file` scope, which only file-capable controllers
    /// request; older controllers never see the channel.
    public let opensFileChannel: Bool
    /// Both roles: negotiate video/audio. False for a file-only session
    /// (`session.fileOnly.v1`): no media tracks or transceivers and no
    /// `agent-context`/`clipboard` channels; `control` + `motion` (peer
    /// readiness) and, on the host, `file` are still opened.
    public let sendsMedia: Bool
    /// Host only: open the optional `remote-mic` ordered reliable data channel.
    /// Set only when the claim carries `"mic"` and `!isFileOnly`.
    public let opensMicChannel: Bool
    /// Host only: add an independent `.recvOnly` audio transceiver for uplink
    /// remote microphone audio. Never fails video/control if unavailable.
    public let receivesRemoteMic: Bool
    /// Controller only: answer a host's `.recvOnly` audio transceiver as
    /// `.sendOnly` (with `sender.track == nil` until the user activates mic).
    public let sendsRemoteMic: Bool

    public init(
        sessionId: String,
        role: RemoteRole,
        generation: RemoteConnectionGeneration,
        iceServers: [RemoteICEServer],
        opensFileChannel: Bool = false,
        sendsMedia: Bool = true,
        opensMicChannel: Bool = false,
        receivesRemoteMic: Bool = false,
        sendsRemoteMic: Bool = false
    ) {
        self.sessionId = sessionId
        self.role = role
        self.generation = generation
        self.iceServers = iceServers
        self.opensFileChannel = opensFileChannel
        self.sendsMedia = sendsMedia
        self.opensMicChannel = opensMicChannel
        self.receivesRemoteMic = receivesRemoteMic
        self.sendsRemoteMic = sendsRemoteMic
    }
}

public struct RemoteTransportPath:
    RawRepresentable, Codable, Equatable, Hashable, Sendable
{
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let lan = Self(rawValue: "lan")
    public static let p2p = Self(rawValue: "p2p")
    public static let relay = Self(rawValue: "relay")
    public static let tcpFallback = Self(rawValue: "tcpFallback")
}

public struct RemoteIceGatheringSummary: Equatable, Sendable {
    public let relayOnly: Bool
    public let configuredRelayServers: Bool
    public let gatheringComplete: Bool
    public let localAdmittedCount: Int
    public let localRelayCount: Int
    public let candidateErrorCount: Int
    public let elapsedSeconds: Int

    public init(
        relayOnly: Bool,
        configuredRelayServers: Bool,
        gatheringComplete: Bool,
        localAdmittedCount: Int,
        localRelayCount: Int,
        candidateErrorCount: Int,
        elapsedSeconds: Int = 0
    ) {
        self.relayOnly = relayOnly
        self.configuredRelayServers = configuredRelayServers
        self.gatheringComplete = gatheringComplete
        self.localAdmittedCount = localAdmittedCount
        self.localRelayCount = localRelayCount
        self.candidateErrorCount = candidateErrorCount
        self.elapsedSeconds = elapsedSeconds
    }
}

public struct RemoteTransportEvent: Equatable, Sendable {
    public struct Kind:
        RawRepresentable, Equatable, Hashable, Sendable
    {
        public let rawValue: String

        public init(rawValue: String) {
            self.rawValue = rawValue
        }

        public static let connected = Self(rawValue: "connected")
        public static let disconnected = Self(rawValue: "disconnected")
        public static let reconnected = Self(rawValue: "reconnected")
        public static let recoveryRequired = Self(rawValue: "recoveryRequired")
        /// Display-only: native ICE reported disconnected (failed consent
        /// checks). The session, input epoch and recovery state are unchanged.
        public static let connectivityInterrupted = Self(rawValue: "connectivityInterrupted")
        /// Display-only: native ICE connected again after an interruption.
        public static let connectivityRestored = Self(rawValue: "connectivityRestored")
        public static let videoStalled = Self(rawValue: "videoStalled")
        public static let firstFrame = Self(rawValue: "firstFrame")
        public static let pathChanged = Self(rawValue: "pathChanged")
        public static let localDescription = Self(rawValue: "localDescription")
        public static let localCandidate = Self(rawValue: "localCandidate")
        public static let decodedFrame = Self(rawValue: "decodedFrame")
        public static let controlReady = Self(rawValue: "controlReady")
        public static let input = Self(rawValue: "input")
        public static let hostMessage = Self(rawValue: "hostMessage")
        /// Optional `clipboard` channel frame; content is never logged.
        public static let wallpaperFrame = Self(rawValue: "wallpaperFrame")
        public static let wallpaperOpened = Self(rawValue: "wallpaperOpened")
        public static let clipboard = Self(rawValue: "clipboard")
        public static let metrics = Self(rawValue: "metrics")
        public static let connectionStatistics = Self(rawValue: "connectionStatistics")
        public static let error = Self(rawValue: "error")
        public static let closed = Self(rawValue: "closed")
        /// Optional `file` channel lifecycle and frames (see RemoteFileTransfer).
        public static let fileChannelOpened = Self(rawValue: "fileChannelOpened")
        public static let fileChannelClosed = Self(rawValue: "fileChannelClosed")
        public static let fileFrame = Self(rawValue: "fileFrame")
        /// Optional `remote-mic` channel lifecycle and frames (see RemoteMicWire).
        public static let micChannelOpened = Self(rawValue: "micChannelOpened")
        public static let micChannelClosed = Self(rawValue: "micChannelClosed")
        public static let micFrame = Self(rawValue: "micFrame")
        /// Controller-local OS audio interruption / headset removal while Remote Mic is active.
        public static let micCaptureInterrupted = Self(rawValue: "micCaptureInterrupted")
        public static let iceGatheringSummary = Self(rawValue: "iceGatheringSummary")
    }

    public let generation: RemoteConnectionGeneration
    public let kind: Kind
    public let path: RemoteTransportPath?
    public let description: RemoteSessionDescription?
    public let candidate: RemoteICECandidate?
    public let frame: RemoteDecodedFrame?
    public let input: RemoteInputEvent?
    public let inputEpoch: UInt64?
    public let hostMessage: RemoteHostMessage?
    public let metrics: RemoteNetworkSnapshot?
    public let connectionStatistics: RemoteConnectionStatistics?
    public let errorCode: String?
    public let wallpaperFrame: Data?
    public let clipboardData: Data?
    public let fileFrame: Data?
    public let micFrame: Data?
    public let iceGathering: RemoteIceGatheringSummary?

    public init(
        generation: RemoteConnectionGeneration,
        kind: Kind,
        path: RemoteTransportPath? = nil,
        description: RemoteSessionDescription? = nil,
        candidate: RemoteICECandidate? = nil,
        frame: RemoteDecodedFrame? = nil,
        input: RemoteInputEvent? = nil,
        inputEpoch: UInt64? = nil,
        hostMessage: RemoteHostMessage? = nil,
        metrics: RemoteNetworkSnapshot? = nil,
        errorCode: String? = nil,
        wallpaperFrame: Data? = nil,
        clipboardData: Data? = nil,
        fileFrame: Data? = nil,
        micFrame: Data? = nil,
        connectionStatistics: RemoteConnectionStatistics? = nil,
        iceGathering: RemoteIceGatheringSummary? = nil
    ) {
        self.generation = generation
        self.kind = kind
        self.path = path
        self.description = description
        self.candidate = candidate
        self.frame = frame
        self.input = input
        self.inputEpoch = inputEpoch
        self.hostMessage = hostMessage
        self.metrics = metrics
        self.errorCode = errorCode
        self.wallpaperFrame = wallpaperFrame
        self.clipboardData = clipboardData
        self.fileFrame = fileFrame
        self.micFrame = micFrame
        self.connectionStatistics = connectionStatistics
        self.iceGathering = iceGathering
    }
}

public struct RemoteDecodedFrame: Equatable, Sendable {
    public let frameId: UInt64
    public let width: Int
    public let height: Int
    /// Receiver-local renderer timestamp. It is not comparable to host capture
    /// time and is retained only for diagnostics.
    public let renderTimestampNs: UInt64
    /// Sender-generated RTP video timestamp preserved end to end by WebRTC.
    public let rtpTimestamp: UInt32
    public let decodeTimestampNs: UInt64

    public init(
        frameId: UInt64,
        width: Int,
        height: Int,
        renderTimestampNs: UInt64,
        rtpTimestamp: UInt32,
        decodeTimestampNs: UInt64
    ) {
        self.frameId = frameId
        self.width = width
        self.height = height
        self.renderTimestampNs = renderTimestampNs
        self.rtpTimestamp = rtpTimestamp
        self.decodeTimestampNs = decodeTimestampNs
    }
}

public struct RemoteInputDelivery:
    RawRepresentable, Equatable, Hashable, Sendable
{
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let reliableOrdered = Self(rawValue: "reliableOrdered")
    public static let disposableUnordered = Self(rawValue: "disposableUnordered")
}

public protocol RemoteTransport: Sendable {
    func connect(_ configuration: RemoteTransportConfiguration) async throws
    func send(
        _ event: RemoteInputEvent,
        delivery: RemoteInputDelivery
    ) async throws
    func close() async
}

public actor RemoteTransportSession {
    private let transport: any RemoteTransport
    private(set) public var generation: RemoteConnectionGeneration?
    private(set) public var acceptedEvents: [RemoteTransportEvent] = []
    private(set) public var closeCount = 0
    private var isClosed = true

    public init(transport: any RemoteTransport) {
        self.transport = transport
    }

    @discardableResult
    public func connect(
        sessionId: String,
        role: RemoteRole,
        iceServers: [RemoteICEServer],
        generation: RemoteConnectionGeneration = .init(
            rawValue: UUID().uuidString
        )
    ) async throws -> RemoteConnectionGeneration {
        if !isClosed {
            await transport.close()
        }
        self.generation = generation
        acceptedEvents.removeAll(keepingCapacity: true)
        isClosed = false
        do {
            try await transport.connect(
                .init(
                    sessionId: sessionId,
                    role: role,
                    generation: generation,
                    iceServers: iceServers
                )
            )
        } catch {
            isClosed = true
            self.generation = nil
            throw error
        }
        return generation
    }

    public func send(_ event: RemoteInputEvent) async throws {
        guard !isClosed else { throw RemoteTransportError.closed }
        let delivery: RemoteInputDelivery =
            event.isReliable
            ? .reliableOrdered
            : .disposableUnordered
        try await transport.send(event, delivery: delivery)
    }

    @discardableResult
    public func accept(_ event: RemoteTransportEvent) -> Bool {
        guard !isClosed, event.generation == generation else { return false }
        acceptedEvents.append(event)
        return true
    }

    public func close() async {
        guard !isClosed else { return }
        isClosed = true
        closeCount += 1
        await transport.close()
    }
}

public struct RemoteTransportError: Error, Equatable, Sendable {
    public let code: String

    public static let closed = Self(code: "remote_transport_closed")
    public static let adapterUnavailable = Self(
        code: "remote_transport_adapter_unavailable"
    )
    public static let dataChannelBackpressure = Self(
        code: "webrtc_reliable_data_channel_backpressure"
    )
    public static let firstFrameTimeout = Self(
        code: "remote_video_first_frame_timeout"
    )
    public static let transportConnectTimeout = Self(
        code: "remote_transport_connect_timeout"
    )
    public static let relayCandidatesUnavailable = Self(
        code: "remote_relay_unavailable"
    )
    public static let iceCandidatesUnavailable = Self(
        code: "remote_ice_candidates_unavailable"
    )
}
