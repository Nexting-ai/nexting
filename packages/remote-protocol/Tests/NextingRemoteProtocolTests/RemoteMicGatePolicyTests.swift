import Foundation
import Testing
import NextingRemoteProtocol

struct RemoteMicGatePolicyTests {
    @Test func defaultsMutedAndRejectsWhenDriverNotReadyOrLocked() {
        var policy = RemoteMicGatePolicy(driverState: .notInstalled, locked: false, supportsHotkey: true)
        #expect(policy.phase == .muted)
        #expect(!policy.isAudioGateOpen)
        #expect(policy.gateState == .muted)

        let gateOpen = RemoteMicGate(takeId: "take-1", open: true, mode: .ptt)
        let actions1 = policy.handleGate(gateOpen, currentInputEpoch: 1, now: 10.0)
        #expect(!policy.isAudioGateOpen)
        #expect(
            actions1
                == [
                    .emitStatus(
                        RemoteMicStatus(
                            driverState: .notInstalled,
                            gateState: .muted,
                            activeTakeId: nil,
                            hotkeyHeld: false,
                            locked: false,
                            consumersActive: false,
                            reason: .driverNotInstalled
                        )
                    )
                ]
        )

        _ = policy.updateEnvironment(driverState: .ready)
        _ = policy.onScreenLocked()
        let actions2 = policy.handleGate(gateOpen, currentInputEpoch: 1, now: 11.0)
        #expect(!policy.isAudioGateOpen)
        #expect(actions2.last == .emitStatus(policy.makeStatus(reason: .screenLocked)))
    }

    @Test func hotkeyPreDelayArmingStreamingAndPostDelayTailDrain() {
        var policy = RemoteMicGatePolicy(driverState: .ready, locked: false, supportsHotkey: true)
        let hotkey = RemoteMicHotkeySpec(
            keyCode: 61,
            modifiers: .option,
            mode: .hold,
            preDelayMs: 100,
            postDelayMs: 200
        )

        // Open gate -> enters armingHotkey, presses hotkey, audio gate NOT yet open
        let openActions = policy.handleGate(
            RemoteMicGate(takeId: "take-1", open: true, mode: .ptt, inputEpoch: 3, hotkey: hotkey),
            currentInputEpoch: 3,
            now: 100.0
        )
        #expect(openActions == [.pressHotkey(hotkey)])
        #expect(!policy.isAudioGateOpen)
        #expect(policy.hotkeyHeld)

        // Before preDelay expires
        #expect(policy.tick(now: 100.05).isEmpty)
        #expect(!policy.isAudioGateOpen)

        // PreDelay expires -> opens audio gate and emits streaming status
        let armedActions = policy.tick(now: 100.10)
        #expect(armedActions == [.openAudioGate, .emitStatus(policy.makeStatus())])
        #expect(policy.isAudioGateOpen)
        #expect(policy.gateState == .streaming)
        #expect(policy.activeTakeId == "take-1")

        // Keepalive refreshes timer
        #expect(policy.handleKeepalive(.init(takeId: "take-1", seq: 1), now: 101.0).isEmpty)
        #expect(policy.tick(now: 103.5).isEmpty)

        // Normal close -> closes audio gate, flushes tail silence, keeps hotkey held until postDelayMs
        let closeActions = policy.handleGate(
            RemoteMicGate(takeId: "take-1", open: false, mode: .ptt),
            currentInputEpoch: 3,
            now: 104.0
        )
        #expect(closeActions == [.closeAudioGate, .flushSilence])
        #expect(!policy.isAudioGateOpen)
        #expect(policy.hotkeyHeld)

        // Before postDelay expires
        #expect(policy.tick(now: 104.1).isEmpty)

        // PostDelay expires -> releases hotkey and returns to muted
        let drainedActions = policy.tick(now: 104.2)
        #expect(drainedActions == [.releaseHotkey(hotkey), .emitStatus(policy.makeStatus())])
        #expect(policy.phase == .muted)
        #expect(!policy.hotkeyHeld)
        #expect(policy.activeTakeId == nil)
    }

    @Test func keepaliveTimeoutForcesImmediateFailClosedAfter3Seconds() {
        var policy = RemoteMicGatePolicy(driverState: .ready, locked: false, supportsHotkey: true)
        let hotkey = RemoteMicHotkeySpec(
            keyCode: 63, modifiers: .function, mode: .hold, preDelayMs: 0, postDelayMs: 300)

        let openActions = policy.handleGate(
            RemoteMicGate(takeId: "take-timeout", open: true, mode: .latch, inputEpoch: 1, hotkey: hotkey),
            currentInputEpoch: 1,
            now: 50.0
        )
        #expect(openActions == [.pressHotkey(hotkey), .openAudioGate, .emitStatus(policy.makeStatus())])
        #expect(policy.isAudioGateOpen)

        // Still alive at 2.9s
        #expect(policy.tick(now: 52.9).isEmpty)

        // Timeout at 3.0s -> immediate 0ms closeAudioGate, flushSilence, releaseHotkey, emitStatus(keepalive_timeout)
        let timeoutActions = policy.tick(now: 53.0)
        #expect(
            timeoutActions
                == [
                    .closeAudioGate,
                    .flushSilence,
                    .releaseHotkey(hotkey),
                    .emitStatus(
                        RemoteMicStatus(
                            driverState: .ready,
                            gateState: .muted,
                            activeTakeId: nil,
                            hotkeyHeld: false,
                            locked: false,
                            consumersActive: false,
                            reason: .keepaliveTimeout
                        )
                    ),
                ]
        )
        #expect(policy.phase == .muted)
        #expect(!policy.isAudioGateOpen)
        #expect(!policy.hotkeyHeld)
    }

    @Test func screenLockAndTransportLostFailClosedImmediatelyWithoutTailDelay() {
        var policy = RemoteMicGatePolicy(driverState: .ready, locked: false, supportsHotkey: true)
        let hotkey = RemoteMicHotkeySpec(keyCode: 61, modifiers: .option, mode: .hold, preDelayMs: 0, postDelayMs: 500)

        _ = policy.handleGate(
            RemoteMicGate(takeId: "take-lock", open: true, mode: .ptt, inputEpoch: 2, hotkey: hotkey),
            currentInputEpoch: 2,
            now: 10.0
        )
        #expect(policy.isAudioGateOpen)

        let lockActions = policy.onScreenLocked()
        #expect(lockActions.contains(.closeAudioGate))
        #expect(lockActions.contains(.flushSilence))
        #expect(lockActions.contains(.releaseHotkey(hotkey)))
        #expect(lockActions.last == .emitStatus(policy.makeStatus(reason: .screenLocked)))
        #expect(policy.phase == .muted)
        #expect(policy.locked)

        // Unlocking does NOT auto-reopen
        let unlockActions = policy.onScreenUnlocked()
        #expect(unlockActions == [.emitStatus(policy.makeStatus())])
        #expect(policy.phase == .muted)
        #expect(!policy.isAudioGateOpen)

        // Re-open then transport lost
        _ = policy.handleGate(
            RemoteMicGate(takeId: "take-drop", open: true, mode: .ptt, inputEpoch: 2, hotkey: hotkey),
            currentInputEpoch: 2,
            now: 20.0
        )
        let dropActions = policy.onTransportLost()
        #expect(
            dropActions
                == [
                    .closeAudioGate,
                    .flushSilence,
                    .releaseHotkey(hotkey),
                    .emitStatus(policy.makeStatus(reason: .disconnected)),
                ]
        )
        #expect(policy.phase == .muted)
    }

    @Test func rejectsDangerousHotkeysAndStaleInputEpoch() {
        var policy = RemoteMicGatePolicy(driverState: .ready, locked: false, supportsHotkey: true)

        // Cmd+Q forbidden
        let cmdQ = RemoteMicHotkeySpec(keyCode: 12, modifiers: .command, mode: .hold)
        let forbiddenActions = policy.handleGate(
            RemoteMicGate(takeId: "t-bad", open: true, mode: .ptt, inputEpoch: 5, hotkey: cmdQ),
            currentInputEpoch: 5,
            now: 1.0
        )
        #expect(!policy.isAudioGateOpen)
        #expect(forbiddenActions == [.emitStatus(policy.makeStatus(reason: .hotkeyForbidden))])

        // Stale inputEpoch rejected when hotkey requested
        let safeKey = RemoteMicHotkeySpec(keyCode: 61, modifiers: .option, mode: .hold)
        let staleEpochActions = policy.handleGate(
            RemoteMicGate(takeId: "t-stale", open: true, mode: .ptt, inputEpoch: 4, hotkey: safeKey),
            currentInputEpoch: 5,
            now: 2.0
        )
        #expect(!policy.isAudioGateOpen)
        #expect(staleEpochActions == [.emitStatus(policy.makeStatus(reason: .inputUnavailable))])

        // Without hotkey, mic still opens even if inputEpoch is omitted
        let audioOnlyActions = policy.handleGate(
            RemoteMicGate(takeId: "t-audio", open: true, mode: .ptt, inputEpoch: nil, hotkey: nil),
            currentInputEpoch: 5,
            now: 3.0
        )
        #expect(audioOnlyActions == [.openAudioGate, .emitStatus(policy.makeStatus())])
        #expect(policy.isAudioGateOpen)
    }

    @Test func simultaneousSupportsHotkeyAndDriverDropUpdatesBothFields() {
        var policy = RemoteMicGatePolicy(driverState: .ready, locked: false, supportsHotkey: true)
        let hotkey = RemoteMicHotkeySpec(keyCode: 61, modifiers: .option, mode: .hold)
        _ = policy.handleGate(
            RemoteMicGate(takeId: "t-both", open: true, mode: .ptt, inputEpoch: 1, hotkey: hotkey),
            currentInputEpoch: 1,
            now: 1.0
        )
        #expect(policy.isAudioGateOpen)

        let actions = policy.updateEnvironment(
            driverState: .notInstalled,
            consumersActive: false,
            supportsHotkey: false
        )
        #expect(policy.driverState == .notInstalled)
        #expect(!policy.supportsHotkey)
        #expect(policy.phase == .muted)
        #expect(actions.contains(.closeAudioGate))
        #expect(actions.contains(.flushSilence))
        #expect(actions.contains(.releaseHotkey(hotkey)))
        if case .emitStatus(let status) = actions.last {
            #expect(status.driverState == .notInstalled)
            #expect(status.gateState == .muted)
            #expect(status.reason == .driverNotInstalled)
        } else {
            Issue.record("Expected trailing status after simultaneous drop")
        }
    }

    @Test func hostMutedFailsClosedImmediatelyWithoutTailDelay() {
        var policy = RemoteMicGatePolicy(driverState: .ready, locked: false, supportsHotkey: true)
        #expect(policy.onHostMuted().isEmpty)

        let hotkey = RemoteMicHotkeySpec(
            keyCode: 61,
            modifiers: .option,
            mode: .hold,
            preDelayMs: 0,
            postDelayMs: 400
        )
        _ = policy.handleGate(
            RemoteMicGate(takeId: "take-host-mute", open: true, mode: .latch, inputEpoch: 1, hotkey: hotkey),
            currentInputEpoch: 1,
            now: 10.0
        )
        #expect(policy.isAudioGateOpen)
        #expect(policy.hotkeyHeld)

        let muteActions = policy.onHostMuted()
        #expect(
            muteActions
                == [
                    .closeAudioGate,
                    .flushSilence,
                    .releaseHotkey(hotkey),
                    .emitStatus(
                        RemoteMicStatus(
                            driverState: .ready,
                            gateState: .muted,
                            activeTakeId: nil,
                            hotkeyHeld: false,
                            locked: false,
                            consumersActive: false,
                            reason: .hostMuted
                        )
                    ),
                ]
        )
        #expect(policy.phase == .muted)
        #expect(!policy.isAudioGateOpen)
        #expect(!policy.hotkeyHeld)
        #expect(policy.onHostMuted().isEmpty)

        // Also fails closed when invoked during preDelay armingHotkey.
        let armingHotkey = RemoteMicHotkeySpec(
            keyCode: 63,
            modifiers: .function,
            mode: .hold,
            preDelayMs: 250,
            postDelayMs: 0
        )
        _ = policy.handleGate(
            RemoteMicGate(takeId: "take-arming", open: true, mode: .ptt, inputEpoch: 1, hotkey: armingHotkey),
            currentInputEpoch: 1,
            now: 20.0
        )
        let armMuteActions = policy.onHostMuted()
        #expect(armMuteActions.contains(.flushSilence))
        #expect(armMuteActions.contains(.releaseHotkey(armingHotkey)))
        #expect(armMuteActions.last == .emitStatus(policy.makeStatus(reason: .hostMuted)))
        #expect(policy.phase == .muted)
    }
}
