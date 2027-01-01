import Foundation
import NextingRemoteProtocol

/// A native disconnected callback is reversible, but the current ICE round
/// is no longer usable. Start the paced direct retry immediately so the host
/// does not wait for the 45-second resource lease to expire.
public enum HostDirectRecoveryPolicy {
    public static func shouldRetryImmediately(
        after kind: RemoteTransportEvent.Kind,
        path: RemoteTransportPath?
    ) -> Bool {
        guard RemoteIceServerPolicy.isDirectPath(path) else { return false }
        return kind == .disconnected || kind == .recoveryRequired
    }
}

/// Local resource ownership is bounded independently of Cloud/ICE retries.
/// Only native transport readiness clears an outage, never a host heartbeat,
/// offer resend, local write receipt, or a quiet/static desktop.
public struct HostSessionResourceLease: Sendable {
    // Unavailability now starts ~2 s after a path dies (silence/disconnect
    // escalation) instead of at native ICE failure (~19 s). 60 s keeps at
    // least the previous total patience before a session is given up.
    public static let grace: Duration = .seconds(60)
    private var unavailableSince: ContinuousClock.Instant?

    public init(startedAt: ContinuousClock.Instant) {
        unavailableSince = startedAt
    }

    public mutating func observe(
        transportReady: Bool, now: ContinuousClock.Instant
    ) -> Bool {
        if transportReady {
            unavailableSince = nil
            return false
        }
        guard let unavailableSince else {
            self.unavailableSince = now
            return false
        }
        return unavailableSince.duration(to: now) >= Self.grace
    }
}

public enum HostSignalLossDisposition: Equatable, Sendable {
    case endAttempt
    case awaitPeerCompletion
}

public enum HostSignalSendDisposition: Equatable, Sendable {
    case send
    case failAttempt
    case ignoreForEstablishedPeer
}

public enum HostSignalSendPolicy {
    public static func decide(
        capturedTransportAvailable: Bool,
        unavailableDisposition: HostSignalSendDisposition? = nil
    ) -> HostSignalSendDisposition {
        if capturedTransportAvailable {
            return .send
        }
        return unavailableDisposition == .ignoreForEstablishedPeer
            ? .ignoreForEstablishedPeer
            : .failAttempt
    }
}

public enum HostSignalSendOperation {
    @discardableResult
    public static func run<Identity, UnavailableError>(
        capturedIdentity: Identity?,
        currentIdentity: @escaping @Sendable () async -> Identity?,
        unavailableDisposition: @escaping @Sendable () async ->
            HostSignalSendDisposition,
        unavailableError: @escaping @Sendable () -> UnavailableError,
        invalidateCurrent: @escaping @Sendable (Identity) async -> Bool,
        ignoreSendError: @escaping @Sendable (any Error) -> Bool = { _ in
            false
        },
        send: @escaping @Sendable () async throws -> Void
    ) async throws -> HostSignalSendDisposition
    where
        Identity: Equatable & Sendable,
        UnavailableError: Error & Sendable
    {
        guard let capturedIdentity else {
            let decision = HostSignalSendPolicy.decide(
                capturedTransportAvailable: false,
                unavailableDisposition: await unavailableDisposition()
            )
            guard decision == .ignoreForEstablishedPeer else {
                throw unavailableError()
            }
            return decision
        }

        do {
            try await send()
            return .send
        } catch {
            if ignoreSendError(error) {
                return .ignoreForEstablishedPeer
            }
            if let currentIdentity = await currentIdentity() {
                guard currentIdentity == capturedIdentity else {
                    return .ignoreForEstablishedPeer
                }
                guard await invalidateCurrent(capturedIdentity) else {
                    return .ignoreForEstablishedPeer
                }
            }
            let decision = HostSignalSendPolicy.decide(
                capturedTransportAvailable: false,
                unavailableDisposition: await unavailableDisposition()
            )
            guard decision == .ignoreForEstablishedPeer else {
                throw error
            }
            return decision
        }
    }
}

public enum HostSignalDeliveryResult: Equatable, Sendable {
    case sent
    case ignored

    public init(_ disposition: HostSignalSendDisposition) {
        self = disposition == .send ? .sent : .ignored
    }
}

public enum HostControlReadySignalOperation {
    public static func run(
        inputCapable: Bool,
        sendControlReady: @Sendable () async throws -> HostSignalDeliveryResult,
        markTransportEstablished: @Sendable () async -> Void
    ) async throws {
        if inputCapable {
            guard try await sendControlReady() == .sent else {
                throw RemoteTransportError.closed
            }
        }
        await markTransportEstablished()
    }
}

