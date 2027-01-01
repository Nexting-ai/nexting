#if os(macOS)
import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

private final class FakePowerBackend: HostPowerAssertionBackend {
    var nextID: UInt32 = 1
    var held: [UInt32: HostPowerAssertionType] = [:]
    var activityCount = 0
    var externalPower: Bool? = true
    var failCreate = false

    func create(_ type: HostPowerAssertionType, name: String) -> UInt32? {
        guard !failCreate else { return nil }
        defer { nextID += 1 }
        held[nextID] = type
        return nextID
    }
    func release(_ id: UInt32) { held.removeValue(forKey: id) }
    func declareUserActivity(name: String) { activityCount += 1 }
    func externalPowerConnected() -> Bool? { externalPower }
}

private final class FakeLocker: HostScreenLocking, @unchecked Sendable {
    var locked = false
    var lockCalls = 0
    func lockScreen() async -> HostScreenLockOutcome {
        if locked { return .alreadyLocked }
        lockCalls += 1
        locked = true
        return .locked
    }
}

private final class FakeSettings: HostPowerSettingsReading {
    var keepAwakeMode: RemoteHostKeepAwakeMode = .pluggedIn
    var lockOnSessionEnd = false
}

/// Sleeps park until the test releases them, so grace periods are deterministic.
private actor SleepGate {
    private var waiters: [CheckedContinuation<Void, Error>] = []
    func sleep() async throws {
        try await withCheckedThrowingContinuation { waiters.append($0) }
    }
    func pendingCount() -> Int { waiters.count }
    func releaseAll() {
        let pending = waiters
        waiters.removeAll()
        pending.forEach { $0.resume() }
    }
}

@MainActor
private func makeCoordinator(
    lockAgent: Bool = false,
    gate: SleepGate = SleepGate()
) -> (HostPowerCoordinator, FakePowerBackend, FakeLocker, FakeSettings) {
    let backend = FakePowerBackend()
    let locker = FakeLocker()
    let settings = FakeSettings()
    let coordinator = HostPowerCoordinator(
        backend: backend, locker: locker, settings: settings, isLockAgent: lockAgent,
        sleep: { _ in try await gate.sleep() }
    )
    return (coordinator, backend, locker, settings)
}

@MainActor
private func waitUntil(_ condition: () async -> Bool) async {
    for _ in 0..<200 {
        if await condition() { return }
        await Task.yield()
        try? await Task.sleep(for: .milliseconds(5))
    }
}

@MainActor @Test func assertionFollowsHostingSessionAndRelease() {
    let (power, backend, _, settings) = makeCoordinator()
    power.setHosting(true)
    #expect(power.level == .standby)
    #expect(Array(backend.held.values) == [.preventIdleSystemSleep])

    power.sessionClaimed(id: "s1")
    #expect(power.level == .session)
    #expect(Array(backend.held.values) == [.preventIdleDisplaySleep], "Standby is replaced, not stacked")
    #expect(backend.activityCount == 1, "A claimed session wakes the display for capture")

    power.sessionEnded(id: "s1", closeCode: "controller_closed", wasControlled: true)
    #expect(power.level == .standby)

    settings.keepAwakeMode = .sessionOnly
    power.reevaluate()
    #expect(power.level == .off)
    #expect(backend.held.isEmpty)

    settings.keepAwakeMode = .always
    power.setHosting(false)
    #expect(backend.held.isEmpty, "Paused remote access never holds the Mac awake")
}

@MainActor @Test func pluggedInModeDropsStandbyOnBattery() {
    let (power, backend, _, _) = makeCoordinator()
    power.setHosting(true)
    #expect(power.level == .standby)
    backend.externalPower = false
    power.reevaluate()
    #expect(power.level == .off)
    #expect(backend.held.isEmpty)
    power.sessionClaimed(id: "s1")
    #expect(power.level == .session, "Battery never blocks an active session")
}

