import Foundation
import Testing
@testable import NextingRemoteProtocol

private final class RoomTestSocket: RemoteSignalSocket, @unchecked Sendable {
    let lock = NSLock()
    var pending: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?
    var queue: [URLSessionWebSocketTask.Message] = []
    var sent: [Data] = []
    var cancelled = false
    var readers = 0
    var maximumReaders = 0
    func resume() {}
    func cancel(with: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        lock.withLock { cancelled = true; pending?.resume(throwing: URLError(.cancelled)); pending = nil }
    }
    func receive() async throws -> URLSessionWebSocketTask.Message {
        try await withCheckedThrowingContinuation { c in
            lock.withLock {
                if cancelled { c.resume(throwing: URLError(.cancelled)) }
                else if !queue.isEmpty { c.resume(returning: queue.removeFirst()) }
                else {
                    readers += 1; maximumReaders = max(readers, maximumReaders)
                    pending = c
                }
            }
        }
    }
    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        if case .data(let data) = message { lock.withLock { sent.append(data) } }
    }
    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) { pongReceiveHandler(nil) }
    func deliver(_ value: [String: String]) throws {
        let message = URLSessionWebSocketTask.Message.data(try JSONSerialization.data(withJSONObject: value))
        lock.withLock {
            if let pending { self.pending = nil; readers -= 1; pending.resume(returning: message) }
            else { queue.append(message) }
        }
    }
}

@Test func roomReusesOneReaderAndRejectsPreviousScope() async throws {
    let socket = RoomTestSocket()
    let owner = RemoteSignalRoom(socket: socket)
    owner.start()
    defer { owner.disconnect() }
    let first = try #require(owner.acquire())
    try await first.send(.data(RemoteSignalCodec.encode(.join(sessionId: "a", generation: "one", hostId: "h"))))
    first.cancel(with: .normalClosure, reason: nil)
    for _ in 0..<100 where !owner.isReady { try await Task.sleep(for: .milliseconds(1)) }
    let second = try #require(owner.acquire())
    #expect(owner.acquire() == nil)
    try await second.send(.data(RemoteSignalCodec.encode(.join(sessionId: "b", generation: "two", hostId: "h"))))
    try socket.deliver(["type": "close", "reason": "stale", "sessionId": "a", "generation": "one"])
    try socket.deliver(["type": "close", "reason": "current", "sessionId": "b", "generation": "two"])
    let result = try await second.receive()
    if case .data(let data) = result {
        let value = try JSONSerialization.jsonObject(with: data) as? [String: String]
        #expect(value?["reason"] == "current")
    } else { Issue.record("expected data") }
    #expect(socket.lock.withLock { !socket.cancelled && socket.maximumReaders == 1 })
    let pending = Task { try await second.receive() }
    pending.cancel()
    do { _ = try await pending.value; Issue.record("cancelled receive must finish") } catch {}
    try await second.send(.data(RemoteSignalCodec.encode(.close(reason: "controller_closed"))))
    #expect(socket.lock.withLock { socket.sent.contains { String(decoding: $0, as: UTF8.self).contains("controller_closed") } })
    second.cancel(with: .normalClosure, reason: nil)
}

@Test func roomRejectsLegacyCapabilityAndAccountResetEndsWaiter() async throws {
    #expect(!RemoteSignalRoom.supportsStartupHandoff(.string(#"{"type":"roomReady","routingVersion":1}"#)))
    #expect(!RemoteSignalRoom.supportsStartupHandoff(.string(#"{"type":"roomReady","startupHandoffVersion":1}"#)))
    #expect(!RemoteSignalRoom.supportsStartupHandoff(.string(#"{"type":"roomReady","routingVersion":1,"startupHandoffVersion":2}"#)))
    #expect(RemoteSignalRoom.supportsStartupHandoff(.string(#"{"type":"roomReady","routingVersion":1,"startupHandoffVersion":1}"#)))
    #expect(!RemoteSignalRoom.supportsRouting(.string(#"{"type":"roomReady"}"#)))
    #expect(RemoteSignalRoom.supportsRouting(.string(#"{"type":"roomReady","routingVersion":1}"#)))
    let socket = RoomTestSocket()
    let owner = RemoteSignalRoom(socket: socket)
    owner.start()
    let channel = try #require(owner.acquire())
    let pending = Task { try await channel.receive() }
    owner.disconnect()
    do { _ = try await pending.value; Issue.record("logout must finish pending receives") } catch {}
    #expect(owner.acquire() == nil)
    #expect(socket.lock.withLock { socket.cancelled })
}

