import Foundation
import Testing

@testable import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

@Test
func loopbackUdpPunchPacketIsWritableWithoutRelay() throws {
    let left = try RemoteUdpSocket.bind()
    let right = try RemoteUdpSocket.bind()
    defer {
        left.close()
        right.close()
    }
    let token = Data((0..<16).map { $0 })
    try left.send(
        RemoteNatPunchPacket.encodeRequest(token: token),
        host: "127.0.0.1",
        port: right.localPort
    )
    let incoming = try #require(try right.receive(timeoutMs: 500))
    let parsed = try #require(RemoteNatPunchPacket.decode(incoming.0))
    #expect(parsed.kind == .request)
    try right.send(
        RemoteNatPunchPacket.encodeResponse(token: parsed.token),
        host: incoming.1,
        port: incoming.2
    )
    let reply = try #require(try left.receive(timeoutMs: 500))
    let response = try #require(RemoteNatPunchPacket.decode(reply.0))
    #expect(response.kind == .response)
    #expect(response.token == token)
}

@Test
func udpReuseBindSharesTheWebRTCHostPort() throws {
    let first = try RemoteUdpSocket.bind()
    defer { first.close() }
    let mirror = try RemoteUdpSocket.bind(port: first.localPort)
    defer { mirror.close() }
    #expect(mirror.localPort == first.localPort)
}

