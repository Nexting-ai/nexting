import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol

/// Options for the Nexting Network data-only peer. Remote desktop keeps its
/// own engine (`NativeWebRTCEngine`) and its own VPN-adapter choice.
public struct DataChannelEngineOptions: Sendable {
    /// The network agent keeps VPN adapters (Tailscale's utun) eligible so a
    /// tailnet address can become a host candidate. Remote desktop does not.
    public var allowedChannelLabels: Set<String>? = nil
    public var maximumMessageBytes: Int? = nil
    public var maximumBufferedBytes: UInt64? = nil
    public var allowsVPNAdapters: Bool
    /// Acceptance-only forced relay (`NextingNetworkForceRelay`).
    public var relayOnly: Bool
    /// `~/Library/Caches/<directory>/ice-diagnostics.jsonl`, separate from
    /// remote desktop's `NextingRemote`. An absolute path is used directly.
    public var diagnosticsDirectory: String

    public init(allowsVPNAdapters: Bool = true, relayOnly: Bool = false, diagnosticsDirectory: String = "NextingNetwork") {
        self.allowsVPNAdapters = allowsVPNAdapters
        self.relayOnly = relayOnly
        self.diagnosticsDirectory = diagnosticsDirectory
    }
}

public enum DataChannelPeerState: String, Sendable { case new, connecting, connected, disconnected, failed, closed }

public struct DataChannelSelectedPair: Equatable, Sendable {
    public let localType: String
    public let remoteType: String
    public let localAddress: String?
    public let remoteAddress: String?

    public init(localType: String, remoteType: String, localAddress: String?, remoteAddress: String?) {
        self.localType = localType
        self.remoteType = remoteType
        self.localAddress = localAddress
        self.remoteAddress = remoteAddress
    }
}

public enum DataChannelEngineEvent: Sendable {
    case localCandidate(RemoteICECandidate)
    case selectedPair(DataChannelSelectedPair)
    case state(DataChannelPeerState)
    case channelOpened(String), channelClosed(String)
    case message(label: String, data: Data)
    case bufferedAmountLow(String)
}

public protocol DataChannelEngine: Sendable {
    func setEventHandler(_ handler: @escaping @Sendable (DataChannelEngineEvent) async -> Void) async
    func configure(iceServers: [RemoteICEServer]) async throws
    func createChannel(_ label: String) async throws
    func makeDescription(type: RemoteSDPType) async throws -> RemoteSessionDescription
    func setRemoteDescription(_ description: RemoteSessionDescription) async throws
    func addRemoteCandidate(_ candidate: RemoteICECandidate) async throws
    func updateIceServers(_ servers: [RemoteICEServer]) async throws
    func restartIce() async throws
    func send(_ data: Data, label: String) async throws
    func bufferedAmount(_ label: String) async -> UInt64
    func closeChannel(_ label: String) async
    func close() async
}

public enum DataChannelEngineError: Error, Equatable {
    case notConfigured, unknownChannel(String), channelNotOpen(String), closed
}