public struct HostRecoveryWatchdogToken: Equatable, Sendable {
    public let outage: UInt64
    public let attempt: UInt64

    public init(outage: UInt64, attempt: UInt64) {
        self.outage = outage
        self.attempt = attempt
    }
}

public struct HostRecoveryRequiredDecision: Equatable, Sendable {
    private let rawValue: UInt8

    private init(rawValue: UInt8) {
        self.rawValue = rawValue
    }

    public static let startRestart = Self(rawValue: 0)
    public static let waitForRestart = Self(rawValue: 1)
    public static let finish = Self(rawValue: 2)
}

public struct HostRecoveryRequiredPolicy: Sendable {
    private init() {}

    public static func decision(
        signalTransportAvailable: Bool,
        restartInFlight: Bool
    ) -> HostRecoveryRequiredDecision {
        if restartInFlight {
            return .waitForRestart
        }
        return signalTransportAvailable ? .startRestart : .finish
    }
}

/// Bounds controller-driven ICE restart requests. Each handled request runs
/// the same watchdog-armed recovery as a host-detected failure, so a live
/// controller keeps the outage budget alive; a dead one never reaches it.
/// The cap keeps a malfunctioning peer from extending the session forever.
public struct HostRestartRequestPolicy: Sendable {
    private init() {}

    public static let maximumPerOutage = 4
    public static let minimumInterval: Duration = .seconds(2)

    public static func shouldHandle(
        handledCount: Int,
        elapsedSinceLastHandled: Duration?
    ) -> Bool {
        guard handledCount >= 0 else {
            return false
        }
        guard let elapsedSinceLastHandled else { return true }
        return elapsedSinceLastHandled >= minimumInterval
    }
}

/// Cold ICE failure still belongs to the bounded connection attempt. A
/// cellular controller may still be gathering relay candidates at this point.
public enum HostRecoveryTimeoutPolicy {
    public static func timeout(
        iceServers: [RemoteICEServer], streamingStarted: Bool, elapsed: Duration
    ) -> Duration {
        if !streamingStarted {
            return max(.zero, .seconds(45) - max(.zero, elapsed))
        }
        return RemoteTransportConnectTimeout.seconds(iceServers: iceServers)
            == RemoteTransportConnectTimeout.turnRelaySeconds ? .seconds(45) : .seconds(10)
    }
}

