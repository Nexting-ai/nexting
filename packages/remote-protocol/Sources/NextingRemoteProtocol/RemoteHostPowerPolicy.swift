import Foundation

/// Host "keep this computer reachable" preference (UU Remote's 防休眠).
/// A controlled session always holds the session level; the mode only decides
/// what happens while the host is idle but remote access is on.
public enum RemoteHostKeepAwakeMode: String, CaseIterable, Sendable {
    /// Only while a controller holds a session.
    case sessionOnly = "session"
    /// Idle standby while on external power; battery may sleep normally.
    case pluggedIn = "plugged_in"
    /// Idle standby on any power source.
    case always = "always"

    /// Obvious capability defaults on, without draining a laptop battery.
    public static let defaultMode: RemoteHostKeepAwakeMode = .pluggedIn
    public static let defaultsKey = "nexting.remoteHost.keepAwakeMode"

    public static func resolve(_ raw: String?) -> RemoteHostKeepAwakeMode {
        raw.flatMap(RemoteHostKeepAwakeMode.init(rawValue:)) ?? defaultMode
    }
}

/// What the host currently holds. `session` keeps the display on because a
/// sleeping display produces no capture frames; `standby` only prevents idle
/// system sleep so presence and claim delivery stay reachable.
public enum RemoteHostKeepAwakeLevel: String, Codable, Sendable {
    case off
    case standby
    case session
}

public enum RemoteHostKeepAwakePolicy {
    /// - Parameters:
    ///   - hosting: remote access is on and this process owns the host loops.
    ///   - onExternalPower: nil when the power source cannot be read; desktops
    ///     without a battery report external power.
    ///   - isLockAgent: the LoginWindow agent cannot read the user's preference,
    ///     so it only protects an active session.
    public static func level(
        mode: RemoteHostKeepAwakeMode,
        hosting: Bool,
        sessionActive: Bool,
        onExternalPower: Bool?,
        isLockAgent: Bool = false
    ) -> RemoteHostKeepAwakeLevel {
        if sessionActive { return .session }
        guard hosting, !isLockAgent else { return .off }
        switch mode {
        case .sessionOnly:
            return .off
        case .pluggedIn:
            return onExternalPower == false ? .off : .standby
        case .always:
            return .standby
        }
    }
}

/// "Lock this computer when remote control ends" (UU 远控结束后自动锁屏).
public enum RemoteHostSessionEndLockDecision: Equatable, Sendable {
    case skip
    /// The controller may still rebuild the session; lock only if no
    /// replacement session streams before the grace period elapses.
    case lockAfterGrace(Duration)
}

public enum RemoteHostSessionEndLockPolicy {
    public static let defaultsKey = "nexting.remoteHost.lockOnSessionEnd"
    public static let defaultEnabled = false
    /// The controller's own close. iPhone rebuilds also close then create, so
    /// even this waits briefly; a replacement claim arrives within seconds.
    public static let controllerCloseGrace: Duration = .seconds(15)
    /// Every other remote end (transport loss, Cloud expiry/closure seen by the
    /// host, startup errors): longer than the controllers' replacement cadence.
    public static let recoveryGrace: Duration = .seconds(60)

    /// Ends initiated on this computer: the local user is present (Pause,
    /// Disconnect, sign out) or the process itself is going away.
    public static let localEndCodes: Set<String> = [
        "host_terminated", "host_restarting", "host_disconnected", "host_credential_revoked",
        "remote_access_paused", "remote_access_disabled", "remote_access_signed_out",
        "cancelled",
    ]

    /// Never locks immediately: the host cannot tell a final end from the
    /// first half of a controller rebuild (close → create → new claim). A new
    /// claim during the grace period cancels the lock.
    public static func decision(
        enabled: Bool,
        isLockAgent: Bool,
        wasControlled: Bool,
        closeCode: String
    ) -> RemoteHostSessionEndLockDecision {
        // The LoginWindow agent is already behind the login screen; a session
        // that never streamed never exposed this desktop.
        guard enabled, !isLockAgent, wasControlled else { return .skip }
        if localEndCodes.contains(closeCode) { return .skip }
        if closeCode == "controller_closed" { return .lockAfterGrace(controllerCloseGrace) }
        return .lockAfterGrace(recoveryGrace)
    }
}
