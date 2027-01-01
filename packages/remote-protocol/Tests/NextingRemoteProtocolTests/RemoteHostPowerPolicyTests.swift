import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test func activeSessionAlwaysHoldsSessionLevelRegardlessOfMode() {
    for mode in RemoteHostKeepAwakeMode.allCases {
        for power in [true, false, nil] as [Bool?] {
            #expect(RemoteHostKeepAwakePolicy.level(
                mode: mode, hosting: true, sessionActive: true, onExternalPower: power
            ) == .session)
        }
    }
    // The LoginWindow agent still protects the session it is serving.
    #expect(RemoteHostKeepAwakePolicy.level(
        mode: .sessionOnly, hosting: true, sessionActive: true, onExternalPower: false, isLockAgent: true
    ) == .session)
}

@Test func standbyFollowsModeAndPowerSource() {
    func level(_ mode: RemoteHostKeepAwakeMode, _ power: Bool?) -> RemoteHostKeepAwakeLevel {
        RemoteHostKeepAwakePolicy.level(mode: mode, hosting: true, sessionActive: false, onExternalPower: power)
    }
    #expect(level(.sessionOnly, true) == .off)
    #expect(level(.pluggedIn, true) == .standby)
    #expect(level(.pluggedIn, false) == .off)
    #expect(level(.pluggedIn, nil) == .standby, "Unreadable power is a desktop, not a battery")
    #expect(level(.always, false) == .standby)
}

@Test func standbyNeverHeldWhenNotHostingOrInLockAgent() {
    #expect(RemoteHostKeepAwakePolicy.level(
        mode: .always, hosting: false, sessionActive: false, onExternalPower: true
    ) == .off)
    #expect(RemoteHostKeepAwakePolicy.level(
        mode: .always, hosting: true, sessionActive: false, onExternalPower: true, isLockAgent: true
    ) == .off)
}

@Test func keepAwakeModeDefaultsToPluggedInAndToleratesUnknownValues() {
    #expect(RemoteHostKeepAwakeMode.resolve(nil) == .pluggedIn)
    #expect(RemoteHostKeepAwakeMode.resolve("bogus") == .pluggedIn)
    #expect(RemoteHostKeepAwakeMode.resolve("always") == .always)
    #expect(RemoteHostKeepAwakeMode.resolve("session") == .sessionOnly)
}

@Test func sessionEndLockIsOffByDefaultAndSkipsUncontrolledSessions() {
    #expect(RemoteHostSessionEndLockPolicy.defaultEnabled == false)
    #expect(RemoteHostSessionEndLockPolicy.decision(
        enabled: false, isLockAgent: false, wasControlled: true, closeCode: "controller_closed"
    ) == .skip)
    #expect(RemoteHostSessionEndLockPolicy.decision(
        enabled: true, isLockAgent: false, wasControlled: false, closeCode: "controller_closed"
    ) == .skip)
    #expect(RemoteHostSessionEndLockPolicy.decision(
        enabled: true, isLockAgent: true, wasControlled: true, closeCode: "controller_closed"
    ) == .skip)
}

@Test func sessionEndLockSkipsLocalEndsAndNeverLocksImmediately() {
    for code in RemoteHostSessionEndLockPolicy.localEndCodes {
        #expect(RemoteHostSessionEndLockPolicy.decision(
            enabled: true, isLockAgent: false, wasControlled: true, closeCode: code
        ) == .skip, "local action")
    }
    // iPhone rebuilds close then create, so even the controller's close waits.
    #expect(RemoteHostSessionEndLockPolicy.decision(
        enabled: true, isLockAgent: false, wasControlled: true, closeCode: "controller_closed"
    ) == .lockAfterGrace(RemoteHostSessionEndLockPolicy.controllerCloseGrace))
    // Host-observed Cloud lifecycle codes may hide a recoverable server reason.
    for code in ["peer_unreachable_timeout", "webrtc_peer_failed", "signal_channel_closed",
                 "remote_session_expired", "remote_session_closed", "remote_host_revoked", ""] {
        #expect(RemoteHostSessionEndLockPolicy.decision(
            enabled: true, isLockAgent: false, wasControlled: true, closeCode: code
        ) == .lockAfterGrace(RemoteHostSessionEndLockPolicy.recoveryGrace),
            "may be followed by a controller rebuild")
    }
}
