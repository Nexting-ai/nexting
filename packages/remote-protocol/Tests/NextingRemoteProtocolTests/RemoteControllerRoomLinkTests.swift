import Foundation
import Testing
@testable import NextingRemoteProtocol

private final class LinkTestSocket: RemoteSignalSocket, @unchecked Sendable {
    let lock = NSLock()
    private var pending: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?
    private var queue: [URLSessionWebSocketTask.Message] = []
    private(set) var sent: [[String: Any]] = []
    private(set) var cancelled = false
    private(set) var resumed = false
    func resume() { lock.withLock { resumed = true } }
    func cancel(with: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        lock.withLock { cancelled = true; pending?.resume(throwing: URLError(.cancelled)); pending = nil }
    }
    func receive() async throws -> URLSessionWebSocketTask.Message {
        try await withCheckedThrowingContinuation { continuation in
            lock.withLock {
                if cancelled { continuation.resume(throwing: URLError(.cancelled)) }
                else if !queue.isEmpty { continuation.resume(returning: queue.removeFirst()) }
                else { pending = continuation }
            }
        }
    }
    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        guard case .data(let data) = message,
              let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        lock.withLock { sent.append(value) }
    }
    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) { pongReceiveHandler(nil) }
    func deliver(_ value: [String: Any]) throws {
        let message = URLSessionWebSocketTask.Message.data(try JSONSerialization.data(withJSONObject: value))
        lock.withLock {
            if let pending { self.pending = nil; pending.resume(returning: message) } else { queue.append(message) }
        }
    }
    var isCancelled: Bool { lock.withLock { cancelled } }
    var sentTypes: [String] { lock.withLock { sent.compactMap { $0["type"] as? String } } }
}

private final class RequestLog: @unchecked Sendable {
    private let lock = NSLock()
    private var urls: [URL] = []
    func record(_ url: URL?) { lock.withLock { if let url { urls.append(url) } } }
    var all: [URL] { lock.withLock { urls } }
}

private let roomID = "6F9619FF-8B86-D011-B42D-00C04FC964FF"
private let request: @Sendable () async throws -> URLRequest = {
    URLRequest(url: URL(string: "wss://api.example/api/v1/remote/rooms/signal?generation=g")!)
}

private func readyLink(_ socket: LinkTestSocket, log: RequestLog = .init(),
                       ready: [String: Any] = ["type": "roomReady", "routingVersion": 1, "roomId": roomID]) async throws -> RemoteControllerRoomLink {
    let link = RemoteControllerRoomLink(makeSocket: { log.record($0.url); return socket })
    try socket.deliver(ready)
    await link.ensureConnected(request: request)
    return link
}

@Test func warmRoomCarriesEarlyOfferForTheCreatedSession() async throws {
    let socket = LinkTestSocket()
    let log = RequestLog()
    let link = try await readyLink(socket, log: log)
    defer { link.disconnect() }
    #expect(link.isReady)
    #expect(log.all.first?.query?.contains("routing=1") == true)
    let attempt = UUID()
    #expect(link.reserveForCreation(requestID: "request-1", attemptID: attempt) == roomID)
    // Cloud binds before waking the host; the offer can precede the HTTP response.
    try socket.deliver(["type": "sessionBound", "requestId": "request-1", "sessionId": "s1", "generation": "s1"])
    try socket.deliver(["type": "description", "descriptionType": "offer", "sdp": "v=0", "sessionId": "s1", "generation": "s1"])
    link.finishReservation(requestID: "request-1", sessionID: "s1", attemptID: attempt)
    var observed: [String: String] = [:]
    let channel = try #require(link.takeReadySocket(sessionID: "s1") { observed = $0 })
    #expect(observed["roomAcquireReason"] == "acquired")
    #expect(observed["roomWarmState"] == "ready")
    let first = try await channel.receive()
    guard case .data(let data) = first,
          let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        Issue.record("expected the buffered offer"); return
    }
    #expect(value["descriptionType"] as? String == "offer")
    // An idempotent join and the answer use the bound scope on the one socket.
    try await channel.send(.data(RemoteSignalCodec.encode(.join(sessionId: "s1", generation: "s1", hostId: "h"))))
    try await channel.send(.data(RemoteSignalCodec.encode(.close(reason: "controller_closed"))))
    #expect(socket.sentTypes == ["join", "close"])
    #expect(!socket.isCancelled)
}

