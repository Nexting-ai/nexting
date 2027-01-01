import Foundation
import Network
import Testing
@testable import NextingRemoteProtocol

private final class ResumeOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false
    func claim() -> Bool {
        lock.withLock {
            defer { claimed = true }
            return !claimed
        }
    }
}

/// Loopback WebSocket server that, like Cloud's signaling route, writes a data
/// frame (`signalDeliveryReady`) as soon as a socket is accepted.
private final class FrameFirstWebSocketServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "remote-signal-pong-ordering")
    private let lock = NSLock()
    private var connections: [NWConnection] = []

    init() throws {
        let parameters = NWParameters.tcp
        let webSocket = NWProtocolWebSocket.Options()
        webSocket.autoReplyPing = true
        parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] connection in
            self?.accept(connection)
        }
    }

    func start() async throws -> UInt16 {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UInt16, Error>) in
            let once = ResumeOnce()
            listener.stateUpdateHandler = { [listener] state in
                let result: Result<UInt16, Error>?
                switch state {
                case .ready: result = listener.port.map { .success($0.rawValue) }
                case .failed(let error): result = .failure(error)
                default: result = nil
                }
                if let result, once.claim() { continuation.resume(with: result) }
            }
            listener.start(queue: queue)
        }
    }

    func stop() {
        listener.cancel()
        lock.withLock { connections.forEach { $0.cancel() } }
    }

    private func accept(_ connection: NWConnection) {
        lock.withLock { connections.append(connection) }
        connection.stateUpdateHandler = { state in
            guard case .ready = state else { return }
            let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
            let context = NWConnection.ContentContext(identifier: "frame", metadata: [metadata])
            connection.send(
                content: Data(#"{"type":"signalDeliveryReady"}"#.utf8),
                contentContext: context, isComplete: true, completion: .idempotent
            )
            Self.drain(connection)
        }
        connection.start(queue: queue)
    }

    private static func drain(_ connection: NWConnection) {
        connection.receiveMessage { _, _, _, error in
            if error == nil { drain(connection) }
        }
    }
}

private func ping(_ task: URLSessionWebSocketTask, timeout: Duration) async throws {
    try await RemoteSignalPingOperation(timeout: timeout).run { completion in
        task.sendPing { completion($0) }
    }
}

/// Root cause of a seven minute host signaling outage: the host's
/// recovery awaited a ping before its first `receive()`. URLSession delivers
/// a pong only to a pending reader, after earlier frames, so every recovered
/// socket failed its 5-second probe and was discarded.
@Test(.timeLimit(.minutes(1)))
func aProbeAwaitedBeforeReadingNeverSeesItsPongButAConcurrentProbeDoes() async throws {
    let server = try FrameFirstWebSocketServer()
    defer { server.stop() }
    let port = try await server.start()
    let url = try #require(URL(string: "ws://127.0.0.1:\(port)/"))
    let session = URLSession(configuration: .ephemeral)
    defer { session.invalidateAndCancel() }

    let blocked = session.webSocketTask(with: url)
    blocked.resume()
    await #expect(throws: RemoteSignalPingError.timedOut) {
        try await ping(blocked, timeout: .seconds(2))
    }
    blocked.cancel(with: .goingAway, reason: nil)

    // Recovery order after the fix: the reader is pending while the immediate
    // keepalive probe runs beside it.
    let recovered = session.webSocketTask(with: url)
    recovered.resume()
    let reader = Task { try await recovered.receive() }
    try await ping(recovered, timeout: .seconds(5))
    _ = try await reader.value
    recovered.cancel(with: .normalClosure, reason: nil)
}
