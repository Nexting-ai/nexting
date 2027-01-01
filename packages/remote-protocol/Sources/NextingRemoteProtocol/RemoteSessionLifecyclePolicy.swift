import Foundation

public enum RemoteSessionLifecycleEvent: Equatable, Sendable {
    case sceneActive
    case sceneInactive
    case sceneBackground
    case interfaceDetached
    case userEnded
}

public enum RemoteSessionLifecycleAction: Equatable, Hashable, Sendable {
    case releaseInput
    case preserveSession
    case resumeSession
    case closeSession
}

/// Keeps UI and operating-system lifecycle changes separate from session intent.
/// UI changes preserve intent; user exit and terminal authorization/policy end recovery.
public struct RemoteSessionLifecyclePolicy: Sendable {
    public init() {}

    public func actions(
        for event: RemoteSessionLifecycleEvent,
        transportAvailable: Bool = true
    ) -> Set<RemoteSessionLifecycleAction> {
        switch event {
        case .sceneActive:
            return transportAvailable ? [] : [.resumeSession]
        case .sceneInactive:
            return [.releaseInput]
        case .sceneBackground, .interfaceDetached:
            return [.releaseInput, .preserveSession]
        case .userEnded:
            return [.releaseInput, .closeSession]
        }
    }

    public func shouldReconnect(afterCloseReason reason: String) -> Bool {
        RemoteSignalRecoveryPolicy.isRecoverableEndReason(reason)
    }

    /// A foreground transition may retry a failed attempt when the failure
    /// came from a transport or media interruption. User decisions, account
    /// state, and host policy still require an explicit new connect action.
    public func shouldAutoResumeAfterForeground(failureReason: String) -> Bool {
        switch failureReason {
        case "remote_connection_timeout",
             "remote_video_first_frame_timeout",
             "remote_video_presentation_timeout",
             "remote_transport_connect_timeout",
             "remote_transport_closed",
             "remote_reconnect_exhausted",
             "webrtc_reliable_data_channel_backpressure":
            return true
        default:
            return false
        }
    }
}

public enum RemoteBackgroundTransportLossAction: Equatable, Sendable {
    case parkSession
    case rebuildSession
}

/// App-switch must not close the Cloud session. Closing it while iOS
/// suspends the peer makes the next create hit `remote_session_limit`
/// because one host may have only one active session.
public enum RemoteBackgroundSessionPolicy {
    public static func transportLossAction(
        appIsActive: Bool
    ) -> RemoteBackgroundTransportLossAction {
        appIsActive ? .rebuildSession : .parkSession
    }
}

public enum RemoteLeftoverSessionPolicy {
    private static let terminalStates: Set<String> = [
        "closed",
        "rejected",
        "expired",
    ]

    public static func shouldClose(state: String) -> Bool {
        !terminalStates.contains(state)
    }
}

public enum RemoteSessionOccupancyRetryPolicy {
    public static let maximumAttempts = 4

    public static func shouldRetry(statusCode: Int, reason: String?) -> Bool {
        statusCode == 409 && reason == "remote_session_limit"
    }

    public static func delayMilliseconds(forAttempt attempt: Int) -> Int {
        switch attempt {
        case ...0:
            0
        case 1:
            150
        case 2:
            300
        default:
            600
        }
    }
}

public struct RemoteConnectionAttemptToken: Equatable, Sendable {
    fileprivate let id: UUID

    fileprivate init() {
        id = UUID()
    }
}

/// Monotonic ownership for controller connection and reconnect work. A task
/// must re-check its captured token after every suspension before touching
/// shared session state.
public struct RemoteConnectionAttemptFence: Sendable {
    public private(set) var current: RemoteConnectionAttemptToken?

    public init() {}

    @discardableResult
    public mutating func begin() -> RemoteConnectionAttemptToken {
        let token = RemoteConnectionAttemptToken()
        current = token
        return token
    }

    public mutating func invalidate() {
        current = nil
    }

    public func owns(_ token: RemoteConnectionAttemptToken) -> Bool {
        current == token
    }
}

