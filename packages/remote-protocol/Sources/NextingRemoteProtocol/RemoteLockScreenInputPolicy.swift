import Foundation

public enum RemoteLockScreenInputDelivery: Equatable, Sendable {
    case hidTap
    case loginwindow(Int32)
}

/// UU Remote injects into the loginwindow session. Nexting's user-session
/// CGEvent tap is swallowed while the Mac is locked, so we post to
/// loginwindow's PID instead.
public enum RemoteLockScreenInputPolicy {
    public static func isScreenLocked(
        _ session: [String: Any]?
    ) -> Bool {
        session?["CGSSessionScreenIsLocked"] as? Bool == true
    }

    public static func loginwindowProcessIdentifier(
        running: [(bundleIdentifier: String, processIdentifier: Int32)]
    ) -> Int32? {
        running.first {
            $0.bundleIdentifier == "com.apple.loginwindow"
        }?.processIdentifier
    }

    public static func delivery(
        locked: Bool,
        loginwindowPid: Int32?
    ) -> RemoteLockScreenInputDelivery {
        if locked, let loginwindowPid, loginwindowPid > 0 {
            return .loginwindow(loginwindowPid)
        }
        return .hidTap
    }
}
