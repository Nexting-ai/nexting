import Foundation
import Testing
@testable import NextingRemoteProtocol

private let primary = URL(string: "https://primary.example.test")!
private let backup = URL(string: "https://backup.example.test")!

/// Reference wrapper so `#expect` can observe mutating calls.
private final class Rotation {
    var value: RemoteEndpointRotation
    init(endpoints: [URL]) { value = RemoteEndpointRotation(endpoints: endpoints) }
    var probingPrimary: Bool { value.probingPrimary }
    func current(now: TimeInterval) -> URL { value.current(now: now) }
    func recordSuccess(url: URL, now: TimeInterval) { value.recordSuccess(url: url, now: now) }
    @discardableResult
    func recordFailure(_ kind: RemoteEndpointFailureKind, url: URL, now: TimeInterval) -> Bool {
        value.recordFailure(kind, url: url, now: now)
    }
}

private func path(_ base: URL, _ suffix: String = "/api/v1/remote/hosts") -> URL {
    URL(string: suffix, relativeTo: base)!.absoluteURL
}

@Test func preSendFailureRotatesImmediatelyAndStaysSticky() {
    let rotation = Rotation(endpoints: [primary, backup])
    #expect(rotation.current(now: 0) == primary)
    #expect(rotation.recordFailure(.notSent, url: path(primary), now: 1))
    #expect(rotation.current(now: 2) == backup)
    rotation.recordSuccess(url: path(backup), now: 3)
    #expect(rotation.current(now: 100) == backup, "Sticky until the backup itself fails")
}

@Test func inFlightFailuresNeedTwoBeforeRotating() {
    let rotation = Rotation(endpoints: [primary, backup])
    #expect(!rotation.recordFailure(.maybeSent, url: primary, now: 0))
    #expect(rotation.current(now: 0) == primary)
    rotation.recordSuccess(url: primary, now: 1)
    #expect(!rotation.recordFailure(.maybeSent, url: primary, now: 2), "A success resets the count")
    #expect(rotation.recordFailure(.maybeSent, url: primary, now: 3))
    #expect(rotation.current(now: 3) == backup)
}

@Test func ignoredFailuresAndStaleEvidenceDoNotRotate() {
    let rotation = Rotation(endpoints: [primary, backup])
    #expect(!rotation.recordFailure(.ignored, url: primary, now: 0))
    rotation.recordFailure(.notSent, url: primary, now: 0)
    #expect(rotation.current(now: 1) == backup)
    // A late failure from the endpoint already left must not bounce us back.
    rotation.recordSuccess(url: primary, now: 2)
    #expect(rotation.current(now: 2) == backup, "An old long poll cannot undo failover")
    rotation.recordFailure(.notSent, url: primary, now: 2)
    #expect(rotation.current(now: 3) == backup)
}

@Test func onlyRenewalTransportFailuresGetAcceleratedFailover() async throws {
    let routes = RemoteControlPlaneEndpoints(endpoints: [primary, backup])
    try await RemoteControlPlaneEndpoints.withRenewalBudget(.seconds(1)) {
        routes.record(status: 429, url: primary)
        routes.record(status: 503, url: primary)
        routes.record(error: URLError(.notConnectedToInternet), url: primary)
        #expect(routes.baseURL == primary)
        routes.record(status: 524, url: primary)
        #expect(routes.baseURL == backup)
    }
    routes.record(error: URLError(.timedOut), url: backup)
    #expect(routes.baseURL == backup)
}

@Test func primaryIsReprobedAndFailedProbeBacksOff() {
    let rotation = Rotation(endpoints: [primary, backup])
    rotation.recordFailure(.notSent, url: primary, now: 0)
    rotation.recordSuccess(url: backup, now: 1)
    #expect(rotation.current(now: 299) == backup)
    #expect(rotation.current(now: 300) == primary, "Re-probe the primary after five minutes")
    #expect(rotation.probingPrimary)
    #expect(rotation.recordFailure(.maybeSent, url: primary, now: 301), "One failed probe returns to the backup")
    #expect(rotation.current(now: 302) == backup)
    #expect(rotation.current(now: 301 + 599) == backup, "Probe interval doubled")
    #expect(rotation.current(now: 301 + 600) == primary)
    rotation.recordSuccess(url: primary, now: 902)
    #expect(rotation.current(now: 903) == primary)
    #expect(!rotation.probingPrimary)
    // Back to the base cadence after a healthy primary.
    rotation.recordFailure(.notSent, url: primary, now: 1_000)
    rotation.recordSuccess(url: backup, now: 1_001)
    #expect(rotation.current(now: 1_301) == primary)
}

@Test func allEndpointsFailingWrapsToPrimary() {
    let rotation = Rotation(endpoints: [primary, backup])
    rotation.recordFailure(.notSent, url: primary, now: 0)
    rotation.recordFailure(.notSent, url: backup, now: 1)
    #expect(rotation.current(now: 2) == primary)
    #expect(rotation.current(now: 10_000) == primary, "No probe timer while on the primary")
}

