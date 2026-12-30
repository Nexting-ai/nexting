import Foundation

public enum RemoteSignalLossAction: Equatable, Sendable {
    case rebuildSession
    case preserveEstablishedPeer
}

public enum RemoteSignalLossPolicy {
    public static func action(
        controlTransportReady: Bool,
        inputRequested: Bool,
        controlReadyReceived: Bool
    ) -> RemoteSignalLossAction {
        guard controlTransportReady else {
            return .rebuildSession
        }
        return !inputRequested || controlReadyReceived
            ? .preserveEstablishedPeer
            : .rebuildSession
    }
}

public enum RemoteReconnectSchedule {
    public static let maximumAttempts = 6
    public static let readinessPollInterval: Duration = .milliseconds(100)

    /// Two immediate retries, then a short cap. The previous 8s/15s tail made
    /// a failed ICE path sit on "reconnecting 3/6" for tens of seconds.
    public static func delaySeconds(forAttempt attempt: Int) -> Int {
        switch attempt {
        case ...1:
            0
        case 2:
            1
        case 3:
            2
        case 4:
            3
        default:
            5
        }
    }
}

/// Reconnect work is complete only after the new round has delivered media
/// and has a usable data transport. Signaling or ICE connectivity alone is
/// not success: both can be present while the session is still unable to
/// render or accept remote input.
public enum RemoteReconnectReadinessPolicy {
    public static func shouldFinish(
        state: RemoteSessionState,
        firstFramePresented: Bool,
        controlTransportReady: Bool,
        awaitingRecoveryFrame: Bool,
        isDisconnecting: Bool
    ) -> Bool {
        state == .streaming
            && firstFramePresented
            && controlTransportReady
            && !awaitingRecoveryFrame
            && !isDisconnecting
    }
}

/// One outage owns one budget across HTTP, signaling, ICE, and first-frame
/// failures. Opening a signal socket is provisional and must not replenish it.
public struct RemoteReconnectBudget: Sendable {
    public private(set) var attempts = 0

    private let maximumAttempts: Int?

    public init(maximumAttempts: Int? = nil) { self.maximumAttempts = maximumAttempts }

    public mutating func takeNextAttempt() -> Int? {
        guard maximumAttempts.map({ attempts < $0 }) ?? true else {
            return nil
        }
        let attempt = attempts
        attempts = min(attempts, Int.max - 1) + 1
        return attempt
    }

    /// Call only for a fresh user request or a frame actually presented from
    /// the established connection, never for session creation or SDP receipt.
    public mutating func reset() {
        attempts = 0
    }
}

/// After an offer exists, bound ICE/DTLS and both input data channels. The
/// independent first-frame watchdog takes over once that transport is usable.
public enum RemoteTransportConnectTimeout {
    public static let seconds = 12
    public static let turnRelaySeconds = 45

    public static func seconds(iceServers: [RemoteICEServer]) -> Int {
        let hasTurn = iceServers.contains { server in
            server.urls.contains {
                let value = $0.lowercased()
                return value.hasPrefix("turn:") || value.hasPrefix("turns:")
            }
        }
        return hasTurn ? turnRelaySeconds : seconds
    }
}

/// Startup windows for slow relay/candidate negotiation and deterministic
/// detection when no usable local ICE candidates can be gathered.
public enum RemoteRelayStartupPolicy {
    public static let timeoutSeconds = 10
    /// Exceeds libwebrtc's worst-case TCP/TLS connect (5s) + TURN allocate
    /// timeout (7.95s), bounding silent zero-candidate stalls under
    /// `continualGatheringPolicy = .gatherContinually`.
    public static let silentExhaustionSeconds = 15
}

public enum RemoteCandidateAvailabilityDecision: Equatable, Sendable {
    case none
    case failImmediately(reasonCode: String)
    case tightenDirectConnectTimeout(seconds: Int)
}

