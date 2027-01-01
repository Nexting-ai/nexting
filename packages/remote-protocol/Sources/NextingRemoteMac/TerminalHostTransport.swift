#if os(macOS)
import Foundation
import NextingRemoteProtocol
import NextingRemoteWebRTC
import OSLog

/// One DTLS peer, never a PTY owner. Close only detaches its manager connection.
public actor TerminalHostTransport {
    enum CloseReason: String, Sendable {
        case hostStopped, osObservationFailed, credentialsRevoked, startupFailed
        case signalReadFailed, signalWriteFailed, signalPingFailed, signalRejected, remoteClose, remoteRestart
        case channelClosed, peerDisconnected, peerFailed, peerClosed
        case heartbeatFailed, admissionExpired, admissionFailed, controllerFrameRejected, verificationFailed
        case managerOutputRejected, outputQueueFull, outputDrainBackpressure, outputSendFailed
        case managerSendFailed, managerReplyRejected, managerReplyTimedOut, managerUnavailable
    }
    private static let log = Logger(subsystem: "ai.nexting.mac", category: "terminal-host")
    public let transportID: String
    private let accountID: String
    private let hostID: String
    private let controllerID: String
    private let managerEpoch: String
    private let manager: TerminalManagerIPC
    private let cloud: TerminalHostControlPlane
    private let engine: any DataChannelEngine
    private let session: URLSession
    private let endpoints: RemoteControlPlaneEndpoints
    private let applyPolicy: @Sendable (TerminalJSON) async throws -> Void
    private let onClosed: @Sendable (String) async -> Void
    private var socket: URLSessionWebSocketTask?
    private var signalReader: Task<Void, Never>?
    private var signalKeepaliveTask: Task<Void, Never>?
    private var admissionDeadline: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var admissionAttempted = false
    private var context: [String: TerminalJSON]?
    private var challenge: (frame: TerminalFrame, observed: TerminalOSObservation, at: TimeInterval)?
    private var verificationTask: Task<Void, Never>?
    private var closed = false
    private var outputPump: TerminalHostOutputPump?
    public init(accountID: String, hostID: String, controllerID: String, transportID: String, managerEpoch: String,
                manager: TerminalManagerIPC, cloud: TerminalHostControlPlane, session: URLSession,
                endpoints: RemoteControlPlaneEndpoints = .shared, engine: (any DataChannelEngine)? = nil,
                applyPolicy: @escaping @Sendable (TerminalJSON) async throws -> Void,
                onClosed: @escaping @Sendable (String) async -> Void) {
        self.accountID = accountID; self.hostID = hostID; self.controllerID = controllerID; self.transportID = transportID
        self.managerEpoch = managerEpoch; self.manager = manager; self.cloud = cloud; self.session = session; self.endpoints = endpoints
        self.applyPolicy = applyPolicy; self.onClosed = onClosed
        if let engine { self.engine = engine } else {
            var options = DataChannelEngineOptions(allowsVPNAdapters: false, diagnosticsDirectory: "NextingTerminal")
            options.allowedChannelLabels = [TerminalWireCodec.control, TerminalWireCodec.output]
            options.maximumMessageBytes = 16384; options.maximumBufferedBytes = 1048576
            self.engine = NativeDataChannelEngine(options: options)
        }
    }

    static func signalURL(base: URL, transportID: String) throws -> URL {
        var components = URLComponents(url: base.appendingPathComponent("/api/v1/remote/signal"), resolvingAgainstBaseURL: false)
        components?.scheme = base.scheme == "http" ? "ws" : "wss"
        components?.queryItems = [
            .init(name: "sessionId", value: transportID),
            .init(name: "role", value: "host"),
            // Both terminal peers use the Cloud-issued transport ID for signaling.
            .init(name: "generation", value: transportID),
        ]
        guard let url = components?.url else { throw TerminalWireError.invalidFrame }
        return url
    }

    public func start(signalToken: String, iceServers: [RemoteICEServer]) async throws {
        guard !closed, socket == nil else { throw TerminalWireError.closed }
        let url = try Self.signalURL(base: endpoints.baseURL, transportID: transportID)
        var request = URLRequest(url: url); request.timeoutInterval = 15
        request.setValue("Bearer \(signalToken)", forHTTPHeaderField: "Authorization")
        let socket = session.webSocketTask(with: request); socket.maximumMessageSize = 262144
        self.socket = socket; socket.resume()
        signalReader = Task { [weak self] in
            do {
                while !Task.isCancelled {
                    let value = try await socket.receive()
                    let data: Data
                    switch value { case .data(let d): data = d; case .string(let s): data = Data(s.utf8); @unknown default: throw TerminalWireError.invalidFrame }
                    await self?.signal(try RemoteSignalCodec.decode(data))
                }
            } catch { await self?.close(.signalReadFailed) }
        }
        signalKeepaliveTask = Task { [weak self] in
            do {
                try await RemoteSignalKeepalive().run {
                    try await RemoteSignalPingOperation().run {
                        socket.sendPing(pongReceiveHandler: $0)
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                await self?.close(.signalPingFailed)
            }
        }
        await engine.setEventHandler { [weak self] event in await self?.event(event) }
        try await engine.configure(iceServers: iceServers)
        try await engine.createChannel(TerminalWireCodec.control)
        try await engine.createChannel(TerminalWireCodec.output)
        let offer = try await engine.makeDescription(type: .offer)
        try await sendSignal(.description(offer))
        heartbeatTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard !Task.isCancelled else { return }
                await self?.heartbeat()
            }
        }
        admissionDeadline = Task { [weak self] in
            try? await Task.sleep(for: .seconds(30)); await self?.expireAdmission()
        }
    }
    public func managerFrame(_ frame: TerminalFrame) async {
        guard !closed, let context else { return }
        do {
            try check(frame, context: context)
            if frame.type == "authChallenge" { challenge = (frame, TerminalOSObserver.current(), ProcessInfo.processInfo.systemUptime) }
            if ["authResult", "accessSuspended"].contains(frame.type) { challenge = nil }
            if frame.type == "accessSuspended" {
                await outputPump?.discardOutput()
            }
            let bytes = try TerminalWireCodec.encode(frame)
            if outputPump == nil {
                outputPump = TerminalHostOutputPump(engine: engine) { [weak self] error in
                    switch error {
                    case TerminalWireError.backpressure: await self?.close(.outputDrainBackpressure)
                    default: await self?.close(.outputSendFailed)
                    }
                }
            }
            try await outputPump?.enqueue(bytes, channel: TerminalWireCodec.channel(for: frame.type))
        } catch TerminalWireError.backpressure {
            await close(.outputQueueFull)
        } catch {
            await close(.managerOutputRejected)
        }
    }
    public func close() async { await close(.hostStopped) }
    func close(_ reason: CloseReason, managerFrameType: String? = nil, managerError: TerminalManagerIPCError? = nil) async {
        guard !closed else { return }; closed = true
        // Only record the first trigger. The cleanup below can deliver more
        // close callbacks. Only log the validated frame type and fixed error code.
        let sessionID = UUID(uuidString: transportID)?.uuidString.lowercased() ?? "invalid"
        let managerDetail = managerFrameType.map { " managerFrameType=\($0) managerError=\(managerError?.rawValue ?? "other")" } ?? ""
        Self.log.notice("Remote terminal closing sessionId=\(sessionID, privacy: .public) reason=\(reason.rawValue, privacy: .public)\(managerDetail, privacy: .public)")
        challenge = nil; context = nil
        verificationTask?.cancel(); verificationTask = nil
        await outputPump?.close(); outputPump = nil
        signalKeepaliveTask?.cancel()
        admissionDeadline?.cancel(); heartbeatTask?.cancel(); signalReader?.cancel(); socket?.cancel(with: .goingAway, reason: nil); socket = nil
        await engine.close()
        _ = try? await manager.request(["kind": .string("disconnect"), "transportId": .string(transportID)])
        try? await cloud.setState(transportID: transportID, state: "closed")
        await onClosed(transportID)
    }
    private func heartbeat() async {
        guard !closed else { return }
        do { try await cloud.heartbeat(transportID: transportID) } catch { await close(.heartbeatFailed) }
    }
    private func expireAdmission() async { if context == nil { await close(.admissionExpired) } }
    private func sendSignal(_ message: RemoteSignalMessage) async throws {
        guard !closed, let socket else { throw TerminalWireError.closed }
        try await socket.send(.data(RemoteSignalCodec.encode(message)))
    }
    private func signal(_ message: RemoteSignalMessage) async {
        guard !closed else { return }
        do {
            switch message {
            case .description(let description): guard description.type == .answer else { throw TerminalWireError.invalidFrame }; try await engine.setRemoteDescription(description)
            case .candidate(let candidate): try await engine.addRemoteCandidate(candidate)
            case .close: await close(.remoteClose)
            case .restartRequest: await close(.remoteRestart) // fresh ticket/context, never silently carry OS grant to a new transport
            default: break
            }
        } catch { await close(.signalRejected) }
    }
    private func event(_ event: DataChannelEngineEvent) async {
        guard !closed else { return }
        do {
            switch event {
            case .localCandidate(let candidate): try await sendSignal(.candidate(candidate))
            case .message(let channel, let bytes):
                let frame = try TerminalWireCodec.decode(bytes, channel: channel, native: true)
                try TerminalWireCodec.assertDirection(frame, senderIsController: true)
                if context == nil { try await admit(frame); return }
                guard frame.type != "terminalAdmission" else { throw TerminalWireError.contextMismatch }
                try check(frame, context: context!)
                if frame.type == "nativeAuthSubmit" { try beginVerification(frame); return }
                _ = try TerminalWireCodec.encode(frame) // reject native-only before private Node IPC
                let managerFrameType = frame.type
                do {
                    try await manager.enqueue(["kind": .string("frame"), "transportId": .string(transportID), "channel": .string(channel), "bytes": .string(bytes.base64EncodedString())]) { [weak self] result in
                        guard case .failure(let error) = result else { return }
                        let reason: CloseReason
                        switch error {
                        case TerminalManagerIPCError.rejected: reason = .managerReplyRejected
                        case TerminalManagerIPCError.timeout: reason = .managerReplyTimedOut
                        default: reason = .managerUnavailable
                        }
                        Task { await self?.close(reason, managerFrameType: managerFrameType, managerError: error as? TerminalManagerIPCError) }
                    }
                } catch {
                    await close(.managerSendFailed, managerFrameType: managerFrameType, managerError: error as? TerminalManagerIPCError)
                }
            case .channelClosed: await close(.channelClosed)
            case .state(.disconnected): await close(.peerDisconnected)
            case .state(.failed): await close(.peerFailed)
            case .state(.closed): await close(.peerClosed)
            default: break
            }
        } catch {
            if case .localCandidate = event { await close(.signalWriteFailed) }
            else { await close(context == nil ? .admissionFailed : .controllerFrameRejected) }
        }
    }
    private func admit(_ frame: TerminalFrame) async throws {
        guard !admissionAttempted, frame.type == "terminalAdmission", frame.header["hostId"] == .string(hostID), frame.header["transportId"] == .string(transportID),
              let ticket = frame.header["ticket"]?.string else { throw TerminalWireError.contextMismatch }
        admissionAttempted = true // consumed at most once even when Cloud outcome is lost
        let receipt = try await cloud.consume(ticket: ticket)
        guard !closed, let body = receipt.object, let remote = body["session"]?.object,
              remote["id"] == .string(transportID), remote["hostId"] == .string(hostID), remote["userId"] == .string(accountID), remote["controllerDeviceId"] == .string(controllerID),
              remote["purpose"] == .string("terminal"), ["authorized", "signaling", "connected", "reconnecting"].contains(remote["state"]?.string ?? ""),
              remote["scopes"] == .array([.string("terminal")]), let policy = body["policy"]?.object,
              policy["managerEpoch"] == .string(managerEpoch), policy["enabled"] == .bool(true), policy["accessAllowed"] == .bool(true),
              let version = policy["policyVersion"]?.string, let generation = policy["stopGeneration"]?.string else { throw TerminalWireError.contextMismatch }
        try await applyPolicy(.object(policy))
        guard !closed else { throw TerminalWireError.closed }
        let context: [String: TerminalJSON] = ["accountId": .string(accountID), "controllerId": .string(controllerID), "hostId": .string(hostID), "transportId": .string(transportID), "managerEpoch": .string(managerEpoch), "scope": .string("terminal"), "policyVersion": .string(version), "stopGeneration": .string(generation)]
        _ = try await manager.request(["kind": .string("connect"), "context": .object(context)])
        guard !closed else { throw TerminalWireError.closed }
        self.context = context.filter { !["accountId", "controllerId", "scope"].contains($0.key) }
        self.context?["v"] = .number(1)
        var hello = self.context!; hello["type"] = .string("hello"); hello["requestId"] = frame.header["requestId"]
        hello["capabilities"] = .array(TerminalWireCodec.capabilities.map(TerminalJSON.string))
        let bytes = try TerminalWireCodec.encode(.init(header: hello))
        try await engine.send(bytes, label: TerminalWireCodec.control)
        admissionDeadline?.cancel()
        try? await cloud.setState(transportID: transportID, state: "connected")
    }
    private func beginVerification(_ frame: TerminalFrame) throws {
        guard verificationTask == nil, let challenge, frame.header["challengeId"] == challenge.frame.header["challengeId"], frame.header["lockEpoch"] == challenge.frame.header["lockEpoch"],
              ProcessInfo.processInfo.systemUptime - challenge.at < 60 else { throw TerminalWireError.contextMismatch }
        self.challenge = nil
        let expected = challenge.observed
        verificationTask = Task { [weak self] in
            do { try await self?.verify(frame, expected: expected) } catch { await self?.close(.verificationFailed) }
            await self?.verificationFinished()
        }
    }
    private func verificationFinished() { verificationTask = nil }
    private func verify(_ frame: TerminalFrame, expected: TerminalOSObservation) async throws {
        // Directory calls are synchronous; keep policy/OS actor queues responsive.
        let outcome = await Task.detached(priority: .userInitiated) {
            var password = frame.payload
            return TerminalLocalPasswordVerifier().verify(password: &password, expected: expected)
        }.value
        guard !closed else { throw TerminalWireError.closed }
        let current = TerminalOSObserver.current()
        let valid = current.available && current.owner == expected.owner && current.session == expected.session && current.lock == expected.lock
        _ = try await manager.request(["kind": .string("nativeAuthResult"), "transportId": .string(transportID), "challengeId": frame.header["challengeId"]!,
                                       "outcome": .string(valid && outcome == .success ? "success" : outcome == .unsupported ? "unsupported" : "invalid")])
    }
    private func check(_ frame: TerminalFrame, context: [String: TerminalJSON]) throws {
        guard context.allSatisfy({ frame.header[$0.key] == $0.value }) else { throw TerminalWireError.contextMismatch }
    }
}
#endif