@Test func abandonedReservationIsNeverLentToAnotherSession() async throws {
    let socket = LinkTestSocket()
    let link = try await readyLink(socket)
    defer { link.disconnect() }
    let attempt = UUID()
    #expect(link.reserveForCreation(requestID: "request-1", attemptID: attempt) == roomID)
    link.finishReservation(requestID: "request-1", sessionID: "old", attemptID: attempt)
    #expect(link.takeReadySocket(sessionID: "new") == nil)
    // A never-bound reader has nothing to leave: the open room is reusable at once.
    #expect(!socket.isCancelled)
    #expect(link.isReady)
    #expect(socket.sentTypes.isEmpty)
    #expect(link.takeReadySocket(sessionID: "new") != nil)
}

@Test func cancelledCreateReleasesOnlyItsOwnReservation() async throws {
    let socket = LinkTestSocket()
    let link = try await readyLink(socket)
    defer { link.disconnect() }
    let attempt = UUID()
    #expect(link.reserveForCreation(requestID: "request-1", attemptID: attempt) == roomID)
    // A replay of the same unknown POST keeps the same reserved reader.
    #expect(link.reserveForCreation(requestID: "request-1", attemptID: attempt) == roomID)
    link.cancelReservation(requestID: "request-1", attemptID: UUID())
    link.finishReservation(requestID: "request-1", sessionID: "s1", attemptID: attempt)
    #expect(link.takeReadySocket(sessionID: "s1") != nil)
}

@Test func legacyRoomWithoutRoutingIsNeverReserved() async throws {
    let socket = LinkTestSocket()
    let link = try await readyLink(socket, ready: ["type": "roomReady"])
    #expect(!link.isReady)
    #expect(link.reserveForCreation(requestID: "request-1") == nil)
    #expect(link.takeReadySocket(sessionID: "s1") == nil)
    #expect(socket.isCancelled)
}

@Test func failedWarmupBacksOffRepeatedRefreshes() async throws {
    let attempts = RequestLog()
    let failing: @Sendable () async throws -> URLRequest = {
        attempts.record(URL(string: "https://api.example/credential"))
        throw URLError(.userAuthenticationRequired)
    }
    let link = RemoteControllerRoomLink(makeSocket: { _ in LinkTestSocket() })
    await link.ensureConnected(request: failing)
    await link.ensureConnected(request: failing)
    #expect(attempts.all.count == 1)
    // Sign-out/account reset clears the backoff for the next account.
    link.disconnect()
    await link.ensureConnected(request: failing)
    #expect(attempts.all.count == 2)
    let retrying = RemoteControllerRoomLink(failureBackoffSeconds: 0, makeSocket: { _ in LinkTestSocket() })
    await retrying.ensureConnected(request: failing)
    await retrying.ensureConnected(request: failing)
    #expect(attempts.all.count == 4)
}

@Test func networkChangeDropsOnlyAnIdleRoom() async throws {
    let socket = LinkTestSocket()
    let link = try await readyLink(socket)
    link.invalidateIdleForNetworkPathChange(observedSignature: "wifi")
    #expect(link.isReady)
    let leased = try #require(link.takeReadySocket(sessionID: "s1"))
    link.invalidateIdleForNetworkPathChange(observedSignature: "wifi,utun")
    #expect(!socket.isCancelled)
    leased.cancel(with: .goingAway, reason: nil)
    for _ in 0..<200 where !link.isReady { try await Task.sleep(for: .milliseconds(1)) }
    link.invalidateIdleForNetworkPathChange(observedSignature: "wifi")
    #expect(socket.isCancelled)
    #expect(!link.isReady)
}

@Test func wakeDropsOnlyAnIdleRoom() async throws {
    let socket = LinkTestSocket()
    let link = try await readyLink(socket)
    let leased = try #require(link.takeReadySocket(sessionID: "s1"))
    link.invalidateIdle()
    #expect(!socket.isCancelled)
    leased.cancel(with: .goingAway, reason: nil)
    link.invalidateIdle()
    #expect(socket.isCancelled)
    #expect(!link.isReady)
}

@Test func concurrentWarmupsShareOneSocket() async throws {
    let socket = LinkTestSocket()
    let log = RequestLog()
    let link = RemoteControllerRoomLink(makeSocket: { log.record($0.url); return socket })
    defer { link.disconnect() }
    async let first: Void = link.ensureConnected(request: request)
    async let second: Void = link.ensureConnected(request: request)
    for _ in 0..<200 where log.all.isEmpty { try await Task.sleep(for: .milliseconds(1)) }
    try socket.deliver(["type": "roomReady", "routingVersion": 1, "roomId": roomID])
    _ = await (first, second)
    await link.ensureConnected(request: request)
    #expect(log.all.count == 1)
    #expect(link.isReady)
}