/// Data-only libwebrtc peer: no audio/video tracks or sources. Shares the
/// remote-desktop ICE policy through `WebRTCIceConfiguration.make`. Every
/// channel object is retained in `NativeDataChannelDelegate.channels` until
/// it is closed, so no delegate is registered on a temporary wrapper.
public actor NativeDataChannelEngine: DataChannelEngine {
    static let bufferedAmountLowThreshold: UInt64 = 256 * 1024

    private let options: DataChannelEngineOptions
    private let factory: LKRTCPeerConnectionFactory
    private let relay: DataChannelEventRelay
    private let journal: WebRTCIceDiagnosticJournal
    private let diagnosticPeer = UUID().uuidString.lowercased()
    private var peerConnection: LKRTCPeerConnection?
    private var delegate: NativeDataChannelDelegate?
    private var hasRemoteDescription = false
    private var pendingRemoteCandidates: [RemoteICECandidate] = []
    private var closed = false

    public init(options: DataChannelEngineOptions = .init()) {
        _ = NativeWebRTCRuntime.initializeOnce
        self.options = options
        relay = DataChannelEventRelay(maximumPendingEvents: options.maximumMessageBytes == nil ? nil : 2432,
                                      maximumPendingBytes: options.maximumMessageBytes == nil ? nil : 20 * 1048576)
        let factory = LKRTCPeerConnectionFactory()
        let factoryOptions = LKRTCPeerConnectionFactoryOptions()
        factoryOptions.ignoreVPNNetworkAdapter = !options.allowsVPNAdapters
        factory.setOptions(factoryOptions)
        self.factory = factory
        journal = WebRTCIceDiagnosticJournal(url: Self.journalURL(directory: options.diagnosticsDirectory))
    }

    /// A relative name lives under the user's Caches; an absolute path is
    /// used as is (tests).
    static func journalURL(directory: String) -> URL {
        let base = directory.hasPrefix("/")
            ? URL(fileURLWithPath: directory, isDirectory: true)
            : FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
                .appendingPathComponent(directory, isDirectory: true)
        return base.appendingPathComponent("ice-diagnostics.jsonl")
    }

    public func setEventHandler(_ handler: @escaping @Sendable (DataChannelEngineEvent) async -> Void) {
        relay.setHandler(handler)
    }

    public func configure(iceServers: [RemoteICEServer]) throws {
        guard !closed else { throw DataChannelEngineError.closed }
        guard peerConnection == nil else { return }
        let configuration = WebRTCIceConfiguration.make(iceServers: iceServers, relayOnly: options.relayOnly)
        let journal = journal, peer = diagnosticPeer
        let delegate = NativeDataChannelDelegate(
            relay: relay, relayOnly: options.relayOnly,
            threshold: Self.bufferedAmountLowThreshold,
            allowedLabels: options.allowedChannelLabels, maximumMessageBytes: options.maximumMessageBytes,
            diagnostic: { record in _ = journal.append(record, peer: peer, generation: peer) }
        )
        let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: ["DtlsSrtpKeyAgreement": "true"])
        guard let connection = factory.peerConnection(with: configuration, constraints: constraints, delegate: delegate) else {
            throw DataChannelEngineError.notConfigured
        }
        self.delegate = delegate
        peerConnection = connection
    }

    public func createChannel(_ label: String) throws {
        let (connection, delegate) = try configured()
        guard options.allowedChannelLabels?.contains(label) ?? true else { throw TerminalWireError.invalidFrame }
        guard !delegate.has(label) else { throw DataChannelEngineError.unknownChannel(label) }
        let configuration = LKRTCDataChannelConfiguration()
        configuration.isOrdered = true  // reliable: maxRetransmits stays unset
        guard let channel = connection.dataChannel(forLabel: label, configuration: configuration) else {
            throw DataChannelEngineError.notConfigured
        }
        delegate.register(channel)
    }

    public func makeDescription(type: RemoteSDPType) async throws -> RemoteSessionDescription {
        let (connection, _) = try configured()
        let relayOnly = options.relayOnly
        let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<RemoteSessionDescription, Error>) in
            let completion: @Sendable (LKRTCSessionDescription?, Error?) -> Void = { [connection] description, error in
                guard let description else {
                    continuation.resume(throwing: error ?? DataChannelEngineError.notConfigured)
                    return
                }
                connection.setLocalDescription(description) { localError in
                    if let localError {
                        continuation.resume(throwing: localError)
                    } else {
                        continuation.resume(returning: .init(
                            type: type,
                            sdp: RemoteLocalCandidatePolicy.filteringDescription(description.sdp, relayOnly: relayOnly)
                        ))
                    }
                }
            }
            if type == .offer {
                connection.offer(for: constraints, completionHandler: completion)
            } else if type == .answer {
                connection.answer(for: constraints, completionHandler: completion)
            } else {
                continuation.resume(throwing: RemoteWireError.invalidValue)
            }
        }
    }

    public func setRemoteDescription(_ description: RemoteSessionDescription) async throws {
        let (connection, _) = try configured()
        guard description.type == .offer || description.type == .answer else { throw RemoteWireError.invalidValue }
        let native = LKRTCSessionDescription(type: description.type == .offer ? .offer : .answer, sdp: description.sdp)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.setRemoteDescription(native) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
        hasRemoteDescription = true
        // Trickled candidates can arrive before the description they belong
        // to; libwebrtc rejects them until then, so apply them now in order.
        let pending = pendingRemoteCandidates
        pendingRemoteCandidates = []
        for candidate in pending { try? await add(candidate, to: connection) }
    }

    public func addRemoteCandidate(_ candidate: RemoteICECandidate) async throws {
        let (connection, _) = try configured()
        guard hasRemoteDescription else {
            if pendingRemoteCandidates.count < 256 { pendingRemoteCandidates.append(candidate) }
            return
        }
        try await add(candidate, to: connection)
    }

    private func add(_ candidate: RemoteICECandidate, to connection: LKRTCPeerConnection) async throws {
        if let record = WebRTCIceDiagnostics.candidate(candidate.candidate, direction: "remoteReceived") {
            _ = journal.append(record, peer: diagnosticPeer, generation: diagnosticPeer)
        }
        let native = LKRTCIceCandidate(sdp: candidate.candidate, sdpMLineIndex: Int32(candidate.sdpMLineIndex ?? 0), sdpMid: candidate.sdpMid)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.add(native) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }

    public func updateIceServers(_ servers: [RemoteICEServer]) throws {
        let (connection, _) = try configured()
        let configuration = connection.configuration
        configuration.iceServers = WebRTCIceConfiguration.make(iceServers: servers, relayOnly: options.relayOnly).iceServers
        guard connection.setConfiguration(configuration) else { throw DataChannelEngineError.notConfigured }
        _ = journal.append(.init(kind: "connection", fields: ["iceServersReconfigured": "1", "servers": String(servers.count)]),
                           peer: diagnosticPeer, generation: diagnosticPeer)
    }

    public func restartIce() throws {
        let (connection, _) = try configured()
        connection.restartIce()
        _ = journal.append(.init(kind: "iceRestart", fields: [:]), peer: diagnosticPeer, generation: diagnosticPeer)
    }

    public func send(_ data: Data, label: String) throws {
        let (_, delegate) = try configured()
        guard let channel = delegate.channel(label) else { throw DataChannelEngineError.unknownChannel(label) }
        if let max = options.maximumMessageBytes, data.count > max { throw TerminalWireError.invalidFrame }
        if let max = options.maximumBufferedBytes, channel.bufferedAmount + UInt64(data.count) > max { throw TerminalWireError.backpressure }
        guard channel.readyState == .open,
              channel.sendData(LKRTCDataBuffer(data: data, isBinary: true)) else {
            throw DataChannelEngineError.channelNotOpen(label)
        }
    }

    public func bufferedAmount(_ label: String) -> UInt64 {
        delegate?.channel(label)?.bufferedAmount ?? 0
    }

    public func closeChannel(_ label: String) {
        delegate?.remove(label)
    }

    public func close() {
        guard !closed else { return }
        closed = true
        delegate?.removeAll()
        peerConnection?.close()
        peerConnection = nil
        delegate = nil
        pendingRemoteCandidates = []
        relay.finish()
    }

    private func configured() throws -> (LKRTCPeerConnection, NativeDataChannelDelegate) {
        guard !closed else { throw DataChannelEngineError.closed }
        guard let peerConnection, let delegate else { throw DataChannelEngineError.notConfigured }
        return (peerConnection, delegate)
    }
}

