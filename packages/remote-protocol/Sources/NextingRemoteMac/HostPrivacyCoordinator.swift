#if os(macOS)
    import Foundation
    import NextingRemoteProtocol

    public struct HostPrivacyCoverLayout: Equatable, Sendable {
        /// Window IDs of the covers, staged (transparent) or revealed.
        public let windowIDs: Set<UInt32>
        /// Physical displays with a confirmed on-screen cover.
        public let coveredDisplays: Int
        /// Physical displays the cover could not reach.
        public let uncoveredDisplays: Int

        public init(windowIDs: Set<UInt32>, coveredDisplays: Int, uncoveredDisplays: Int) {
            self.windowIDs = windowIDs
            self.coveredDisplays = coveredDisplays
            self.uncoveredDisplays = uncoveredDisplays
        }
    }

    public protocol HostPrivacyCovering: Sendable {
        /// One cover per physical display. New covers stay transparent until
        /// `revealCovers`, so capture can exclude them before they are black.
        func stageCovers() async -> HostPrivacyCoverLayout
        func revealCovers() async
        func removeCovers() async
        /// Permanently disable this session's covers.
        func invalidate() async
    }

    public enum HostCaptureExclusionResult: Equatable, Sendable {
        /// The live stream (and parked slots) now exclude the windows.
        case applied
        /// Window-list capture while loginwindow's shield owns the display;
        /// the shield is above the covers, and SCK re-applies on unlock.
        case lockScreen
        /// Capture is starting/restarting or the windows are not yet listed.
        case pending
        /// Capture cannot exclude windows (direct fallback or SCK error).
        case unavailable
    }

    public protocol HostPrivacyCaptureExcluding: Sendable {
        func applyPrivacyExclusion(windowIDs: Set<UInt32>) async -> HostCaptureExclusionResult
        func clearPrivacyExclusion() async
    }

    public protocol HostOutputMuting: Sendable {
        func isMuted() -> Bool
        /// Mutes the default output and returns its prior state.
        func mute() throws -> HostOutputMuteRecord
        func restore(_ record: HostOutputMuteRecord)
    }

    public enum HostScreenLockOutcome: String, Sendable {
        case locked
        case alreadyLocked = "already_locked"
        case accessibilityUnavailable = "accessibility_unavailable"
        case notConfirmed = "not_confirmed"
    }

    public protocol HostScreenLocking: Sendable {
        func lockScreen() async -> HostScreenLockOutcome
    }

    public protocol HostPrivacyHotkeyRegistering: Sendable {
        func register(
            _ hotkey: HostPrivacyHotkey,
            handler: @escaping @Sendable () -> Void
        ) async -> Bool
        func unregister() async
    }

    /// One controlled session's privacy: cover, capture exclusion, mute,
    /// local release and lock-on-end. Created only for sessions whose
    /// controller advertised `RemotePrivacyCapability.v1`.
    public actor HostPrivacyCoordinator {
        public typealias Publish = @Sendable (RemotePrivacyState) async -> Void
        /// Optional post-session handoff when `lockOnEnd` could not be confirmed.
        /// Return `true` if another owner (e.g. Local Privacy Mode) took over covering.
        public typealias LockOnEndUnconfirmedHandler = @Sendable (HostScreenLockOutcome) async -> Bool

        private let store: HostPrivacyPreferenceStore
        private let covers: any HostPrivacyCovering
        private let capture: any HostPrivacyCaptureExcluding
        private let muter: any HostOutputMuting
        private let locker: any HostScreenLocking
        private let hotkeys: any HostPrivacyHotkeyRegistering
        private let onLockOnEndUnconfirmed: LockOnEndUnconfirmedHandler?
        private let publish: Publish
        private let retryDelay: Duration
        private let maximumPendingAttempts: Int
        private let verifyDelay: Duration
        private let maximumVerifyAttempts: Int
        private let recoveryDelay: Duration
        private let log: @Sendable (String) -> Void

        private var settings: RemotePrivacySettings = .off
        private var releasedLocally = false
        private var rememberedApplied = false
        private var controlReady = false
        private var ended = false
        /// Set when `end()` failed to confirm `lockOnEnd` and retained covers locally.
        private var coverHeldAfterEnd = false
        private var cover: HostPrivacyCoverOutcome = .off
        private var muteRecord: HostOutputMuteRecord?
        private var muteUnavailable = false
        private var hotkeyRegistered = false
        private var pendingAttempts = 0
        /// Revealed covers the window server has not yet confirmed on every
        /// display. A new window is not listed until the next window-server
        /// commit, so the first check right after ordering it front misses.
        private var verifyAttempts = 0
        /// Window IDs the live capture provably excludes, and how. A pure
        /// coverage re-check reuses this instead of rebuilding the filter.
        private var excludedWindowIDs: Set<UInt32>?
        private var exclusionResult: HostCaptureExclusionResult = .pending
        private var exclusionStale = true
        private var retryTask: Task<Void, Never>?
        private var reconciling = false
        private var reconcileAgain = false
        private var pendingRequestId: UInt64?
        private var forcePublish = false
        private var lastPublished: RemotePrivacyState?

        public init(
            store: HostPrivacyPreferenceStore,
            covers: any HostPrivacyCovering,
            capture: any HostPrivacyCaptureExcluding,
            muter: any HostOutputMuting,
            locker: any HostScreenLocking,
            hotkeys: any HostPrivacyHotkeyRegistering,
            retryDelay: Duration = .milliseconds(300),
            maximumPendingAttempts: Int = 20,
            verifyDelay: Duration = .milliseconds(100),
            maximumVerifyAttempts: Int = 5,
            recoveryDelay: Duration = .seconds(2),
            log: @escaping @Sendable (String) -> Void = { HostDiag.log($0) },
            onLockOnEndUnconfirmed: LockOnEndUnconfirmedHandler? = nil,
            publish: @escaping Publish
        ) {
            self.store = store
            self.covers = covers
            self.capture = capture
            self.muter = muter
            self.locker = locker
            self.hotkeys = hotkeys
            self.retryDelay = retryDelay
            self.maximumPendingAttempts = maximumPendingAttempts
            self.verifyDelay = verifyDelay
            self.maximumVerifyAttempts = maximumVerifyAttempts
            self.recoveryDelay = recoveryDelay
            self.log = log
            self.onLockOnEndUnconfirmed = onLockOnEndUnconfirmed
            self.publish = publish
        }

        /// Restores output audio a previous host left muted (crash/kill).
        public static func restoreStaleMute(
            store: HostPrivacyPreferenceStore,
            muter: any HostOutputMuting
        ) {
            guard let record = store.pendingMuteRecord() else { return }
            muter.restore(record)
            store.setPendingMuteRecord(nil)
            HostDiag.log("privacy restored stale mute method=\(record.method.rawValue)")
        }

        public var currentState: RemotePrivacyState { makeState(requestId: nil) }

        /// Every controlReady resyncs the controller. The first applies the
        /// remembered choice; later ones only republish.
        public func controlReady() async {
            guard !ended else { return }
            controlReady = true
            if !rememberedApplied {
                rememberedApplied = true
                settings = store.rememberedSettings()
                log("privacy apply remembered screen=\(settings.screen) mute=\(settings.mute) lock=\(settings.lockOnEnd)")
            }
            forcePublish = true
            exclusionStale = true
            await reconcile()
        }

        /// A controller `privacySet`. Remembered for the next session.
        public func request(_ requested: RemotePrivacySettings, requestId: UInt64) async {
            guard !ended else { return }
            rememberedApplied = true
            store.remember(requested)
            // Controllers render host state, so after a local release they
            // send screen=false unless the user turns the cover back on.
            releasedLocally = false
            if requested.mute != settings.mute { muteUnavailable = false }
            settings = requested
            pendingAttempts = 0
            verifyAttempts = 0
            exclusionStale = true
            pendingRequestId = requestId
            forcePublish = true
            log("privacy request id=\(requestId) screen=\(requested.screen) mute=\(requested.mute) lock=\(requested.lockOnEnd)")
            await reconcile()
        }

        /// Answers a request that was fenced out (stale input epoch) with the
        /// unchanged host state, so the controller never waits forever.
        public func acknowledge(requestId: UInt64) async {
            guard !ended, controlReady else { return }
            let state = makeState(requestId: requestId)
            lastPublished = state
            await publish(state)
        }

        /// The host-local hotkey. Ends the cover for this session only and
        /// never changes the remembered preference. Also releases a post-end
        /// fail-closed cover held when `lockOnEnd` could not be confirmed.
        public func releaseLocally() async {
            if ended {
                guard coverHeldAfterEnd else { return }
                coverHeldAfterEnd = false
                if hotkeyRegistered {
                    await hotkeys.unregister()
                    hotkeyRegistered = false
                }
                await covers.invalidate()
                cover = .off
                log("privacy post-end fail-closed cover released locally")
                return
            }
            guard settings.screen, !releasedLocally else { return }
            releasedLocally = true
            log("privacy released locally")
            await reconcile()
        }

        /// Displays, Spaces or the capture source changed.
        public func environmentChanged() async {
            guard !ended, settings.screen, !releasedLocally else { return }
            exclusionStale = true
            await reconcile()
        }

        /// Re-checks that every display is covered without rebuilding the
        /// capture filter (the exclusion did not change).
        private func reverifyCoverage() async {
            guard !ended, settings.screen, !releasedLocally else { return }
            await reconcile()
        }

        /// The session truly ended. Lock first (the system shield rises
        /// above the cover), then uncover and restore audio. If `lockOnEnd`
        /// fails to confirm, fail closed: notify the controller, attempt
        /// handoff to a persistent cover owner, or retain active covers +
        /// release hotkey so the desktop is never silently exposed.
        public func end() async {
            guard !ended else { return }
            ended = true
            retryTask?.cancel()
            retryTask = nil

            let hadActiveCover: Bool
            switch cover {
            case .covered, .applying: hadActiveCover = true
            default: hadActiveCover = false
            }

            var keepCoverFailClosed = false
            if settings.lockOnEnd {
                let outcome = await locker.lockScreen()
                log("privacy lock on end outcome=\(outcome.rawValue)")
                if outcome == .notConfirmed || outcome == .accessibilityUnavailable {
                    if controlReady {
                        let base = makeState(requestId: nil)
                        let warning = RemotePrivacyState(
                            settings: base.settings,
                            screen: base.screen,
                            coveredDisplays: base.coveredDisplays,
                            muted: base.muted,
                            reason: RemotePrivacyReason.lockOnEndUnconfirmed,
                            requestId: nil
                        )
                        lastPublished = warning
                        await publish(warning)
                    }
                    let handedOff = await onLockOnEndUnconfirmed?(outcome) ?? false
                    if !handedOff, hadActiveCover {
                        keepCoverFailClosed = true
                        coverHeldAfterEnd = true
                        log("privacy lock on end unconfirmed; retaining fail-closed cover")
                    }
                }
            }

            if !keepCoverFailClosed {
                if hotkeyRegistered {
                    await hotkeys.unregister()
                    hotkeyRegistered = false
                }
                await covers.invalidate()
                cover = .off
            }
            await capture.clearPrivacyExclusion()
            if let record = muteRecord {
                muter.restore(record)
                store.setPendingMuteRecord(nil)
                muteRecord = nil
                log("privacy mute restored at end")
            }
        }

        private func reconcile() async {
            if reconciling {
                reconcileAgain = true
                return
            }
            reconciling = true
            repeat {
                reconcileAgain = false
                await reconcileOnce()
            } while reconcileAgain && !ended
            reconciling = false
            guard !ended else { return }
            await publishIfNeeded()
        }

        private func reconcileOnce() async {
            await reconcileMute()
            guard !ended else { return }
            guard settings.screen, !releasedLocally else {
                await uncover()
                return
            }
            let layout = await covers.stageCovers()
            guard !ended else {
                await covers.invalidate()
                return
            }
            guard !layout.windowIDs.isEmpty else {
                await uncover()
                cover = .noDisplay
                return
            }
            let result: HostCaptureExclusionResult
            if !exclusionStale, excludedWindowIDs == layout.windowIDs {
                result = exclusionResult
            } else {
                result = await capture.applyPrivacyExclusion(windowIDs: layout.windowIDs)
                guard !ended else {
                    await covers.invalidate()
                    return
                }
                exclusionStale = false
                exclusionResult = result
                excludedWindowIDs = result == .applied || result == .lockScreen ? layout.windowIDs : nil
            }
            switch result {
            case .applied, .lockScreen:
                pendingAttempts = 0
                await covers.revealCovers()
                await registerHotkeyIfNeeded()
                let proven = HostPrivacyCoverOutcome.covered(
                    displays: layout.coveredDisplays,
                    uncovered: layout.uncoveredDisplays,
                    screenLocked: result == .lockScreen
                )
                guard layout.uncoveredDisplays > 0 else {
                    if verifyAttempts > 0 {
                        log("privacy cover verified after \(verifyAttempts) re-checks")
                    }
                    verifyAttempts = 0
                    retryTask?.cancel()
                    retryTask = nil
                    cover = proven
                    return
                }
                verifyAttempts += 1
                if verifyAttempts <= maximumVerifyAttempts {
                    // Give the window server a bounded, backed-off chance to
                    // list the covers before telling anyone they failed.
                    if case .covered(_, 0, _) = cover {
                        // Already proven: keep it while a display settles.
                    } else {
                        cover = .applying(displays: layout.coveredDisplays)
                    }
                    scheduleRetry(after: verifyBackoff(verifyAttempts), refreshExclusion: false)
                } else {
                    if verifyAttempts == maximumVerifyAttempts + 1 {
                        log("privacy cover unverified covered=\(layout.coveredDisplays) uncovered=\(layout.uncoveredDisplays)")
                    }
                    cover = proven
                    // Never leave a stale failure: keep checking and recover.
                    scheduleRetry(after: recoveryDelay, refreshExclusion: false)
                }
            case .pending:
                pendingAttempts += 1
                if pendingAttempts > maximumPendingAttempts {
                    log("privacy exclusion never became ready")
                    await uncover()
                    cover = .exclusionUnavailable
                    return
                }
                if case .covered = cover {
                    // Already proven: keep the cover while capture restarts.
                } else {
                    cover = .applying(displays: layout.coveredDisplays)
                }
                scheduleRetry(after: retryDelay, refreshExclusion: true)
            case .unavailable:
                log("privacy capture exclusion unavailable; removing cover")
                await uncover()
                cover = .exclusionUnavailable
            }
        }

        private func uncover() async {
            retryTask?.cancel()
            retryTask = nil
            // A later source change starts a fresh bounded wait.
            pendingAttempts = 0
            verifyAttempts = 0
            excludedWindowIDs = nil
            exclusionStale = true
            if hotkeyRegistered {
                await hotkeys.unregister()
                hotkeyRegistered = false
            }
            await covers.removeCovers()
            await capture.clearPrivacyExclusion()
            cover = .off
        }

        private func reconcileMute() async {
            if settings.mute {
                guard muteRecord == nil, !muteUnavailable else { return }
                do {
                    let record = try muter.mute()
                    muteRecord = record
                    store.setPendingMuteRecord(record)
                    log("privacy muted output method=\(record.method.rawValue)")
                } catch {
                    muteUnavailable = true
                    log("privacy mute unavailable")
                }
            } else if let record = muteRecord {
                muter.restore(record)
                store.setPendingMuteRecord(nil)
                muteRecord = nil
                log("privacy mute restored")
            }
        }

        private func registerHotkeyIfNeeded() async {
            guard !hotkeyRegistered, !ended else { return }
            let hotkey = store.releaseHotkey()
            let registered = await hotkeys.register(hotkey) { [weak self] in
                Task { await self?.releaseLocally() }
            }
            // end() may have run while registering; never leak the hotkey
            // past the session.
            guard !ended else {
                if registered { await hotkeys.unregister() }
                return
            }
            hotkeyRegistered = registered
            log("privacy release hotkey \(hotkey.displayString) registered=\(registered)")
        }

        private func scheduleRetry(after delay: Duration, refreshExclusion: Bool) {
            retryTask?.cancel()
            retryTask = Task { [weak self] in
                try? await Task.sleep(for: delay)
                guard !Task.isCancelled else { return }
                if refreshExclusion {
                    await self?.environmentChanged()
                } else {
                    await self?.reverifyCoverage()
                }
            }
        }

        /// 1x, 2x, 4x … the verify delay, capped at the recovery cadence.
        private func verifyBackoff(_ attempt: Int) -> Duration {
            let factor = 1 << min(max(attempt - 1, 0), 10)
            return min(verifyDelay * factor, recoveryDelay)
        }

        private func makeState(requestId: UInt64?) -> RemotePrivacyState {
            HostPrivacyStatePolicy.state(
                settings: settings,
                releasedLocally: releasedLocally,
                cover: cover,
                muted: muteRecord != nil || muter.isMuted(),
                muteUnavailable: muteUnavailable,
                requestId: requestId
            )
        }

        private func publishIfNeeded() async {
            guard controlReady else { return }
            let requestId = pendingRequestId
            let state = makeState(requestId: requestId)
            let unchanged = lastPublished.map {
                $0.settings == state.settings && $0.screen == state.screen
                    && $0.coveredDisplays == state.coveredDisplays
                    && $0.muted == state.muted && $0.reason == state.reason
            } ?? false
            guard forcePublish || requestId != nil || !unchanged else { return }
            pendingRequestId = nil
            forcePublish = false
            lastPublished = state
            await publish(state)
        }
    }
#endif