/// Owns a successfully created cloud resource until the caller proves that its
/// suspended connection attempt is still current. Cleanup runs in an uncancelled
/// task so cancellation of the create caller cannot orphan the server resource.
public enum RemoteOwnedSessionCreationOperation {
    public static func run<Created: Sendable>(
        create: @escaping @Sendable () async throws -> Created,
        sessionID: @escaping @Sendable (Created) -> String,
        adoptOwnership: @escaping @Sendable (Created) async throws -> Void,
        close: @escaping @Sendable (String) async -> Void
    ) async throws -> Created {
        let created = try await create()
        do {
            try await adoptOwnership(created)
            return created
        } catch {
            let createdSessionID = sessionID(created)
            await Task.detached {
                await close(createdSessionID)
            }.value
            throw error
        }
    }
}

public enum RemoteCapturedSessionCleanupOperation {
    /// Closing the captured ID in a detached task makes cleanup best-effort even
    /// when a foreground retry cancels the old background task. The caller must
    /// still fence any local state mutation after this operation returns.
    public static func run(
        capturedSessionID: String?,
        close: @escaping @Sendable (String) async -> Void
    ) async {
        guard let capturedSessionID else { return }
        await Task.detached {
            await close(capturedSessionID)
        }.value
    }
}

public enum RemoteControllerInputAvailabilityPolicy {
    public static func canAccept(
        controllerState: RemoteControllerState,
        isDisconnecting: Bool,
        displaySwitchPending: Bool,
        awaitingSwitchFrame: Bool,
        awaitingRecoveryFrame: Bool,
        recoveryPresentationPending: Bool
    ) -> Bool {
        hasStableInputOwnership(
            controllerState: controllerState,
            isDisconnecting: isDisconnecting,
            awaitingSwitchFrame: awaitingSwitchFrame,
            awaitingRecoveryFrame: awaitingRecoveryFrame,
            recoveryPresentationPending: recoveryPresentationPending
        ) && !displaySwitchPending
    }

    /// Mission Control / Show Desktop are keystrokes, not display coordinates.
    /// Gate them only on "we still own the session", not on a pending switch
    /// frame — otherwise a stalled 1920 encoder leaves 展开所有 dead.
    public static func canAcceptSystemAction(
        controllerState: RemoteControllerState,
        isDisconnecting: Bool,
        awaitingSwitchFrame: Bool,
        displaySwitchPending: Bool
    ) -> Bool {
        _ = awaitingSwitchFrame
        _ = displaySwitchPending
        return controllerState == .controlling && !isDisconnecting
    }

    public static func canSendBuffered(
        event: RemoteInputEvent,
        controllerState: RemoteControllerState,
        isDisconnecting: Bool,
        displaySwitchPending: Bool,
        pendingDisplaySelectionSequence: UInt64?,
        awaitingSwitchFrame: Bool,
        awaitingRecoveryFrame: Bool,
        recoveryPresentationPending: Bool
    ) -> Bool {
        if event.kind == .keyboard {
            return controllerState == .controlling && !isDisconnecting
        }
        guard hasStableInputOwnership(
            controllerState: controllerState,
            isDisconnecting: isDisconnecting,
            awaitingSwitchFrame: awaitingSwitchFrame,
            awaitingRecoveryFrame: awaitingRecoveryFrame,
            recoveryPresentationPending: recoveryPresentationPending
        ) else {
            return false
        }
        guard displaySwitchPending else { return true }
        guard let pendingDisplaySelectionSequence else { return false }
        if event.sequence < pendingDisplaySelectionSequence {
            return true
        }
        return event.sequence == pendingDisplaySelectionSequence
            && event.kind == .selectDisplay
            && event.isReliable
    }

    private static func hasStableInputOwnership(
        controllerState: RemoteControllerState,
        isDisconnecting: Bool,
        awaitingSwitchFrame: Bool,
        awaitingRecoveryFrame: Bool,
        recoveryPresentationPending: Bool
    ) -> Bool {
        controllerState == .controlling
            && !isDisconnecting
            && !awaitingSwitchFrame
            && !awaitingRecoveryFrame
            && !recoveryPresentationPending
    }
}

public enum RemoteReconnectPhase: Equatable, Sendable {
    case backgroundCleanup(RemoteConnectionAttemptToken)
    case retrying(RemoteConnectionAttemptToken)