/// Serial, ordered delivery of native callbacks to one async handler.
final class DataChannelEventRelay: @unchecked Sendable {
    typealias Handler = @Sendable (DataChannelEngineEvent) async -> Void
    private let box = HandlerBox()
    private let continuation: AsyncStream<DataChannelEngineEvent>.Continuation
    private let task: Task<Void, Never>
    private let budget: PendingBudget

    init(maximumPendingEvents: Int? = nil, maximumPendingBytes: Int? = nil) {
        let budget = PendingBudget(maximum: maximumPendingBytes)
        self.budget = budget
        let policy: AsyncStream<DataChannelEngineEvent>.Continuation.BufferingPolicy = maximumPendingEvents.map { .bufferingOldest($0) } ?? .unbounded
        let (stream, continuation) = AsyncStream<DataChannelEngineEvent>.makeStream(bufferingPolicy: policy)
        self.continuation = continuation
        let box = box
        task = Task {
            for await event in stream {
                budget.release(event)
                await box.current()?(event)
            }
        }
    }

    func setHandler(_ handler: @escaping Handler) { box.set(handler) }
    func emit(_ event: DataChannelEngineEvent) {
        guard budget.reserve(event) else { fail(); return }
        switch continuation.yield(event) {
        case .dropped: budget.release(event); fail()
        case .terminated: budget.release(event)
        default: break
        }
    }
    private func fail() {
        if budget.end() {
            let box = box
            continuation.finish()
            Task { await box.current()?(.state(.failed)) }
        }
    }
    func finish() { _ = budget.end(); continuation.finish() }

