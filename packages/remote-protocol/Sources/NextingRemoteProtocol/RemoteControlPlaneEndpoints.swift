import Foundation

/// How a failed control-plane request bears on the endpoint that served it.
public enum RemoteEndpointFailureKind: Sendable, Equatable {
    /// The request never reached a server (DNS, connect, TLS). Resending it
    /// to another endpoint cannot duplicate a side effect.
    case notSent
    /// The path broke after the request may have been delivered (timeout,
    /// dropped connection, Cloudflare origin error). Never resend blindly;
    /// the caller's own retry loop picks up the rotated endpoint.
    case maybeSent
    /// Not evidence against the endpoint: offline device, cancellation, or
    /// an application answer from the API itself.
    case ignored
}

/// Primary → backup control-plane rotation (UU Remote rotates primary domain →
/// CDN → direct). Sticky until the active endpoint fails; the primary is
/// re-probed periodically after a rotation. Certificate validation is never
/// relaxed: every endpoint is a real hostname with its own valid certificate.
public struct RemoteEndpointRotation: Sendable, Equatable {
    public static let maybeSentFailuresBeforeRotation = 2
    public static let primaryReprobeInterval: TimeInterval = 300
    public static let maximumReprobeInterval: TimeInterval = 1_800

    public let endpoints: [URL]
    public private(set) var activeIndex = 0
    public private(set) var probingPrimary = false
    private var maybeSentFailures = 0
    private var reprobeAt: TimeInterval?
    private var reprobeInterval = Self.primaryReprobeInterval

    public init(endpoints: [URL]) {
        precondition(!endpoints.isEmpty, "at least one control-plane endpoint")
        self.endpoints = endpoints
    }

    /// The base URL the next request should use.
    public mutating func current(now: TimeInterval) -> URL {
        if activeIndex != 0, let reprobeAt, now >= reprobeAt {
            probingPrimary = true
            return endpoints[0]
        }
        return endpoints[activeIndex]
    }

    public mutating func recordSuccess(url: URL, now: TimeInterval) {
        guard let index = index(of: url) else { return }
        if index == 0 {
            // A pre-rotation long poll can finish after a stalled heartbeat.
            guard activeIndex == 0 || probingPrimary else { return }
            activeIndex = 0
            reprobeAt = nil
            reprobeInterval = Self.primaryReprobeInterval
            probingPrimary = false
            maybeSentFailures = 0
        } else if index == activeIndex {
            maybeSentFailures = 0
            if reprobeAt == nil { reprobeAt = now + reprobeInterval }
        }
    }

    /// Returns true when the next `current` differs from `url`.
    @discardableResult
    public mutating func recordFailure(
        _ kind: RemoteEndpointFailureKind,
        url: URL,
        now: TimeInterval,
        hostRenewal: Bool = false
    ) -> Bool {
        guard kind != .ignored, endpoints.count > 1, let index = index(of: url) else {
            return false
        }
        if probingPrimary, index == 0, activeIndex != 0 {
            // The primary is still unhealthy: stay on the working backup and
            // back off the next probe.
            probingPrimary = false
            reprobeInterval = min(reprobeInterval * 2, Self.maximumReprobeInterval)
            reprobeAt = now + reprobeInterval
            return true
        }
        // A late failure from an endpoint we already left is stale evidence.
        guard index == activeIndex else { return index != activeIndex }
        // A successful auth/start between two failed presence writes would
        // otherwise reset the counter forever.
        if kind == .maybeSent && !hostRenewal {
            maybeSentFailures += 1
            guard maybeSentFailures >= Self.maybeSentFailuresBeforeRotation else { return false }
        }
        maybeSentFailures = 0
        activeIndex = (activeIndex + 1) % endpoints.count
        probingPrimary = false
        if activeIndex == 0 {
            reprobeAt = nil
            reprobeInterval = Self.primaryReprobeInterval
        } else {
            reprobeAt = now + reprobeInterval
        }
        return true
    }

    public func index(of url: URL) -> Int? {
        // Host + port only: a signaling `wss://` URL belongs to its `https://` base.
        endpoints.firstIndex { $0.host == url.host && $0.port == url.port }
    }
}

/// Process-wide control-plane endpoint selection for remote REST and signaling.
public final class RemoteControlPlaneEndpoints: @unchecked Sendable {
    /// Endpoints of this build, see `RemoteProductIdentity`.
    public static let production: [URL] = RemoteProductIdentity.controlPlaneURLs
    public static let primaryURL = production[0]
    public static let shared = RemoteControlPlaneEndpoints(endpoints: production)

    private let lock = NSLock()
    private var rotation: RemoteEndpointRotation
    private let clock: @Sendable () -> TimeInterval

    public init(
        endpoints: [URL],
        clock: @escaping @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        rotation = RemoteEndpointRotation(endpoints: endpoints)
        self.clock = clock
    }

    /// A development override pins a single endpoint and disables rotation.
    public static func resolving(override: String?) -> RemoteControlPlaneEndpoints {
        guard let override, let url = URL(string: override), url.host != nil,
            url.host != primaryURL.host
        else { return shared }
        return RemoteControlPlaneEndpoints(endpoints: [url])
    }

    public var baseURL: URL {
        let now = clock()
        return lock.withLock { rotation.current(now: now) }
    }

    public var endpoints: [URL] { lock.withLock { rotation.endpoints } }

    public func recordSuccess(url: URL?) {
        guard let url else { return }
        let now = clock()
        lock.withLock { rotation.recordSuccess(url: url, now: now) }
    }

