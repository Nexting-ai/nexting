#if os(macOS)
    import Foundation
    import Testing
    import NextingRemoteProtocol
    @testable import NextingRemoteMac

    private actor Journal {
        var events: [String] = []
        func add(_ event: String) { events.append(event) }
    }

    private actor FakeCovers: HostPrivacyCovering {
        let journal: Journal
        var layout = HostPrivacyCoverLayout(windowIDs: [11, 12], coveredDisplays: 2, uncoveredDisplays: 0)
        private(set) var staged = false
        private(set) var revealed = false
        private(set) var invalidated = false

        init(journal: Journal) { self.journal = journal }

        /// Layouts returned by the next stages before `layout` (the window
        /// server not yet listing freshly ordered covers).
        var upcoming: [HostPrivacyCoverLayout] = []
        private(set) var stageCount = 0

        func setLayout(_ layout: HostPrivacyCoverLayout) { self.layout = layout }
        func setUpcoming(_ layouts: [HostPrivacyCoverLayout]) { upcoming = layouts }

        func stageCovers() async -> HostPrivacyCoverLayout {
            guard !invalidated else { return .init(windowIDs: [], coveredDisplays: 0, uncoveredDisplays: 0) }
            staged = true
            stageCount += 1
            await journal.add("stage")
            return upcoming.isEmpty ? layout : upcoming.removeFirst()
        }

        func revealCovers() async {
            revealed = true
            await journal.add("reveal")
        }

        func removeCovers() async {
            if staged { await journal.add("remove") }
            staged = false
            revealed = false
        }

        func invalidate() async {
            invalidated = true
            staged = false
            revealed = false
            await journal.add("invalidate")
        }
    }

    private actor FakeCapture: HostPrivacyCaptureExcluding {
        var results: [HostCaptureExclusionResult]
        private(set) var excluded: Set<UInt32> = []
        private(set) var applyCount = 0

        init(_ results: [HostCaptureExclusionResult] = [.applied]) { self.results = results }

        func setResults(_ results: [HostCaptureExclusionResult]) { self.results = results }

        func applyPrivacyExclusion(windowIDs: Set<UInt32>) async -> HostCaptureExclusionResult {
            applyCount += 1
            excluded = windowIDs
            return results.count > 1 ? results.removeFirst() : (results.first ?? .applied)
        }

        func clearPrivacyExclusion() async { excluded = [] }
    }

    private final class FakeMuter: HostOutputMuting, @unchecked Sendable {
        private let lock = NSLock()
        var muted = false
        var supported = true
        var restored: [HostOutputMuteRecord] = []

        func isMuted() -> Bool { lock.withLock { muted } }

        func mute() throws -> HostOutputMuteRecord {
            try lock.withLock {
                guard supported else { throw HostOutputMuteError(code: "mute_unsupported") }
                let record = HostOutputMuteRecord(deviceUID: "speaker", method: .mute, priorMuted: muted, priorVolume: 0)
                muted = true
                return record
            }
        }

        func restore(_ record: HostOutputMuteRecord) {
            lock.withLock {
                muted = record.priorMuted
                restored.append(record)
            }
        }
    }

    private struct FakeLocker: HostScreenLocking {
        let journal: Journal
        let outcome: HostScreenLockOutcome
        init(journal: Journal, outcome: HostScreenLockOutcome = .locked) {
            self.journal = journal
            self.outcome = outcome
        }
        func lockScreen() async -> HostScreenLockOutcome {
            await journal.add("lock")
            return outcome
        }
    }

    private actor FakeHotkeys: HostPrivacyHotkeyRegistering {
        private(set) var registered: HostPrivacyHotkey?
        private var handler: (@Sendable () -> Void)?

        func register(_ hotkey: HostPrivacyHotkey, handler: @escaping @Sendable () -> Void) async -> Bool {
            registered = hotkey
            self.handler = handler
            return true
        }

        func unregister() async {
            registered = nil
            handler = nil
        }

        func press() { handler?() }
    }

    private actor Published {
        var states: [RemotePrivacyState] = []
        func add(_ state: RemotePrivacyState) { states.append(state) }
        var last: RemotePrivacyState? { states.last }
    }

    private struct Harness {
        let defaults: UserDefaults
        let store: HostPrivacyPreferenceStore
        let journal = Journal()
        let covers: FakeCovers
        let capture: FakeCapture
        let muter = FakeMuter()
        let hotkeys = FakeHotkeys()
        let published = Published()
        let coordinator: HostPrivacyCoordinator

        init(
            capture: FakeCapture = FakeCapture(),
            lockOutcome: HostScreenLockOutcome = .locked,
            maximumPendingAttempts: Int = 20,
            maximumVerifyAttempts: Int = 5,
            onLockOnEndUnconfirmed: HostPrivacyCoordinator.LockOnEndUnconfirmedHandler? = nil
        ) {
            let suite = "privacy-tests-\(UUID().uuidString)"
            defaults = UserDefaults(suiteName: suite)!
            defaults.removePersistentDomain(forName: suite)
            store = HostPrivacyPreferenceStore(defaults: defaults)
            covers = FakeCovers(journal: journal)
            self.capture = capture
            let published = published
            coordinator = HostPrivacyCoordinator(
                store: store,
                covers: covers,
                capture: capture,
                muter: muter,
                locker: FakeLocker(journal: journal, outcome: lockOutcome),
                hotkeys: hotkeys,
                retryDelay: .milliseconds(1),
                maximumPendingAttempts: maximumPendingAttempts,
                verifyDelay: .milliseconds(1),
                maximumVerifyAttempts: maximumVerifyAttempts,
                recoveryDelay: .milliseconds(5),
                log: { _ in },
                onLockOnEndUnconfirmed: onLockOnEndUnconfirmed
            ) { state in
                await published.add(state)
            }
        }

        func waitForState(
            _ predicate: @escaping @Sendable (RemotePrivacyState) -> Bool
        ) async -> RemotePrivacyState? {
            for _ in 0..<400 {
                if let last = await published.last, predicate(last) { return last }
                try? await Task.sleep(for: .milliseconds(5))
            }
            return await published.last
        }
    }

    @Test
    func firstUseIsOffAndNeverCovers() async {
        let harness = Harness()
        await harness.coordinator.controlReady()
        let state = await harness.published.last
        #expect(state?.settings == .off)
        #expect(state?.screen == .off)
        #expect(state?.requestId == nil)
        #expect(await harness.covers.staged == false)
        #expect(await harness.capture.applyCount == 0)
    }

    @Test
    func rememberedChoiceAppliesOnFirstControlReadyAndCoversAfterExclusion() async {
        let harness = Harness()
        harness.store.remember(.init(screen: true, mute: false, lockOnEnd: false))
        await harness.coordinator.controlReady()
        let state = await harness.published.last
        #expect(state?.screen == .on)
        #expect(state?.coveredDisplays == 2)
        #expect(state?.reason == nil)
        #expect(await harness.capture.excluded == [11, 12])
        // Covers become visible only after capture excluded them.
        #expect(await harness.journal.events == ["stage", "reveal"])
        #expect(await harness.hotkeys.registered == .defaultRelease)
    }

    @Test
    func everyControlReadyRepublishesWithoutReapplyingRemembered() async {
        let harness = Harness()
        await harness.coordinator.controlReady()
        await harness.coordinator.controlReady()
        #expect(await harness.published.states.count == 2)
        harness.store.remember(.init(screen: true, mute: false, lockOnEnd: false))
        await harness.coordinator.controlReady()
        #expect(await harness.published.last?.screen == .off)
    }

    @Test
    func requestIsRememberedAndAnsweredWithItsSequence() async {
        let harness = Harness()
        await harness.coordinator.controlReady()
        let settings = RemotePrivacySettings(screen: true, mute: false, lockOnEnd: true)
        await harness.coordinator.request(settings, requestId: 41)
        let state = await harness.published.last
        #expect(state?.requestId == 41)
        #expect(state?.screen == .on)
        #expect(state?.settings == settings)
        #expect(harness.store.rememberedSettings() == settings)
    }

    @Test
    func exclusionUnavailableRemovesCoverAndFails() async {
        let harness = Harness(capture: FakeCapture([.unavailable]))
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 3)
        let state = await harness.published.last
        #expect(state?.screen == .failed)
        #expect(state?.reason == RemotePrivacyReason.captureExclusionUnavailable)
        #expect(state?.coveredDisplays == 0)
        #expect(await harness.covers.staged == false)
        #expect(await harness.covers.revealed == false)
        #expect(await harness.capture.excluded.isEmpty)
        #expect(await harness.hotkeys.registered == nil)
    }

    @Test
    func pendingCaptureReportsApplyingThenOn() async {
        let harness = Harness(capture: FakeCapture([.pending, .pending, .applied]))
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 5)
        let first = await harness.published.states.first { $0.requestId == 5 }
        #expect(first?.screen == .applying)
        let final = await harness.waitForState { $0.screen == .on }
        #expect(final?.screen == .on)
        #expect(await harness.journal.events.contains("reveal"))
    }

    @Test
    func pendingForeverFailsWithoutRevealing() async {
        let harness = Harness(capture: FakeCapture([.pending]), maximumPendingAttempts: 2)
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 6)
        let final = await harness.waitForState { $0.screen == .failed }
        #expect(final?.reason == RemotePrivacyReason.captureExclusionUnavailable)
        #expect(await harness.journal.events.contains("reveal") == false)
    }

    @Test
    func sourceChangeAfterExhaustedWaitGetsAFreshBoundedWait() async {
        let harness = Harness(capture: FakeCapture([.pending]), maximumPendingAttempts: 2)
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 7)
        _ = await harness.waitForState { $0.screen == .failed }
        // Capture restarts; one transient pending must not fail at once.
        await harness.capture.setResults([.pending, .applied])
        await harness.coordinator.environmentChanged()
        let final = await harness.waitForState { $0.screen == .on }
        #expect(final?.screen == .on)
    }

    @Test
    func uncoveredDisplayFailsUntilFixed() async {
        let harness = Harness(maximumVerifyAttempts: 1)
        await harness.covers.setLayout(.init(windowIDs: [11], coveredDisplays: 1, uncoveredDisplays: 1))
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 7)
        let failed = await harness.waitForState { $0.screen == .failed }
        #expect(failed?.reason == RemotePrivacyReason.displayUncovered)
        await harness.covers.setLayout(.init(windowIDs: [11, 13], coveredDisplays: 2, uncoveredDisplays: 0))
        await harness.coordinator.environmentChanged()
        let fixed = await harness.waitForState { $0.screen == .on }
        #expect(fixed?.screen == .on)
        #expect(fixed?.requestId == nil)
    }

    /// Two displays (1920×1080 + 1080×1920): a fresh cover is
    /// not in CGWindowList until the next window-server commit, so the
    /// first check reported 「有显示器未被遮挡」 although both were black.
    @Test
    func freshCoversNotYetListedAreReverifiedInsteadOfFailing() async {
        let harness = Harness()
        let unlisted = HostPrivacyCoverLayout(windowIDs: [11, 12], coveredDisplays: 0, uncoveredDisplays: 2)
        await harness.covers.setUpcoming([unlisted, unlisted])
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 1)
        let answer = await harness.published.states.first { $0.requestId == 1 }
        #expect(answer?.screen == .applying)
        let final = await harness.waitForState { $0.screen == .on }
        #expect(final?.screen == .on)
        #expect(final?.coveredDisplays == 2)
        #expect(await harness.published.states.contains { $0.screen == .failed } == false)
        // Re-verifying coverage never rebuilds the capture filter.
        #expect(await harness.capture.applyCount == 1)
    }

    @Test
    func persistentGapFailsAfterBoundedChecksThenRecoversOnItsOwn() async {
        let harness = Harness(maximumVerifyAttempts: 2)
        await harness.covers.setLayout(.init(windowIDs: [11, 12], coveredDisplays: 1, uncoveredDisplays: 1))
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 2)
        let failed = await harness.waitForState { $0.screen == .failed }
        #expect(failed?.reason == RemotePrivacyReason.displayUncovered)
        #expect(await harness.covers.stageCount >= 3)
        // No controller tap and no environment event: the next periodic
        // check finds the cover and clears the failure.
        await harness.covers.setLayout(.init(windowIDs: [11, 12], coveredDisplays: 2, uncoveredDisplays: 0))
        let recovered = await harness.waitForState { $0.screen == .on }
        #expect(recovered?.screen == .on)
        #expect(recovered?.reason == nil)
        #expect(await harness.capture.applyCount == 1)
    }

    @Test
    func provenCoverStaysOnWhileADisplaySettles() async {
        let harness = Harness()
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 3)
        #expect(await harness.published.last?.screen == .on)
        let settling = HostPrivacyCoverLayout(windowIDs: [11, 12], coveredDisplays: 1, uncoveredDisplays: 1)
        await harness.covers.setUpcoming([settling])
        await harness.coordinator.environmentChanged()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await harness.covers.stageCount >= 3)
        #expect(await harness.published.states.contains { $0.screen == .failed || $0.screen == .applying } == false)
        #expect(await harness.published.last?.screen == .on)
        // An environment change does refresh the exclusion.
        #expect(await harness.capture.applyCount == 2)
    }

    @Test
    func lockScreenKeepsCoverOnWithReason() async {
        let harness = Harness(capture: FakeCapture([.lockScreen]))
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 8)
        #expect(await harness.published.last?.screen == .on)
        #expect(await harness.published.last?.reason == RemotePrivacyReason.screenLocked)
    }

    @Test
    func localReleaseUncoversWithoutChangingPreference() async {
        let harness = Harness()
        let settings = RemotePrivacySettings(screen: true, mute: false, lockOnEnd: false)
        harness.store.remember(settings)
        await harness.coordinator.controlReady()
        await harness.hotkeys.press()
        let state = await harness.waitForState { $0.reason == RemotePrivacyReason.releasedLocally }
        #expect(state?.screen == .off)
        #expect(state?.settings.screen == false)
        #expect(state?.requestId == nil)
        #expect(harness.store.rememberedSettings() == settings)
        #expect(await harness.hotkeys.registered == nil)
        #expect(await harness.covers.staged == false)
        // A reconnecting controller sees the release, not a re-cover.
        await harness.coordinator.controlReady()
        #expect(await harness.published.last?.screen == .off)
        // The controller can turn the cover back on.
        await harness.coordinator.request(settings, requestId: 9)
        #expect(await harness.published.last?.screen == .on)
    }

    @Test
    func muteFollowsRequestAndRestoresPriorValue() async {
        let harness = Harness()
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: false, mute: true, lockOnEnd: false), requestId: 1)
        #expect(await harness.published.last?.muted == true)
        #expect(harness.store.pendingMuteRecord() != nil)
        await harness.coordinator.request(.off, requestId: 2)
        #expect(await harness.published.last?.muted == false)
        #expect(harness.muter.restored.count == 1)
        #expect(harness.store.pendingMuteRecord() == nil)
    }

    @Test
    func muteFailureIsReportedTruthfully() async {
        let harness = Harness()
        harness.muter.supported = false
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: false, mute: true, lockOnEnd: false), requestId: 1)
        let state = await harness.published.last
        #expect(state?.muted == false)
        #expect(state?.reason == RemotePrivacyReason.muteUnavailable)
    }

    @Test
    func endLocksBeforeUncoveringAndRestoresMute() async {
        let harness = Harness()
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: true, lockOnEnd: true), requestId: 1)
        await harness.coordinator.end()
        let events = await harness.journal.events
        let lockIndex = events.firstIndex(of: "lock")
        let invalidateIndex = events.firstIndex(of: "invalidate")
        #expect(lockIndex != nil && invalidateIndex != nil && lockIndex! < invalidateIndex!)
        #expect(harness.muter.muted == false)
        #expect(harness.store.pendingMuteRecord() == nil)
        #expect(await harness.hotkeys.registered == nil)
        #expect(await harness.capture.excluded.isEmpty)
        // Nothing re-covers after the session ended.
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 2)
        #expect(await harness.covers.staged == false)
    }

    @Test
    func endWithoutLockOnEndDoesNotLock() async {
        let harness = Harness()
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 1)
        await harness.coordinator.end()
        #expect(await harness.journal.events.contains("lock") == false)
    }

    @Test
    func statesBeforeControlReadyAreNotPublished() async {
        let harness = Harness()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: false), requestId: 1)
        #expect(await harness.published.states.isEmpty)
        await harness.coordinator.controlReady()
        #expect(await harness.published.last?.screen == .on)
    }

    @Test
    func fencedRequestIsAcknowledgedWithUnchangedState() async {
        let harness = Harness()
        await harness.coordinator.controlReady()
        await harness.coordinator.acknowledge(requestId: 77)
        let state = await harness.published.last
        #expect(state?.requestId == 77)
        #expect(state?.screen == .off)
        #expect(await harness.covers.staged == false)
    }

    @Test
    func staleMuteFromCrashedHostIsRestored() {
        let harness = Harness()
        harness.muter.muted = true
        harness.store.setPendingMuteRecord(
            .init(deviceUID: "speaker", method: .mute, priorMuted: false, priorVolume: 0)
        )
        HostPrivacyCoordinator.restoreStaleMute(store: harness.store, muter: harness.muter)
        #expect(harness.muter.muted == false)
        #expect(harness.store.pendingMuteRecord() == nil)
    }

    @Test
    func unconfirmedLockOnEndFailsClosedRetainingCoverAndReleaseHotkey() async {
        let harness = Harness(lockOutcome: .notConfirmed)
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: true, lockOnEnd: true), requestId: 10)
        #expect(await harness.covers.revealed == true)

        await harness.coordinator.end()

        // Controller receives warning; mute & capture exclusion clear; cover + hotkey stay active.
        #expect(await harness.published.last?.reason == RemotePrivacyReason.lockOnEndUnconfirmed)
        #expect(await harness.covers.invalidated == false)
        #expect(await harness.covers.revealed == true)
        #expect(await harness.hotkeys.registered == .defaultRelease)
        #expect(await harness.capture.excluded.isEmpty)
        #expect(harness.muter.muted == false)

        // Pressing the local release hotkey still releases the fail-closed cover cleanly.
        await harness.hotkeys.press()
        for _ in 0..<50 {
            if await harness.covers.invalidated { break }
            try? await Task.sleep(for: .milliseconds(5))
        }
        #expect(await harness.covers.invalidated == true)
        #expect(await harness.hotkeys.registered == nil)
    }

    @Test
    func unconfirmedLockOnEndHandsOffToPersistentOwnerWhenProvided() async {
        let handoffOutcomes = Journal()
        let harness = Harness(
            lockOutcome: .accessibilityUnavailable,
            onLockOnEndUnconfirmed: { outcome in
                await handoffOutcomes.add(outcome.rawValue)
                return true
            }
        )
        await harness.coordinator.controlReady()
        await harness.coordinator.request(.init(screen: true, mute: false, lockOnEnd: true), requestId: 11)
        await harness.coordinator.end()

        #expect(await handoffOutcomes.events == [HostScreenLockOutcome.accessibilityUnavailable.rawValue])
        #expect(await harness.published.last?.reason == RemotePrivacyReason.lockOnEndUnconfirmed)
        // Session covers & hotkey are cleaned up because the handoff owner took over.
        #expect(await harness.covers.invalidated == true)
        #expect(await harness.hotkeys.registered == nil)
    }
#endif