    deinit {
        continuation.finish()
        task.cancel()
    }

    private final class HandlerBox: @unchecked Sendable {
        private let lock = NSLock()
        private var handler: Handler?
        func set(_ handler: @escaping Handler) { lock.withLock { self.handler = handler } }
        func current() -> Handler? { lock.withLock { handler } }
    }
    private final class PendingBudget: @unchecked Sendable {
        private let lock = NSLock()
        private let maximum: Int?
        private var bytes = 0
        private var ended = false
        init(maximum: Int?) { self.maximum = maximum }
        private func size(_ event: DataChannelEngineEvent) -> Int {
            if case .message(_, let data) = event { return data.count }
            return 0
        }
        func reserve(_ event: DataChannelEngineEvent) -> Bool {
            lock.withLock {
                let count = size(event)
                guard !ended, maximum.map({ bytes + count <= $0 }) ?? true else { return false }
                bytes += count; return true
            }
        }
        func release(_ event: DataChannelEngineEvent) { lock.withLock { bytes -= size(event) } }
        func end() -> Bool { lock.withLock { if ended { return false }; ended = true; return true } }
    }
}

final class NativeDataChannelDelegate: NSObject, LKRTCPeerConnectionDelegate, LKRTCDataChannelDelegate, @unchecked Sendable {
    private let relay: DataChannelEventRelay
    private let relayOnly: Bool
    private let threshold: UInt64
    private let allowedLabels: Set<String>?
    private let maximumMessageBytes: Int?
    private let diagnostic: @Sendable (WebRTCIceDiagnosticRecord) -> Void
    private let lock = NSLock()
    private var channels: [String: LKRTCDataChannel] = [:]
    private var announcedOpen: Set<String> = []
    private var aboveThreshold: Set<String> = []

    init(relay: DataChannelEventRelay, relayOnly: Bool, threshold: UInt64,
         allowedLabels: Set<String>? = nil, maximumMessageBytes: Int? = nil,
         diagnostic: @escaping @Sendable (WebRTCIceDiagnosticRecord) -> Void) {
        self.relay = relay
        self.relayOnly = relayOnly
        self.threshold = threshold
        self.allowedLabels = allowedLabels
        self.maximumMessageBytes = maximumMessageBytes
        self.diagnostic = diagnostic
    }

    func has(_ label: String) -> Bool { lock.withLock { channels[label] != nil } }
    func channel(_ label: String) -> LKRTCDataChannel? { lock.withLock { channels[label] } }

    func register(_ channel: LKRTCDataChannel) {
        if let allowedLabels, !allowedLabels.contains(channel.label) || !channel.isOrdered || !channel.isReliable {
            channel.close(); relay.emit(.state(.failed)); return
        }
        let accepted = lock.withLock { () -> Bool in
            guard channels[channel.label] == nil else { return false }
            channels[channel.label] = channel
            return true
        }
        guard accepted else {
            // A duplicate label from the remote peer: never replace a live stream.
            channel.close()
            return
        }
        channel.delegate = self
        announceIfOpen(channel)
    }

    func remove(_ label: String) {
        let channel = lock.withLock { () -> LKRTCDataChannel? in
            announcedOpen.remove(label)
            aboveThreshold.remove(label)
            return channels.removeValue(forKey: label)
        }
        channel?.delegate = nil
        channel?.close()
    }

    func removeAll() {
        let all = lock.withLock { () -> [LKRTCDataChannel] in
            defer { channels = [:]; announcedOpen = []; aboveThreshold = [] }
            return Array(channels.values)
        }
        for channel in all { channel.delegate = nil; channel.close() }
    }

