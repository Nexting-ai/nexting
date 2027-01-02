#if os(macOS)
    import AVFoundation
    import CoreGraphics
    import CoreMedia
    import CoreVideo
    import Foundation
    import NextingRemoteProtocol
    import NextingRemoteWebRTC
    @preconcurrency import ScreenCaptureKit

    public struct HostCapturedFrame: @unchecked Sendable {
        public let pixelBuffer: CVPixelBuffer
        public let timestampNs: Int64
        public let display: HostDisplayGeometry
        /// Fresh-picture evidence only; false also covers unconfirmed SCK status.
        public let hasNewContent: Bool
        public let isReplay: Bool

        public init(
            pixelBuffer: CVPixelBuffer,
            timestampNs: Int64,
            display: HostDisplayGeometry,
            hasNewContent: Bool = true,
            isReplay: Bool = false
        ) {
            self.pixelBuffer = pixelBuffer
            self.timestampNs = timestampNs
            self.display = display
            self.hasNewContent = hasNewContent
            self.isReplay = isReplay
        }

        func replayed(timestampNs: Int64) -> Self {
            Self(pixelBuffer: pixelBuffer, timestampNs: timestampNs,
                 display: display, hasNewContent: false, isReplay: true)
        }
    }

    enum HostCaptureContentEvidence {
        static func hasNewContent(_ sample: CMSampleBuffer) -> Bool {
            let attachments = CMSampleBufferGetSampleAttachmentsArray(
                sample, createIfNecessary: false
            ) as? [[SCStreamFrameInfo: Any]]
            return attachments?.first?[.status] as? Int == SCFrameStatus.complete.rawValue
        }
    }

    public typealias HostCapturedFrameHandler =
        @Sendable (
            HostCapturedFrame
        ) -> Void

    public enum HostCaptureRuntimeEvent: Equatable, Sendable {
        case interrupted(code: String, attempt: Int)
        case recovered
        case stopped(code: String)
    }

    public typealias HostCaptureRuntimeEventHandler =
        @Sendable (HostCaptureRuntimeEvent) -> Void

    enum HostCaptureRecoveryDecision: Equatable, Sendable {
        case retry(afterMilliseconds: Int)
        case stop(code: String)
    }

    enum HostCaptureRecoveryPolicy {
        static func decision(
            errorCode: Int,
            failedAttempt: Int
        ) -> HostCaptureRecoveryDecision {
            switch errorCode {
            case -3801:
                return .stop(code: "remote_screen_recording_denied")
            case -3803:
                return .stop(code: "remote_capture_entitlement_missing")
            case -3817:
                return .stop(
                    code: "remote_screen_recording_stopped_by_user"
                )
            case -3805, -3811, -3821:
                let backoff = [250, 1_000, 3_000]
                guard failedAttempt > 0, failedAttempt <= backoff.count else {
                    return .stop(
                        code: "remote_host_capture_recovery_exhausted"
                    )
                }
                return .retry(
                    afterMilliseconds: backoff[failedAttempt - 1]
                )
            default:
                return .stop(code: "remote_host_capture_stopped")
            }
        }
    }

    enum HostScreenCapturePromptPolicy {
        static func shouldQueryShareableContent(
            preflightGranted: Bool
        ) -> Bool {
            preflightGranted
        }

        static func startFailureCode(
            isScreenCaptureDomain: Bool,
            code: Int
        ) -> String {
            let mapped = isScreenCaptureDomain ? code : 0
            switch HostCaptureRecoveryPolicy.decision(
                errorCode: mapped,
                failedAttempt: 1
            ) {
            case .stop(let closeCode):
                return closeCode
            case .retry:
                return "remote_host_session_failed"
            }
        }
    }

    public enum HostEarlyCaptureFailurePolicy: Sendable {
        public static func shouldFinishSession(code: String) -> Bool {
            switch code {
            case "remote_screen_recording_denied",
                "remote_capture_entitlement_missing",
                "remote_screen_recording_stopped_by_user":
                return true
            default:
                return false
            }
        }
    }

    actor HostWarmResourceCache<Value: Sendable> {
        typealias Loader = @Sendable () async throws -> Value

        private struct InFlight {
            let id: UUID
            let revision: UInt64
            let task: Task<Value, any Error>
        }

        private var cached: Value?
        private var inFlight: InFlight?
        private var revision: UInt64 = 0

        func value(
            forceRefresh: Bool = false,
            load: @escaping Loader
        ) async throws -> Value {
            var needsRefresh = forceRefresh
            while true {
                if let inFlight {
                    do {
                        let value = try await inFlight.task.value
                        let isCurrent = revision == inFlight.revision
                        if self.inFlight?.id == inFlight.id {
                            self.inFlight = nil
                            if isCurrent {
                                cached = value
                            }
                        }
                        if isCurrent {
                            return value
                        }
                        needsRefresh = true
                        continue
                    } catch {
                        if self.inFlight?.id == inFlight.id {
                            self.inFlight = nil
                        }
                        throw error
                    }
                }
                if !needsRefresh, let cached {
                    return cached
                }

                let id = UUID()
                let task = Task { try await load() }
                inFlight = InFlight(
                    id: id,
                    revision: revision,
                    task: task
                )
                needsRefresh = false
            }
        }

        func invalidate() {
            revision &+= 1
            cached = nil
        }
    }

    /// Shared ScreenCaptureKit cache for the Host process. Automatic remote
    /// sessions never query ScreenCaptureKit until preflight is granted;
    /// permission prompting belongs exclusively to the explicit setup action.
    enum HostShareableContentQuery {
        private struct ShareableContentBox: @unchecked Sendable {
            let content: SCShareableContent
        }

        private static let cache = HostWarmResourceCache<ShareableContentBox>()
        private static let observeDisplayChanges: Void = {
            CGDisplayRegisterReconfigurationCallback(
                { _, _, _ in
                    Task { await HostShareableContentQuery.invalidate() }
                },
                nil
            )
        }()

        static func invalidate() async {
            await cache.invalidate()
        }

        static func fetch(
            forceRefresh: Bool = false
        ) async throws -> SCShareableContent {
            _ = observeDisplayChanges
            let preflightGranted = CGPreflightScreenCaptureAccess()
            guard
                HostScreenCapturePromptPolicy.shouldQueryShareableContent(
                    preflightGranted: preflightGranted
                )
            else {
                HostDiag.log(
                    "capture skip shareable content: permission preflight denied"
                )
                throw HostCaptureError.screenRecordingDenied
            }

            let box = try await cache.value(forceRefresh: forceRefresh) {
                let started = ContinuousClock.now
                do {
                    let content = try await SCShareableContent
                        .excludingDesktopWindows(
                            false,
                            onScreenWindowsOnly: true
                        )
                    let elapsedMs =
                        (ContinuousClock.now - started) / .milliseconds(1)
                    HostDiag.log(
                        "capture fetched shareable content in \(elapsedMs)ms"
                    )
                    return ShareableContentBox(content: content)
                } catch {
                    throw HostCaptureError.wrapping(error)
                }
            }
            return box.content
        }
    }

    public protocol HostCaptureSession: Sendable {
        func start(
            profile: RemoteQualityProfile,
            frameHandler: @escaping HostCapturedFrameHandler,
            eventHandler: @escaping HostCaptureRuntimeEventHandler
        ) async throws -> HostDisplayGeometry
        func switchDisplay(
            to displayId: String
        ) async throws -> HostDisplayGeometry
        func armStallWatchdog() async
        func stop() async
    }

    /// Enumerates every capturable display. Main display first, then by
    /// displayID ascending so phone-side numbering is stable across calls.
    public enum HostDisplayCatalog {
        public static func list() async throws -> [RemoteDisplayInfo] {
            let content = try await HostShareableContentQuery.fetch()
            let mainId = CGMainDisplayID()
            return content.displays
                .map { display in
                    RemoteDisplayInfo(
                        id: String(display.displayID),
                        frameX: display.frame.origin.x,
                        frameY: display.frame.origin.y,
                        frameWidth: display.frame.width,
                        frameHeight: display.frame.height,
                        pixelWidth: display.width,
                        pixelHeight: display.height,
                        isMain: display.displayID == mainId
                    )
                }
                .sorted { lhs, rhs in
                    if lhs.isMain != rhs.isMain { return lhs.isMain }
                    // ids are String(displayID); compare numerically so a
                    // 10+ display setup doesn't interleave ("10" < "2").
                    switch (UInt32(lhs.id), UInt32(rhs.id)) {
                    case let (l?, r?): return l < r
                    default: return lhs.id < rhs.id
                    }
                }
        }
    }

    public struct HostCaptureError: Error, Equatable, Sendable {
        public let code: String

        public static let displayUnavailable = Self(
            code: "remote_host_display_unavailable"
        )
        public static let alreadyRunning = Self(
            code: "remote_host_capture_already_running"
        )
        public static let screenRecordingDenied = Self(
            code: "remote_screen_recording_denied"
        )

        public static func wrapping(_ error: Error) -> HostCaptureError {
            if let existing = error as? HostCaptureError {
                return existing
            }
            let nsError = error as NSError
            return Self(
                code: HostScreenCapturePromptPolicy.startFailureCode(
                    isScreenCaptureDomain: nsError.domain
                        == SCStreamErrorDomain,
                    code: nsError.code
                )
            )
        }
    }

    final class HostCaptureOutputEpoch: @unchecked Sendable {
        private var display: HostDisplayGeometry
        private let lock = NSLock()
        private var isActive = true
        private var revision: UInt64 = 0
        private var deliveredFrame = false

        init(display: HostDisplayGeometry) {
            self.display = display
        }

        var activeDisplay: HostDisplayGeometry? {
            lock.withLock { isActive ? display : nil }
        }

        var frameLease: (display: HostDisplayGeometry, revision: UInt64)? {
            lock.withLock { isActive ? (display, revision) : nil }
        }

        var hasDeliveredFrame: Bool { lock.withLock { deliveredFrame } }

        func acceptFrame(revision: UInt64) -> Bool {
            lock.withLock {
                guard isActive, self.revision == revision else { return false }
                deliveredFrame = true
                return true
            }
        }

        func replaceDisplay(_ display: HostDisplayGeometry) {
            lock.withLock {
                self.display = display
                revision &+= 1
                deliveredFrame = false
            }
        }

        func deactivate() {
            lock.withLock { isActive = false }
        }

        func activate() {
            lock.withLock { isActive = true }
        }
    }

    final class CaptureOutput:
        NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable
    {
        private let epoch: HostCaptureOutputEpoch
        let handler: HostCapturedFrameHandler
        let stopHandler: @Sendable (Error) -> Void
        private let lock = NSLock()
        private var stopNotificationActive = true
        private var firstFrameHandler: (@Sendable () -> Void)?

        init(
            display: HostDisplayGeometry,
            handler: @escaping HostCapturedFrameHandler,
            firstFrameHandler: (@Sendable () -> Void)? = nil,
            stopHandler: @escaping @Sendable (Error) -> Void
        ) {
            epoch = HostCaptureOutputEpoch(display: display)
            self.handler = handler
            self.firstFrameHandler = firstFrameHandler
            self.stopHandler = stopHandler
        }

        func stream(
            _ stream: SCStream,
            didStopWithError error: Error
        ) {
            reportStop(error)
        }

        /// One stop notification per output, whether SCStream reported it
        /// or a late startCapture failure did.
        func reportStop(_ error: Error) {
            if claimStopNotification() {
                stopHandler(error)
            }
        }

        /// Takes the one stop notification; false once deactivated or taken.
        func claimStopNotification() -> Bool {
            lock.withLock {
                guard stopNotificationActive else { return false }
                stopNotificationActive = false
                return true
            }
        }

        var hasDeliveredFrame: Bool { epoch.hasDeliveredFrame }

        var displaySnapshot: HostDisplayGeometry? {
            epoch.activeDisplay
        }

        func deactivate() {
            epoch.deactivate()
            lock.withLock {
                stopNotificationActive = false
            }
        }

        func mute() {
            epoch.deactivate()
        }

        func unmute() {
            epoch.activate()
        }

        func replaceDisplay(_ display: HostDisplayGeometry) {
            epoch.replaceDisplay(display)
        }

        func stream(
            _ stream: SCStream,
            didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
            of outputType: SCStreamOutputType
        ) {
            guard
                let lease = epoch.frameLease,
                outputType == .screen,
                sampleBuffer.isValid,
                sampleBuffer.dataReadiness == .ready,
                let pixelBuffer = sampleBuffer.imageBuffer
            else {
                return
            }
            let timestamp = sampleBuffer.presentationTimeStamp
            let seconds = CMTimeGetSeconds(timestamp)
            guard seconds.isFinite, seconds >= 0 else {
                return
            }
            let nanoseconds = Int64(
                seconds * Double(NSEC_PER_SEC)
            )
            guard epoch.acceptFrame(revision: lease.revision) else { return }
            let display = lease.display
            // Capture progress is sampled by the watchdog; no file I/O here.
            handler(
                .init(
                    pixelBuffer: pixelBuffer,
                    timestampNs: nanoseconds,
                    display: display,
                    hasNewContent: HostCaptureContentEvidence.hasNewContent(sampleBuffer)
                )
            )
            let firstFrame: (@Sendable () -> Void)? = lock.withLock {
                defer { firstFrameHandler = nil }
                return firstFrameHandler
            }
            firstFrame?()
        }
    }

    /// Holds one memcpy'd replay frame. Updated from the SCStream callback
    /// without hopping to the actor, so the source IOSurface is still valid.
    final class HostReplayFrameHold: @unchecked Sendable {
        private let lock = NSLock()
        private var frame: HostCapturedFrame?
        /// Retained copy + new copy + up to two replays still in the encoder
        /// pipeline at the 30/60 fps cadence fill.
        private let pool = HostReplayBufferPool(capacity: 4)
        private var revision: UInt64 = 0

        func consider(_ frame: HostCapturedFrame, isCurrent: @Sendable () -> Bool = { true }) {
            let revision = lock.withLock { self.revision }
            // Keep the final picture of a burst, including a new display. A
            // time-throttled copy can replay an older picture forever once idle.
            guard
                let copied = pool.copy(frame.pixelBuffer)
            else {
                // Never replay an older desktop after a newer capture could
                // not be copied. The live frame still reaches the encoder.
                lock.withLock {
                    if self.revision == revision { self.frame = nil }
                }
                return
            }
            lock.withLock {
                guard self.revision == revision, isCurrent() else { return }
                self.frame = HostCapturedFrame(
                    pixelBuffer: copied,
                    timestampNs: frame.timestampNs,
                    display: frame.display
                )
            }
        }

        func snapshotAndBump(by nanoseconds: Int64) -> HostCapturedFrame? {
            lock.lock()
            defer { lock.unlock() }
            guard let frame else { return nil }
            let next = frame.replayed(
                timestampNs: frame.timestampNs &+ max(1, nanoseconds)
            )
            self.frame = next
            return next
        }

        func clear() {
            lock.withLock {
                frame = nil
                revision &+= 1
            }
        }
    }

    public actor HostDisplayCapture: HostCaptureSession {
        private let requestedDisplayId: CGDirectDisplayID?
        private let includeCursor: Bool
        private let diagnosticGeneration: RemoteConnectionGeneration?
        private let queue = DispatchQueue(
            label: "com.nexting.remote.screen-capture",
            qos: .userInteractive
        )
        private var stream: SCStream?
        private var output: CaptureOutput?
        private var sessionID: UUID?
        private var streamID: UUID?
        private var activeProfile: RemoteQualityProfile?
        private var targetCadenceFramesPerSecond: Int?
        private var activeFrameHandler: HostCapturedFrameHandler?
        private var activeEventHandler: HostCaptureRuntimeEventHandler?
        private var recovery = HostCaptureRecoveryLedger()
        private var restartTask: Task<Void, Never>?
        private var contentPreparation: Task<Void, Never>?
        private var currentDisplayId: String?
        /// Set by stop(); a switch or restart that is suspended mid-flight
        /// must not resurrect a stream after the session tore capture down.
        private var stopRequested = false
        private var directCaptureTask: Task<Void, Never>?
        private var slots: [String: DisplaySlot] = [:]
        private var hotSet = RemoteDisplayHotSet()
        private var lockedOutputSize: (width: Int, height: Int)?
        private let activity = HostCaptureActivity()
        private var lastFrameAt: ContinuousClock.Instant? { activity.snapshot.lastFrameAt }
        private let replayHold = HostReplayFrameHold()
        private var lastPreparationReportAt: ContinuousClock.Instant?
        private var frameSequence: UInt64 { activity.snapshot.frames }
        private var livenessTask: Task<Void, Never>?
        private let cadence = HostFrameCadencePacer()
        private var livenessPaused = false
        private var streamingActive = false
        private var rebuildInFlight = false
        private var captureStartedAt: ContinuousClock.Instant?
        private var lockTransitions = HostCaptureLockTransitions(locked: false)
        private var unlockTask: Task<Void, Never>?
        private var unlockCandidate: DisplaySlot?
        private var unlockRetry = 0
        private var stickyWindowList = false
        private var directDisplayId: CGDirectDisplayID?
        private var windowListGeometry: HostDisplayGeometry?
        private var silentStartTask: Task<Void, Never>?
        private var lockPollTask: Task<Void, Never>?
        private var screenLockMonitor: HostScreenLockMonitor?
        /// Window-list capture is either the lock screen (the loginwindow
        /// shield is above any privacy cover) or a degraded fallback that
        /// cannot prove cover exclusion.
        private var directSourceIsLockScreen = false
        private var sourceObserver: (@Sendable () -> Void)?
        private var localPrivacyObserver: NSObjectProtocol?
        private var appliedLocalCovers: Set<UInt32> = []

        private struct DisplaySlot {
            var stream: SCStream
            var output: CaptureOutput
            var geometry: HostDisplayGeometry
            var streamID: UUID
        }

        public init(
            displayId: CGDirectDisplayID? = nil,
            includeCursor: Bool = true,
            diagnosticGeneration: RemoteConnectionGeneration? = nil
        ) {
            requestedDisplayId = displayId
            self.includeCursor = includeCursor
            self.diagnosticGeneration = diagnosticGeneration
        }

        public static func prewarmProcessShareableContent() async {
            _ = try? await HostShareableContentQuery.fetch()
        }

        /// Refresh once for a new session while signaling and ICE run. Capture
        /// and the catalog then read the same process cache, which display
        /// callbacks invalidate; there is no second stale 60-second cache.
        public func prewarm() async {
            guard !stopRequested else { return }
            if contentPreparation == nil {
                contentPreparation = Task {
                    if (try? await HostShareableContentQuery.fetch(forceRefresh: true)) != nil {
                        HostDiag.log("capture prewarmed fresh shareable content")
                    }
                }
            }
            await contentPreparation?.value
        }

        private func shareableContent(
            forceRefresh: Bool = false
        ) async throws -> SCShareableContent {
            do {
                return try await HostShareableContentQuery.fetch(forceRefresh: forceRefresh)
            } catch {
                throw HostCaptureError.wrapping(error)
            }
        }

        public func start(
            profile: RemoteQualityProfile,
            frameHandler: @escaping HostCapturedFrameHandler,
            eventHandler: @escaping HostCaptureRuntimeEventHandler
        ) async throws -> HostDisplayGeometry {
            guard sessionID == nil else {
                throw HostCaptureError.alreadyRunning
            }
            let sessionID = UUID()
            self.sessionID = sessionID
            stopRequested = false
            if localPrivacyObserver == nil {
                localPrivacyObserver = Self.observeLocalPrivacyCovers(self)
            }
            activeProfile = profile
            activeFrameHandler = frameHandler
            activeEventHandler = eventHandler
            recovery.reset()
            stickyWindowList = false
            do {
                if HostLockScreenCapturePolicy.source(
                    screenLocked: HostScreenLockMonitor.isLocked(),
                    hasReceivedAnyFrame: false,
                    nanosecondsSinceCaptureStart: 0,
                    stickyWindowList: false
                ) == .windowList {
                    if let geometry = startDirectDisplayFallback(
                        profile: profile,
                        frameHandler: frameHandler,
                        sessionID: sessionID
                    ) {
                        HostDiag.log(
                            "capture lock-screen window-list display=\(geometry.id)"
                        )
                        directSourceIsLockScreen = true
                        startLockMonitor()
                        notifySourceObserver()
                        return geometry
                    }
                }
                await prewarm()
                let content = try await shareableContent()
                guard !stopRequested, self.sessionID == sessionID else {
                    throw CancellationError()
                }
                lockedOutputSize = HostCaptureStreamPolicy.maxAlignedSize(
                    content.displays.map { display in
                        let sized = profile.capturePixelSize(
                            width: display.width,
                            height: display.height
                        )
                        return (sized.width, sized.height)
                    }
                )
                if let locked = lockedOutputSize {
                    HostDiag.log(
                        "capture lock output=\(locked.width)x\(locked.height) displays=\(content.displays.count)"
                    )
                }
                let targetId = requestedDisplayId ?? CGMainDisplayID()
                guard
                    let display = content.displays.first(where: {
                        $0.displayID == targetId
                    })
                else {
                    throw HostCaptureError.displayUnavailable
                }
                let configuration = captureConfiguration(
                    display: display,
                    profile: profile
                )
                let geometry = Self.geometry(
                    for: display,
                    configuration: configuration
                )
                let streamID = UUID()
                let started = try await startStream(
                    filter: Self.contentFilter(for: display, in: content),
                    configuration: configuration,
                    geometry: geometry,
                    frameHandler: frameHandler,
                    sessionID: sessionID,
                    streamID: streamID,
                    logPrefix: "capture startCapture"
                )
                // A stop during the start must not adopt this stream; its
                // startCapture may still be pending, so don't wait on it.
                guard !stopRequested, self.sessionID == sessionID else {
                    started.output.deactivate()
                    try? started.stream.removeStreamOutput(
                        started.output,
                        type: .screen
                    )
                    Self.endCaptureWithoutWaiting(started.stream)
                    throw CancellationError()
                }
                self.output = started.output
                self.stream = started.stream
                self.streamID = streamID
                currentDisplayId = geometry.id
                rememberActiveSlot(
                    stream: started.stream,
                    output: started.output,
                    geometry: geometry,
                    streamID: streamID
                )
                startLockMonitor()
                armSilentStartWatchdog()
                // A cached catalog may predate live covers; let privacy
                // re-prove exclusion on the fresh stream.
                notifySourceObserver()
                return geometry
            } catch {
                // A stop while the fresh catalog query was suspended must
                // not start the direct-capture fallback or clear a new session.
                guard !stopRequested, self.sessionID == sessionID else {
                    throw CancellationError()
                }
                if error is CancellationError {
                    clearSession()
                    throw error
                }
                let wrapped = HostCaptureError.wrapping(error)
                if wrapped == .screenRecordingDenied {
                    clearSession()
                    throw wrapped
                }
                if let geometry = startDirectDisplayFallback(
                    profile: profile,
                    frameHandler: frameHandler,
                    sessionID: sessionID
                ) {
                    HostDiag.log(
                        "capture startCapture fallback display=\(geometry.id)"
                    )
                    directSourceIsLockScreen = false
                    startLockMonitor()
                    notifySourceObserver()
                    return geometry
                }
                clearSession()
                throw wrapped
            }
        }

        /// Switches by retargeting the live SCStream. A second startCapture
        /// while another display is still capturing emits one frame then
        /// freezes; mouse still works because input is a separate channel.
        public func switchDisplay(
            to displayId: String
        ) async throws -> HostDisplayGeometry {
            if directCaptureTask != nil {
                guard
                    let sessionID,
                    let profile = activeProfile,
                    let frameHandler = activeFrameHandler,
                    let parsed = UInt32(displayId)
                else {
                    throw HostCaptureError.displayUnavailable
                }
                let previous = directDisplayId
                directDisplayId = parsed
                guard
                    let geometry = startDirectDisplayFallback(
                        profile: profile,
                        frameHandler: frameHandler,
                        sessionID: sessionID
                    )
                else {
                    directDisplayId = previous
                    throw HostCaptureError.displayUnavailable
                }
                if unlockTask != nil {
                    cancelUnlockCapture()
                    useScreenCaptureKitCapture()
                }
                return geometry
            }
            guard
                let sessionID,
                let liveStream = stream,
                let liveOutput = output,
                let liveStreamID = streamID,
                let profile = activeProfile,
                let frameHandler = activeFrameHandler
            else {
                throw HostCaptureError.displayUnavailable
            }
            if displayId == currentDisplayId,
                let geometry = currentGeometry
            {
                return geometry
            }
            let switchStarted = ContinuousClock.now
            func milestone(_ stage: String) {
                WebRTCConnectionDiagnostics.recordCaptureStage(stage,
                    elapsedMilliseconds: Int64((ContinuousClock.now - switchStarted) / .milliseconds(1)),
                    generation: diagnosticGeneration ?? .init(rawValue: sessionID.uuidString.lowercased()))
            }
            milestone("capture.switchRequested")
            livenessPaused = true
            cadence.setSuspended(true)
            defer {
                livenessPaused = false
                cadence.setSuspended(false)
            }
            // Refresh on an actual display switch, sharing this result with
            // the catalog sent before the target-frame acknowledgement.
            let content = try await shareableContent(forceRefresh: true)
            guard !stopRequested else {
                throw HostCaptureError.displayUnavailable
            }
            guard
                let display = content.displays.first(where: {
                    String($0.displayID) == displayId
                })
            else {
                throw HostCaptureError.displayUnavailable
            }
            let configuration = captureConfiguration(
                display: display,
                profile: profile
            )
            let geometry = Self.geometry(
                for: display,
                configuration: configuration
            )
            let filter = Self.contentFilter(for: display, in: content)
            let previousId = currentDisplayId
            let previousGeometry = currentGeometry
            let action = HostDisplaySwitchPolicy.action(
                hasLiveStream: true,
                hasHotSlot: slots[displayId] != nil
            )
            do {
                guard action == .retargetLiveStream else {
                    throw HostCaptureError.displayUnavailable
                }
                replayHold.clear()
                cadence.discardPending()
                liveOutput.mute()
                do {
                    try await liveStream.updateConfiguration(configuration)
                    try await liveStream.updateContentFilter(filter)
                } catch {
                    liveOutput.unmute()
                    throw error
                }
                liveOutput.replaceDisplay(geometry)
                liveOutput.unmute()
                // Static secondary displays can emit their initial retarget frame
                // while muted during updateContentFilter; nudge once unmuted so
                // ScreenCaptureKit delivers a fresh frame without a 2s stall.
                if !liveOutput.hasDeliveredFrame {
                    try? await liveStream.updateConfiguration(configuration)
                }
                rememberActiveSlot(
                    stream: liveStream,
                    output: liveOutput,
                    geometry: geometry,
                    streamID: liveStreamID
                )
                if let previousId, previousId != displayId {
                    slots.removeValue(forKey: previousId)
                }
                HostDiag.log(
                    "capture switch retarget ok display=\(displayId) output=\(configuration.width)x\(configuration.height)"
                )
                milestone("capture.retargeted")
                if await waitForLiveFrame(from: liveOutput) {
                    milestone("capture.targetFrame")
                    currentDisplayId = displayId
                    notifySourceObserver()
                    return slots[displayId]?.geometry ?? geometry
                }
                HostDiag.log(
                    "capture stall after retarget display=\(displayId), rebuilding"
                )
                milestone("capture.rebuilding")
                try await rebuildStream(
                    filter: filter,
                    configuration: configuration,
                    geometry: geometry,
                    frameHandler: frameHandler,
                    sessionID: sessionID,
                    logPrefix: "capture switch rebuild"
                )
                currentDisplayId = displayId
                if let rebuiltOutput = output, await waitForLiveFrame(from: rebuiltOutput) {
                    milestone("capture.targetFrame")
                    notifySourceObserver()
                    return slots[displayId]?.geometry ?? geometry
                }
                throw HostCaptureError.displayUnavailable
            } catch {
                guard !stopRequested else { throw error }
                await rollbackStream(
                    to: previousGeometry,
                    content: content,
                    profile: profile,
                    frameHandler: frameHandler,
                    sessionID: sessionID
                )
                throw error
            }
        }

        private func rememberActiveSlot(
            stream: SCStream,
            output: CaptureOutput,
            geometry: HostDisplayGeometry,
            streamID: UUID
        ) {
            slots[geometry.id] = DisplaySlot(
                stream: stream,
                output: output,
                geometry: geometry,
                streamID: streamID
            )
            hotSet.visit(geometry.id)
        }

        private func trackedFrameHandler(
            _ handler: @escaping HostCapturedFrameHandler
        ) -> HostCapturedFrameHandler {
            let replayHold = replayHold
            let activity = activity
            let cadence = cadence
            let epoch = activity.begin()
            replayHold.clear()
            cadence.discardPending()
            return { frame in
                guard activity.record(epoch: epoch) else { return }
                let began = ContinuousClock.now
                replayHold.consider(frame, isCurrent: { activity.isCurrent(epoch) })
                activity.recordPreparation(milliseconds: began.duration(to: .now) / .milliseconds(1), epoch: epoch)
                guard activity.isCurrent(epoch) else { return }
                cadence.offer(frame, handler: handler)
            }
        }

        private func waitForLiveFrame(from target: CaptureOutput) async -> Bool {
            let deadline = ContinuousClock.now
                + HostCaptureFrameLivenessPolicy.stallTimeout
            while ContinuousClock.now < deadline {
                if stopRequested { return false }
                if target.hasDeliveredFrame {
                    return true
                }
                try? await Task.sleep(for: .milliseconds(50))
            }
            return !HostCaptureFrameLivenessPolicy.shouldRebuildAfterSwitch(
                receivedFrameSinceSwitch: target.hasDeliveredFrame,
                waitedNanoseconds: HostCaptureFrameLivenessPolicy
                    .stallNanoseconds
            )
        }

        private func startLivenessWatchdog() {
            livenessTask?.cancel()
            livenessTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(250))
                    guard !Task.isCancelled else { return }
                    await self?.rebuildIfSilentlyStalled()
                }
            }
        }

        private func rebuildIfSilentlyStalled() async {
            let now = ContinuousClock.now
            if !stopRequested, lastPreparationReportAt.map({ $0.duration(to: now) >= .seconds(5) }) ?? true {
                lastPreparationReportAt = now
                let sample = activity.snapshot
                if sample.preparationSamples > 0 {
                    HostDiag.log("capture preparation samples=\(sample.preparationSamples) totalMs=\(sample.preparationTotalMs) maxMs=\(sample.preparationMaxMs)")
                }
            }
            if let sessionID, HostScreenLockMonitor.isLocked() {
                await handleScreenLockChange(true, sessionID: sessionID)
                return
            }
            guard
                !livenessPaused,
                !rebuildInFlight,
                !stopRequested,
                stream != nil,
                let lastFrameAt,
                let displayId = currentDisplayId,
                let profile = activeProfile,
                let frameHandler = activeFrameHandler,
                let sessionID
            else {
                return
            }
            let elapsed = ContinuousClock.now - lastFrameAt
            let nanoseconds = Int64(elapsed / .nanoseconds(1))
            guard
                HostCaptureFrameLivenessPolicy.shouldRebuildForSilentStall(
                    hasReceivedAnyFrame: true,
                    nanosecondsSinceLastFrame: nanoseconds,
                    streamingActive: streamingActive
                )
            else {
                return
            }
            rebuildInFlight = true
            defer { rebuildInFlight = false }
            HostDiag.log(
                "capture stall watchdog rebuilding display=\(displayId)"
            )
            do {
                let content = try await shareableContent()
                guard
                    let display = content.displays.first(where: {
                        String($0.displayID) == displayId
                    })
                else {
                    return
                }
                let configuration = captureConfiguration(
                    display: display,
                    profile: profile
                )
                let geometry = Self.geometry(
                    for: display,
                    configuration: configuration
                )
                try await rebuildStream(
                    filter: Self.contentFilter(for: display, in: content),
                    configuration: configuration,
                    geometry: geometry,
                    frameHandler: frameHandler,
                    sessionID: sessionID,
                    logPrefix: "capture stall rebuild"
                )
                notifySourceObserver()
            } catch {
                HostDiag.log(
                    "capture stall rebuild FAILED: \(error.localizedDescription)"
                )
            }
        }

        private var currentGeometry: HostDisplayGeometry? {
            if let output {
                return output.displaySnapshot
            }
            return windowListGeometry
        }

        /// Tears the current stream down and starts a fresh one with the
        /// given target. The replacement gets a new streamID wired into its
        /// stopHandler so unexpected-death recovery keeps working after a
        /// display switch, rollback, or recovery restart.
        @discardableResult
        private func rebuildStream(
            filter: SCContentFilter,
            configuration: SCStreamConfiguration,
            geometry: HostDisplayGeometry,
            frameHandler: @escaping HostCapturedFrameHandler,
            sessionID: UUID,
            logPrefix: String
        ) async throws -> HostCaptureStartRace.Outcome {
            activity.postponeLiveness()
            let oldStream = stream
            let oldOutput = output
            stream = nil
            output = nil
            streamID = nil
            oldOutput?.deactivate()
            if let oldStream, let oldOutput {
                try? oldStream.removeStreamOutput(oldOutput, type: .screen)
            }
            try? await oldStream?.stopCapture()

            let newStreamID = UUID()
            let started = try await startStream(
                filter: filter,
                configuration: configuration,
                geometry: geometry,
                frameHandler: frameHandler,
                sessionID: sessionID,
                streamID: newStreamID,
                logPrefix: logPrefix
            )
            // stop()/session teardown landing during the suspend must not
            // resurrect a stream for a session that already ended.
            guard !stopRequested, sessionID == self.sessionID else {
                started.output.deactivate()
                try? started.stream.removeStreamOutput(
                    started.output,
                    type: .screen
                )
                // Its startCapture may still be pending; don't wait on it.
                Self.endCaptureWithoutWaiting(started.stream)
                throw HostCaptureError.displayUnavailable
            }
            stream = started.stream
            output = started.output
            streamID = newStreamID
            rememberActiveSlot(
                stream: started.stream,
                output: started.output,
                geometry: geometry,
                streamID: newStreamID
            )
            return started.outcome
        }

        /// Rebuilds capture on the display the session was showing before a
        /// failed switch. Best-effort: a failed rollback still leaves the
        /// actor start()-able (stream is nil) for the next session.
        private func rollbackStream(
            to geometry: HostDisplayGeometry?,
            content: SCShareableContent,
            profile: RemoteQualityProfile,
            frameHandler: @escaping HostCapturedFrameHandler,
            sessionID: UUID
        ) async {
            guard
                !stopRequested,
                sessionID == self.sessionID,
                let geometry,
                let display = content.displays.first(where: {
                    String($0.displayID) == geometry.id
                })
            else {
                return
            }
            let configuration = captureConfiguration(
                display: display,
                profile: profile
            )
            let restored = Self.geometry(
                for: display,
                configuration: configuration
            )
            do {
                try await rebuildStream(
                    filter: Self.contentFilter(for: display, in: content),
                    configuration: configuration,
                    geometry: restored,
                    frameHandler: frameHandler,
                    sessionID: sessionID,
                    logPrefix: "capture rollback"
                )
                currentDisplayId = restored.id
                HostDiag.log("capture rollback ok display=\(restored.id)")
            } catch {
                HostDiag.log(
                    "capture rollback FAILED: \(error.localizedDescription)"
                )
            }
        }

        public func armStallWatchdog() async {
            streamingActive = true
            if HostCaptureFrameLivenessPolicy
                .shouldArmSilentStallWatchdogOnStreamingStart
            {
                startLivenessWatchdog()
            }
            guard
                HostCaptureStartPolicy.shouldReplayLastFrameWhenStreamingBegins,
                !stopRequested,
                let profile = activeProfile,
                let handler = activeFrameHandler
            else {
                return
            }
            let replayHold = replayHold
            cadence.activate(
                framesPerSecond: targetCadenceFramesPerSecond
                    ?? HostFrameCadencePolicy.framesPerSecond(profile: profile),
                handler: handler,
                replay: { replayHold.snapshotAndBump(by: 1) }
            )
            if livenessPaused { cadence.setSuspended(true) }
        }

        public func updateTargetFramesPerSecond(_ framesPerSecond: Int) async {
            let clamped = max(1, min(60, framesPerSecond))
            targetCadenceFramesPerSecond = clamped
            if streamingActive {
                cadence.updateFramesPerSecond(clamped)
            }
        }

        public func stop() async {
            stopRequested = true
            if let localPrivacyObserver {
                DistributedNotificationCenter.default().removeObserver(localPrivacyObserver)
                self.localPrivacyObserver = nil
            }
            let stream = self.stream
            let output = self.output
            let parked = Array(slots.values)
            // clearSession cancels any pending recovery restart — stop()
            // mid-backoff must not let the restart task fire afterwards.
            clearSession()
            output?.deactivate()
            if let stream {
                try? await stream.stopCapture()
            }
            if let stream, let output {
                try? stream.removeStreamOutput(output, type: .screen)
            }
            for slot in parked {
                slot.output.deactivate()
                try? await slot.stream.stopCapture()
                try? slot.stream.removeStreamOutput(
                    slot.output,
                    type: .screen
                )
            }
        }

        private func handleUnexpectedStop(
            _ error: Error,
            sessionID: UUID,
            streamID: UUID
        ) async {
            guard
                sessionID == self.sessionID,
                streamID == self.streamID
            else {
                return
            }
            let failedStream = stream
            let failedOutput = output
            failedOutput?.deactivate()
            if let failedStream {
                if let failedOutput {
                    try? failedStream.removeStreamOutput(
                        failedOutput,
                        type: .screen
                    )
                }
                try? await failedStream.stopCapture()
            }
            if let id = currentDisplayId {
                slots.removeValue(forKey: id)
            }
            stream = nil
            output = nil
            self.streamID = nil

            let failedAttempt = recovery.recordFailure()
            let nsError = error as NSError
            // Only classify SCStream errors by integer code — a colliding
            // code from another domain must not be misreported as e.g.
            // "screen recording denied" (iOS shows permission-fix copy).
            let errorCode =
                nsError.domain == SCStreamErrorDomain ? nsError.code : 0
            let decision = HostCaptureRecoveryPolicy.decision(
                errorCode: errorCode,
                failedAttempt: failedAttempt
            )
            switch decision {
            case .retry(let delay):
                activeEventHandler?(
                    .interrupted(
                        code: "remote_host_capture_interrupted",
                        attempt: failedAttempt
                    )
                )
                restartTask?.cancel()
                restartTask = Task { [weak self] in
                    try? await Task.sleep(
                        for: .milliseconds(delay)
                    )
                    guard !Task.isCancelled else { return }
                    await self?.restart(sessionID: sessionID)
                }
            case .stop(let code):
                let handler = activeEventHandler
                clearSession()
                handler?(.stopped(code: code))
            }
        }

        private func restart(sessionID: UUID) async {
            guard
                sessionID == self.sessionID,
                !stopRequested,
                let profile = activeProfile,
                let frameHandler = activeFrameHandler
            else {
                return
            }
            do {
                let content = try await shareableContent()
                // Recover on the display the session was actually showing —
                // after a display switch that is currentDisplayId, not the
                // originally requested one.
                let activeDisplayId = currentDisplayId
                    ?? String(requestedDisplayId ?? CGMainDisplayID())
                guard
                    let display = content.displays.first(where: {
                        String($0.displayID) == activeDisplayId
                    })
                else {
                    throw HostCaptureError.displayUnavailable
                }
                let configuration = captureConfiguration(
                    display: display,
                    profile: profile
                )
                let geometry = Self.geometry(
                    for: display,
                    configuration: configuration
                )
                let started = try await rebuildStream(
                    filter: Self.contentFilter(for: display, in: content),
                    configuration: configuration,
                    geometry: geometry,
                    frameHandler: frameHandler,
                    sessionID: sessionID,
                    logPrefix: "capture restart"
                )
                currentDisplayId = geometry.id
                if let streamID {
                    recovery.recordRecovered(
                        streamID: streamID,
                        outcome: started
                    )
                }
                restartTask = nil
                armSilentStartWatchdog()
                activeEventHandler?(.recovered)
                notifySourceObserver()
            } catch {
                // rebuildStream suspends; a stop()/clearSession() landing in
                // that window makes this session stale — don't resurrect its
                // state or fire recovery for a session that already ended.
                guard sessionID == self.sessionID, !stopRequested else {
                    return
                }
                let syntheticStreamID = UUID()
                self.streamID = syntheticStreamID
                await handleUnexpectedStop(
                    error,
                    sessionID: sessionID,
                    streamID: syntheticStreamID
                )
            }
        }

        private func startLockMonitor() {
            guard let sessionID else { return }
            lockTransitions = HostCaptureLockTransitions(locked: directSourceIsLockScreen)
            screenLockMonitor?.invalidate()
            screenLockMonitor = HostScreenLockMonitor { [weak self] locked in
                Task { await self?.handleScreenLockChange(locked, sessionID: sessionID) }
            }
            lockPollTask?.cancel()
            lockPollTask = Task { [weak self] in
                while !Task.isCancelled, let self {
                    await self.handleScreenLockChange(HostScreenLockMonitor.isLocked(), sessionID: sessionID)
                    try? await Task.sleep(for: .milliseconds(500))
                }
            }
        }

        private func handleScreenLockChange(_ locked: Bool, sessionID: UUID) async {
            guard self.sessionID == sessionID, !stopRequested else { return }
            var next = lockTransitions.request(locked: locked)
            while let desired = next {
                switch desired {
                case .windowList:
                    cancelUnlockCapture()
                    await useWindowListCapture()
                case .screenCaptureKit:
                    stickyWindowList = false
                    useScreenCaptureKitCapture()
                }
                guard self.sessionID == sessionID, !stopRequested else { return }
                next = lockTransitions.completed()
            }
        }

        private var nanosecondsSinceCaptureStart: Int64 {
            guard let captureStartedAt else { return 0 }
            let elapsed = ContinuousClock.now - captureStartedAt
            return Int64(elapsed / .nanoseconds(1))
        }

        private func armSilentStartWatchdog() {
            silentStartTask?.cancel()
            guard let streamID else { return }
            silentStartTask = Task { [weak self] in
                try? await Task.sleep(
                    for: .nanoseconds(
                        HostLockScreenCapturePolicy.silentStartNanoseconds
                    )
                )
                guard !Task.isCancelled else { return }
                await self?.fallbackIfSilentStart(streamID: streamID)
            }
        }

        private func fallbackIfSilentStart(streamID: UUID) async {
            guard
                self.streamID == streamID,
                !stopRequested,
                let sessionID,
                stream != nil,
                directCaptureTask == nil
            else {
                return
            }
            let locked = HostScreenLockMonitor.isLocked()
            if locked {
                await handleScreenLockChange(true, sessionID: sessionID)
                return
            }
            if HostLockScreenCapturePolicy.shouldStickToWindowList(
                screenLocked: locked,
                hasReceivedAnyFrame: frameSequence > 0,
                nanosecondsSinceCaptureStart: nanosecondsSinceCaptureStart
            ) {
                stickyWindowList = true
            }
            guard
                HostLockScreenCapturePolicy.source(
                    screenLocked: locked,
                    hasReceivedAnyFrame: frameSequence > 0,
                    nanosecondsSinceCaptureStart: nanosecondsSinceCaptureStart,
                    stickyWindowList: stickyWindowList
                ) == .windowList
            else {
                return
            }
            HostDiag.log("capture silent start fallback")
            await useWindowListCapture()
        }

        private func useWindowListCapture() async {
            guard
                let profile = activeProfile,
                let frameHandler = activeFrameHandler,
                let sessionID
            else {
                return
            }
            let lockScreen = HostScreenLockMonitor.isLocked()
            if directCaptureTask != nil {
                if directSourceIsLockScreen != lockScreen {
                    directSourceIsLockScreen = lockScreen
                    notifySourceObserver()
                }
                return
            }
            silentStartTask?.cancel()
            livenessTask?.cancel()
            await stopScreenCaptureKitStream()
            guard self.sessionID == sessionID, !stopRequested else { return }
            directSourceIsLockScreen = lockScreen
            if startDirectDisplayFallback(
                profile: profile,
                frameHandler: frameHandler,
                sessionID: sessionID
            ) != nil {
                HostDiag.log("capture using window-list lockScreen=\(lockScreen)")
            }
            notifySourceObserver()
        }

        // Keep the window-list feed and its pacing epoch alive while warming
        // the desktop stream. No startup callback alone proves video is flowing.
        private func useScreenCaptureKitCapture(after delay: Duration = .zero) {
            guard let sessionID, !stopRequested, directCaptureTask != nil,
                unlockTask == nil, stream == nil else { return }
            if directSourceIsLockScreen {
                directSourceIsLockScreen = false
                notifySourceObserver()
            }
            unlockTask = Task { [weak self] in
                if delay > .zero { try? await Task.sleep(for: delay) }
                guard !Task.isCancelled else { return }
                await self?.startUnlockCapture(sessionID: sessionID)
            }
        }

        private func startUnlockCapture(sessionID: UUID) async {
            guard self.sessionID == sessionID, !stopRequested, !Task.isCancelled,
                let profile = activeProfile, let displayID = currentDisplayId else { return }
            let id = UUID()
            do {
                let content = try await shareableContent(forceRefresh: true)
                guard !Task.isCancelled, self.sessionID == sessionID, !stopRequested else { return }
                guard let display = content.displays.first(where: { String($0.displayID) == displayID })
                else { throw HostCaptureError.displayUnavailable }
                let configuration = captureConfiguration(display: display, profile: profile)
                let geometry = Self.geometry(for: display, configuration: configuration)
                let gate = HostUnlockFrameGate()
                let began = ContinuousClock.now
                let candidate = CaptureOutput(
                    display: geometry,
                    handler: { [weak self] frame in
                        guard gate.offer(frame) else { return }
                        Task { await self?.acceptUnlockFrame(id: id, gate: gate, began: began) }
                    },
                    stopHandler: { [weak self] error in
                        Task { await self?.unlockStreamFailed(error, sessionID: sessionID, id: id) }
                    }
                )
                let newStream = SCStream(filter: Self.contentFilter(for: display, in: content),
                    configuration: configuration, delegate: candidate)
                try newStream.addStreamOutput(candidate, type: .screen, sampleHandlerQueue: queue)
                unlockCandidate = DisplaySlot(stream: newStream, output: candidate, geometry: geometry, streamID: id)
                Self.beginCapture(newStream) { [weak self, weak candidate] error in
                    if let error {
                        candidate?.reportStop(error)
                    } else {
                        Task { await self?.unlockStartReturned(id: id, began: began) }
                    }
                }
                try? await Task.sleep(for: HostCaptureFrameLivenessPolicy.stallTimeout)
                guard !Task.isCancelled, unlockCandidate?.streamID == id else { return }
                retryUnlockCapture(reason: "no complete frame")
            } catch {
                guard !Task.isCancelled, self.sessionID == sessionID else { return }
                retryUnlockCapture(reason: HostCaptureError.wrapping(error).code)
            }
        }

        private func unlockStartReturned(id: UUID, began: ContinuousClock.Instant) {
            guard let sessionID, unlockCandidate?.streamID == id || streamID == id else { return }
            recovery.reset()
            WebRTCConnectionDiagnostics.recordCaptureStage("capture.startReturned",
                elapsedMilliseconds: Int64((ContinuousClock.now - began) / .milliseconds(1)),
                generation: diagnosticGeneration ?? .init(rawValue: sessionID.uuidString.lowercased()))
        }

        private func acceptUnlockFrame(id: UUID, gate: HostUnlockFrameGate, began: ContinuousClock.Instant) {
            guard let slot = unlockCandidate, slot.streamID == id, let handler = activeFrameHandler,
                let sessionID, !stopRequested, !HostScreenLockMonitor.isLocked() else { return }
            unlockCandidate = nil
            cancelUnlockCapture()
            directCaptureTask?.cancel()
            directCaptureTask = nil
            windowListGeometry = nil
            stream = slot.stream
            output = slot.output
            streamID = id
            captureStartedAt = began
            rememberActiveSlot(stream: slot.stream, output: slot.output, geometry: slot.geometry, streamID: id)
            gate.activate(trackedFrameHandler(handler))
            let ms = Int64((ContinuousClock.now - began) / .milliseconds(1))
            WebRTCConnectionDiagnostics.recordCaptureStage("capture.firstSample", elapsedMilliseconds: ms,
                generation: diagnosticGeneration ?? .init(rawValue: sessionID.uuidString.lowercased()))
            HostDiag.log("capture returned to ScreenCaptureKit first frame waitMs=\(ms)")
            activeEventHandler?(.recovered)
            notifySourceObserver()
        }

        private func unlockStreamFailed(_ error: Error, sessionID: UUID, id: UUID) async {
            guard self.sessionID == sessionID, !stopRequested else { return }
            if unlockCandidate?.streamID == id {
                retryUnlockCapture(reason: HostCaptureError.wrapping(error).code)
            } else if streamID == id {
                await handleUnexpectedStop(error, sessionID: sessionID, streamID: id)
            }
        }

        private func retryUnlockCapture(reason: String) {
            if HostEarlyCaptureFailurePolicy.shouldFinishSession(code: reason) {
                let handler = activeEventHandler
                clearSession()
                handler?(.stopped(code: reason))
                return
            }
            let attempt = unlockRetry
            cancelUnlockCapture()
            unlockRetry = attempt + 1
            let delay = HostLockScreenCapturePolicy.unlockRetryDelay(attempt: attempt)
            HostDiag.log("capture unlock retry in \(delay) reason=\(reason)")
            useScreenCaptureKitCapture(after: delay)
        }

        private func cancelUnlockCapture() {
            unlockTask?.cancel()
            unlockTask = nil
            unlockRetry = 0
            if let slot = unlockCandidate {
                unlockCandidate = nil
                slot.output.deactivate()
                try? slot.stream.removeStreamOutput(slot.output, type: .screen)
                Self.endCaptureWithoutWaiting(slot.stream)
            }
        }

        private func stopScreenCaptureKitStream() async {
            let live = stream
            let liveOutput = output
            let parked = Array(slots.values)
            liveOutput?.deactivate()
            stream = nil
            output = nil
            streamID = nil
            slots = [:]
            if let live {
                if let liveOutput {
                    try? live.removeStreamOutput(liveOutput, type: .screen)
                }
                try? await live.stopCapture()
            }
            for slot in parked {
                slot.output.deactivate()
                try? await slot.stream.stopCapture()
                try? slot.stream.removeStreamOutput(
                    slot.output,
                    type: .screen
                )
            }
        }

        private func startDirectDisplayFallback(
            profile: RemoteQualityProfile,
            frameHandler: @escaping HostCapturedFrameHandler,
            sessionID: UUID
        ) -> HostDisplayGeometry? {
            let displayId = directDisplayId
                ?? requestedDisplayId
                ?? CGMainDisplayID()
            directDisplayId = displayId
            guard let geometry = HostDirectDisplayFrame.geometry(
                displayId: displayId
            ) else {
                return nil
            }
            currentDisplayId = geometry.id
            windowListGeometry = geometry
            let interval = HostDirectDisplayFrame.frameInterval(
                profile: profile
            )
            let handler = trackedFrameHandler(frameHandler)
            directCaptureTask?.cancel()
            directCaptureTask = Task { [weak self, includeCursor] in
                while !Task.isCancelled {
                    guard let self else { return }
                    let currentSessionID = await self.sessionID
                    guard sessionID == currentSessionID else {
                        return
                    }
                    let id = await self.directDisplayId ?? displayId
                    let geo = HostDirectDisplayFrame.geometry(displayId: id)
                        ?? geometry
                    if let grabbed = HostDirectDisplayFrame.grab(
                        displayId: id, includeCursor: includeCursor
                    ) {
                        handler(
                            .init(
                                pixelBuffer: grabbed.buffer,
                                timestampNs: grabbed.timestampNs,
                                display: geo
                            )
                        )
                    }
                    try? await Task.sleep(for: interval)
                }
            }
            return geometry
        }

        private func clearSession() {
            cancelUnlockCapture()
            contentPreparation?.cancel()
            contentPreparation = nil
            restartTask?.cancel()
            restartTask = nil
            livenessTask?.cancel()
            livenessTask = nil
            cadence.deactivate()
            targetCadenceFramesPerSecond = nil
            activity.clear()
            lastPreparationReportAt = nil
            replayHold.clear()
            livenessPaused = false
            streamingActive = false
            rebuildInFlight = false
            silentStartTask?.cancel()
            silentStartTask = nil
            lockPollTask?.cancel()
            lockPollTask = nil
            screenLockMonitor?.invalidate()
            screenLockMonitor = nil
            captureStartedAt = nil
            stickyWindowList = false
            directDisplayId = nil
            windowListGeometry = nil
            directSourceIsLockScreen = false
            directCaptureTask?.cancel()
            directCaptureTask = nil
            sessionID = nil
            streamID = nil
            stream = nil
            output = nil
            activeProfile = nil
            activeFrameHandler = nil
            activeEventHandler = nil
            currentDisplayId = nil
            slots = [:]
            hotSet = RemoteDisplayHotSet()
            lockedOutputSize = nil
            recovery.reset()
        }

        // MARK: Privacy cover exclusion

        public func setSourceObserver(_ observer: (@Sendable () -> Void)?) {
            sourceObserver = observer
        }

        private func notifySourceObserver() {
            sourceObserver?()
        }

        /// Registers the covers and proves the live stream excludes them.
        /// Only `.applied`/`.lockScreen` allow a cover to become visible.
        public func applyPrivacyExclusion(
            windowIDs: Set<UInt32>
        ) async -> HostCaptureExclusionResult {
            HostCaptureExclusionRegistry.shared.set(windowIDs)
            // Cached content predates the covers; the next fetch must list them.
            await HostShareableContentQuery.invalidate()
            guard sessionID != nil, !stopRequested else { return .pending }
            if unlockTask != nil { return .pending }
            if directCaptureTask != nil {
                return directSourceIsLockScreen ? .lockScreen : .unavailable
            }
            guard let liveStream = stream, let displayId = currentDisplayId else {
                return .pending
            }
            let content: SCShareableContent
            do {
                content = try await shareableContent(forceRefresh: true)
            } catch {
                HostDiag.log("privacy exclusion content FAILED: \(error.localizedDescription)")
                return .unavailable
            }
            let excluded = Self.excludedWindows(in: content)
            // Other owners (the Agent indicator) may add IDs; the covers must all be listed.
            guard Set(excluded.map(\.windowID)).isSuperset(of: windowIDs) else {
                return .pending
            }
            // A switch/rebuild may have replaced the stream while we waited.
            guard stream === liveStream, !stopRequested else { return .pending }
            var targets: [(SCStream, String)] = [(liveStream, displayId)]
            for (id, slot) in slots where slot.stream !== liveStream {
                targets.append((slot.stream, id))
            }
            for (target, id) in targets {
                guard let display = content.displays.first(where: {
                    String($0.displayID) == id
                }) else {
                    if target === liveStream { return .pending }
                    continue
                }
                do {
                    let began = ContinuousClock.now
                    try await target.updateContentFilter(
                        SCContentFilter(display: display, excludingWindows: excluded)
                    )
                    if target === liveStream, let sessionID {
                        WebRTCConnectionDiagnostics.recordCaptureStage(
                            "capture.exclusionApplied",
                            elapsedMilliseconds: Int64((ContinuousClock.now - began) / .milliseconds(1)),
                            generation: diagnosticGeneration ?? .init(rawValue: sessionID.uuidString.lowercased())
                        )
                    }
                } catch {
                    HostDiag.log("privacy exclusion update FAILED display=\(id): \(error.localizedDescription)")
                    return .unavailable
                }
            }
            HostDiag.log("privacy exclusion applied windows=\(windowIDs.count) streams=\(targets.count)")
            return .applied
        }

        public func clearPrivacyExclusion() async {
            guard !HostCaptureExclusionRegistry.shared.windowIDs(for: HostCaptureExclusionRegistry.privacyOwner).isEmpty
            else { return }
            HostCaptureExclusionRegistry.shared.set([])
            await HostShareableContentQuery.invalidate()
        }

        /// Creates and starts a stream. It counts as started on startCapture's
        /// completion or the stream's first frame, whichever is first. A
        /// failure before either detaches the output so no frames leak from a
        /// half-started stream; a failure after the first frame goes through
        /// handleUnexpectedStop like a runtime SCStream stop.
        private func startStream(
            filter: SCContentFilter,
            configuration: SCStreamConfiguration,
            geometry: HostDisplayGeometry,
            frameHandler: @escaping HostCapturedFrameHandler,
            sessionID: UUID,
            streamID: UUID,
            logPrefix: String
        ) async throws -> (
            stream: SCStream,
            output: CaptureOutput,
            outcome: HostCaptureStartRace.Outcome
        ) {
            let race = HostCaptureStartRace()
            let generation = diagnosticGeneration
                ?? .init(rawValue: sessionID.uuidString.lowercased())
            let startRequested = ContinuousClock.now
            captureStartedAt = startRequested
            let elapsedMs: @Sendable () -> Int64 = {
                Int64((ContinuousClock.now - startRequested) / .milliseconds(1))
            }
            let output = CaptureOutput(
                display: geometry,
                handler: trackedFrameHandler(frameHandler),
                firstFrameHandler: {
                    // Sample queue: settle the race here, journal off-queue.
                    let ms = elapsedMs()
                    let released = race.recordFirstSample()
                    Task.detached {
                        WebRTCConnectionDiagnostics.recordCaptureStage("capture.firstSample",
                            elapsedMilliseconds: ms, generation: generation)
                        guard released else { return }
                        HostDiag.log(
                            "\(logPrefix) started by first sample display=\(geometry.id) waitMs=\(ms)"
                        )
                        WebRTCConnectionDiagnostics.recordCaptureStage("capture.startedBySample",
                            elapsedMilliseconds: ms, generation: generation)
                    }
                },
                stopHandler: { [weak self] error in
                    Task {
                        await self?.handleUnexpectedStop(
                            error,
                            sessionID: sessionID,
                            streamID: streamID
                        )
                    }
                }
            )
            let stream = SCStream(
                filter: filter,
                configuration: configuration,
                delegate: output
            )
            try stream.addStreamOutput(
                output,
                type: .screen,
                sampleHandlerQueue: queue
            )
            Self.beginCapture(stream) { [weak self] error in
                let ms = elapsedMs()
                if error == nil {
                    HostDiag.log("\(logPrefix) ok display=\(geometry.id) waitMs=\(ms)")
                    WebRTCConnectionDiagnostics.recordCaptureStage("capture.startReturned",
                        elapsedMilliseconds: ms, generation: generation)
                }
                switch race.recordStartCompletion(error) {
                case .settled, .ignored:
                    break
                case .confirmedLate:
                    Task {
                        await self?.confirmStart(
                            sessionID: sessionID,
                            streamID: streamID
                        )
                    }
                case .failedLate(let late):
                    HostDiag.log(
                        "\(logPrefix) FAILED after first sample: \(late.localizedDescription)"
                    )
                    // Shares the output's one stop notification, so a
                    // didStopWithError for the same stream cannot also fire.
                    guard output.claimStopNotification() else { break }
                    Task {
                        await self?.handleLateStartFailure(
                            late,
                            sessionID: sessionID,
                            streamID: streamID
                        )
                    }
                }
            }
            let outcome: HostCaptureStartRace.Outcome
            do {
                outcome = try await race.wait()
            } catch {
                HostDiag.log(
                    "\(logPrefix) FAILED: \(error.localizedDescription)"
                )
                output.deactivate()
                try? stream.removeStreamOutput(output, type: .screen)
                throw error
            }
            return (stream, output, outcome)
        }

        private func confirmStart(sessionID: UUID, streamID: UUID) {
            guard sessionID == self.sessionID else { return }
            recovery.recordStartConfirmed(streamID: streamID)
        }

        /// startCapture failed after frames released the start. Mirrors a
        /// start failure: retryable or permission errors take the runtime
        /// stop path; anything else switches to direct display capture.
        private func handleLateStartFailure(
            _ error: Error,
            sessionID: UUID,
            streamID: UUID
        ) async {
            guard
                !stopRequested,
                sessionID == self.sessionID,
                streamID == self.streamID
            else {
                return
            }
            let nsError = error as NSError
            switch HostLateStartFailurePolicy.action(
                isScreenCaptureDomain: nsError.domain == SCStreamErrorDomain,
                code: nsError.code
            ) {
            case .runtimeStop:
                await handleUnexpectedStop(
                    error,
                    sessionID: sessionID,
                    streamID: streamID
                )
            case .directFallback:
                HostDiag.log("capture late start failure, using window-list fallback")
                await useWindowListCapture()
            }
        }

        /// Completion-handler start: the caller races it against the first
        /// frame instead of suspending until it returns.
        private static func beginCapture(
            _ stream: SCStream,
            completion: @escaping @Sendable (Error?) -> Void
        ) {
            stream.startCapture(completionHandler: completion)
        }

        private static func endCaptureWithoutWaiting(_ stream: SCStream) {
            stream.stopCapture(completionHandler: nil)
        }

        private static func geometry(
            for display: SCDisplay,
            configuration: SCStreamConfiguration
        ) -> HostDisplayGeometry {
            HostDisplayGeometry(
                id: String(display.displayID),
                framePoints: .init(
                    x: display.frame.origin.x,
                    y: display.frame.origin.y,
                    width: display.frame.width,
                    height: display.frame.height
                ),
                pixelWidth: configuration.width,
                pixelHeight: configuration.height
            )
        }

        /// Every filter excludes the privacy covers registered process-wide.
        /// A cover missing from `content` (stale cache) is re-applied by the
        /// privacy coordinator, which is notified after each rebuild.
        private static func contentFilter(
            for display: SCDisplay,
            in content: SCShareableContent
        ) -> SCContentFilter {
            SCContentFilter(
                display: display,
                excludingWindows: excludedWindows(in: content)
            )
        }

        private static func excludedWindows(
            in content: SCShareableContent
        ) -> [SCWindow] {
            let excluded = HostCaptureExclusionRegistry.shared.windowIDs
            return content.windows.filter {
                excluded.contains($0.windowID)
                    || HostLocalPrivacyCover.isCover(
                        title: $0.title, ownerBundleID: $0.owningApplication?.bundleIdentifier
                    )
            }
        }

        /// The app's local privacy-mode covers appeared or vanished: rebuild
        /// the live (and parked) filters so the controller keeps seeing the
        /// desktop. Window-list capture re-reads covers on every grab.
        func refreshExclusionFilter() async {
            guard sessionID != nil, !stopRequested, directCaptureTask == nil,
                let liveStream = stream, let displayId = currentDisplayId
            else { return }
            await HostShareableContentQuery.invalidate()
            guard let content = try? await shareableContent(forceRefresh: true),
                stream === liveStream, !stopRequested
            else { return }
            // The app announces each change twice; the second is usually a no-op.
            let covers = Set(content.windows.filter {
                HostLocalPrivacyCover.isCover(title: $0.title, ownerBundleID: $0.owningApplication?.bundleIdentifier)
            }.map(\.windowID))
            guard covers != appliedLocalCovers else { return }
            appliedLocalCovers = covers
            var targets: [(SCStream, String)] = [(liveStream, displayId)]
            for (id, slot) in slots where slot.stream !== liveStream {
                targets.append((slot.stream, id))
            }
            for (target, id) in targets {
                guard let display = content.displays.first(where: { String($0.displayID) == id }) else { continue }
                do {
                    try await target.updateContentFilter(Self.contentFilter(for: display, in: content))
                } catch {
                    HostDiag.log("local privacy filter refresh FAILED display=\(id): \(error.localizedDescription)")
                }
            }
            HostDiag.log("local privacy filter refreshed streams=\(targets.count)")
        }

        private func captureConfiguration(
            display: SCDisplay,
            profile: RemoteQualityProfile
        ) -> SCStreamConfiguration {
            let configuration = SCStreamConfiguration()
            let sized = profile.capturePixelSize(
                width: display.width,
                height: display.height
            )
            let output = HostCaptureStreamPolicy.sessionOutputSize(
                locked: lockedOutputSize,
                nativeWidth: sized.width,
                nativeHeight: sized.height
            )
            Self.configureVideo(configuration, output: output, fps: profile.targetFramesPerSecond)
            configuration.showsCursor = includeCursor
            configuration.capturesAudio = false
            return configuration
        }
    }

    extension HostDisplayCapture: HostPrivacyCaptureExcluding {
        static func configureVideo(_ configuration: SCStreamConfiguration, output: (width: Int, height: Int), fps: Int) {
            configuration.width = output.width
            configuration.height = output.height
            // ScreenCaptureKit's interval is an upper bound, not a fixed
            // cadence. Asking it for 30 Hz fed only ~28.4 fps on the Mac mini.
            // Supply capture headroom; the native source/sender still owns
            // the selected profile's output limit (30 fps for Balanced).
            configuration.minimumFrameInterval = CMTime(
                value: 1,
                timescale: Int32(max(60, fps))
            )
            configuration.queueDepth = HostCaptureStreamPolicy.queueDepth
            configuration.pixelFormat = HostCaptureStreamPolicy.pixelFormat
            configuration.backgroundColor =
                HostCaptureStreamPolicy.opaqueBackground
        }
    }
#endif