@Test
func punchProbeUsesStunUrlsAndNeverTurn() {
    let urls = RemoteNatPunchProbe.stunURLs(
        from: [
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
    #expect(urls == ["stun:stun.cloudflare.com:3478"])
    #expect(urls.allSatisfy { $0.lowercased().hasPrefix("stun:") })
}

/// Regression: with every STUN sample lost (weak-net case) the profile has
/// localPort == 0 and the payload fails wire validation. Sending it threw
/// inside the controller's sendSignal, which tore the whole session down
/// seconds before the host's offer arrived. The probe must stay silent.
@Test
func stunBlackholeSkipsPayloadSend() async {
    let sent = RemoteNatPunchSentProbe()
    let probe = RemoteNatPunchProbe(
        generation: RemoteConnectionGeneration(rawValue: "nat-punch-test-blackhole"),
        stunURLs: ["stun:127.0.0.1:9"],
        sendPayload: { payload in
            await sent.record(payload)
        }
    )
    await probe.start()
    await probe.stop()
    #expect(await sent.count == 0)
}

/// A single answered STUN sample makes the advertisement valid: the payload
/// goes out and must pass the same wire validation the controller applies.
@Test
func answeredStunSampleSendsWireValidPayload() async throws {
    let server = try RemoteUdpSocket.bind()
    defer { server.close() }
    let serverTask = Task {
        guard let incoming = try? server.receive(timeoutMs: 5_000) else { return }
        let request = incoming.0
        guard request.count >= 20 else { return }
        let transactionId = request.subdata(in: 8..<20)
        let response = xorMappedResponse(
            transactionId: transactionId,
            address: (127, 0, 0, 1),
            port: 49_036
        )
        try? server.send(response, host: incoming.1, port: incoming.2)
    }
    let sent = RemoteNatPunchSentProbe()
    let probe = RemoteNatPunchProbe(
        generation: RemoteConnectionGeneration(rawValue: "nat-punch-test-answered"),
        stunURLs: ["stun:127.0.0.1:\(server.localPort)"],
        sendPayload: { payload in
            await sent.record(payload)
        }
    )
    await probe.start()
    await serverTask.value
    await probe.stop()
    let payloads = await sent.payloads
    let payload = try #require(payloads.first)
    #expect(payload.profile.localPort > 0)
    #expect(throws: Never.self) {
        try RemoteSignalCodec.encode(.natPunch(payload))
    }
}

private func xorMappedResponse(
    transactionId: Data,
    address: (UInt8, UInt8, UInt8, UInt8),
    port: UInt16
) -> Data {
    let cookie: [UInt8] = [0x21, 0x12, 0xa4, 0x42]
    var value = Data([0x00, 0x01])
    value.append(UInt8((port >> 8) & 0xff) ^ cookie[0])
    value.append(UInt8(port & 0xff) ^ cookie[1])
    value.append(address.0 ^ cookie[0])
    value.append(address.1 ^ cookie[1])
    value.append(address.2 ^ cookie[2])
    value.append(address.3 ^ cookie[3])
    var data = Data([0x01, 0x01, 0x00, 0x0c])
    data.append(contentsOf: cookie)
    data.append(transactionId)
    data.append(contentsOf: [0x00, 0x20, 0x00, 0x08])
    data.append(value)
    return data
}

private actor RemoteNatPunchSentProbe {
    private(set) var payloads: [RemoteNatPunchPayload] = []

    var count: Int { payloads.count }

    func record(_ payload: RemoteNatPunchPayload) {
        payloads.append(payload)
    }
}

@Test
func auxiliaryPunchMustNotStealPacketsFromTheMediaPort() async throws {
    let media = try RemoteUdpSocket.bind()
    let sender = try RemoteUdpSocket.bind()
    let stun = try RemoteUdpSocket.bind()
    defer { media.close(); sender.close(); stun.close() }
    let serverTask = Task.detached {
        guard let request = try stun.receive(timeoutMs: 2_000), request.0.count >= 20 else { return }
        try stun.send(xorMappedResponse(transactionId: request.0.subdata(in: 8..<20),
            address: (127, 0, 0, 1), port: 49_036), host: request.1, port: request.2)
    }
    let sent = RemoteNatPunchSentProbe()
    let probe = RemoteNatPunchProbe(
        generation: .init(rawValue: "media-port-ownership"),
        stunURLs: ["stun:127.0.0.1:\(stun.localPort)"],
        sendPayload: { await sent.record($0) }
    )
    await probe.seedIcePorts([media.localPort])
    await probe.start()
    try await serverTask.value
    #expect(await sent.count == 1)
    let packet = Data("media-port-owner".utf8)
    try sender.send(packet, host: "127.0.0.1", port: media.localPort)
    let received = try media.receive(timeoutMs: 200)
    await probe.stop()
    #expect(received?.0 == packet, "Auxiliary traversal must leave incoming media/check packets on their original socket")
}

@Test
func lostStunResponsesDoNotBlockCandidateBookkeeping() async throws {
    let blackhole = try RemoteUdpSocket.bind()
    defer { blackhole.close() }
    let probe = RemoteNatPunchProbe(generation: .init(rawValue: "nonblocking-stun"),
        stunURLs: ["stun:127.0.0.1:\(blackhole.localPort)"], sendPayload: { _ in })
    let started = Task { await probe.start() }
    // The first request proves the probe is inside its response wait.
    let received = await Task.detached { try? blackhole.receive(timeoutMs: 2_000) }.value
    try #require(received != nil)
    let begin = ContinuousClock.now
    await probe.noteIcePort(blackhole.localPort)
    let elapsedMs = Int((ContinuousClock.now - begin) / .milliseconds(1))
    await probe.stop()
    await started.value
    await probe.stop()
    print("NAT_BOOKKEEPING elapsed_ms=\(elapsedMs)")
    #expect(elapsedMs < 200, "Lost diagnostic STUN responses must not hold the ICE event queue")
}

@Test
func stoppingAStunWaitCannotTearDownItsReplacement() async throws {
    let server = try RemoteUdpSocket.bind()
    let media = try RemoteUdpSocket.bind()
    defer { server.close(); media.close() }
    let sent = RemoteNatPunchSentProbe()
    let probe = RemoteNatPunchProbe(generation: .init(rawValue: "stun-replacement"),
        stunURLs: ["stun:127.0.0.1:\(server.localPort)"], sendPayload: { await sent.record($0) })
    let oldStart = Task { await probe.start() }
    let oldRequest = await Task.detached { try? server.receive(timeoutMs: 2_000) }.value
    try #require(oldRequest != nil)
    await probe.stop()
    await probe.seedIcePorts([media.localPort])
    let newStart = Task { await probe.start() }
    let newRequest = await Task.detached { try? server.receive(timeoutMs: 2_000) }.value
    let request = try #require(newRequest)
    try server.send(xorMappedResponse(transactionId: request.0.subdata(in: 8..<20),
        address: (127, 0, 0, 1), port: 49_036), host: request.1, port: request.2)
    await oldStart.value
    await newStart.value
    #expect(await sent.count == 1)
    await probe.stop()
}

/// Exercise the actual UDP/signaling feedback loop, not just packet encoding.
@Test
func pairedPunchProbesDoNotAmplifyObservationsIntoSignaling() async throws {
    let stun = try RemoteUdpSocket.bind()
    defer { stun.close() }
    let server = Task.detached {
        for _ in 0..<2 {
            guard let request = try stun.receive(timeoutMs: 4_000), request.0.count >= 20 else { return }
            try stun.send(xorMappedResponse(transactionId: request.0.subdata(in: 8..<20),
                address: (127, 0, 0, 1), port: request.2), host: request.1, port: request.2)
        }
    }
    let pair = NatPunchPairRecorder()
    let left = RemoteNatPunchProbe(generation: .init(rawValue: "paired-punch"),
        stunURLs: ["stun:127.0.0.1:\(stun.localPort)"],
        sendPayload: { await pair.forward($0, fromLeft: true) },
        onObserved: { host, port in await pair.observed(host, port, fromLeft: true) })
    let right = RemoteNatPunchProbe(generation: .init(rawValue: "paired-punch"),
        stunURLs: ["stun:127.0.0.1:\(stun.localPort)"],
        sendPayload: { await pair.forward($0, fromLeft: false) },
        onObserved: { host, port in await pair.observed(host, port, fromLeft: false) })
    await pair.connect(left, right)
    async let a: Void = left.start()
    async let b: Void = right.start()
    _ = await (a, b)
    try await server.value
    try await Task.sleep(for: .milliseconds(800))
    await left.stop()
    await right.stop()
    let counts = await pair.finish()
    print("NAT_PAIR payloads=\(counts.0) observations=\(counts.1) unique=\(counts.2)")
    #expect(counts.0 <= 2 + counts.2, "A UDP observation must not start an unbounded signaling/punch cycle")
    #expect(counts.2 >= 2 && counts.1 == counts.2 && counts.1 <= 64, "Each peer endpoint enters ICE exactly once, even after retransmissions")
}

private actor NatPunchPairRecorder {
    private var left: RemoteNatPunchProbe?
    private var right: RemoteNatPunchProbe?
    private var payloads = 0
    private var observations = 0
    private var endpoints: Set<String> = []
    func connect(_ left: RemoteNatPunchProbe, _ right: RemoteNatPunchProbe) {
        self.left = left; self.right = right
    }
    func forward(_ payload: RemoteNatPunchPayload, fromLeft: Bool) async {
        payloads += 1
        // Bound the unfixed regression itself; production must stop far earlier.
        guard payloads <= 100 else { return }
        await (fromLeft ? right : left)?.receiveRemote(payload)
    }
    func observed(_ host: String, _ port: UInt16, fromLeft: Bool) {
        observations += 1
        endpoints.insert("\(fromLeft):\(host):\(port)")
    }
    func finish() -> (Int, Int, Int) {
        left = nil; right = nil
        return (payloads, observations, endpoints.count)
    }
}

@Test
func incomingPunchAfterLostStunCannotSendAnInvalidAdvertisement() async throws {
    let blackhole = try RemoteUdpSocket.bind()
    let sender = try RemoteUdpSocket.bind()
    defer { blackhole.close(); sender.close() }
    let sent = RemoteNatPunchSentProbe()
    let probe = RemoteNatPunchProbe(generation: .init(rawValue: "no-stun-incoming"),
        stunURLs: ["stun:127.0.0.1:\(blackhole.localPort)"], sendPayload: { await sent.record($0) })
    let start = Task { await probe.start() }
    let request = await Task.detached { try? blackhole.receive(timeoutMs: 2_000) }.value
    let address = try #require(request)
    await start.value
    let token = Data(repeating: 42, count: 16)
    for _ in 0..<3 {
        try sender.send(RemoteNatPunchPacket.encodeRequest(token: token), host: address.1, port: address.2)
        let response = await Task.detached { try? sender.receive(timeoutMs: 1_000) }.value
        #expect(response.flatMap { RemoteNatPunchPacket.decode($0.0) }?.token == token,
                "Retransmitted requests still receive a direct UDP response")
    }
    await probe.stop()
    #expect(await sent.count == 0, "No STUN mapping means localPort=0, even after incoming traffic")
}