@MainActor @Test func failedAssertionIsReportedHonestlyAsOff() {
    let (power, backend, _, _) = makeCoordinator()
    backend.failCreate = true
    var reported: [RemoteHostKeepAwakeLevel] = []
    power.onLevelChange = { reported.append($0) }
    power.setHosting(true)
    #expect(power.level == .off)
    #expect(reported.isEmpty)
    backend.failCreate = false
    power.reevaluate()
    #expect(power.level == .standby)
    #expect(reported == [.standby])
}

@MainActor @Test func shutdownReleasesEverything() {
    let (power, backend, _, _) = makeCoordinator()
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    power.shutdown()
    #expect(backend.held.isEmpty)
    #expect(power.level == .off)
}

@MainActor @Test func controllerCloseLocksAfterShortGraceWhenEnabled() async {
    let gate = SleepGate()
    let (power, _, locker, settings) = makeCoordinator(gate: gate)
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    #expect(power.sessionEnded(id: "s1", closeCode: "controller_closed", wasControlled: true)
        == .lockAfterGrace(RemoteHostSessionEndLockPolicy.controllerCloseGrace))
    #expect(locker.lockCalls == 0)
    await waitUntil { await gate.pendingCount() == 1 }
    await gate.releaseAll()
    await waitUntil { locker.lockCalls == 1 }
    #expect(locker.lockCalls == 1)
}

@MainActor @Test func alreadyLockedScreenIsNotLockedAgain() async {
    let gate = SleepGate()
    let (power, _, locker, settings) = makeCoordinator(gate: gate)
    settings.lockOnSessionEnd = true
    locker.locked = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    power.sessionEnded(id: "s1", closeCode: "controller_closed", wasControlled: true)
    await waitUntil { await gate.pendingCount() == 1 }
    await gate.releaseAll()
    await waitUntil { false }
    #expect(locker.lockCalls == 0)
}

@MainActor @Test func lockDisabledDuringGraceDoesNotLock() async {
    let gate = SleepGate()
    let (power, _, locker, settings) = makeCoordinator(gate: gate)
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    power.sessionEnded(id: "s1", closeCode: "controller_closed", wasControlled: true)
    await waitUntil { await gate.pendingCount() == 1 }
    settings.lockOnSessionEnd = false
    await gate.releaseAll()
    await waitUntil { false }
    #expect(locker.lockCalls == 0)
}

@MainActor @Test func unstreamedRebuildKeepsOwedLock() async {
    let gate = SleepGate()
    let (power, _, locker, settings) = makeCoordinator(gate: gate)
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    power.sessionEnded(id: "s1", closeCode: "peer_unreachable_timeout", wasControlled: true)
    await waitUntil { await gate.pendingCount() == 1 }
    // Rebuild claims, but ICE never connects.
    power.sessionClaimed(id: "s2")
    #expect(power.pendingLockDeadline == nil)
    let decision = power.sessionEnded(id: "s2", closeCode: "webrtc_peer_failed", wasControlled: false)
    #expect(decision == .lockAfterGrace(RemoteHostSessionEndLockPolicy.recoveryGrace),
        "An earlier exposure stays owed after a replacement that never streamed")
    await waitUntil { await gate.pendingCount() >= 1 }
    await gate.releaseAll()
    await waitUntil { locker.lockCalls == 1 }
    #expect(locker.lockCalls == 1)
}

@MainActor @Test func staleEndFromOlderClaimIsIgnored() {
    let (power, backend, locker, settings) = makeCoordinator()
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "old")
    power.sessionClaimed(id: "new")
    #expect(power.sessionEnded(id: "old", closeCode: "webrtc_peer_failed", wasControlled: true) == .skip)
    #expect(power.level == .session, "The newer session keeps the display awake")
    #expect(Array(backend.held.values) == [.preventIdleDisplaySleep])
    #expect(power.pendingLockDeadline == nil)
    #expect(locker.lockCalls == 0)
}

