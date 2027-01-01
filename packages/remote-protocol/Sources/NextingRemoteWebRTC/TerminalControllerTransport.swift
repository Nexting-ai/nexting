import Foundation
import NextingRemoteProtocol
#if os(macOS)
import OSLog
#endif

public enum TerminalControllerEvent: Sendable {
    case transport(DataChannelEngineEvent)
    case admitted(TerminalFrame)
    case frame(TerminalFrame)
    case closed
}

/// Native-only ticket/password endpoint. The UI bridge receives only application frames.
/// A new instance (and ticket) is required after disconnect; it never replays input.
public actor TerminalControllerTransport {
    private enum CloseReason: String {
        case requested, admissionTimedOut, applicationSendFailed, verificationSendFailed, receiveFailed
        case channelClosed, peerDisconnected, peerFailed, peerClosed
    }
    #if os(macOS)
    private static let log = Logger(subsystem: "ai.nexting.mac", category: "terminal-controller")
    #endif

    private let engine: any DataChannelEngine
    private let hostID: String
    private let transportID: String
    private var handler: (@Sendable (TerminalControllerEvent) async -> Void)?
    private var ticket: Data
    private let requestID: String
    private var admissionSent = false
    private var context: [String: TerminalJSON]?
    private var challenge: TerminalFrame?
    private var closed = false
    private var admissionDeadline: Task<Void, Never>?
    private var open: Set<String> = []
    public init(hostID: String, transportID: String, ticket: Data, requestID: String = UUID().uuidString,
                engine: (any DataChannelEngine)? = nil) {
        self.hostID = hostID; self.transportID = transportID; self.ticket = ticket; self.requestID = requestID
        if let engine { self.engine = engine }
        else {
            var options = DataChannelEngineOptions(allowsVPNAdapters: false, diagnosticsDirectory: "NextingTerminal")
            options.allowedChannelLabels = [TerminalWireCodec.control, TerminalWireCodec.output]
            options.maximumMessageBytes = 16384; options.maximumBufferedBytes = 1024 * 1024
            self.engine = NativeDataChannelEngine(options: options)
        }
    }
    public func start(iceServers: [RemoteICEServer], createsChannels: Bool = false,
                      onEvent: @escaping @Sendable (TerminalControllerEvent) async -> Void) async throws {
        guard !closed, handler == nil else { throw TerminalWireError.closed }
        handler = onEvent
        admissionDeadline = Task { [weak self] in
            try? await Task.sleep(for: .seconds(30)); await self?.expireAdmission()
        }
        await engine.setEventHandler { [weak self] event in await self?.receive(event) }
        try await engine.configure(iceServers: iceServers)
        if createsChannels {
            try await engine.createChannel(TerminalWireCodec.control)
            try await engine.createChannel(TerminalWireCodec.output)
        }
    }
    public func makeDescription(type: RemoteSDPType) async throws -> RemoteSessionDescription { try await engine.makeDescription(type: type) }
    public func setRemoteDescription(_ description: RemoteSessionDescription) async throws { try await engine.setRemoteDescription(description) }
    public func addRemoteCandidate(_ candidate: RemoteICECandidate) async throws { try await engine.addRemoteCandidate(candidate) }
    public func sendApplication(_ frame: TerminalFrame) async throws {
        guard !closed, let context else { throw TerminalWireError.closed }
        try check(frame, context: context)
        try TerminalWireCodec.assertDirection(frame, senderIsController: true)
        let data = try TerminalWireCodec.encode(frame) // rejects all native-only messages from JS
        do { try await engine.send(data, label: TerminalWireCodec.channel(for: frame.type)) }
        catch { await close(.applicationSendFailed); throw error }
    }
    /// Call only from the native secure text field action; never expose this via WebView messages.
    public func submitPassword(_ password: inout Data, challengeID: String) async throws {
        defer { password.resetBytes(in: 0..<password.count); password.removeAll(keepingCapacity: false) }
        guard !closed, let context, let challenge, challenge.header["challengeId"] == .string(challengeID) else { throw TerminalWireError.contextMismatch }
        try check(challenge, context: context)
        self.challenge = nil // exactly one submission, even if send result is unknown
        var header = context
        header["type"] = .string("nativeAuthSubmit"); header["requestId"] = .string(UUID().uuidString)
        header["challengeId"] = .string(challengeID); header["lockEpoch"] = challenge.header["lockEpoch"]
        var data = try TerminalWireCodec.encode(.init(header: header, payload: password), native: true)
        defer { data.resetBytes(in: 0..<data.count) }
        do { try await engine.send(data, label: TerminalWireCodec.control) }
        catch { await close(.verificationSendFailed); throw error }
    }
    public func close() async { await close(.requested) }
    private func close(_ reason: CloseReason) async {
        guard !closed else { return }; closed = true
        #if os(macOS)
        let sessionID = UUID(uuidString: transportID)?.uuidString.lowercased() ?? "invalid"
        Self.log.notice("Remote terminal controller closing sessionId=\(sessionID, privacy: .public) reason=\(reason.rawValue, privacy: .public)")
        #endif
        ticket.resetBytes(in: 0..<ticket.count); ticket.removeAll(); context = nil; challenge = nil; open = []
        admissionDeadline?.cancel(); admissionDeadline = nil
        await engine.close(); await handler?(.closed); handler = nil
    }
    private func receive(_ event: DataChannelEngineEvent) async {
        guard !closed else { return }
        do {
            switch event {
            case .channelOpened(let label):
                guard [TerminalWireCodec.control, TerminalWireCodec.output].contains(label) else { throw TerminalWireError.invalidFrame }
                open.insert(label)
                if open.count == 2 && !admissionSent {
                    admissionSent = true
                    guard let secret = String(data: ticket, encoding: .utf8) else { throw TerminalWireError.invalidFrame }
                    let frame = TerminalFrame(header: ["v": .number(1), "type": .string("terminalAdmission"), "requestId": .string(requestID), "transportId": .string(transportID), "hostId": .string(hostID), "ticket": .string(secret)])
                    var data = try TerminalWireCodec.encode(frame, native: true)
                    defer { data.resetBytes(in: 0..<data.count); ticket.resetBytes(in: 0..<ticket.count); ticket.removeAll() }
                    try await engine.send(data, label: TerminalWireCodec.control)
                }
            case .message(let label, let data):
                let frame = try TerminalWireCodec.decode(data, channel: label)
                try TerminalWireCodec.assertDirection(frame, senderIsController: false)
                guard frame.header["hostId"] == .string(hostID), frame.header["transportId"] == .string(transportID) else { throw TerminalWireError.contextMismatch }
                if context == nil {
                    guard admissionSent, frame.type == "hello", frame.header["requestId"] == .string(requestID) else { throw TerminalWireError.contextMismatch }
                    context = frame.header.filter { ["v", "hostId", "transportId", "managerEpoch", "policyVersion", "stopGeneration"].contains($0.key) }
                    admissionDeadline?.cancel(); admissionDeadline = nil
                    await handler?(.admitted(frame))
                } else {
                    try check(frame, context: context!)
                    if frame.type == "authChallenge" { challenge = frame }
                    if ["authResult", "accessSuspended"].contains(frame.type) { challenge = nil }
                    await handler?(.frame(frame))
                }
                return // do not expose raw frames/tickets on generic engine event path
            case .channelClosed: await close(.channelClosed); return
            case .state(.disconnected): await close(.peerDisconnected); return
            case .state(.failed): await close(.peerFailed); return
            case .state(.closed): await close(.peerClosed); return
            default: break
            }
            await handler?(.transport(event))
        } catch { await close(.receiveFailed) }
    }
    private func expireAdmission() async { if context == nil { await close(.admissionTimedOut) } }
    private func check(_ frame: TerminalFrame, context: [String: TerminalJSON]) throws {
        guard context.allSatisfy({ frame.header[$0.key] == $0.value }) else { throw TerminalWireError.contextMismatch }
    }
}