@Test
func repeatedRemotePayloadsUseOnlyThreePacedPunchRounds() async throws {
    let stun = try RemoteUdpSocket.bind()
    let receiver = try RemoteUdpSocket.bind()
    defer { stun.close(); receiver.close() }
    let server = Task.detached {
        guard let request = try stun.receive(timeoutMs: 3_000), request.0.count >= 20 else { return }
        try stun.send(xorMappedResponse(transactionId: request.0.subdata(in: 8..<20),
            address: (127, 0, 0, 1), port: request.2), host: request.1, port: request.2)
    }
    let probe = RemoteNatPunchProbe(generation: .init(rawValue: "replayed-payload"),
        stunURLs: ["stun:127.0.0.1:\(stun.localPort)"], sendPayload: { _ in })
    await probe.start()
    try await server.value
    let remote = RemoteNatPunchPayload(generation: "replayed-payload",
        profile: .init(kind: .cone, mappedAddress: "127.0.0.1", mappedPorts: [receiver.localPort], localPort: receiver.localPort),
        extraMappedPorts: [], token: String(repeating: "ab", count: 16))
    for _ in 0..<100 { await probe.receiveRemote(remote) }
    // Deliberately don't answer the initial UDP round: retries must be paced
    // and independent from a new signaling advertisement.
    try await Task.sleep(for: .milliseconds(750))
    var packets = 0
    while try receiver.receive(timeoutMs: 0) != nil { packets += 1 }
    await probe.stop()
    // One primary + eight unknown-NAT sockets, each with exactly three sends.
    #expect(packets == 27, "Replayed signaling must not multiply UDP bursts")
}

