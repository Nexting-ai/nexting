#if os(macOS)
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol

    /// loginwindow posts these distributed notifications when the user
    /// session locks or unlocks. The Aqua host keeps running; SCK does not
    /// include the shield, so capture has to switch sources.
    public final class HostScreenLockMonitor: @unchecked Sendable {
        public static let lockedNotification = Notification.Name(
            "com.apple.screenIsLocked"
        )
        public static let unlockedNotification = Notification.Name(
            "com.apple.screenIsUnlocked"
        )

        public static func isLocked(
            session: [String: Any]? = nil
        ) -> Bool {
            let resolved = session
                ?? (CGSessionCopyCurrentDictionary() as? [String: Any])
            if RemoteLockScreenInputPolicy.isScreenLocked(resolved) {
                return true
            }
            if session == nil {
                return TerminalOSObserver.current().lock == .locked
            }
            return false
        }

        /// Computes authoritative lock-screen state using both CoreGraphics
        /// session flags and IOKit console properties. A logged-out LoginWindow
        /// (`obs.available == false`) sets `canUnlock = false` so controllers
        /// never present a broken biometric unlock prompt.
        public static func currentScreenLockState(
            rateLimited: Bool,
            accessibilityTrusted: Bool
        ) -> RemoteScreenLockState {
            let cgLocked = RemoteLockScreenInputPolicy.isScreenLocked(
                CGSessionCopyCurrentDictionary() as? [String: Any]
            )
            let observation = TerminalOSObserver.current()
            let locked = cgLocked || observation.lock == .locked
            let canUnlock = locked && observation.available && accessibilityTrusted
            return RemoteScreenLockState(
                locked: locked,
                canUnlock: canUnlock,
                rateLimited: rateLimited
            )
        }

        private var tokens: [NSObjectProtocol] = []
        private let onChange: @Sendable (Bool) -> Void

        public init(onChange: @escaping @Sendable (Bool) -> Void) {
            self.onChange = onChange
            let center = DistributedNotificationCenter.default()
            tokens.append(
                center.addObserver(
                    forName: Self.lockedNotification,
                    object: nil,
                    queue: .main
                ) { _ in
                    onChange(true)
                }
            )
            tokens.append(
                center.addObserver(
                    forName: Self.unlockedNotification,
                    object: nil,
                    queue: .main
                ) { _ in
                    onChange(false)
                }
            )
        }

        public func invalidate() {
            let center = DistributedNotificationCenter.default()
            for token in tokens {
                center.removeObserver(token)
            }
            tokens.removeAll()
        }

        deinit {
            invalidate()
        }
    }
#endif