    /// Records a transport error; returns its classification so the caller
    /// can decide whether an immediate resend elsewhere is safe.
    @discardableResult
    public func record(error: Error, url: URL?) -> RemoteEndpointFailureKind {
        let kind = Self.classify(error: error)
        record(kind, url: url)
        return kind
    }

    /// A signaling WebSocket that failed to upgrade. An HTTP answer (401/403
    /// token rejection, Cloudflare 52x) is judged by its status, never as a
    /// transport failure; an established socket (101) is not endpoint evidence.
    public func recordHandshakeFailure(error: Error, response: URLResponse?, url: URL?) {
        if let http = response as? HTTPURLResponse {
            if http.statusCode != 101 { record(status: http.statusCode, url: url) }
            return
        }
        record(error: error, url: url)
    }

    /// Records an HTTP status. Success statuses mark the endpoint healthy.
    @discardableResult
    public func record(status: Int, url: URL?) -> RemoteEndpointFailureKind {
        let kind = Self.classify(status: status)
        if kind == .ignored, status < 500 {
            recordSuccess(url: url)
        }
        record(kind, url: url)
        return kind
    }

    /// Moves `url` onto the current base, keeping path and query. Returns nil
    /// when the base is unchanged (nothing to retry against).
    public func rebasedOntoCurrent(_ url: URL?) -> URL? {
        guard let url, var components = URLComponents(url: url, resolvingAgainstBaseURL: true) else {
            return nil
        }
        let base = baseURL
        guard base.host != url.host || base.port != url.port else { return nil }
        components.host = base.host
        components.port = base.port
        if components.scheme == "https" || components.scheme == "http" {
            components.scheme = base.scheme
        }
        return components.url
    }

    // A host renewal spans multiple HTTP requests. Distinguish the deadline
    // cancelling URLSession from logout, pause or an unrelated concurrent claim.
    private final class Renewal: @unchecked Sendable {
        private let lock = NSLock()
        private var expired = false
        func expire() { lock.withLock { expired = true } }
        var didExpire: Bool { lock.withLock { expired } }
    }
    @TaskLocal private static var renewal: Renewal?

    public static func withRenewalBudget<Result: Sendable>(
        _ budget: Duration, operation: @escaping @Sendable () async throws -> Result
    ) async throws -> Result {
        let attempt = Renewal()
        return try await withThrowingTaskGroup(of: Result.self) { group in
            group.addTask { try await $renewal.withValue(attempt) { try await operation() } }
            group.addTask {
                try await Task.sleep(for: budget)
                try Task.checkCancellation()
                attempt.expire()
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }

    /// Performs `request`, records endpoint health, and resends once to the
    /// next endpoint only when the request provably never left this device
    /// (DNS/connect/TLS). In-flight failures are never resent here — session
    /// creation is not idempotent — the caller's retry uses the rotated base.
    public func data(
        for request: URLRequest,
        using session: URLSession
    ) async throws -> (Data, URLResponse) {
        do {
            return try await recordedData(for: request, using: session)
        } catch {
            guard !Task.isCancelled, Self.classify(error: error) == .notSent,
                let rebased = rebasedOntoCurrent(request.url)
            else { throw error }
            var retry = request
            retry.url = rebased
            return try await recordedData(for: retry, using: session)
        }
    }

    private func recordedData(
        for request: URLRequest,
        using session: URLSession
    ) async throws -> (Data, URLResponse) {
        do {
            let (data, response) = try await session.data(for: request)
            if let http = response as? HTTPURLResponse {
                record(status: http.statusCode, url: request.url)
            }
            return (data, response)
        } catch {
            if Self.renewal?.didExpire == true {
                // Never replay a possible write. The next renewal signs a fresh proof.
                record(.maybeSent, url: request.url)
            } else {
                record(error: error, url: request.url)
            }
            throw error
        }
    }

    private func record(_ kind: RemoteEndpointFailureKind, url: URL?) {
        guard kind != .ignored, let url else { return }
        let now = clock()
        let rotated = lock.withLock {
            rotation.recordFailure(kind, url: url, now: now, hostRenewal: Self.renewal != nil)
        }
        if rotated {
            NSLog("remote-endpoint rotated after %@ failure",
                  kind == .notSent ? "pre-send" : "in-flight")
        }
    }

    public static func classify(error: Error) -> RemoteEndpointFailureKind {
        guard let urlError = error as? URLError else {
            let nsError = error as NSError
            guard nsError.domain == NSURLErrorDomain else { return .ignored }
            return classify(urlErrorCode: URLError.Code(rawValue: nsError.code))
        }
        return classify(urlErrorCode: urlError.code)
    }

    static func classify(urlErrorCode code: URLError.Code) -> RemoteEndpointFailureKind {
        switch code {
        case .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost,
             .secureConnectionFailed, .serverCertificateHasBadDate,
             .serverCertificateUntrusted, .serverCertificateHasUnknownRoot,
             .serverCertificateNotYetValid, .clientCertificateRejected,
             .clientCertificateRequired, .appTransportSecurityRequiresSecureConnection:
            return .notSent
        case .timedOut, .badServerResponse:
            return .maybeSent
        default:
            // notConnectedToInternet, cancelled, and networkConnectionLost (an
            // ordinary Wi-Fi/cellular handoff) say nothing about the endpoint.
            return .ignored
        }
    }

    /// Cloudflare 52x means the edge could not use the origin; the backup
    /// hostname bypasses that edge. API 5xx answers are the same on both paths.
    public static func classify(status: Int) -> RemoteEndpointFailureKind {
        (520...530).contains(status) ? .maybeSent : .ignored
    }
}