@Test func sessionProbeCannotShareTheBackgroundKeepaliveReader() async throws {
    await RemotePersistentStun.shared.start()
    var prewarm: RemoteUdpSocket?
    for _ in 0..<100 {
        prewarm = await RemotePersistentStun.shared.borrowSocket()
        if prewarm != nil { break }
        try await Task.sleep(for: .milliseconds(10))
    }
    let backgroundSocket = try #require(prewarm)
    let stun = try RemoteUdpSocket.bind()
    defer { stun.close() }
    let server = Task.detached { () throws -> UInt16? in
        guard let request = try stun.receive(timeoutMs: 2_000), request.0.count >= 20 else { return nil }
        try stun.send(xorMappedResponse(transactionId: request.0.subdata(in: 8..<20),
            address: (127, 0, 0, 1), port: request.2), host: request.1, port: request.2)
        return request.2
    }
    let sent = RemoteNatPunchSentProbe()
    let probe = RemoteNatPunchProbe(generation: .init(rawValue: "exclusive-stun-reader"),
        stunURLs: ["stun:127.0.0.1:\(stun.localPort)"], sendPayload: { await sent.record($0) })
    await probe.start()
    let sourcePort = try await server.value
    await probe.stop()
    #expect(sourcePort != nil && sourcePort != backgroundSocket.localPort)
    #expect(await sent.count == 1)
}
