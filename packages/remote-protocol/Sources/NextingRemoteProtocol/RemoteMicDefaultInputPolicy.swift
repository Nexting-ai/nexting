import Foundation

/// Optional default-input readiness hints attached to `mic.hello` and
/// `mic.status` so remote controllers (e.g. Linux desktop / mobile) can gently
/// indicate whether macOS currently has `Nexting Mic` selected as system input.
/// `defaultInputBusy` is kept for wire backward-compatibility (P1 per-take
/// switching no longer skips on busy devices and reports `false`).
public struct RemoteMicDefaultInputHints: Equatable, Hashable, Sendable {
    public let defaultInputIsNextingMic: Bool
    public let defaultInputAutoSwitched: Bool
    public let defaultInputBusy: Bool

    public init(
        defaultInputIsNextingMic: Bool,
        defaultInputAutoSwitched: Bool,
        defaultInputBusy: Bool
    ) {
        self.defaultInputIsNextingMic = defaultInputIsNextingMic
        self.defaultInputAutoSwitched = defaultInputAutoSwitched
        self.defaultInputBusy = defaultInputBusy
    }
}

/// Persistent user preference stored at
/// `~/.nexting/remote-host/virtual-mic-config.json` and read by both
/// `NextingNative --serve` and `NextingNative --remote-host`.
public struct RemoteMicVirtualMicConfig: Codable, Equatable, Sendable {
    public static let currentVersion = 1
    public static let defaultConfig = RemoteMicVirtualMicConfig(
        version: currentVersion,
        autoSwitchDefaultInput: true
    )

    public let version: Int
    public let autoSwitchDefaultInput: Bool

    public init(
        version: Int = RemoteMicVirtualMicConfig.currentVersion,
        autoSwitchDefaultInput: Bool = true
    ) {
        self.version = version
        self.autoSwitchDefaultInput = autoSwitchDefaultInput
    }
}

/// Atomic crash-recovery record persisted at
/// `~/.nexting/remote-host/default-input-backup.json` BEFORE switching the
/// macOS system default input to `Nexting Mic`.
public struct RemoteMicDefaultInputBackup: Codable, Equatable, Sendable {
    public static let currentVersion = 1

    public let version: Int
    public let previousDefaultInputUID: String
    public let previousDefaultInputName: String?
    public let switchedAt: String
    public let sessionId: String
    public let hostPid: Int32

    public init(
        version: Int = RemoteMicDefaultInputBackup.currentVersion,
        previousDefaultInputUID: String,
        previousDefaultInputName: String?,
        switchedAt: String,
        sessionId: String,
        hostPid: Int32
    ) {
        self.version = version
        self.previousDefaultInputUID = previousDefaultInputUID
        self.previousDefaultInputName = previousDefaultInputName
        self.switchedAt = switchedAt
        self.sessionId = sessionId
        self.hostPid = hostPid
    }

    public var isValid: Bool {
        version == Self.currentVersion
            && !previousDefaultInputUID.isEmpty
            && previousDefaultInputUID != RemoteMicCapability.publicDeviceUID
            && previousDefaultInputUID != RemoteMicCapability.feederDeviceUID
            && !sessionId.isEmpty
            && hostPid > 0
    }
}

/// Pure, side-effect-free decision policy governing per-take automatic
/// temporary default-input switching, manual switch/restore, crash recovery,
/// and non-clobber guarantees for `Nexting Mic`.
public enum RemoteMicDefaultInputPolicy {
    public enum Trigger: Equatable, Sendable {
        case speakStart
    }

    public enum SkipReason: Equatable, Sendable {
        case driverNotReady
        case alreadyNextingMic
        case alreadySwitched
        case autoSwitchDisabled
        case noPreviousDefaultInput
    }

    public enum AutoSwitchDecision: Equatable, Sendable {
        case switchToNextingMic(previousUID: String, previousName: String?)
        case skip(SkipReason)
    }

    public enum ManualSwitchDecision: Equatable, Sendable {
        case switchToNextingMic(previousUID: String?, previousName: String?)
        case skip(SkipReason)
    }

    public enum RestoreDecision: Equatable, Sendable {
        case restore(previousUID: String)
        case skipDifferentDefault
        case previousDeviceMissing
    }

    public enum StartupRecoveryDecision: Equatable, Sendable {
        case noBackup
        case ownerStillAlive
        case apply(RestoreDecision)
    }

    public struct AutoSwitchInput: Equatable, Sendable {
        public let driverState: RemoteMicDriverState
        public let defaultInputUID: String?
        public let defaultInputName: String?
        public let previousDefaultRunningSomewhere: Bool
        public let consumersActive: Bool
        public let autoSwitchEnabled: Bool
        public let alreadyTemporarilySwitched: Bool
        public let userRestoredThisSession: Bool