    fileprivate var attempt: RemoteConnectionAttemptToken {
        switch self {
        case .backgroundCleanup(let attempt), .retrying(let attempt):
            return attempt
        }
    }
}

public enum RemoteReconnectFinishDisposition: Equatable, Sendable {
    case ignored
    case finished
    case retryRequested
}

/// Tracks whether reconnect work is an actual retry or only the teardown that
/// prepares a backgrounded session. Foreground resume waits for teardown to
/// finish, then exactly one owner may hand off to a fresh connection attempt.
public struct RemoteReconnectHandoff: Sendable {
    public private(set) var phase: RemoteReconnectPhase?
    private var retryRequestedAttempt: RemoteConnectionAttemptToken?

    public init() {}

    public mutating func beginBackgroundCleanup(
        attempt: RemoteConnectionAttemptToken
    ) {
        retryRequestedAttempt = nil
        phase = .backgroundCleanup(attempt)
    }

    public mutating func beginRetrying(
        attempt: RemoteConnectionAttemptToken
    ) {
        retryRequestedAttempt = nil
        phase = .retrying(attempt)
    }

    public func transportAvailable(reconnectTaskRunning: Bool) -> Bool {
        guard reconnectTaskRunning else { return false }
        if case .backgroundCleanup = phase { return false }
        return true
    }

    public var shouldDeferResume: Bool {
        if case .backgroundCleanup = phase { return true }
        return false
    }

    @discardableResult
    public mutating func completeBackgroundCleanup(
        attempt: RemoteConnectionAttemptToken,
        attemptIsCurrent: Bool,
        appIsActive: Bool
    ) -> Bool {
        guard phase == .backgroundCleanup(attempt) else { return false }
        phase = nil
        retryRequestedAttempt = nil
        return attemptIsCurrent && appIsActive
    }

    @discardableResult
    public mutating func requestRetry(
        attempt: RemoteConnectionAttemptToken
    ) -> Bool {
        guard phase?.attempt == attempt else { return false }
        retryRequestedAttempt = attempt
        return true
    }

    public mutating func finishDisposition(
        attempt: RemoteConnectionAttemptToken
    ) -> RemoteReconnectFinishDisposition {
        guard phase?.attempt == attempt else { return .ignored }
        phase = nil
        let retryRequested = retryRequestedAttempt == attempt
        retryRequestedAttempt = nil
        return retryRequested ? .retryRequested : .finished
    }

    @discardableResult
    public mutating func finish(attempt: RemoteConnectionAttemptToken) -> Bool {
        finishDisposition(attempt: attempt) != .ignored
    }

    public mutating func cancel() {
        phase = nil
        retryRequestedAttempt = nil
    }
}

public struct RemoteDisplaySwitchToken: Equatable, Sendable {
    fileprivate let id = UUID()

    fileprivate init() {}
}

/// Binds a display-switch acknowledgement to the decoded marker carried by the
/// exact target-display pixels, and to the connection attempt that drew them.
/// A legacy acknowledgement without a marker remains closed until timeout.
public struct RemoteDisplayPresentationFence: Sendable {
    private struct Epoch: Sendable {
        let token: RemoteDisplaySwitchToken
        let attempt: RemoteConnectionAttemptToken
        var acknowledged = false
        var frameMarkerToken: UInt32?
    }

    private var current: Epoch?

    public init() {}

    @discardableResult
    public mutating func beginSwitch(
        attempt: RemoteConnectionAttemptToken
    ) -> RemoteDisplaySwitchToken {
        let token = RemoteDisplaySwitchToken()
        current = Epoch(token: token, attempt: attempt)
        return token
    }

    @discardableResult
    public mutating func acknowledge(
        token: RemoteDisplaySwitchToken,
        frameMarkerToken: UInt32?
    ) -> Bool {
        guard current?.token == token else { return false }
        current?.acknowledged = true
        current?.frameMarkerToken = frameMarkerToken
        return true
    }

    public func markerForPresentation(
        token: RemoteDisplaySwitchToken,
        frameMarkerToken: UInt32?,
        attempt: RemoteConnectionAttemptToken
    ) -> UInt32? {
        guard
            let current,
            current.token == token,
            current.attempt == attempt,
            current.acknowledged,
            let expected = current.frameMarkerToken,
            frameMarkerToken == expected
        else {
            return nil
        }
        return expected
    }