public actor HostRecoveryWatchdog {
    public typealias Sleep = @Sendable (Duration) async throws -> Void
    public typealias TimeoutHandler =
        @Sendable (HostRecoveryWatchdogToken) async -> Void

    private let timeout: Duration
    private let sleep: Sleep
    private let onTimeout: TimeoutHandler
    private var armedToken: HostRecoveryWatchdogToken?
    private var task: Task<Void, Never>?

    public init(
        timeout: Duration = .seconds(10),
        sleep: @escaping Sleep = { duration in
            try await Task.sleep(for: duration)
        },
        onTimeout: @escaping TimeoutHandler
    ) {
        self.timeout = timeout
        self.sleep = sleep
        self.onTimeout = onTimeout
    }

    @discardableResult
    public func arm(
        token: HostRecoveryWatchdogToken,
        timeout override: Duration? = nil
    ) -> Task<Void, Never> {
        task?.cancel()
        armedToken = token
        let timeout = override ?? self.timeout
        let newTask = Task { [timeout, sleep, weak self] in
            do {
                try await sleep(timeout)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            await self?.fireIfCurrent(token)
        }
        task = newTask
        return newTask
    }

    public func cancel(token: HostRecoveryWatchdogToken? = nil) {
        if let token, armedToken != token { return }
        armedToken = nil
        task?.cancel()
        task = nil
    }

    private func fireIfCurrent(
        _ token: HostRecoveryWatchdogToken
    ) async {
        guard armedToken == token else { return }
        armedToken = nil
        task = nil
        await onTimeout(token)
    }
}

public enum HostSignalTransportFailurePolicy {
    public static func shouldHandle<Identity, Generation>(
        failedIdentity: Identity,
        currentIdentity: Identity?,
        failedGeneration: Generation,
        currentGeneration: Generation,
        stopped: Bool
    ) -> Bool
    where Identity: Equatable & Sendable, Generation: Equatable & Sendable {
        !stopped
            && failedIdentity == currentIdentity
            && failedGeneration == currentGeneration
    }
}

public enum HostSessionStartupPolicy {
    public static func checkCanContinue(stopped: Bool) throws {
        try Task.checkCancellation()
        guard !stopped else {
            throw CancellationError()
        }
    }
}

public enum HostTransportRecoveryOperation {
    public static func run(
        markTransportRecovered: @Sendable () async throws -> Void,
        sendControlReady: @Sendable () async throws -> Void
    ) async throws {
        try await markTransportRecovered()
        try await sendControlReady()
    }
}

/// Re-reads the host input epoch before handing a delayed retry back to the
/// session actor. The session-owned callback must atomically revalidate its
/// outage token and the observed epoch before initiating the signal send.
public enum HostControlReadyRetryOperation {
    public static func run(
        token: HostRecoveryWatchdogToken,
        inputEpoch: UInt64,
        currentInputEpoch: @escaping @Sendable () async -> UInt64,
        attemptSendIfCurrent: @escaping @Sendable (
            HostRecoveryWatchdogToken,
            UInt64
        ) async -> Void
    ) async {
        let observedInputEpoch = await currentInputEpoch()
        guard observedInputEpoch == inputEpoch else { return }
        await attemptSendIfCurrent(token, observedInputEpoch)
    }
}

/// Bounded best-effort repeats for a recovery controlReady. The immediate send
/// remains on the recovery path; this scheduler adds two delayed copies so
/// signal delivery and engine callbacks can arrive in either order.
public actor HostControlReadyRetryScheduler {
    public typealias Sleep = @Sendable (Duration) async throws -> Void
    public typealias Send =
        @Sendable (HostRecoveryWatchdogToken, UInt64) async -> Void

    private let retryDelays: [Duration]
    private let sleep: Sleep
    private let send: Send
    private var armedToken: HostRecoveryWatchdogToken?
    private var task: Task<Void, Never>?

    public init(
        retryDelays: [Duration] = [.milliseconds(150), .milliseconds(500)],
        sleep: @escaping Sleep = { duration in
            try await Task.sleep(for: duration)
        },
        send: @escaping Send
    ) {
        self.retryDelays = retryDelays
        self.sleep = sleep
        self.send = send
    }

    @discardableResult
    public func arm(
        token: HostRecoveryWatchdogToken,
        inputEpoch: UInt64
    ) -> Task<Void, Never> {
        task?.cancel()
        armedToken = token
        let newTask = Task { [retryDelays, sleep, send, weak self] in
            for delay in retryDelays {
                do {
                    try await sleep(delay)
                } catch {
                    return
                }
                guard
                    !Task.isCancelled,
                    await self?.isCurrent(token) == true
                else {
                    return
                }
                await send(token, inputEpoch)
            }
            await self?.finishIfCurrent(token)
        }
        task = newTask
        return newTask
    }

    public func cancel() {
        armedToken = nil
        task?.cancel()
        task = nil
    }

    private func isCurrent(_ token: HostRecoveryWatchdogToken) -> Bool {
        armedToken == token
    }

    private func finishIfCurrent(_ token: HostRecoveryWatchdogToken) {
        guard armedToken == token else { return }
        armedToken = nil
        task = nil
    }
}

public actor HostSignalSessionLifetime {
    private var transportEstablished = false
    private var finished = false
    private var waiters: [UUID: AsyncStream<Void>.Continuation] = [:]
    private var nonCancellableWaiters: [CheckedContinuation<Void, Never>] = []

    public init() {}

    public func markTransportEstablished() {
        transportEstablished = true
    }

    public func signalLossDisposition() -> HostSignalLossDisposition {
        transportEstablished ? .awaitPeerCompletion : .endAttempt
    }

    public func signalSendDisposition(
        signalTransportAvailable: Bool
    ) -> HostSignalSendDisposition {
        if signalTransportAvailable {
            return .send
        }
        return transportEstablished
            ? .ignoreForEstablishedPeer
            : .failAttempt
    }

    public func waitUntilFinished() async throws {
        try Task.checkCancellation()
        guard !finished else { return }

        let id = UUID()
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        continuation.onTermination = { [weak self] _ in
            Task { await self?.removeWaiter(id) }
        }
        waiters[id] = continuation

        for await _ in stream {}
        try Task.checkCancellation()
    }

    public func waitUntilFinishedIgnoringCancellation() async {
        guard !finished else { return }
        await withCheckedContinuation { continuation in
            nonCancellableWaiters.append(continuation)
        }
    }

    public func finish() {
        guard !finished else { return }
        finished = true
        let activeWaiters = Array(waiters.values)
        let activeNonCancellableWaiters = nonCancellableWaiters
        waiters.removeAll()
        nonCancellableWaiters.removeAll()
        activeWaiters.forEach { $0.finish() }
        activeNonCancellableWaiters.forEach { $0.resume() }
    }

    private func removeWaiter(_ id: UUID) {
        waiters[id] = nil
    }
}
