import Foundation

/// Advertised when the host supports locked-screen state sync and/or unlock
/// commands over the encrypted WebRTC control channel.
public enum RemoteAutoUnlockCapability {
    public static let v1 = "security.auto-unlock.v1"
    /// Host → controller real-time `screenLockState` messages. Never sent to
    /// controllers that did not advertise this capability.
    public static let lockStateV1 = "security.lock-state.v1"
    /// Controller → host one-shot `security.unlock.credential` over the
    /// reliable DTLS control channel (never duplicated on `motion`, never
    /// persisted on the host or logged).
    public static let credentialV1 = "security.unlock-credential.v1"
}

public struct RemoteScreenLockState: Codable, Equatable, Sendable {
    public let locked: Bool
    /// True when the host can accept a remote unlock right now (signed-in user
    /// session on the lock screen with Accessibility available; false at a
    /// logged-out LoginWindow or when already unlocked).
    public let canUnlock: Bool
    /// True when host-side brute-force rate limiting or consecutive-failure
    /// lockout is currently blocking automated unlock attempts.
    public let rateLimited: Bool

    public init(locked: Bool, canUnlock: Bool, rateLimited: Bool = false) {
        self.locked = locked
        self.canUnlock = canUnlock
        self.rateLimited = rateLimited
    }
}

public enum RemoteAutoUnlockOutcome: String, Codable, Equatable, Sendable {
    case started
    case unlocked
    case credentialRejected
    case unavailable
    case timedOut
    case rateLimited
}
