#if os(macOS)
    import Foundation
    import NextingRemoteProtocol

    public struct HostFirstFrameWaitToken: Equatable, Sendable {
        fileprivate let id = UUID()
        let frameMarkerToken: UInt32

        fileprivate init() {
            frameMarkerToken = UInt32.random(in: 1...UInt32.max)
        }
    }

    public enum HostFirstFrameWaitError: Error, Equatable, Sendable {
        case timedOut
    }

    public typealias HostVideoFrameHandler =
        @Sendable (
            HostCapturedFrame,
            UInt32?,
            @escaping @Sendable (UInt32) -> Void
        ) -> Void

    private let ignoreEncodedFrameMarker: @Sendable (UInt32) -> Void = { _ in }

    private final class HostFirstFrameInterest: @unchecked Sendable {
        private struct Value {
            let token: HostFirstFrameWaitToken
            let displayId: String
        }

        private let lock = NSLock()
        private var value: Value?

        func replace(
            token: HostFirstFrameWaitToken,
            displayId: String
        ) {
            lock.withLock {
                value = Value(token: token, displayId: displayId)
            }
        }

        func clear(token: HostFirstFrameWaitToken?) {
            lock.withLock {
                guard token == nil || value?.token == token else { return }
                value = nil
            }
        }

        func clear(frameMarkerToken: UInt32) -> Bool {
            lock.withLock {
                guard value?.token.frameMarkerToken == frameMarkerToken else {
                    return false
                }
                value = nil
                return true
            }
        }

        func matchingToken(
            displayId: String
        ) -> HostFirstFrameWaitToken? {
            lock.withLock {
                value?.displayId == displayId ? value?.token : nil
            }
        }
    }

    /// One-shot waiter for the first successfully submitted pixel marker owned
    /// by a switched display. A replacement switch, cancellation, or timeout
    /// resumes and removes the old continuation, so capture callbacks cannot
    /// strand work.
    public actor HostFirstFrameWaiter {
        public typealias Sleep = @Sendable (Duration) async throws -> Void

        private struct Pending {
            let token: HostFirstFrameWaitToken
            let displayId: String
            var markerEncoded = false
            var continuation: CheckedContinuation<UInt32, any Error>?
            var timeoutTask: Task<Void, Never>?
        }

        // Covers the controller's bounded wait for a clear target picture.
        // Expiry still cleans up when an old controller never acknowledges.
        public static let markerLifetimeSeconds = 45

        private let timeout: Duration
        private let sleep: Sleep
        private let markerLifetime: Duration
        private let markerExpirySleep: Sleep?
        private nonisolated let interest = HostFirstFrameInterest()
        private var pending: Pending?
        private var activeMarkerToken: HostFirstFrameWaitToken?
        private var markerExpiryTask: Task<Void, Never>?

        public init(
            timeout: Duration = .seconds(6),
            sleep: @escaping Sleep = { duration in
                try await Task.sleep(for: duration)
            },
            markerLifetime: Duration = .seconds(
                HostFirstFrameWaiter.markerLifetimeSeconds
            ),
            markerExpirySleep: Sleep? = nil
        ) {
            self.timeout = timeout
            self.sleep = sleep
            self.markerLifetime = markerLifetime
            self.markerExpirySleep = markerExpirySleep
        }

        @discardableResult
        public func begin(displayId: String) -> HostFirstFrameWaitToken {
            cancel()
            let token = HostFirstFrameWaitToken()
            interest.replace(token: token, displayId: displayId)
            pending = Pending(token: token, displayId: displayId)
            return token
        }

        nonisolated func observationToken(
            displayId: String
        ) -> HostFirstFrameWaitToken? {
            interest.matchingToken(displayId: displayId)
        }

        public func observeEncodedMarker(
            token: HostFirstFrameWaitToken,
            displayId: String
        ) {
            guard
                pending?.token == token,
                pending?.displayId == displayId,
                interest.matchingToken(displayId: displayId) == token
            else {
                return
            }
            armMarkerExpiry(for: token)
            guard let continuation = pending?.continuation else {
                pending?.markerEncoded = true
                return
            }
            pending?.timeoutTask?.cancel()
            pending = nil
            continuation.resume(returning: token.frameMarkerToken)
        }

        public func wait(for token: HostFirstFrameWaitToken) async throws -> UInt32 {
            guard pending?.token == token else { throw CancellationError() }
            if pending?.markerEncoded == true {
                pending = nil
                return token.frameMarkerToken
            }
            return try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    guard pending?.token == token else {
                        continuation.resume(throwing: CancellationError())
                        return
                    }
                    pending?.continuation = continuation
                    let timeout = timeout
                    let sleep = sleep
                    pending?.timeoutTask = Task { [weak self] in
                        do {
                            try await sleep(timeout)
                        } catch {
                            return
                        }
                        guard !Task.isCancelled else { return }
                        await self?.timeOut(token)
                    }
                }
            } onCancel: {
                Task { await self.cancel(token) }
            }
        }

        public func complete(frameMarkerToken: UInt32) -> Bool {
            guard interest.clear(frameMarkerToken: frameMarkerToken) else {
                return false
            }
            if activeMarkerToken?.frameMarkerToken == frameMarkerToken {
                clearActiveMarker(token: activeMarkerToken)
            }
            return true
        }

        public func owns(_ token: HostFirstFrameWaitToken) -> Bool {
            pending?.token == token
        }

        public func cancel(_ token: HostFirstFrameWaitToken? = nil) {
            if let token,
                pending?.token != token,
                activeMarkerToken != token
            {
                return
            }
            if token == nil || pending?.token == token {
                finishCurrent(throwing: CancellationError())
            }
            if token == nil || activeMarkerToken == token {
                clearActiveMarker(token: token)
            }
        }

        private func timeOut(_ token: HostFirstFrameWaitToken) {
            guard pending?.token == token else { return }
            finishCurrent(throwing: HostFirstFrameWaitError.timedOut)
        }

        private func armMarkerExpiry(for token: HostFirstFrameWaitToken) {
            guard activeMarkerToken != token else { return }
            markerExpiryTask?.cancel()
            activeMarkerToken = token
            let markerLifetime = markerLifetime
            let markerExpirySleep = markerExpirySleep
            markerExpiryTask = Task { [weak self] in
                guard await Self.waitForMarkerExpiry(
                    lifetime: markerLifetime,
                    sleep: markerExpirySleep
                ) else { return }
                await self?.expireMarker(token)
            }
        }

        private nonisolated static func waitForMarkerExpiry(
            lifetime: Duration,
            sleep: Sleep?
        ) async -> Bool {
            do {
                if let sleep {
                    try await sleep(lifetime)
                } else {
                    // Avoid the default-argument async closure thunk here:
                    // Swift 6.2.3 aborts in swift_task_dealloc when that sleep
                    // is cancelled during display presentation. Keep the real
                    // deadline direct; tests can still inject a suspended sleep.
                    try await Task.sleep(for: lifetime)
                }
                return !Task.isCancelled
            } catch {
                return false
            }
        }

        private func expireMarker(_ token: HostFirstFrameWaitToken) {
            guard activeMarkerToken == token else { return }
            clearActiveMarker(token: token)
        }

        private func clearActiveMarker(token: HostFirstFrameWaitToken?) {
            guard token == nil || activeMarkerToken == token else { return }
            let ownedToken = activeMarkerToken
            activeMarkerToken = nil
            markerExpiryTask?.cancel()
            markerExpiryTask = nil
            interest.clear(token: ownedToken ?? token)
        }

        private func finishCurrent(throwing error: any Error) {
            let token = pending?.token
            let continuation = pending?.continuation
            pending?.timeoutTask?.cancel()
            pending = nil
            interest.clear(token: token)
            continuation?.resume(throwing: error)
        }
    }

    public actor HostSessionCoordinator {
        public typealias CloseTransport =
            @Sendable () async -> Void
        public typealias DisplaySwitchHandler =
            @Sendable (HostDisplayGeometry, UInt32) async -> Void

        private let capture: any HostCaptureSession
        private let input: any HostInputSession
        private let frameHandler: HostVideoFrameHandler
        private let firstFrameWaiter: HostFirstFrameWaiter
        private let captureEventHandler: HostCaptureRuntimeEventHandler
        private let closeTransport: CloseTransport
        private let displaySwitchHandler: DisplaySwitchHandler
        private var machine = RemoteSessionMachine()
        private var generation: RemoteConnectionGeneration?
        private var display: HostDisplayGeometry?
        private var expectedInputEpoch: UInt64 = 0
        private var inputPermissionSuspended = false
        private var micOnlyMode = false
        private var micOnlyAllowsHotkey = false
        private var captureStarted = false
        private var captureStarting = false
        private var captureStartWaiters:
            [CheckedContinuation<Void, Error>] = []
        private var didCloseTransport = false

        public init(
            capture: any HostCaptureSession,
            input: any HostInputSession,
            frameHandler: @escaping HostVideoFrameHandler = { _, _, _ in },
            firstFrameWaiter: HostFirstFrameWaiter = HostFirstFrameWaiter(),
            captureEventHandler: @escaping HostCaptureRuntimeEventHandler = {
                _ in
            },
            closeTransport: @escaping CloseTransport = {},
            displaySwitchHandler: @escaping DisplaySwitchHandler = { _, _ in }
        ) {
            self.capture = capture
            self.input = input
            self.frameHandler = frameHandler
            self.firstFrameWaiter = firstFrameWaiter
            self.captureEventHandler = captureEventHandler
            self.closeTransport = closeTransport
            self.displaySwitchHandler = displaySwitchHandler
        }

        public var state: RemoteSessionState {
            machine.state
        }

        public var activeDisplayId: String? {
            display?.id
        }

        public var currentInputEpoch: UInt64 {
            expectedInputEpoch
        }

        public func currentCursorState() async -> RemoteCursorState? {
            await input.currentCursorState()
        }

        public func authorize(
            generation: RemoteConnectionGeneration
        ) async {
            await firstFrameWaiter.cancel()
            if machine.state != .idle && machine.state != .closed {
                await disconnect(reason: .normal)
            }
            machine = RemoteSessionMachine(initial: .authorized)
            self.generation = generation
            display = nil
            expectedInputEpoch = 0
            inputPermissionSuspended = false
            micOnlyMode = false
            micOnlyAllowsHotkey = false
            captureStarted = false
            captureStarting = false
            resumeCaptureStartWaiters(throwing: CancellationError())
            didCloseTransport = false
        }

        public func markSignalConnected(
            generation: RemoteConnectionGeneration
        ) async throws {
            guard generation == self.generation else {
                return
            }
            try machine.apply(.signalConnected)
        }

        /// Warm ScreenCaptureKit before ICE/DTLS finish. Frames pushed this
        /// early are dropped by libwebrtc until the sender is writable; the
        /// win is hiding SCStream startup from the first-frame path.
        public func startCapture(
            profile: RemoteQualityProfile,
            generation: RemoteConnectionGeneration
        ) async throws {
            guard generation == self.generation else {
                return
            }
            guard
                machine.state == .authorized
                    || machine.state == .signaling
                    || machine.state == .connected
                    || machine.state == .streaming
                    || machine.state == .reconnecting
            else {
                throw RemoteSessionStateError.invalidTransition
            }
            try await ensureCaptureStarted(profile: profile)
        }

        public func startStreaming(
            profile: RemoteQualityProfile,
            generation: RemoteConnectionGeneration
        ) async throws {
            guard
                generation == self.generation,
                machine.state == .connected
            else {
                throw RemoteSessionStateError.invalidTransition
            }
            try await ensureCaptureStarted(profile: profile)
            guard let display else {
                throw HostCaptureError.displayUnavailable
            }
            await capture.armStallWatchdog()
            if !inputPermissionSuspended {
                await input.begin(generation: generation, display: display)
            }
            try machine.apply(.mediaStarted)
        }

        /// Enters standalone mic-only mode without starting ScreenCaptureKit
        /// or attaching display geometry. Machine state stays `.connected` (never
        /// `.streaming`) so general input events are unconditionally rejected.
        /// When `allowHotkey` is true, advances `expectedInputEpoch` (> 0) and
        /// authorizes `applyMicHotkey` if Accessibility is not suspended.
        public func startMicOnly(
            generation: RemoteConnectionGeneration,
            allowHotkey: Bool
        ) async throws {
            guard
                generation == self.generation,
                machine.state == .connected
            else {
                throw RemoteSessionStateError.invalidTransition
            }
            micOnlyMode = true
            micOnlyAllowsHotkey = allowHotkey
            if allowHotkey {
                guard expectedInputEpoch < RemoteInputEpoch.maximumSafeInteger else {
                    throw RemoteWireError.invalidValue
                }
                expectedInputEpoch += 1
                if !inputPermissionSuspended {
                    await input.authorizeForMicOnly(generation: generation)
                }
            }
        }

        private func ensureCaptureStarted(
            profile: RemoteQualityProfile
        ) async throws {
            if captureStarted {
                return
            }
            if captureStarting {
                try await withCheckedThrowingContinuation { continuation in
                    captureStartWaiters.append(continuation)
                }
                return
            }
            captureStarting = true
            let downstreamFrameHandler = frameHandler
            let firstFrameWaiter = firstFrameWaiter
            do {
                let startedDisplay = try await capture.start(
                    profile: profile,
                    frameHandler: { frame in
                        let observationToken =
                            firstFrameWaiter.observationToken(
                                displayId: frame.display.id
                            )
                        guard let observationToken else {
                            downstreamFrameHandler(
                                frame,
                                nil,
                                ignoreEncodedFrameMarker
                            )
                            return
                        }
                        let displayId = frame.display.id
                        downstreamFrameHandler(
                            frame,
                            observationToken.frameMarkerToken
                        ) { encodedMarkerToken in
                            guard encodedMarkerToken
                                == observationToken.frameMarkerToken
                            else {
                                return
                            }
                            Task<Void, Never> {
                                await firstFrameWaiter.observeEncodedMarker(
                                    token: observationToken,
                                    displayId: displayId
                                )
                            }
                        }
                    },
                    eventHandler: captureEventHandler
                )
                guard captureStarting else {
                    await capture.stop()
                    throw CancellationError()
                }
                display = startedDisplay
                captureStarted = true
                captureStarting = false
                resumeCaptureStartWaiters()
            } catch {
                captureStarting = false
                resumeCaptureStartWaiters(throwing: error)
                throw error
            }
        }

        private func resumeCaptureStartWaiters(throwing error: Error? = nil) {
            let waiters = captureStartWaiters
            captureStartWaiters.removeAll()
            if let error {
                waiters.forEach { $0.resume(throwing: error) }
            } else {
                waiters.forEach { $0.resume() }
            }
        }

        public func markConnectionLost(
            generation: RemoteConnectionGeneration
        ) async throws {
            guard generation == self.generation else {
                return
            }
            guard machine.state != .reconnecting else { return }
            guard expectedInputEpoch < RemoteInputEpoch.maximumSafeInteger else {
                throw RemoteWireError.invalidValue
            }
            try machine.apply(.connectionLost)
            expectedInputEpoch += 1
            await input.stop()
        }

        public func markTransportRecovered(
            generation: RemoteConnectionGeneration
        ) async throws {
            guard generation == self.generation else {
                return
            }
            if micOnlyMode {
                try machine.apply(.signalConnected)
                if micOnlyAllowsHotkey, !inputPermissionSuspended {
                    await input.authorizeForMicOnly(generation: generation)
                }
                return
            }
            guard let display else {
                return
            }
            try machine.apply(.transportRecovered)
            if !inputPermissionSuspended {
                await input.begin(generation: generation, display: display)
            }
        }

        /// Permission loss gates input without interrupting the video stream.
        /// Both edges advance the epoch so queued input and delayed readiness
        /// from before revocation cannot reopen control after restoration.
        @discardableResult
        public func suspendInputPermission(
            generation: RemoteConnectionGeneration
        ) async throws -> UInt64? {
            guard generation == self.generation, !inputPermissionSuspended else {
                return nil
            }
            guard expectedInputEpoch < RemoteInputEpoch.maximumSafeInteger else {
                throw RemoteWireError.invalidValue
            }
            inputPermissionSuspended = true
            expectedInputEpoch += 1
            let epoch = expectedInputEpoch
            await input.stop()
            return epoch
        }

        @discardableResult
        public func resumeInputPermission(
            generation: RemoteConnectionGeneration
        ) async throws -> UInt64? {
            guard generation == self.generation, inputPermissionSuspended else {
                return nil
            }
            guard expectedInputEpoch < RemoteInputEpoch.maximumSafeInteger else {
                throw RemoteWireError.invalidValue
            }
            expectedInputEpoch += 1
            inputPermissionSuspended = false
            let epoch = expectedInputEpoch
            if micOnlyMode {
                if micOnlyAllowsHotkey, machine.state == .connected {
                    await input.authorizeForMicOnly(generation: generation)
                }
            } else if machine.state == .streaming, let display {
                await input.begin(generation: generation, display: display)
            }
            return epoch
        }

        /// Shared input fence for actions on a dedicated data channel.
        public func acceptsControl(generation: RemoteConnectionGeneration, inputEpoch: UInt64?) -> Bool {
            machine.state == .streaming && !inputPermissionSuspended && generation == self.generation
                && (inputEpoch == expectedInputEpoch || (inputEpoch == nil && expectedInputEpoch == 0))
        }

        public func receive(
            _ event: RemoteInputEvent,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool {
            guard acceptsControl(generation: generation, inputEpoch: event.inputEpoch) else {
                return false
            }
            if event.kind == .displayPresented {
                try event.validate()
                guard let frameMarkerToken = event.frameMarkerToken else {
                    throw HostInputError.invalidEvent
                }
                return await firstFrameWaiter.complete(
                    frameMarkerToken: frameMarkerToken
                )
            }
            // Display switching is a capture concern, not input injection.
            // The ordered control channel guarantees events after this one
            // are mapped against the new display's geometry.
            if event.kind == .selectDisplay {
                try event.validate()
                guard let displayId = event.displayId else {
                    throw HostInputError.invalidEvent
                }
                let frameWaitToken = await firstFrameWaiter.begin(
                    displayId: displayId
                )
                let switchInputEpoch = expectedInputEpoch
                do {
                    let newDisplay = try await capture.switchDisplay(
                        to: displayId
                    )
                    guard generation == self.generation else {
                        throw CancellationError()
                    }
                    display = newDisplay
                    guard machine.state == .streaming,
                        !inputPermissionSuspended,
                        expectedInputEpoch == switchInputEpoch
                    else { throw CancellationError() }
                    await input.begin(
                        generation: generation,
                        display: newDisplay
                    )
                    let frameMarkerToken =
                        try await firstFrameWaiter.wait(for: frameWaitToken)
                    await displaySwitchHandler(
                        newDisplay,
                        frameMarkerToken
                    )
                    return true
                } catch {
                    await firstFrameWaiter.cancel(frameWaitToken)
                    throw error
                }
            }
            return try await input.apply(
                event,
                generation: generation
            )
        }

        public func disconnect(reason: RemoteCloseReason) async {
            guard machine.state != .closed else {
                return
            }
            if machine.state != .closing {
                try? machine.apply(.closeRequested)
            }
            if captureStarted || captureStarting {
                await capture.stop()
                captureStarted = false
            }
            captureStarting = false
            resumeCaptureStartWaiters(throwing: CancellationError())
            await firstFrameWaiter.cancel()
            await input.stop()
            if !didCloseTransport {
                didCloseTransport = true
                await closeTransport()
            }
            try? machine.apply(.closed(reason: reason))
            micOnlyMode = false
            micOnlyAllowsHotkey = false
            generation = nil
            display = nil
        }
    }
#endif