    @discardableResult
    public mutating func present(
        token: RemoteDisplaySwitchToken,
        frameMarkerToken: UInt32?,
        attempt: RemoteConnectionAttemptToken,
        acknowledgementEnqueued: Bool
    ) -> Bool {
        guard
            acknowledgementEnqueued,
            markerForPresentation(
                token: token,
                frameMarkerToken: frameMarkerToken,
                attempt: attempt
            ) != nil
        else {
            return false
        }
        current = nil
        return true
    }

    public func owns(_ token: RemoteDisplaySwitchToken) -> Bool {
        current?.token == token
    }

    /// A legacy host acknowledges without a pixel marker, so no presented
    /// frame can ever satisfy the fence. Waiting longer is pointless — only a
    /// fresh session converges phone and host geometry again.
    public func requiresRebuildOnTimeout(
        token: RemoteDisplaySwitchToken
    ) -> Bool {
        guard let current, current.token == token else { return false }
        return current.acknowledged && current.frameMarkerToken == nil
    }

    @discardableResult
    public mutating func consumeTimeout(
        token: RemoteDisplaySwitchToken
    ) -> Bool {
        guard current?.token == token else { return false }
        current = nil
        return true
    }

    public mutating func cancel() {
        current = nil
    }
}

/// What the first display-switch timeout window should do when it elapses.
public enum RemoteDisplaySwitchFirstStage: Equatable, Sendable {
    /// The ACK or marker frame is taking longer than the first window —
    /// admit the slow link in the UI and keep waiting.
    case admitSlowNetwork
    /// A legacy markerless acknowledgement can never converge — rebuild.
    case rebuildSession
}

/// Timing and staging for a display switch that outlives its first window on
/// a weak link. A weak network needs longer than the first window for the
/// reliable command, the ACK, and the new display's marker frame, so the
/// switch admits the slow link and keeps waiting; only the final window
/// rolls back (in the controller) and only a markerless legacy host rebuilds.
public enum RemoteDisplaySwitchTimeoutPolicy {
    /// First window before the UI admits a slow link.
    public static let slowNetworkAfter: Duration = .seconds(8)
    /// Extra window after the slow-network admission before rolling back.
    public static let rollbackAfterSlowNetwork: Duration = .seconds(12)
    /// A confirmed switch may wait for a readable picture. The host's
    /// 45-second marker lifetime covers this 8 + 30 second window.
    public static let clearPictureAfterAcknowledgement: Duration = .seconds(30)

    public static func firstStage(
        fenceRequiresRebuild: Bool
    ) -> RemoteDisplaySwitchFirstStage {
        fenceRequiresRebuild ? .rebuildSession : .admitSlowNetwork
    }
}

public struct RemoteFramePresentationToken: Equatable, Sendable {
    private let id = UUID()

    public init() {}
}

/// Immutable renderer ownership captured when a drawable presentation callback
/// is registered. The callback must be rejected if any current owner differs.
public struct RemoteFramePresentationContext: Equatable, Sendable {
    public let rendererToken: RemoteFramePresentationToken
    public let generation: RemoteConnectionGeneration?
    public let connectionAttempt: RemoteConnectionAttemptToken?
    public let displaySwitchToken: RemoteDisplaySwitchToken?

    public init(
        rendererToken: RemoteFramePresentationToken =
            RemoteFramePresentationToken(),
        generation: RemoteConnectionGeneration? = nil,
        connectionAttempt: RemoteConnectionAttemptToken? = nil,
        displaySwitchToken: RemoteDisplaySwitchToken? = nil
    ) {
        self.rendererToken = rendererToken
        self.generation = generation
        self.connectionAttempt = connectionAttempt
        self.displaySwitchToken = displaySwitchToken
    }
}

/// Local monotonic timings only; never transmitted with input or video.
public struct RemoteFramePresentationTiming: Equatable, Sendable {
    public let acceptedAt: Double
    public let drawStartedAt: Double
    public let submittedAt: Double
    public let callbackAt: Double
    public let presentedAt: Double?