    private func announceIfOpen(_ channel: LKRTCDataChannel) {
        let label = channel.label
        let event: DataChannelEngineEvent? = lock.withLock {
            guard channels[label] === channel else { return nil }
            switch channel.readyState {
            case .open:
                guard !announcedOpen.contains(label) else { return nil }
                announcedOpen.insert(label)
                return .channelOpened(label)
            case .closed:
                channels.removeValue(forKey: label)
                aboveThreshold.remove(label)
                announcedOpen.remove(label)
                return .channelClosed(label)
            default:
                return nil
            }
        }
        if let event { relay.emit(event) }
    }

    // MARK: Peer connection

    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange stateChanged: LKRTCSignalingState) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didAdd stream: LKRTCMediaStream) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didRemove stream: LKRTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: LKRTCPeerConnection) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCIceConnectionState) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCIceGatheringState) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didRemove candidates: [LKRTCIceCandidate]) {}

    func peerConnection(_ peerConnection: LKRTCPeerConnection, didGenerate candidate: LKRTCIceCandidate) {
        if let record = WebRTCIceDiagnostics.candidate(candidate.sdp, direction: "localGenerated", serverURL: candidate.serverUrl) {
            diagnostic(record)
        }
        guard RemoteLocalCandidatePolicy.shouldAdvertise(candidate: candidate.sdp, relayOnly: relayOnly) else { return }
        relay.emit(.localCandidate(.init(candidate: candidate.sdp, sdpMid: candidate.sdpMid, sdpMLineIndex: Int(candidate.sdpMLineIndex))))
    }

    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChangeLocalCandidate local: LKRTCIceCandidate,
                        remoteCandidate remote: LKRTCIceCandidate, lastReceivedMs: Int32, changeReason: String) {
        // Allowlisted candidate fields only: never ufrag/pwd or the free-form reason.
        var fields: [String: String] = [:]
        for (side, candidate) in [("local", local), ("remote", remote)] {
            if let record = WebRTCIceDiagnostics.candidate(candidate.sdp, direction: side) {
                for (key, value) in record.fields { fields["\(side).\(key)"] = value }
            }
        }
        diagnostic(.init(kind: "selectedPairChanged", fields: fields))
        guard let localType = fields["local.candidateType"], let remoteType = fields["remote.candidateType"] else { return }
        relay.emit(.selectedPair(.init(localType: localType, remoteType: remoteType,
                                       localAddress: fields["local.address"], remoteAddress: fields["remote.address"])))
    }

    func peerConnection(_ peerConnection: LKRTCPeerConnection, didOpen dataChannel: LKRTCDataChannel) {
        register(dataChannel)
    }

    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCPeerConnectionState) {
        let state: DataChannelPeerState
        switch newState {
        case .new: state = .new
        case .connecting: state = .connecting
        case .connected: state = .connected
        case .disconnected: state = .disconnected
        case .failed: state = .failed
        case .closed: state = .closed
        @unknown default: return
        }
        diagnostic(.init(kind: "state", fields: ["component": "peerConnection", "state": state.rawValue]))
        relay.emit(.state(state))
    }

    // MARK: Data channels

    func dataChannelDidChangeState(_ dataChannel: LKRTCDataChannel) {
        announceIfOpen(dataChannel)
    }

    func dataChannel(_ dataChannel: LKRTCDataChannel, didReceiveMessageWith buffer: LKRTCDataBuffer) {
        let label = dataChannel.label
        if let max = maximumMessageBytes, !buffer.isBinary || buffer.data.count > max {
            dataChannel.close(); relay.emit(.state(.failed)); return
        }
        guard lock.withLock({ channels[label] === dataChannel }) else { return }
        relay.emit(.message(label: label, data: buffer.data))
    }

    func dataChannel(_ dataChannel: LKRTCDataChannel, didChangeBufferedAmount amount: UInt64) {
        // The callback argument is not the current queue depth; read it.
        let label = dataChannel.label, current = dataChannel.bufferedAmount
        let low = lock.withLock { () -> Bool in
            guard channels[label] === dataChannel else { return false }
            if current > threshold { aboveThreshold.insert(label); return false }
            return aboveThreshold.remove(label) != nil
        }
        if low { relay.emit(.bufferedAmountLow(label)) }
    }
}
