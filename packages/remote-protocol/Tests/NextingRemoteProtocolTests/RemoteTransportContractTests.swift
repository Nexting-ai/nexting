import Testing
@testable import NextingRemoteProtocol

private actor RecordingTransport: RemoteTransport {
    struct Sent: Equatable, Sendable {
        let sequence: UInt64
        let delivery: RemoteInputDelivery
    }

    private(set) var configurations: [RemoteTransportConfiguration] = []
    private(set) var sent: [Sent] = []
    private(set) var closeCount = 0

    func connect(_ configuration: RemoteTransportConfiguration) async throws {
        configurations.append(configuration)
    }

    func send(
        _ event: RemoteInputEvent,
        delivery: RemoteInputDelivery
    ) async throws {
        sent.append(.init(sequence: event.sequence, delivery: delivery))
    }

    func close() async {
        closeCount += 1
    }
}

private struct FailingTransport: RemoteTransport {
    func connect(_ configuration: RemoteTransportConfiguration) async throws {
        throw RemoteTransportError.adapterUnavailable
    }

    func send(
        _ event: RemoteInputEvent,
        delivery: RemoteInputDelivery
    ) async throws {}

    func close() async {}
}

@Test
func reliableStateNeverUsesDisposableMovementDelivery() async throws {
    let transport = RecordingTransport()
    let session = RemoteTransportSession(transport: transport)
    _ = try await session.connect(
        sessionId: "session-a",
        role: .controller,
        iceServers: []
    )

    try await session.send(
        .pointerMove(sequence: 1, dx: 4, dy: 5)
    )
    try await session.send(
        .button(sequence: 2, button: .left, isDown: true)
    )

    #expect(
        await transport.sent == [
            .init(sequence: 1, delivery: .disposableUnordered),
            .init(sequence: 2, delivery: .reliableOrdered),
        ]
    )
}

@Test
func reconnectGenerationRejectsStaleEventsAndRecordsPathChanges() async throws {
    let transport = RecordingTransport()
    let session = RemoteTransportSession(transport: transport)
    let old = RemoteConnectionGeneration(rawValue: "old")
    let current = RemoteConnectionGeneration(rawValue: "current")
    _ = try await session.connect(
        sessionId: "session-a",
        role: .controller,
        iceServers: [],
        generation: old
    )
    _ = try await session.connect(
        sessionId: "session-a",
        role: .controller,
        iceServers: [],
        generation: current
    )

    #expect(
        await !session.accept(
            .init(generation: old, kind: .pathChanged, path: .lan)
        )
    )
    #expect(
        await session.accept(
            .init(generation: current, kind: .pathChanged, path: .relay)
        )
    )
    #expect(await session.acceptedEvents.map(\.path) == [.relay])
}

@Test
func closeIsIdempotent() async throws {
    let transport = RecordingTransport()
    let session = RemoteTransportSession(transport: transport)
    _ = try await session.connect(
        sessionId: "session-a",
        role: .host,
        iceServers: []
    )

    await session.close()
    await session.close()

    #expect(await session.closeCount == 1)
    #expect(await transport.closeCount == 1)
}

@Test
func failedConnectLeavesSessionClosed() async {
    let session = RemoteTransportSession(transport: FailingTransport())
    do {
        _ = try await session.connect(
            sessionId: "session-a",
            role: .host,
            iceServers: []
        )
        Issue.record("connect unexpectedly succeeded")
    } catch {
        #expect(error as? RemoteTransportError == .adapterUnavailable)
    }

    do {
        try await session.send(
            .pointerMove(sequence: 1, dx: 1, dy: 1)
        )
        Issue.record("send unexpectedly succeeded")
    } catch {
        #expect(error as? RemoteTransportError == .closed)
    }
}