    public init(acceptedAt: Double, drawStartedAt: Double, submittedAt: Double,
                callbackAt: Double, presentedAt: Double? = nil) {
        self.acceptedAt = acceptedAt
        self.drawStartedAt = drawStartedAt
        self.submittedAt = submittedAt
        self.callbackAt = callbackAt
        self.presentedAt = presentedAt
    }

    /// Metal reports host time; diagnostics use system uptime. Translate using
    /// adjacent clock readings at the callback, never a wall-clock offset.
    /// Zero means the drawable was not displayed (including a dropped frame).
    public static func presentationUptime(hostTime: Double, callbackHostTime: Double,
                                          callbackUptime: Double, submittedAt: Double) -> Double? {
        guard [hostTime, callbackHostTime, callbackUptime, submittedAt].allSatisfy({ $0.isFinite && $0 >= 0 }),
              hostTime > 0, hostTime <= callbackHostTime else { return nil }
        let uptime = callbackUptime - (callbackHostTime - hostTime)
        guard uptime >= submittedAt, uptime <= callbackUptime else { return nil }
        return uptime
    }
}

/// Carries the exact frame and renderer ownership frozen at
/// `MTLDrawable.addPresentedHandler` registration without depending on Metal.
/// The display fence and input gate are consumed only after the reliable
/// `display.presented` acknowledgement is accepted by the current transport.
public struct RemotePresentedFrameOperation: Equatable, Sendable {
    public let timing: RemoteFramePresentationTiming?
    public let version: UInt64
    public let frameMarkerToken: UInt32?
    public let presentationContext: RemoteFramePresentationContext

    public init(
        version: UInt64,
        frameMarkerToken: UInt32?,
        presentationContext: RemoteFramePresentationContext,
        timing: RemoteFramePresentationTiming? = nil
    ) {
        self.timing = timing
        self.version = version
        self.frameMarkerToken = frameMarkerToken
        self.presentationContext = presentationContext
    }

    public func belongsToConnection(
        currentPresentationContext: RemoteFramePresentationContext,
        currentGeneration: RemoteConnectionGeneration?,
        currentAttempt: RemoteConnectionAttemptToken?
    ) -> Bool {
        currentPresentationContext == presentationContext
            && presentationContext.generation != nil
            && presentationContext.generation == currentGeneration
            && presentationContext.connectionAttempt != nil
            && presentationContext.connectionAttempt == currentAttempt
    }

    @discardableResult
    public func commitDisplaySwitch(
        currentPresentationContext: RemoteFramePresentationContext,
        currentGeneration: RemoteConnectionGeneration?,
        currentAttempt: RemoteConnectionAttemptToken?,
        pendingSwitchToken: RemoteDisplaySwitchToken?,
        pendingSwitchAttempt: RemoteConnectionAttemptToken?,
        sessionState: RemoteSessionState,
        controllerState: RemoteControllerState,
        controlTransportReady: Bool,
        isDisconnecting: Bool,
        awaitingSwitchFrame: Bool,
        fence: inout RemoteDisplayPresentationFence,
        enqueueAcknowledgement: (UInt32) -> Bool,
        consumeGate: () -> Void
    ) -> Bool {
        guard
            sessionState == .streaming,
            controllerState == .controlling,
            controlTransportReady,
            !isDisconnecting,
            awaitingSwitchFrame,
            currentPresentationContext == presentationContext,
            let generation = presentationContext.generation,
            currentGeneration == generation,
            let attempt = presentationContext.connectionAttempt,
            currentAttempt == attempt,
            pendingSwitchAttempt == attempt,
            let switchToken = presentationContext.displaySwitchToken,
            pendingSwitchToken == switchToken,
            let acknowledgementToken = fence.markerForPresentation(
                token: switchToken,
                frameMarkerToken: frameMarkerToken,
                attempt: attempt
            ),
            enqueueAcknowledgement(acknowledgementToken),
            fence.present(
                token: switchToken,
                frameMarkerToken: frameMarkerToken,
                attempt: attempt,
                acknowledgementEnqueued: true
            )
        else {
            return false
        }
        consumeGate()
        return true
    }
}