@Test func createBindingQueuesAnEarlyOfferBeforeHTTPReturns() async throws {
    let socket = RoomTestSocket()
    let owner = RemoteSignalRoom(socket: socket)
    owner.start()
    defer { owner.disconnect() }
    let channel = try #require(owner.acquire(requestID: "request-a"))
    try socket.deliver(["type": "sessionBound", "requestId": "old-request", "sessionId": "old", "generation": "old"])
    try socket.deliver(["type": "description", "sessionId": "old", "generation": "old", "sdp": "wrong"])
    try socket.deliver(["type": "sessionBound", "requestId": "request-a", "sessionId": "session-a", "generation": "session-a"])
    try socket.deliver(["type": "description", "sessionId": "session-a", "generation": "session-a", "sdp": "early-offer"])
    let message = try await channel.receive()
    if case .data(let data) = message {
        let value = try JSONSerialization.jsonObject(with: data) as? [String: String]
        #expect(value?["sdp"] == "early-offer")
    } else { Issue.record("expected data") }
    try await channel.send(.data(RemoteSignalCodec.encode(.join(sessionId: "session-a", generation: "session-a", hostId: "h"))))
}

@Test func cancelledReservationCannotBindAnotherChannel() async throws {
    let socket = RoomTestSocket()
    let owner = RemoteSignalRoom(socket: socket)
    owner.start()
    defer { owner.disconnect() }
    let first = try #require(owner.acquire(requestID: "request-a"))
    first.cancel(with: .goingAway, reason: nil)
    for _ in 0..<100 where !owner.isReady { try await Task.sleep(for: .milliseconds(1)) }
    let second = try #require(owner.acquire(requestID: "request-b"))
    try socket.deliver(["type": "sessionBound", "requestId": "request-a", "sessionId": "old", "generation": "old"])
    try socket.deliver(["type": "description", "sessionId": "old", "generation": "old", "sdp": "wrong"])
    try await second.send(.data(RemoteSignalCodec.encode(.join(sessionId: "new", generation: "new", hostId: "h"))))
    try socket.deliver(["type": "description", "sessionId": "new", "generation": "new", "sdp": "right"])
    let message = try await second.receive()
    if case .data(let data) = message { #expect(String(decoding: data, as: UTF8.self).contains("right")) }
    else { Issue.record("expected data") }
}

private final class RoomTestClock: @unchecked Sendable {
    let lock = NSLock()
    private var time = 0.0
    func now() -> Double { lock.withLock { time } }
    func advance(_ seconds: Double) { lock.withLock { time += seconds } }
}

@Test func staleWarmRoomFallsBackWithoutWaitingOrClosingAnActiveChannel() {
    let clock = RoomTestClock()
    let socket = RoomTestSocket()
    let owner = RemoteSignalRoom(socket: socket, now: { clock.now() })
    let active = owner.acquire()
    #expect(active != nil)
    clock.advance(21)
    #expect(!owner.isReady)
    #expect(owner.isConnected)
    #expect(owner.availability == "stale")
    #expect(owner.acquire(requestID: "new") == nil)
    #expect(!socket.lock.withLock { socket.cancelled })
    owner.disconnect()
}


@Test func hostClaimBypassesDelayedHTTPWithoutAnotherClaimOrReader() async throws {
    let socket = RoomTestSocket()
    let room = RemoteSignalRoom(socket: socket, hostClaimRoomID: "room-one")
    room.start()
    defer { room.disconnect() }
    let claim = try #require(room.prepareHostClaim())
    #expect(room.prepareHostClaim() == nil)
    let started = ContinuousClock.now
    let result = Task {
        try await claim.race(http: {
            try await Task.sleep(for: .seconds(10))
            return "late-http"
        }, decode: { String(decoding: $0, as: UTF8.self) })
    }
    // Wrong/old receipts cannot release the operation. The same reader owns
    // this reply and the subsequent session channel.
    try socket.deliver(["type": "hostClaim", "requestId": "old", "response": "wrong"])
    try socket.deliver(["type": "hostClaim", "requestId": claim.requestID, "response": "first"])
    #expect(try await result.value == "\"first\"")
    #expect(started.duration(to: .now) < .seconds(1))
    claim.cancel()
    let next = try #require(room.prepareHostClaim())
    #expect(next.requestID != claim.requestID)
    next.cancel()
    #expect(room.acquire() != nil)
    #expect(socket.lock.withLock { !socket.cancelled && socket.maximumReaders <= 1 })
}

@Test func hostClaimFallsBackOnRoomFailureAndRejectsLegacyCapability() async throws {
    #expect(RemoteSignalRoom.hostClaimConnectionID(.string(#"{"type":"roomReady","routingVersion":1,"roomId":"11111111-1111-1111-1111-111111111111"}"#)) == nil)
    let socket = RoomTestSocket()
    let room = RemoteSignalRoom(socket: socket, hostClaimRoomID: "room-one")
    let claim = try #require(room.prepareHostClaim())
    room.disconnect()
    let result = try await claim.race(http: { "http-result" }, decode: { _ in "room-result" })
    #expect(result == "http-result")
    claim.cancel()
}

@Test func hostClaimCancellationDoesNotCloseWarmRoomOrAdoptLateReceipt() async throws {
    let socket = RoomTestSocket()
    let room = RemoteSignalRoom(socket: socket, hostClaimRoomID: "room-one")
    room.start()
    defer { room.disconnect() }
    let claim = try #require(room.prepareHostClaim())
    let pending = Task { try await claim.race(http: {
        try await Task.sleep(for: .seconds(10)); return "http"
    }, decode: { _ in "room" }) }
    pending.cancel()
    do { _ = try await pending.value; Issue.record("cancelled claim returned") } catch is CancellationError {} catch { Issue.record("unexpected cancellation: \(error)") }
    claim.cancel()
    let next = try #require(room.prepareHostClaim())
    try socket.deliver(["type": "hostClaim", "requestId": claim.requestID, "response": "old"])
    let result = try await next.race(http: { "new-http" }, decode: { _ in "old-room" })
    #expect(result == "new-http")
    next.cancel()
    #expect(socket.lock.withLock { !socket.cancelled })
}


@Test func hostClaimRepeatedConnectsKeepOneRoomAndRejectOldReceipts() async throws {
    let socket = RoomTestSocket()
    let room = RemoteSignalRoom(socket: socket, hostClaimRoomID: "room-one")
    room.start()
    defer { room.disconnect() }
    var previous = "old"
    for index in 0..<20 {
        let delivery = try #require(room.prepareHostClaim())
        try socket.deliver(["type": "hostClaim", "requestId": previous, "response": "stale"])
        try socket.deliver(["type": "hostClaim", "requestId": delivery.requestID, "response": String(index)])
        let value = try await delivery.race(http: {
            try await Task.sleep(for: .seconds(10)); return "http"
        }, decode: { String(decoding: $0, as: UTF8.self) })
        #expect(value == "\"\(index)\"")
        #expect(delivery.receivedViaRoom)
        previous = delivery.requestID
    }
    #expect(socket.lock.withLock { socket.maximumReaders <= 1 && !socket.cancelled })
}