public enum RemoteRelayCandidateAvailabilityPolicy {
    public static func hasConfiguredRelayServers(_ iceServers: [RemoteICEServer]) -> Bool {
        iceServers.contains { server in
            server.urls.contains {
                let value = $0.lowercased()
                return value.hasPrefix("turn:") || value.hasPrefix("turns:")
            }
        }
    }

    public static func decision(
        summary: RemoteIceGatheringSummary,
        controlTransportReady: Bool,
        hasActiveOutage: Bool
    ) -> RemoteCandidateAvailabilityDecision {
        guard !controlTransportReady, !hasActiveOutage else {
            return .none
        }
        let failureReason = summary.configuredRelayServers
            ? RemoteTransportError.relayCandidatesUnavailable.code
            : RemoteTransportError.iceCandidatesUnavailable.code
        if summary.localAdmittedCount == 0 {
            if summary.gatheringComplete {
                return .failImmediately(reasonCode: failureReason)
            }
            if summary.candidateErrorCount > 0,
               summary.elapsedSeconds >= RemoteRelayStartupPolicy.timeoutSeconds
            {
                return .failImmediately(reasonCode: failureReason)
            }
            if summary.relayOnly,
               summary.elapsedSeconds >= RemoteRelayStartupPolicy.silentExhaustionSeconds
            {
                return .failImmediately(reasonCode: failureReason)
            }
            return .none
        }
        if !summary.relayOnly,
           summary.configuredRelayServers,
           summary.localRelayCount == 0,
           summary.gatheringComplete
               || (summary.candidateErrorCount > 0
                   && summary.elapsedSeconds >= RemoteRelayStartupPolicy.timeoutSeconds)
        {
            return .tightenDirectConnectTimeout(
                seconds: RemoteTransportConnectTimeout.seconds
            )
        }
        return .none
    }

    public static func failureMessage(reasonCode: String, chinese: Bool) -> String {
        switch reasonCode {
        case RemoteTransportError.relayCandidatesUnavailable.code:
            return chinese
                ? "当前网络未能获取可用的中继通道，无法建立远程连接。请点击“重新连接”重试，或切换网络（如改用 Wi-Fi）后再试。"
                : "Could not obtain a relay path on the current network. Tap Try Again, or switch networks (such as Wi-Fi) and retry."
        default:
            return chinese
                ? "当前网络未能获取可用的连接候选，无法建立远程连接。请检查网络后点击“重新连接”重试。"
                : "Could not gather usable network candidates on the current network. Check your connection and tap Try Again."
        }
    }

    public static func slowConnectMessage(
        configuredRelayServers: Bool,
        chinese: Bool
    ) -> String {
        if configuredRelayServers {
            return chinese
                ? "连接耗时较长，正在尝试建立安全中继通道；也可点击“重新连接”重试…"
                : "Connection is taking longer than usual while establishing a relay path. You can wait or tap Try Again…"
        }
        return chinese
            ? "连接耗时较长，正在继续协商安全链路；也可点击“重新连接”重试…"
            : "Connection is taking longer than usual. Still negotiating, or tap Try Again…"
    }
}

/// Budget for the Mac to claim and send the first offer after the phone has
/// already opened signaling. Matches the previous 30-second HTTP poll.
public enum RemoteHostAcceptTimeout {
    public static let seconds = 30
}

public enum RemoteWaitThenRunOperation {
    public typealias Sleep = @Sendable (Duration) async throws -> Void
    public typealias Action = @Sendable () async throws -> Void

    public static func run(
        delay: Duration,
        sleep: Sleep = { try await Task.sleep(for: $0) },
        action: Action
    ) async throws {
        if delay > .zero {
            try await sleep(delay)
        }
        try Task.checkCancellation()
        try await action()
    }
}

public enum RemoteSignalPingError: Error, Equatable, Sendable {
    case timedOut
}

