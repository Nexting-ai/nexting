import Foundation
import NextingRemoteProtocol
import Security

public actor RemoteNatPunchProbe {
    public static func stunURLs(from iceServers: [RemoteICEServer]) -> [String] {
        RemoteIceServerPolicy.directOnly(iceServers).flatMap(\.urls)
    }

    private let generation: RemoteConnectionGeneration
    private let stunURLs: [String]
    private let sendPayload: @Sendable (RemoteNatPunchPayload) async -> Void
    private let onObserved: (@Sendable (String, UInt16) async -> Void)?
    private var sockets: [RemoteUdpSocket] = []
    private var exchange: RemoteNatPunchExchange?
    private var pendingRemote: RemoteNatPunchPayload?
    private var icePorts: [UInt16] = []
    private var sendMirrors: [RemoteUdpSocket] = []
    private var running = false
    private var runID = UUID()
    private var receiveTask: Task<Void, Never>?
    private var punchTasks: [Task<Void, Never>] = []
    private struct Endpoint: Hashable { let host: String; let port: UInt16 }
    private var punchedEndpoints: Set<Endpoint> = []
    private var observedEndpoints: Set<Endpoint> = []

    public init(
        generation: RemoteConnectionGeneration,
        stunURLs: [String],
        sendPayload: @escaping @Sendable (RemoteNatPunchPayload) async -> Void,
        onObserved: (@Sendable (String, UInt16) async -> Void)? = nil
    ) {
        self.generation = generation
        self.stunURLs = stunURLs
        self.sendPayload = sendPayload
        self.onObserved = onObserved
    }

    public func noteIcePort(_ port: UInt16) {
        guard port > 0, icePorts.count < 8, !icePorts.contains(port) else { return }
        icePorts.append(port)
    }

    public func seedIcePorts(_ ports: [UInt16]) {
        for port in ports { noteIcePort(port) }
    }

    public func start() async {
        guard !running else { return }
        let endpoints = stunURLs.compactMap(RemoteStunBinding.udpEndpoint(from:)).prefix(3)
        guard !endpoints.isEmpty else { return }
        running = true
        let runID = UUID()
        self.runID = runID
        do {
            // A session owns its receive socket. Sharing the host's keepalive
            // socket lets either reader consume the other's STUN/punch reply,
            // and lets concurrent sessions steal each other's observations.
            let primary = try RemoteUdpSocket.bind()
            sockets = [primary]
            var samples: [RemoteNatMappedSample] = []
            for endpoint in endpoints {
                if let sample = try await stunSample(socket: primary, endpoint: endpoint, runID: runID) {
                    samples.append(sample)
                }
                try checkRunning(runID)
            }
            let profile = RemoteNatClassifier.profile(from: samples)
            let extraCount = RemoteNatPunchPlanner.extraSocketCount(for: profile.kind)
            for _ in 0..<extraCount {
                sockets.append(try RemoteUdpSocket.bind())
            }
            if icePorts.isEmpty {
                for _ in 0..<15 {
                    try await Task.sleep(for: .milliseconds(100))
                    try checkRunning(runID)
                    if !icePorts.isEmpty { break }
                }
            }
            for port in icePorts {
                if let mirror = try? RemoteUdpSocket.bind(port: port) {
                    sendMirrors.append(mirror)
                }
            }
            var token = Data(count: RemoteNatPunchPacket.tokenLength)
            token.withUnsafeMutableBytes { bytes in
                guard let base = bytes.baseAddress else { return }
                _ = SecRandomCopyBytes(kSecRandomDefault, RemoteNatPunchPacket.tokenLength, base)
            }
            let exchange = RemoteNatPunchExchange(
                generation: generation.rawValue,
                profile: profile,
                extraMappedPorts: icePorts,
                token: token
            )
            self.exchange = exchange
            record(
                kind: "natPunch",
                fields: [
                    "phase": "local",
                    "natKind": profile.kind.rawValue,
                    "mappedPorts": profile.mappedPorts.map(String.init).joined(separator: ","),
                    "extraSockets": String(extraCount),
                    "icePorts": icePorts.map(String.init).joined(separator: ","),
                    "mirrors": String(sendMirrors.count),
                ]
            )
            // Zero usable STUN samples leaves localPort == 0, which fails
            // wire validation; a throw here lands in the caller's session
            // teardown path. An empty advertisement is useless to the peer
            // anyway (nothing to punch back to), so skip the send but keep
            // the receive loop: the peer's payload can still let us punch.
            if profile.localPort > 0 {
                await sendPayload(exchange.payload())
                try checkRunning(runID)
            } else {
                record(kind: "natPunch", fields: ["phase": "payloadSkipped"])
            }
            if let pendingRemote {
                self.pendingRemote = nil
                await sendPunch(remote: pendingRemote)
                try checkRunning(runID)
            }
            receiveTask = Task { await receiveLoop(runID: runID) }
        } catch {
            guard self.runID == runID else { return }
            record(kind: "natPunch", fields: ["phase": "startFailed"])
            stop()
        }
    }

    public func receiveRemote(_ payload: RemoteNatPunchPayload) async {
        guard payload.generation == generation.rawValue else { return }
        if exchange == nil {
            pendingRemote = payload
            return
        }
        await sendPunch(remote: payload)
    }

    public func stop() {
        running = false
        runID = UUID()
        receiveTask?.cancel()
        receiveTask = nil
        punchTasks.forEach { $0.cancel() }
        punchTasks = []
        punchedEndpoints = []
        observedEndpoints = []
        sockets.forEach { $0.close() }
        sockets = []
        sendMirrors.forEach { $0.close() }
        sendMirrors = []
        exchange = nil
        pendingRemote = nil
    }

    private func sendPunch(remote: RemoteNatPunchPayload) async {
        guard running, let exchange else { return }
        // Payloads can be replayed or carry alternating observed ports. Admit
        // each target once per run; a reply must never trigger another burst.
        let datagrams = exchange.datagramsToSend(remote: remote).filter {
            punchedEndpoints.count < RemoteNatPunchPlanner.maximumTargets
                && punchedEndpoints.insert(Endpoint(host: $0.host, port: $0.port)).inserted
        }
        guard !datagrams.isEmpty else { return }
        record(
            kind: "natPunch",
            fields: [
                "phase": "send",
                "remoteKind": remote.profile.kind.rawValue,
                "targets": String(datagrams.count),
            ]
        )
        sendDatagrams(datagrams)
        let expectedRun = runID
        punchTasks.append(Task { [weak self] in
            // Two paced retries tolerate a lost UDP packet without depending
            // on the old signaling feedback loop for retransmission.
            for _ in 0..<2 {
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                guard let self else { return }
                await self.retryDatagrams(datagrams, runID: expectedRun)
            }
        })
    }

    private func retryDatagrams(_ datagrams: [RemoteNatPunchDatagram], runID: UUID) {
        guard running, self.runID == runID else { return }
        sendDatagrams(datagrams)
    }

    private func sendDatagrams(_ datagrams: [RemoteNatPunchDatagram]) {
        for socket in sockets + sendMirrors {
            for datagram in datagrams {
                try? socket.send(datagram.data, host: datagram.host, port: datagram.port)
            }
        }
    }

    private func receiveLoop(runID: UUID) async {
        while running, self.runID == runID, !Task.isCancelled {
            var gotPacket = false
            for socket in sockets {
                guard running, self.runID == runID else { return }
                // Never park this actor once per socket. ICE bookkeeping and
                // incoming signaling also call it during cold establishment.
                if let packet = try? socket.receive(timeoutMs: 0) {
                    gotPacket = true
                    await handleIncoming(packet.0, host: packet.1, port: packet.2, socket: socket, runID: runID)
                }
            }
            if !gotPacket {
                try? await Task.sleep(for: .milliseconds(20))
            } else {
                await Task.yield()
            }
        }
    }

    private func handleIncoming(
        _ data: Data,
        host: String,
        port: UInt16,
        socket: RemoteUdpSocket,
        runID: UUID
    ) async {
        if let mapped = RemoteStunBinding.mappedAddress(
            from: data,
            transactionId: data.count >= 20 ? data.subdata(in: 8..<20) : Data()
        ) {
            _ = mapped
            return
        }
        guard var exchange else { return }
        let event = exchange.handleIncoming(data, host: host, port: port)
        self.exchange = exchange
        switch event {
        case .ignore:
            break
        case .sendResponse(let host, let port, let data):
            // Always answer a retransmitted request, but advertise/insert a
            // discovered endpoint only once. Bound even an older noisy peer.
            try? socket.send(data, host: host, port: port)
            guard admitObservation(host: host, port: port) else { return }
            record(
                kind: "natPunch",
                fields: [
                    "phase": "observed",
                    "peerHost": host,
                    "peerPort": String(port),
                ]
            )
            if exchange.profile.localPort > 0 {
                await sendPayload(exchange.payload())
            }
            guard running, self.runID == runID else { return }
            await onObserved?(host, port)
        case .established(let host, let port):
            guard admitObservation(host: host, port: port) else { return }
            record(
                kind: "natPunch",
                fields: [
                    "phase": "established",
                    "peerPort": String(port),
                    "peerHost": host,
                ]
            )
            await onObserved?(host, port)
        }
    }

    private func admitObservation(host: String, port: UInt16) -> Bool {
        observedEndpoints.count < RemoteNatPunchPlanner.maximumTargets
            && observedEndpoints.insert(Endpoint(host: host, port: port)).inserted
    }

    private func stunSample(
        socket: RemoteUdpSocket,
        endpoint: (host: String, port: UInt16),
        runID: UUID
    ) async throws -> RemoteNatMappedSample? {
        var transactionId = Data(count: RemoteStunBinding.transactionIdLength)
        transactionId.withUnsafeMutableBytes { bytes in
            guard let base = bytes.baseAddress else { return }
            _ = SecRandomCopyBytes(
                kSecRandomDefault,
                RemoteStunBinding.transactionIdLength,
                base
            )
        }
        try socket.send(
            RemoteStunBinding.request(transactionId: transactionId),
            host: endpoint.host,
            port: endpoint.port
        )
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(800))
        while ContinuousClock.now < deadline {
            try checkRunning(runID)
            if let packet = try socket.receive(timeoutMs: 0),
                let mapped = RemoteStunBinding.mappedAddress(
                    from: packet.0,
                    transactionId: transactionId
                )
            {
                return .init(
                    destinationHost: endpoint.host,
                    mappedAddress: mapped.address,
                    mappedPort: mapped.port,
                    localPort: socket.localPort
                )
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        return nil
    }

    private func checkRunning(_ runID: UUID) throws {
        try Task.checkCancellation()
        guard running, self.runID == runID else { throw CancellationError() }
    }

    private func record(kind: String, fields: [String: String]) {
        _ = WebRTCIceDiagnosticJournal().append(
            .init(kind: kind, fields: fields),
            peer: "nat-punch",
            generation: generation.rawValue
        )
    }
}