@MainActor @Test func endAfterRemoteAccessStoppedNeverLocks() {
    let (power, _, locker, settings) = makeCoordinator()
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    power.setHosting(false)
    #expect(power.sessionEnded(id: "s1", closeCode: "webrtc_peer_failed", wasControlled: true) == .skip)
    #expect(power.pendingLockDeadline == nil)
    #expect(locker.lockCalls == 0)
}

@MainActor @Test func recoverableEndWaitsAndRebuiltSessionCancelsLock() async {
    let gate = SleepGate()
    let (power, _, locker, settings) = makeCoordinator(gate: gate)
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    let decision = power.sessionEnded(id: "s1", closeCode: "peer_unreachable_timeout", wasControlled: true)
    #expect(decision == .lockAfterGrace(RemoteHostSessionEndLockPolicy.recoveryGrace))
    #expect(locker.lockCalls == 0, "A transport end may be rebuilt; never lock during recovery")
    #expect(power.pendingLockDeadline != nil)
    await waitUntil { await gate.pendingCount() == 1 }

    // The controller's replacement session is claimed inside the grace window.
    power.sessionClaimed(id: "s2")
    #expect(power.pendingLockDeadline == nil)
    await gate.releaseAll()
    await waitUntil { false }
    #expect(locker.lockCalls == 0)
}

@MainActor @Test func recoverableEndLocksAfterGraceWithoutReplacement() async {
    let gate = SleepGate()
    let (power, _, locker, settings) = makeCoordinator(gate: gate)
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    power.sessionEnded(id: "s1", closeCode: "webrtc_peer_failed", wasControlled: true)
    await waitUntil { await gate.pendingCount() == 1 }
    await gate.releaseAll()
    await waitUntil { locker.lockCalls == 1 }
    #expect(locker.lockCalls == 1)
    #expect(power.pendingLockDeadline == nil)
}

@MainActor @Test func localPauseDuringGraceCancelsLock() async {
    let gate = SleepGate()
    let (power, _, locker, settings) = makeCoordinator(gate: gate)
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    power.sessionEnded(id: "s1", closeCode: "network_interrupted", wasControlled: true)
    await waitUntil { await gate.pendingCount() == 1 }
    power.setHosting(false)
    await gate.releaseAll()
    await waitUntil { false }
    #expect(locker.lockCalls == 0)
}

@MainActor @Test func lockAgentNeverAutoLocks() {
    let (power, _, locker, settings) = makeCoordinator(lockAgent: true)
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    #expect(power.level == .off, "LoginWindow agent holds no standby assertion")
    power.sessionClaimed(id: "s1")
    #expect(power.level == .session)
    power.sessionEnded(id: "s1", closeCode: "controller_closed", wasControlled: true)
    #expect(locker.lockCalls == 0)
}

/// A file-only session shares no screen: no user activity, only a
/// system-sleep assertion while it runs, and its end never locks.
@MainActor @Test func fileOnlySessionHoldsOnlySystemSleepAndNeverLocks() async {
    let gate = SleepGate()
    let (power, backend, locker, settings) = makeCoordinator(gate: gate)
    settings.keepAwakeMode = .sessionOnly
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    #expect(backend.held.isEmpty)

    power.sessionClaimed(id: "f1", fileOnly: true)
    #expect(backend.activityCount == 0, "never wakes the display")
    #expect(Array(backend.held.values) == [.preventIdleSystemSleep])
    #expect(power.level == .off, "published keep-awake level is unchanged")
    #expect(power.isHoldingFileTransferAssertion)

    let decision = power.sessionEnded(id: "f1", closeCode: "controller_closed",
                                      wasControlled: false, fileOnly: true)
    #expect(decision == .skip)
    #expect(backend.held.isEmpty)
    #expect(power.pendingLockDeadline == nil)
    #expect(await gate.pendingCount() == 0)
    #expect(locker.lockCalls == 0)

    // Transport loss on a file-only session does not lock either.
    power.sessionClaimed(id: "f2", fileOnly: true)
    #expect(power.sessionEnded(id: "f2", closeCode: "peer_unreachable_timeout",
                               wasControlled: false, fileOnly: true) == .skip)
    #expect(power.pendingLockDeadline == nil)

    // Turning hosting off releases a still-held transfer assertion.
    power.sessionClaimed(id: "f3", fileOnly: true)
    power.setHosting(false)
    #expect(backend.held.isEmpty)
}

