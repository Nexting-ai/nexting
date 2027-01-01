import Foundation
import NextingRemoteProtocol
import Testing

struct RemoteMicDefaultInputPolicyTests {
    @Test func autoSwitchIsUnconditionalOnSpeakStartWhenReadyAndEnabled() {
        let ok = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .ready,
                defaultInputUID: "BuiltInMicrophoneDevice",
                defaultInputName: "MacBook Pro Microphone",
                previousDefaultRunningSomewhere: false,
                consumersActive: false,
                autoSwitchEnabled: true,
                alreadyTemporarilySwitched: false,
                userRestoredThisSession: false
            )
        )
        #expect(
            ok
                == .switchToNextingMic(
                    previousUID: "BuiltInMicrophoneDevice",
                    previousName: "MacBook Pro Microphone"
                )
        )

        // P1: Unconditional switch even when previousDefaultRunningSomewhere == true
        // (e.g. System Settings -> Sound -> Input level meter or combined output/input device)
        let running = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .ready,
                defaultInputUID: "BuiltInMicrophoneDevice",
                defaultInputName: "MacBook Pro Microphone",
                previousDefaultRunningSomewhere: true,
                consumersActive: false,
                autoSwitchEnabled: true,
                alreadyTemporarilySwitched: false,
                userRestoredThisSession: false
            )
        )
        #expect(
            running
                == .switchToNextingMic(
                    previousUID: "BuiltInMicrophoneDevice",
                    previousName: "MacBook Pro Microphone"
                )
        )

        // P1: Consumers active on Nexting Mic still allows auto-switch for system-default targets
        let consumers = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .ready,
                defaultInputUID: "BuiltInMicrophoneDevice",
                defaultInputName: "MacBook Pro Microphone",
                previousDefaultRunningSomewhere: true,
                consumersActive: true,
                autoSwitchEnabled: true,
                alreadyTemporarilySwitched: false,
                userRestoredThisSession: false
            )
        )
        #expect(
            consumers
                == .switchToNextingMic(
                    previousUID: "BuiltInMicrophoneDevice",
                    previousName: "MacBook Pro Microphone"
                )
        )

        // P1: Prior manual restore does NOT permanently latch/block future speak takes
        let afterRestore = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .ready,
                defaultInputUID: "BuiltInMicrophoneDevice",
                defaultInputName: "MacBook Pro Microphone",
                previousDefaultRunningSomewhere: false,
                consumersActive: false,
                autoSwitchEnabled: true,
                alreadyTemporarilySwitched: false,
                userRestoredThisSession: true
            )
        )
        #expect(
            afterRestore
                == .switchToNextingMic(
                    previousUID: "BuiltInMicrophoneDevice",
                    previousName: "MacBook Pro Microphone"
                )
        )

        // Setting disabled: never auto-switch
        let disabled = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .ready,
                defaultInputUID: "BuiltInMicrophoneDevice",
                defaultInputName: "MacBook Pro Microphone",
                autoSwitchEnabled: false,
                alreadyTemporarilySwitched: false
            )
        )
        #expect(disabled == .skip(.autoSwitchDisabled))

        // Already Nexting Mic (user-selected): never claim ownership
        let alreadyNexting = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .ready,
                defaultInputUID: RemoteMicCapability.publicDeviceUID,
                defaultInputName: RemoteMicCapability.deviceName,
                autoSwitchEnabled: true,
                alreadyTemporarilySwitched: false
            )
        )
        #expect(alreadyNexting == .skip(.alreadyNextingMic))

        // Already switched (active auto-switch or manual pin): no-op
        let alreadySwitched = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .ready,
                defaultInputUID: "BuiltInMicrophoneDevice",
                defaultInputName: "MacBook Pro Microphone",
                autoSwitchEnabled: true,
                alreadyTemporarilySwitched: true
            )
        )
        #expect(alreadySwitched == .skip(.alreadySwitched))

        // Driver not ready / nil previous / feeder UID -> skip safely
        let notReady = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .notInstalled,
                defaultInputUID: "BuiltInMicrophoneDevice",
                defaultInputName: "MacBook Pro Microphone",
                autoSwitchEnabled: true,
                alreadyTemporarilySwitched: false
            )
        )
        #expect(notReady == .skip(.driverNotReady))

        let noPrevious = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
            .init(
                driverState: .ready,
                defaultInputUID: nil,
                defaultInputName: nil,
                autoSwitchEnabled: true,
                alreadyTemporarilySwitched: false
            )
        )
        #expect(noPrevious == .skip(.noPreviousDefaultInput))
    }

    @Test func manualSwitchHonorsExplicitUserIntentWhenDriverReady() {
        #expect(
            RemoteMicDefaultInputPolicy.evaluateManualSwitch(
                driverState: .ready,
                defaultInputUID: "USB-Mic",
                defaultInputName: "Studio USB Mic"
            ) == .switchToNextingMic(previousUID: "USB-Mic", previousName: "Studio USB Mic")
        )
        #expect(
            RemoteMicDefaultInputPolicy.evaluateManualSwitch(
                driverState: .ready,
                defaultInputUID: RemoteMicCapability.publicDeviceUID,
                defaultInputName: RemoteMicCapability.deviceName
            ) == .skip(.alreadyNextingMic)
        )
        #expect(
            RemoteMicDefaultInputPolicy.evaluateManualSwitch(
                driverState: .unavailable,
                defaultInputUID: "USB-Mic",
                defaultInputName: "Studio USB Mic"
            ) == .skip(.driverNotReady)
        )
    }

    @Test func restoreAndStartupRecoveryNeverClobberThirdMicOrLiveHost() {
        let backup = RemoteMicDefaultInputBackup(
            previousDefaultInputUID: "BuiltInMicrophoneDevice",
            previousDefaultInputName: "MacBook Pro Microphone",
            switchedAt: "2026-12-17T12:00:00Z",
            sessionId: "sess-1",
            hostPid: 4_242
        )
        #expect(backup.isValid)

        // Normal restore when default is still Nexting Mic and previous exists
        #expect(
            RemoteMicDefaultInputPolicy.evaluateRestore(
                backup: backup,
                currentDefaultInputUID: RemoteMicCapability.publicDeviceUID,
                previousDevicePresent: true
            ) == .restore(previousUID: "BuiltInMicrophoneDevice")
        )

        // Manual switch to a 3rd mic (e.g. AirPods) -> MUST NOT clobber
        #expect(
            RemoteMicDefaultInputPolicy.evaluateRestore(
                backup: backup,
                currentDefaultInputUID: "AirPodsPro-UID",
                previousDevicePresent: true
            ) == .skipDifferentDefault
        )

        // Previous USB mic unplugged -> report missing safely
        #expect(
            RemoteMicDefaultInputPolicy.evaluateRestore(
                backup: backup,
                currentDefaultInputUID: RemoteMicCapability.publicDeviceUID,
                previousDevicePresent: false
            ) == .previousDeviceMissing
        )

        // Startup recovery: live host owns backup -> do not disturb
        #expect(
            RemoteMicDefaultInputPolicy.evaluateStartupRecovery(
                backup: backup,
                ownerProcessAlive: true,
                currentDefaultInputUID: RemoteMicCapability.publicDeviceUID,
                previousDevicePresent: true
            ) == .ownerStillAlive
        )

        // Startup recovery: dead host -> restore!
        #expect(
            RemoteMicDefaultInputPolicy.evaluateStartupRecovery(
                backup: backup,
                ownerProcessAlive: false,
                currentDefaultInputUID: RemoteMicCapability.publicDeviceUID,
                previousDevicePresent: true
            ) == .apply(.restore(previousUID: "BuiltInMicrophoneDevice"))
        )

        // Invalid backup (attempting to back up Nexting Mic itself) rejected
        let invalidBackup = RemoteMicDefaultInputBackup(
            previousDefaultInputUID: RemoteMicCapability.publicDeviceUID,
            previousDefaultInputName: "Nexting Mic",
            switchedAt: "2026-12-17T12:00:00Z",
            sessionId: "sess-1",
            hostPid: 4_242
        )
        #expect(!invalidBackup.isValid)
        #expect(
            RemoteMicDefaultInputPolicy.evaluateRestore(
                backup: invalidBackup,
                currentDefaultInputUID: RemoteMicCapability.publicDeviceUID,
                previousDevicePresent: true
            ) == .previousDeviceMissing
        )
    }

    @Test func hintsReflectDriverDefaultBusyAndAutoSwitchedStates() {
        #expect(
            RemoteMicDefaultInputPolicy.makeHints(
                driverState: .ready,
                defaultInputUID: RemoteMicCapability.publicDeviceUID,
                temporarySwitchActive: true,
                previousDefaultRunningSomewhere: false,
                consumersActive: false
            )
                == RemoteMicDefaultInputHints(
                    defaultInputIsNextingMic: true,
                    defaultInputAutoSwitched: true,
                    defaultInputBusy: false
                )
        )
        #expect(
            RemoteMicDefaultInputPolicy.makeHints(
                driverState: .ready,
                defaultInputUID: "BuiltInMic",
                temporarySwitchActive: false,
                previousDefaultRunningSomewhere: true,
                consumersActive: false
            )
                == RemoteMicDefaultInputHints(
                    defaultInputIsNextingMic: false,
                    defaultInputAutoSwitched: false,
                    defaultInputBusy: true
                )
        )
        // Consumers active -> not marked busy
        #expect(
            RemoteMicDefaultInputPolicy.makeHints(
                driverState: .ready,
                defaultInputUID: "BuiltInMic",
                temporarySwitchActive: false,
                previousDefaultRunningSomewhere: true,
                consumersActive: true
            )
                == RemoteMicDefaultInputHints(
                    defaultInputIsNextingMic: false,
                    defaultInputAutoSwitched: false,
                    defaultInputBusy: false
                )
        )
        // Driver not installed -> all false
        #expect(
            RemoteMicDefaultInputPolicy.makeHints(
                driverState: .notInstalled,
                defaultInputUID: "BuiltInMic",
                temporarySwitchActive: false,
                previousDefaultRunningSomewhere: true,
                consumersActive: false
            )
                == RemoteMicDefaultInputHints(
                    defaultInputIsNextingMic: false,
                    defaultInputAutoSwitched: false,
                    defaultInputBusy: false
                )
        )
    }
}