/// An immediate startup ping is only a reachability probe. Before the media
/// transport is ready, tearing down the socket on a probe timeout can interrupt
/// an answer that is already in flight and add the full recovery backoff to the
/// first-frame path. Let the transport watchdog decide whether that handshake
/// really failed; once media is connected, a failed probe is a real outage.
public enum RemoteSignalStartupProbePolicy {
    public static func shouldRecoverAfterImmediateFailure(
        verifyImmediately: Bool,
        mediaTransportReady: Bool
    ) -> Bool {
        !verifyImmediately || mediaTransportReady
    }
}

/// Run a probe beside the socket's pending reader, never before the first
/// `receive()`: URLSessionWebSocketTask reports a pong only to a pending reader
/// after every earlier frame is consumed, and Cloud writes `signalDeliveryReady`
/// plus buffered handshake frames as soon as a socket joins. A ping awaited
/// before reading therefore always times out.
public struct RemoteSignalPingOperation: Sendable {
    public typealias Completion = @Sendable (Error?) -> Void
    public typealias Start = @Sendable (@escaping Completion) -> Void

    public static let defaultTimeout: Duration = .seconds(5)

    private let timeout: Duration

    public init(timeout: Duration = Self.defaultTimeout) {
        self.timeout = timeout
    }

    public func run(_ start: @escaping Start) async throws {
        let completion = RemoteSignalPingCompletion()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                completion.install(continuation)
                guard !Task.isCancelled else {
                    completion.resolve(.failure(CancellationError()))
                    return
                }

                let timeoutTask = Task { [timeout] in
                    do {
                        try await Task.sleep(for: timeout)
                    } catch {
                        return
                    }
                    completion.resolve(
                        .failure(RemoteSignalPingError.timedOut)
                    )
                }
                completion.installTimeoutTask(timeoutTask)

                guard !Task.isCancelled else {
                    completion.resolve(.failure(CancellationError()))
                    return
                }
                start { error in
                    if let error {
                        completion.resolve(.failure(error))
                    } else {
                        completion.resolve(.success(()))
                    }
                }
            }
        } onCancel: {
            completion.resolve(.failure(CancellationError()))
        }
    }
}

private final class RemoteSignalPingCompletion: @unchecked Sendable {
    typealias Continuation = CheckedContinuation<Void, Error>

    private let lock = NSLock()
    private var continuation: Continuation?
    private var pendingResult: Result<Void, Error>?
    private var timeoutTask: Task<Void, Never>?
    private var completed = false

    func install(_ continuation: Continuation) {
        let pending = lock.withLock { () -> Result<Void, Error>? in
            if let pendingResult = self.pendingResult {
                self.pendingResult = nil
                return pendingResult
            }
            self.continuation = continuation
            return nil
        }
        if let pending {
            continuation.resume(with: pending)
        }
    }

    func installTimeoutTask(_ task: Task<Void, Never>) {
        let shouldCancel = lock.withLock {
            if completed {
                return true
            }
            timeoutTask = task
            return false
        }
        if shouldCancel {
            task.cancel()
        }
    }

    func resolve(_ result: Result<Void, Error>) {
        let resolution = lock.withLock {
            () -> (Continuation?, Task<Void, Never>?)? in
            guard !completed else { return nil }
            completed = true
            let continuation = continuation
            self.continuation = nil
            if continuation == nil {
                pendingResult = result
            }
            let timeoutTask = timeoutTask
            self.timeoutTask = nil
            return (continuation, timeoutTask)
        }
        guard let resolution else { return }
        resolution.1?.cancel()
        resolution.0?.resume(with: result)
    }
}

public struct RemoteSignalKeepalive: Sendable {
    public static let interval: Duration = .seconds(15)
    public typealias Sleep = @Sendable (Duration) async throws -> Void

    private let sleep: Sleep

    public init(
        sleep: @escaping Sleep = { try await Task.sleep(for: $0) }
    ) {
        self.sleep = sleep
    }

    public func run(
        ping: @escaping @Sendable () async throws -> Void
    ) async throws {
        while true {
            try await sleep(Self.interval)
            try Task.checkCancellation()
            try await ping()
        }
    }
}