public struct RemoteRecoveryFrameEpoch: Equatable, Sendable {
    public let generation: RemoteConnectionGeneration
    public let attempt: RemoteConnectionAttemptToken
    public let minimumFrameVersion: UInt64
    fileprivate let id: UUID

    fileprivate init(
        generation: RemoteConnectionGeneration,
        attempt: RemoteConnectionAttemptToken,
        minimumFrameVersion: UInt64
    ) {
        self.generation = generation
        self.attempt = attempt
        self.minimumFrameVersion = minimumFrameVersion
        id = UUID()
    }
}

/// Separates frame decode from actual renderer presentation during recovery.
/// Decode may update metadata, but only presentation of a fresh frame owned by
/// the current generation and connection attempt consumes the epoch.
public struct RemoteRecoveryFrameFence: Sendable {
    public private(set) var current: RemoteRecoveryFrameEpoch?

    public init() {}

    @discardableResult
    public mutating func begin(
        generation: RemoteConnectionGeneration,
        attempt: RemoteConnectionAttemptToken,
        minimumFrameVersion: UInt64
    ) -> RemoteRecoveryFrameEpoch {
        let epoch = RemoteRecoveryFrameEpoch(
            generation: generation,
            attempt: attempt,
            minimumFrameVersion: minimumFrameVersion
        )
        current = epoch
        return epoch
    }

    public func observeDecodedFrame(
        version: UInt64,
        generation: RemoteConnectionGeneration,
        attempt: RemoteConnectionAttemptToken
    ) -> Bool {
        guard let current else { return false }
        return current.generation == generation
            && current.attempt == attempt
            && version > current.minimumFrameVersion
    }

    @discardableResult
    public mutating func present(
        version: UInt64,
        generation: RemoteConnectionGeneration,
        attempt: RemoteConnectionAttemptToken,
        transportReady: Bool
    ) -> Bool {
        guard transportReady else { return false }
        guard observeDecodedFrame(
            version: version,
            generation: generation,
            attempt: attempt
        ) else {
            return false
        }
        current = nil
        return true
    }

    public mutating func cancel() {
        current = nil
    }
}

public struct RemoteOutageToken: Equatable, Sendable {
    fileprivate let id: UUID

    fileprivate init() {
        id = UUID()
    }
}

/// Opaque ownership fence for same-generation outage timers. Callers serialize
/// access (an actor or lock), then consume only the token that still owns the
/// active outage.
public struct RemoteOutageFence: Sendable {
    public private(set) var current: RemoteOutageToken?

    public init() {}

    @discardableResult
    public mutating func begin() -> RemoteOutageToken {
        let token = RemoteOutageToken()
        current = token
        return token
    }

    @discardableResult
    public mutating func end(_ token: RemoteOutageToken) -> Bool {
        guard current == token else { return false }
        current = nil
        return true
    }

    @discardableResult
    public mutating func consume(_ token: RemoteOutageToken) -> Bool {
        end(token)
    }

    public func owns(_ token: RemoteOutageToken) -> Bool {
        current == token
    }
}

public struct RemoteWatchdogArm: Equatable, Sendable {
    public let generation: RemoteConnectionGeneration
    fileprivate let id: UUID

    fileprivate init(generation: RemoteConnectionGeneration) {
        self.generation = generation
        id = UUID()
    }
}