/// A file window opened right after control does not swallow or re-time the
/// controlled session's owed lock.
@MainActor @Test func fileOnlySessionLeavesAnOwedLockUntouched() {
    let (power, _, _, settings) = makeCoordinator()
    settings.lockOnSessionEnd = true
    power.setHosting(true)
    power.sessionClaimed(id: "s1")
    power.sessionEnded(id: "s1", closeCode: "controller_closed", wasControlled: true)
    let deadline = power.pendingLockDeadline
    #expect(deadline != nil)
    power.sessionClaimed(id: "f1", fileOnly: true)
    #expect(power.pendingLockDeadline == deadline)
    power.sessionEnded(id: "f1", closeCode: "controller_closed", wasControlled: false, fileOnly: true)
    #expect(power.pendingLockDeadline == deadline)
}

    /// A standalone mic-only session shares no screen: no display wake, only a
    /// system-sleep assertion while it runs, and its end never locks.
    @MainActor @Test func micOnlySessionHoldsOnlySystemSleepAndNeverLocks() async {
        let gate = SleepGate()
        let (power, backend, locker, settings) = makeCoordinator(gate: gate)
        settings.keepAwakeMode = .sessionOnly
        settings.lockOnSessionEnd = true
        power.setHosting(true)
        #expect(backend.held.isEmpty)

        power.sessionClaimed(id: "m1", micOnly: true)
        #expect(backend.activityCount == 0, "never wakes the display")
        #expect(Array(backend.held.values) == [.preventIdleSystemSleep])
        #expect(power.level == .off, "published keep-awake level is unchanged")
        #expect(power.isHoldingFileTransferAssertion)

        let decision = power.sessionEnded(
            id: "m1",
            closeCode: "controller_closed",
            wasControlled: false,
            micOnly: true
        )
        #expect(decision == .skip)
        #expect(backend.held.isEmpty)
        #expect(power.pendingLockDeadline == nil)
        #expect(await gate.pendingCount() == 0)
        #expect(locker.lockCalls == 0)

        // Transport loss on a mic-only session does not lock either.
        power.sessionClaimed(id: "m2", micOnly: true)
        #expect(
            power.sessionEnded(
                id: "m2",
                closeCode: "peer_unreachable_timeout",
                wasControlled: false,
                micOnly: true
            ) == .skip
        )
        #expect(power.pendingLockDeadline == nil)

        // Turning hosting off releases a still-held mic-only assertion.
        power.sessionClaimed(id: "m3", micOnly: true)
        power.setHosting(false)
        #expect(backend.held.isEmpty)
    }

    @MainActor @Test func micOnlySessionLeavesAnOwedLockUntouched() {
        let (power, _, _, settings) = makeCoordinator()
        settings.lockOnSessionEnd = true
        power.setHosting(true)
        power.sessionClaimed(id: "s1")
        power.sessionEnded(id: "s1", closeCode: "controller_closed", wasControlled: true)
        let deadline = power.pendingLockDeadline
        #expect(deadline != nil)
        power.sessionClaimed(id: "m1", micOnly: true)
        #expect(power.pendingLockDeadline == deadline)
        power.sessionEnded(id: "m1", closeCode: "controller_closed", wasControlled: false, micOnly: true)
        #expect(power.pendingLockDeadline == deadline)
    }
#endif
