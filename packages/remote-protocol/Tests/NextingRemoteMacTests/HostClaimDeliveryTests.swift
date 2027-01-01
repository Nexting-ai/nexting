#if os(macOS)
import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

private final class ClaimSocket: RemoteSignalSocket, @unchecked Sendable {
    private let lock = NSLock()
    private var queued: [URLSessionWebSocketTask.Message] = []
    private var waiter: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?
    private var closed = false
    func resume() {}
    func send(_ message: URLSessionWebSocketTask.Message) async throws {}
    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) { pongReceiveHandler(nil) }
    func cancel(with: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        lock.withLock { closed = true; waiter?.resume(throwing: CancellationError()); waiter = nil }
    }
    func receive() async throws -> URLSessionWebSocketTask.Message {
        try await withCheckedThrowingContinuation { c in
            lock.withLock {
                if closed { c.resume(throwing: CancellationError()) }
                else if !queued.isEmpty { c.resume(returning: queued.removeFirst()) }
                else { waiter = c }
            }
        }
    }
    func deliver(_ value: [String: Any]) throws {
        let message = URLSessionWebSocketTask.Message.data(try JSONSerialization.data(withJSONObject: value))
        lock.withLock {
            if let waiter { self.waiter = nil; waiter.resume(returning: message) }
            else { queued.append(message) }
        }
    }
}

private final class ClaimFixture: @unchecked Sendable {
    let socket = ClaimSocket()
    let lock = NSLock()
    let mode: String
    var requests = 0
    var cancellations = 0
    init(mode: String) { self.mode = mode }
}

private final class ClaimURLProtocol: URLProtocol, @unchecked Sendable {
    static let registryLock = NSLock()
    nonisolated(unsafe) static var fixtures: [String: ClaimFixture] = [:]
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let fixture = Self.registryLock.withLock({ Self.fixtures[request.url!.host!] }) else { return }
        fixture.lock.withLock { fixture.requests += 1 }
        var data = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var bytes = [UInt8](repeating: 0, count: 4096)
            while true {
                let count = stream.read(&bytes, maxLength: bytes.count)
                if count <= 0 { break }
                data.append(contentsOf: bytes.prefix(count))
            }
        }
        do {
            let body = try JSONSerialization.jsonObject(with: data) as! [String: Any]
            let delivery = try #require(body["claimDelivery"] as? [String: String])
            #expect(delivery["roomId"] == "physical-room")
            let response: [String: Any] = [
                "session": ["id": "session-one", "hostId": "host-one", "controllerDeviceId": "phone-one",
                            "state": "signaling", "scopes": ["view", "input"],
                            "requestedCapabilities": ["width": 2560, "height": 1440, "fps": 30, "codecs": ["h264"]]],
                "signalToken": String(repeating: "a", count: 43), "signalTokenExpiresAt": 123456,
                "iceServers": [["urls": ["turn:relay.test:3478"], "username": "fixture", "credential": "fixture"]],
            ]
            if fixture.mode == "room" {
                try fixture.socket.deliver(["type": "hostClaim", "requestId": delivery["requestId"]!, "response": response])
                // Hold the HTTP response indefinitely. URLSession cancellation
                // must release this request after the valid room copy wins.
            } else {
                try fixture.socket.deliver(["type": "hostClaim", "requestId": delivery["requestId"]!, "response": fixture.mode == "empty" ? [:] : ["session": ["state": "invalid"]]])
                let http = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
                client?.urlProtocol(self, didReceive: http, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: try JSONSerialization.data(withJSONObject: response))
                client?.urlProtocolDidFinishLoading(self)
            }
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {
        let fixture = Self.registryLock.withLock { Self.fixtures[request.url!.host!] }
        fixture?.lock.withLock { fixture?.cancellations += 1 }
    }
}

@Test(arguments: ["room", "malformed", "empty"])
func hostClaimHTTPAndRoomShareValidationAndSubmitOnlyOnce(_ mode: String) async throws {
    let fixture = ClaimFixture(mode: mode)
    let host = UUID().uuidString.lowercased() + ".test"
    ClaimURLProtocol.registryLock.withLock { ClaimURLProtocol.fixtures[host] = fixture }
    defer { _ = ClaimURLProtocol.registryLock.withLock { ClaimURLProtocol.fixtures.removeValue(forKey: host) } }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ClaimURLProtocol.self]
    let urlSession = URLSession(configuration: config)
    defer { urlSession.invalidateAndCancel() }
    let client = HostControlPlaneClient(baseURL: URL(string: "https://\(host)")!, session: urlSession)
    let room = RemoteSignalRoom(socket: fixture.socket, hostClaimRoomID: "physical-room")
    room.start()
    defer { room.disconnect() }
    let delivery = try #require(room.prepareHostClaim())
    let start = ContinuousClock.now
    let claim = try await client.claimSession(proof: .init(challengeId: "fixture", signature: Data([1])),
        waitMilliseconds: 0, features: [], roomDelivery: delivery)
    guard case .session(let session) = claim else { Issue.record("missing session"); return }
    #expect(session.id == "session-one")
    #expect(session.requestedQualityProfile == .balanced)
    #expect(start.duration(to: .now) < .seconds(1))
    #expect(fixture.lock.withLock { fixture.requests == 1 })
    #expect(delivery.receivedViaRoom == (mode == "room"))
    if mode == "room" {
        // URLProtocol receives stopLoading on its own loading queue after the
        // canceled URLSession task has already resumed its async caller.
        for _ in 0..<100 where fixture.lock.withLock({ fixture.cancellations == 0 }) {
            try await Task.sleep(for: .milliseconds(1))
        }
        #expect(fixture.lock.withLock { fixture.cancellations == 1 })
    }
    #expect(room.acquire() != nil)
}
#endif