/// Bounds the interval from an established transport to its first presented
/// frame. A transient outage cancels the old timer; recovery always gets a
/// fresh full interval and requires a fresh post-reconnect frame.
public actor RemoteFirstFrameWatchdog {
    public typealias Sleep = @Sendable (Duration) async throws -> Void
    public typealias BeforeFire = @Sendable () async -> Void
    public static let timeoutSeconds = 8

    private let timeout: Duration
    private let sleep: Sleep
    private let beforeFire: BeforeFire
    private let onTimeout:
        @Sendable (RemoteWatchdogArm) async -> Void
    private var armed: RemoteWatchdogArm?
    private var task: Task<Void, Never>?

    public init(
        timeout: Duration = .seconds(RemoteFirstFrameWatchdog.timeoutSeconds),
        sleep: @escaping Sleep = { duration in
            try await Task.sleep(for: duration)
        },
        beforeFire: @escaping BeforeFire = {},
        onTimeout: @escaping @Sendable (
            RemoteWatchdogArm
        ) async -> Void
    ) {
        self.timeout = timeout
        self.sleep = sleep
        self.beforeFire = beforeFire
        self.onTimeout = onTimeout
    }

    @discardableResult
    public func arm(
        generation: RemoteConnectionGeneration
    ) -> RemoteWatchdogArm {
        task?.cancel()
        let arm = RemoteWatchdogArm(generation: generation)
        armed = arm
        startTimer(arm: arm)
        return arm
    }

    public func pause(arm: RemoteWatchdogArm) {
        guard armed == arm else { return }
        task?.cancel()
        task = nil
    }

    public func resume(arm: RemoteWatchdogArm) {
        guard armed == arm, task == nil else { return }
        startTimer(arm: arm)
    }

    public func satisfy(arm: RemoteWatchdogArm) {
        guard armed == arm else { return }
        armed = nil
        task?.cancel()
        task = nil
    }

    public func cancel() {
        armed = nil
        task?.cancel()
        task = nil
    }

    private func startTimer(arm: RemoteWatchdogArm) {
        task = Task { [weak self, timeout, sleep, beforeFire] in
            do {
                try await sleep(timeout)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            await beforeFire()
            await self?.fire(arm: arm)
        }
    }

    private func fire(arm: RemoteWatchdogArm) async {
        guard armed == arm else { return }
        armed = nil
        task = nil
        await onTimeout(arm)
    }
}

/// Decides whether a consumed fresh-readiness timeout still belongs to the
/// active recovery. Presentation state is intentionally absent: a reconnect
/// can need fresh control readiness before its first frame becomes visible.
public enum RemoteControlReadinessTimeoutPolicy {
    public static func shouldRebuild(
        timedOutGeneration: RemoteConnectionGeneration,
        currentGeneration: RemoteConnectionGeneration?,
        requiresFreshReadiness: Bool,
        controlTransportReady: Bool,
        isDisconnecting: Bool
    ) -> Bool {
        timedOutGeneration == currentGeneration
            && requiresFreshReadiness
            && controlTransportReady
            && !isDisconnecting
    }
}

/// Bounds the post-reconnect wait for a fresh host controlReady. Older Macs
/// keep sending epoch 0; after a recovery that frame stays stale, so timeout
/// rebuilds the whole session where epoch 0 is valid again.
public actor RemoteControlReadinessWatchdog {
    public typealias Sleep = @Sendable (Duration) async throws -> Void
    public typealias BeforeFire = @Sendable () async -> Void
    public static let timeoutSeconds = 5

    private let timeout: Duration
    private let sleep: Sleep
    private let beforeFire: BeforeFire
    private let onTimeout:
        @Sendable (RemoteWatchdogArm) async -> Void
    private var armed: RemoteWatchdogArm?
    private var task: Task<Void, Never>?

    public init(
        timeout: Duration = .seconds(
            RemoteControlReadinessWatchdog.timeoutSeconds
        ),
        sleep: @escaping Sleep = { duration in
            try await Task.sleep(for: duration)
        },
        beforeFire: @escaping BeforeFire = {},
        onTimeout: @escaping @Sendable (
            RemoteWatchdogArm
        ) async -> Void
    ) {
        self.timeout = timeout
        self.sleep = sleep
        self.beforeFire = beforeFire
        self.onTimeout = onTimeout
    }

    @discardableResult
    public func arm(
        generation: RemoteConnectionGeneration
    ) -> RemoteWatchdogArm {
        task?.cancel()
        let arm = RemoteWatchdogArm(generation: generation)
        armed = arm
        task = Task { [weak self, timeout, sleep, beforeFire] in
            do {
                try await sleep(timeout)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            await beforeFire()
            await self?.fire(arm: arm)
        }
        return arm
    }

    public func satisfy(arm: RemoteWatchdogArm) {
        guard armed == arm else { return }
        armed = nil
        task?.cancel()
        task = nil
    }

    public func cancel() {
        armed = nil
        task?.cancel()
        task = nil
    }

    private func fire(arm: RemoteWatchdogArm) async {
        guard armed == arm else { return }
        armed = nil
        task = nil
        await onTimeout(arm)
    }
}