        public init(
            driverState: RemoteMicDriverState,
            defaultInputUID: String?,
            defaultInputName: String?,
            previousDefaultRunningSomewhere: Bool = false,
            consumersActive: Bool = false,
            autoSwitchEnabled: Bool,
            alreadyTemporarilySwitched: Bool,
            userRestoredThisSession: Bool = false
        ) {
            self.driverState = driverState
            self.defaultInputUID = defaultInputUID
            self.defaultInputName = defaultInputName
            self.previousDefaultRunningSomewhere = previousDefaultRunningSomewhere
            self.consumersActive = consumersActive
            self.autoSwitchEnabled = autoSwitchEnabled
            self.alreadyTemporarilySwitched = alreadyTemporarilySwitched
            self.userRestoredThisSession = userRestoredThisSession
        }
    }

    /// Evaluates whether Nexting should automatically temporarily switch the
    /// macOS system default input to `Nexting Mic` when a remote speak take
    /// starts (`gate.open = true`).
    ///
    /// Per-take P1 policy:
    /// - Switches unconditionally when `autoSwitchEnabled && driverState == .ready`
    ///   and system default is a concrete non-Nexting microphone (never blocked by
    ///   `previousDefaultRunningSomewhere`, `consumersActive`, or prior restores).
    /// - Never claims ownership if the user already selected `Nexting Mic`.
    public static func evaluateAutoSwitch(_ input: AutoSwitchInput) -> AutoSwitchDecision {
        guard input.driverState == .ready else {
            return .skip(.driverNotReady)
        }
        if input.alreadyTemporarilySwitched {
            return .skip(.alreadySwitched)
        }
        if input.defaultInputUID == RemoteMicCapability.publicDeviceUID {
            return .skip(.alreadyNextingMic)
        }
        guard input.autoSwitchEnabled else {
            return .skip(.autoSwitchDisabled)
        }
        guard
            let previousUID = input.defaultInputUID,
            !previousUID.isEmpty,
            previousUID != RemoteMicCapability.feederDeviceUID
        else {
            return .skip(.noPreviousDefaultInput)
        }
        return .switchToNextingMic(previousUID: previousUID, previousName: input.defaultInputName)
    }

    /// Evaluates an explicit local user click on `"临时切换"`.
    /// Honors the user's explicit request even if auto-switch is disabled or
    /// another device is active, while still requiring the driver to be ready.
    public static func evaluateManualSwitch(
        driverState: RemoteMicDriverState,
        defaultInputUID: String?,
        defaultInputName: String?
    ) -> ManualSwitchDecision {
        guard driverState == .ready else {
            return .skip(.driverNotReady)
        }
        if defaultInputUID == RemoteMicCapability.publicDeviceUID {
            return .skip(.alreadyNextingMic)
        }
        let backupUID: String?
        let backupName: String?
        if let uid = defaultInputUID, !uid.isEmpty, uid != RemoteMicCapability.feederDeviceUID {
            backupUID = uid
            backupName = defaultInputName
        } else {
            backupUID = nil
            backupName = nil
        }
        return .switchToNextingMic(previousUID: backupUID, previousName: backupName)
    }

    /// Evaluates whether a persisted backup should restore the previous system
    /// default input. Never clobbers a manual switch to a 3rd microphone.
    public static func evaluateRestore(
        backup: RemoteMicDefaultInputBackup,
        currentDefaultInputUID: String?,
        previousDevicePresent: Bool
    ) -> RestoreDecision {
        guard currentDefaultInputUID == RemoteMicCapability.publicDeviceUID else {
            return .skipDifferentDefault
        }
        guard previousDevicePresent, backup.isValid else {
            return .previousDeviceMissing
        }
        return .restore(previousUID: backup.previousDefaultInputUID)
    }

    /// Evaluates startup crash recovery in `--remote-host` or `--serve`.
    /// Never disturbs a backup owned by a currently live remote-host process.
    public static func evaluateStartupRecovery(
        backup: RemoteMicDefaultInputBackup?,
        ownerProcessAlive: Bool,
        currentDefaultInputUID: String?,
        previousDevicePresent: Bool
    ) -> StartupRecoveryDecision {
        guard let backup else { return .noBackup }
        guard !ownerProcessAlive else { return .ownerStillAlive }
        return .apply(
            evaluateRestore(
                backup: backup,
                currentDefaultInputUID: currentDefaultInputUID,
                previousDevicePresent: previousDevicePresent
            )
        )
    }

    /// Computes the optional wire hints published in `mic.hello` and `mic.status`.
    public static func makeHints(
        driverState: RemoteMicDriverState,
        defaultInputUID: String?,
        temporarySwitchActive: Bool,
        previousDefaultRunningSomewhere: Bool,
        consumersActive: Bool
    ) -> RemoteMicDefaultInputHints {
        guard driverState == .ready else {
            return RemoteMicDefaultInputHints(
                defaultInputIsNextingMic: false,
                defaultInputAutoSwitched: false,
                defaultInputBusy: false
            )
        }
        let isNextingMic = defaultInputUID == RemoteMicCapability.publicDeviceUID
        let autoSwitched = temporarySwitchActive && isNextingMic
        let busy = !isNextingMic && !consumersActive && previousDefaultRunningSomewhere
        return RemoteMicDefaultInputHints(
            defaultInputIsNextingMic: isNextingMic,
            defaultInputAutoSwitched: autoSwitched,
            defaultInputBusy: busy
        )
    }
}