@Test func singleEndpointNeverRotates() {
    let rotation = Rotation(endpoints: [primary])
    #expect(!rotation.recordFailure(.notSent, url: primary, now: 0))
    #expect(rotation.current(now: 1) == primary)
}

@Test func classificationSeparatesPreSendInFlightAndIgnored() {
    #expect(RemoteControlPlaneEndpoints.classify(error: URLError(.cannotFindHost)) == .notSent)
    #expect(RemoteControlPlaneEndpoints.classify(error: URLError(.secureConnectionFailed)) == .notSent)
    #expect(RemoteControlPlaneEndpoints.classify(error: URLError(.cannotConnectToHost)) == .notSent)
    #expect(RemoteControlPlaneEndpoints.classify(error: URLError(.timedOut)) == .maybeSent)
    #expect(RemoteControlPlaneEndpoints.classify(error: URLError(.networkConnectionLost)) == .ignored,
        "A network handoff is not endpoint evidence")
    #expect(RemoteControlPlaneEndpoints.classify(error: URLError(.notConnectedToInternet)) == .ignored)
    #expect(RemoteControlPlaneEndpoints.classify(error: URLError(.cancelled)) == .ignored)
    #expect(RemoteControlPlaneEndpoints.classify(error: CancellationError()) == .ignored)
    #expect(RemoteControlPlaneEndpoints.classify(error: NSError(domain: NSURLErrorDomain, code: URLError.dnsLookupFailed.rawValue)) == .notSent)
    #expect(RemoteControlPlaneEndpoints.classify(status: 522) == .maybeSent)
    #expect(RemoteControlPlaneEndpoints.classify(status: 502) == .ignored)
    #expect(RemoteControlPlaneEndpoints.classify(status: 404) == .ignored)
}

@Test func sharedSelectorRebasesRequestsAndHonoursDevelopmentOverride() {
    final class Clock: @unchecked Sendable { var now: TimeInterval = 0 }
    let clock = Clock()
    let endpoints = RemoteControlPlaneEndpoints(endpoints: [primary, backup], clock: { clock.now })
    let request = URL(string: "wss://primary.example.test/api/v1/remote/signal?sessionId=s")!
    #expect(endpoints.rebasedOntoCurrent(request) == nil, "Unchanged base: nothing to retry")
    #expect(endpoints.record(error: URLError(.cannotFindHost), url: request) == .notSent)
    #expect(endpoints.baseURL == backup)
    #expect(endpoints.rebasedOntoCurrent(request)?.absoluteString
        == "wss://backup.example.test/api/v1/remote/signal?sessionId=s", "WebSocket scheme is kept")
    let rest = URL(string: "https://primary.example.test/api/v1/remote/sessions")!
    #expect(endpoints.rebasedOntoCurrent(rest)?.absoluteString == "https://backup.example.test/api/v1/remote/sessions")
    // An application 4xx from the backup proves it healthy.
    endpoints.record(status: 409, url: path(backup))
    #expect(endpoints.baseURL == backup)

    #expect(RemoteControlPlaneEndpoints.resolving(override: nil) === RemoteControlPlaneEndpoints.shared)
    #expect(RemoteControlPlaneEndpoints.resolving(override: RemoteControlPlaneEndpoints.primaryURL.absoluteString) === RemoteControlPlaneEndpoints.shared)
    let dev = RemoteControlPlaneEndpoints.resolving(override: "http://localhost:3000")
    #expect(dev.endpoints == [URL(string: "http://localhost:3000")!])
    #expect(RemoteControlPlaneEndpoints.production == RemoteProductIdentity.controlPlaneURLs)
}

@Test func handshakeFailureIsJudgedByHTTPStatusWhenPresent() {
    let endpoints = RemoteControlPlaneEndpoints(endpoints: [primary, backup])
    let url = URL(string: "wss://primary.example.test/api/v1/remote/signal")!
    func response(_ status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
    }
    for _ in 0..<3 {
        endpoints.recordHandshakeFailure(error: URLError(.badServerResponse), response: response(401), url: url)
    }
    #expect(endpoints.baseURL == primary, "Token rejections never rotate")
    endpoints.recordHandshakeFailure(error: URLError(.networkConnectionLost), response: response(101), url: url)
    #expect(endpoints.baseURL == primary, "An upgraded socket is not endpoint evidence")
    endpoints.recordHandshakeFailure(error: URLError(.badServerResponse), response: response(522), url: url)
    endpoints.recordHandshakeFailure(error: URLError(.badServerResponse), response: response(522), url: url)
    #expect(endpoints.baseURL == backup, "Two Cloudflare origin errors rotate")
    endpoints.recordHandshakeFailure(error: URLError(.cannotFindHost), response: nil,
        url: URL(string: "wss://backup.example.test/api/v1/remote/signal")!)
    #expect(endpoints.baseURL == primary)
}
