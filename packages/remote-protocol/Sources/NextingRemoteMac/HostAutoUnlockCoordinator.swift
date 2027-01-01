#if os(macOS)
    import AppKit
    import ApplicationServices
    import CoreGraphics
    import Foundation
    import IOKit.pwr_mgt
    import NextingRemoteProtocol

    public enum HostAutoUnlockAttempt: Equatable, Sendable {
        case unlocked
        case credentialRejected
        case unavailable
        case timedOut
    }

    public protocol HostLoginWindowUnlocking: Sendable {
        func attempt(secret: Data) async -> HostAutoUnlockAttempt
    }

    /// Unlocks a signed-in macOS lock screen using the same public-API flow
    /// validated on macOS:
    /// 1. Verify the password locally against OpenDirectory before touching
    ///    `loginwindow` so a wrong/stale password fails fast (`credentialRejected`)
    ///    without triggering OS lockouts or waiting for the 8 s timeout.
    /// 2. Wake the display and locate `loginwindow`'s focused password field.
    /// 3. Prefer Accessibility `kAXValueAttribute` direct injection (immune to
    ///    IME layout, Caps Lock and chunk drops), followed by a clean Return.
    /// 4. Fall back to isolated-source `CGEvent` posting (`Cmd+A`, `Delete`,
    ///    Unicode characters, Return) when AX direct write is declined.
    /// 5. Confirm authoritative unlock via `HostScreenLockMonitor.isLocked()`.
    public struct CGLoginWindowUnlocker: HostLoginWindowUnlocking, Sendable {
        public typealias PasswordVerifier = @Sendable (Data) -> TerminalPasswordOutcome
        public typealias AXInjector = @Sendable (pid_t, String) -> Bool
        public typealias KeyboardFallback = @Sendable (pid_t, String) throws -> Void
        public typealias ReturnPoster = @Sendable (pid_t) throws -> Void
        public typealias DisplayWaker = @Sendable () -> Void
        public typealias FocusWaker = @Sendable (pid_t) -> Void
        public typealias LockReader = @Sendable () -> Bool
        public typealias LoginWindowPidReader = @Sendable () -> pid_t?

        private let verifyPassword: PasswordVerifier
        private let injectByAX: AXInjector
        private let fallbackKeyboard: KeyboardFallback
        private let postReturnKey: ReturnPoster
        private let wakeDisplay: DisplayWaker
        private let wakeFocus: FocusWaker
        private let isLocked: LockReader
        private let readLoginWindowPid: LoginWindowPidReader
        private let focusRetryDelay: Duration
        private let postSubmitDelay: Duration
        private let confirmPollDelay: Duration
        private let confirmMaxTicks: Int

        public init() {
            self.init(
                verifyPassword: Self.defaultVerifyPassword,
                injectByAX: Self.defaultInjectByAX,
                fallbackKeyboard: Self.defaultFallbackKeyboard,
                postReturnKey: Self.defaultPostReturn,
                wakeDisplay: Self.defaultWakeDisplay,
                wakeFocus: Self.defaultWakeFocus,
                isLocked: { HostScreenLockMonitor.isLocked() },
                readLoginWindowPid: Self.defaultLoginWindowPid,
                focusRetryDelay: .milliseconds(120),
                postSubmitDelay: .milliseconds(40),
                confirmPollDelay: .milliseconds(100),
                confirmMaxTicks: 80
            )
        }

        init(
            verifyPassword: @escaping PasswordVerifier,
            injectByAX: @escaping AXInjector,
            fallbackKeyboard: @escaping KeyboardFallback,
            postReturnKey: @escaping ReturnPoster,
            wakeDisplay: @escaping DisplayWaker = {},
            wakeFocus: @escaping FocusWaker = { _ in },
            isLocked: @escaping LockReader,
            readLoginWindowPid: @escaping LoginWindowPidReader,
            focusRetryDelay: Duration = .milliseconds(5),
            postSubmitDelay: Duration = .milliseconds(5),
            confirmPollDelay: Duration = .milliseconds(10),
            confirmMaxTicks: Int = 10
        ) {
            self.verifyPassword = verifyPassword
            self.injectByAX = injectByAX
            self.fallbackKeyboard = fallbackKeyboard
            self.postReturnKey = postReturnKey
            self.wakeDisplay = wakeDisplay
            self.wakeFocus = wakeFocus
            self.isLocked = isLocked
            self.readLoginWindowPid = readLoginWindowPid
            self.focusRetryDelay = focusRetryDelay
            self.postSubmitDelay = postSubmitDelay
            self.confirmPollDelay = confirmPollDelay
            self.confirmMaxTicks = max(1, confirmMaxTicks)
        }

        public func attempt(secret: Data) async -> HostAutoUnlockAttempt {
            guard !secret.isEmpty, secret.count <= 4_096,
                let pid = readLoginWindowPid()
            else {
                return .unavailable
            }
            var mutableSecret = [UInt8](secret)
            defer {
                mutableSecret.withUnsafeMutableBytes { buffer in
                    guard let base = buffer.baseAddress else { return }
                    memset(base, 0, buffer.count)
                }
            }
            guard !mutableSecret.contains(0),
                let password = String(bytes: mutableSecret, encoding: .utf8),
                !password.isEmpty
            else {
                return .unavailable
            }

            // Pre-verify against OpenDirectory before touching loginwindow.
            switch verifyPassword(Data(mutableSecret)) {
            case .success:
                break
            case .invalid:
                return .credentialRejected
            case .unsupported, .expired:
                return .unavailable
            }

            wakeDisplay()

            // Try Accessibility direct write first (with brief focus wake retries
            // for dimmed/screensaver lock screens), then fall back to clean
            // isolated-source CGEvent typing.
            var injectedViaAX = injectByAX(pid, password)
            if !injectedViaAX {
                wakeFocus(pid)
                for _ in 0..<3 {
                    do { try await Task.sleep(for: focusRetryDelay) } catch { return .timedOut }
                    if !isLocked() { return .unlocked }
                    if injectByAX(pid, password) {
                        injectedViaAX = true
                        break
                    }
                }
            }

            do {
                if injectedViaAX {
                    do { try await Task.sleep(for: postSubmitDelay) } catch { return .timedOut }
                    try postReturnKey(pid)
                } else {
                    try fallbackKeyboard(pid, password)
                    do { try await Task.sleep(for: postSubmitDelay) } catch { return .timedOut }
                    try postReturnKey(pid)
                }
            } catch {
                return .unavailable
            }

            for _ in 0..<confirmMaxTicks {
                if !isLocked() { return .unlocked }
                do {
                    try await Task.sleep(for: confirmPollDelay)
                } catch {
                    return .timedOut
                }
            }
            return .timedOut
        }

        private static func defaultVerifyPassword(_ secret: Data) -> TerminalPasswordOutcome {
            let observation = TerminalOSObserver.current()
            guard observation.available else { return .unsupported }
            var copy = secret
            return TerminalLocalPasswordVerifier().verify(password: &copy, expected: observation)
        }

        private static func defaultLoginWindowPid() -> pid_t? {
            RemoteLockScreenInputPolicy.loginwindowProcessIdentifier(
                running: NSRunningApplication.runningApplications(
                    withBundleIdentifier: "com.apple.loginwindow"
                ).map {
                    (
                        bundleIdentifier: "com.apple.loginwindow",
                        processIdentifier: $0.processIdentifier
                    )
                }
            )
        }

        private static func defaultWakeDisplay() {
            var assertionID: IOPMAssertionID = 0
            _ = IOPMAssertionDeclareUserActivity(
                "Nexting remote screen unlock" as CFString,
                kIOPMUserActiveLocal,
                &assertionID
            )
            if assertionID != 0 {
                _ = IOPMAssertionRelease(assertionID)
            }
        }

        /// Posts a harmless Shift tap to wake the lock-screen password field
        /// without inserting characters into it.
        private static func defaultWakeFocus(to pid: pid_t) {
            let source = CGEventSource(stateID: .privateState)
            guard
                let down = CGEvent(
                    keyboardEventSource: source,
                    virtualKey: CGKeyCode(RemoteMacKeyCode.shift),
                    keyDown: true
                ),
                let up = CGEvent(
                    keyboardEventSource: source,
                    virtualKey: CGKeyCode(RemoteMacKeyCode.shift),
                    keyDown: false
                )
            else { return }
            down.flags = []
            up.flags = []
            down.postToPid(pid)
            up.postToPid(pid)
        }

        private static func defaultInjectByAX(pid: pid_t, password: String) -> Bool {
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.3)
            var focusedValue: CFTypeRef?
            guard
                AXUIElementCopyAttributeValue(
                    app,
                    kAXFocusedUIElementAttribute as CFString,
                    &focusedValue
                ) == .success,
                let focusedValue,
                CFGetTypeID(focusedValue) == AXUIElementGetTypeID()
            else {
                return false
            }
            let element = unsafeDowncast(focusedValue, to: AXUIElement.self)
            AXUIElementSetMessagingTimeout(element, 0.3)
            var settable = DarwinBoolean(false)
            guard
                AXUIElementIsAttributeSettable(
                    element,
                    kAXValueAttribute as CFString,
                    &settable
                ) == .success, settable.boolValue
            else {
                return false
            }
            return AXUIElementSetAttributeValue(
                element,
                kAXValueAttribute as CFString,
                password as CFString
            ) == .success
        }

        private static func defaultFallbackKeyboard(pid: pid_t, password: String) throws {
            let source = CGEventSource(stateID: .privateState)
            try clearPasswordField(to: pid, source: source)
            // Send one grapheme per event with cleared flags on a private event
            // source so Caps Lock / IME state cannot mangle characters.
            for character in password {
                let units = Array(character.utf16)
                for isDown in [true, false] {
                    guard
                        let event = CGEvent(
                            keyboardEventSource: source,
                            virtualKey: 0,
                            keyDown: isDown
                        )
                    else { throw HostInputError.invalidEvent }
                    event.flags = []
                    event.keyboardSetUnicodeString(
                        stringLength: units.count,
                        unicodeString: units
                    )
                    event.postToPid(pid)
                }
            }
        }

        /// Clears any pre-existing characters in the loginwindow password box
        /// (`Cmd+A` then `Delete`) before typing the credential.
        private static func clearPasswordField(to pid: pid_t, source: CGEventSource?) throws {
            let ansiA: CGKeyCode = 0
            guard let selectDown = CGEvent(keyboardEventSource: source, virtualKey: ansiA, keyDown: true),
                let selectUp = CGEvent(keyboardEventSource: source, virtualKey: ansiA, keyDown: false),
                let deleteDown = CGEvent(
                    keyboardEventSource: source,
                    virtualKey: CGKeyCode(RemoteMacKeyCode.delete),
                    keyDown: true
                ),
                let deleteUp = CGEvent(
                    keyboardEventSource: source,
                    virtualKey: CGKeyCode(RemoteMacKeyCode.delete),
                    keyDown: false
                )
            else { throw HostInputError.invalidEvent }
            selectDown.flags = .maskCommand
            selectUp.flags = .maskCommand
            deleteDown.flags = []
            deleteUp.flags = []
            selectDown.postToPid(pid)
            selectUp.postToPid(pid)
            deleteDown.postToPid(pid)
            deleteUp.postToPid(pid)
        }

        private static func defaultPostReturn(to pid: pid_t) throws {
            let source = CGEventSource(stateID: .privateState)
            guard
                let down = CGEvent(
                    keyboardEventSource: source,
                    virtualKey: CGKeyCode(RemoteMacKeyCode.returnKey),
                    keyDown: true
                ),
                let up = CGEvent(
                    keyboardEventSource: source,
                    virtualKey: CGKeyCode(RemoteMacKeyCode.returnKey),
                    keyDown: false
                )
            else { throw HostInputError.invalidEvent }
            down.flags = []
            up.flags = []
            down.postToPid(pid)
            up.postToPid(pid)
        }
    }

    public actor HostAutoUnlockCoordinator {
        public static let defaultMaxAttemptsPerWindow = 3
        public static let defaultWindowDuration: TimeInterval = 600
        public static let defaultMaxConsecutiveFailures = 2
        public static let defaultLockoutDuration: TimeInterval = 600

        private let store: any AutoUnlockSecretStore
        private let unlocker: any HostLoginWindowUnlocking
        private let isLocked: @Sendable () -> Bool
        private let now: @Sendable () -> Date
        private let maxAttemptsPerWindow: Int
        private let windowDuration: TimeInterval
        private let maxConsecutiveFailures: Int
        private let lockoutDuration: TimeInterval
        private var activeRequestId: UInt64?
        private var recentAttempts: [Date] = []
        private var consecutiveFailures = 0
        private var lockedOutUntil: Date?

        public static func currentScreenIsLocked() -> Bool {
            HostScreenLockMonitor.isLocked()
        }

        public init(
            store: any AutoUnlockSecretStore = SystemAutoUnlockSecretStore(),
            unlocker: any HostLoginWindowUnlocking = CGLoginWindowUnlocker(),
            isLocked: @escaping @Sendable () -> Bool = {
                HostAutoUnlockCoordinator.currentScreenIsLocked()
            },
            now: @escaping @Sendable () -> Date = Date.init,
            maxAttemptsPerWindow: Int = defaultMaxAttemptsPerWindow,
            windowDuration: TimeInterval = defaultWindowDuration,
            maxConsecutiveFailures: Int = defaultMaxConsecutiveFailures,
            lockoutDuration: TimeInterval = defaultLockoutDuration
        ) {
            self.store = store
            self.unlocker = unlocker
            self.isLocked = isLocked
            self.now = now
            self.maxAttemptsPerWindow = max(1, maxAttemptsPerWindow)
            self.windowDuration = max(1, windowDuration)
            self.maxConsecutiveFailures = max(1, maxConsecutiveFailures)
            self.lockoutDuration = max(1, lockoutDuration)
        }

        /// Clears in-memory auto-unlock rate-limit and lockout state (e.g. after
        /// re-enrollment or explicit owner reset).
        public func resetRateLimit() {
            recentAttempts.removeAll()
            consecutiveFailures = 0
            lockedOutUntil = nil
        }

        public func isRateLimited() -> Bool {
            let currentTime = now()
            if let lockedOutUntil, currentTime < lockedOutUntil {
                return true
            }
            recentAttempts.removeAll { currentTime.timeIntervalSince($0) >= windowDuration }
            return recentAttempts.count >= maxAttemptsPerWindow
        }

        /// Legacy local-Keychain auto-unlock (`security.unlock.request`). Keeps
        /// returning `.unavailable` when rate-limited so older controllers never
        /// fail decoding a newer outcome enum case.
        public func attempt(
            requestId: UInt64,
            context: AutoUnlockCredentialContext
        ) async -> RemoteAutoUnlockOutcome {
            guard activeRequestId == nil else { return .unavailable }
            let currentTime = now()
            if checkRateLimited(at: currentTime) {
                return .unavailable
            }
            activeRequestId = requestId
            defer { activeRequestId = nil }
            guard isLocked() else { return .unavailable }
            guard await store.availability(context: context) == .ready else {
                return .unavailable
            }
            let secret: Data
            do {
                guard let loaded = try await store.load(context: context) else {
                    return .unavailable
                }
                secret = loaded
            } catch {
                return .unavailable
            }
            return await executeUnlock(secret: secret, at: currentTime)
        }

        /// Controller-supplied one-shot credential unlock (`security.unlock.credential`).
        /// Shares the exact same concurrency and brute-force rate-limit budget,
        /// never persists the credential on the host, and distinguishes `.rateLimited`.
        public func attemptWithCredential(
            requestId: UInt64,
            secret: Data
        ) async -> RemoteAutoUnlockOutcome {
            guard activeRequestId == nil else { return .unavailable }
            let currentTime = now()
            if checkRateLimited(at: currentTime) {
                return .rateLimited
            }
            activeRequestId = requestId
            defer { activeRequestId = nil }
            guard isLocked(), !secret.isEmpty, secret.count <= 4_096 else {
                return .unavailable
            }
            return await executeUnlock(secret: secret, at: currentTime)
        }

        private func checkRateLimited(at currentTime: Date) -> Bool {
            if let lockedOutUntil, currentTime < lockedOutUntil {
                return true
            }
            recentAttempts.removeAll { currentTime.timeIntervalSince($0) >= windowDuration }
            return recentAttempts.count >= maxAttemptsPerWindow
        }

        private func executeUnlock(
            secret: Data,
            at currentTime: Date
        ) async -> RemoteAutoUnlockOutcome {
            recentAttempts.append(currentTime)
            let result = await unlocker.attempt(secret: secret)
            switch result {
            case .unlocked:
                consecutiveFailures = 0
                lockedOutUntil = nil
                return .unlocked
            case .credentialRejected:
                recordFailure(at: now())
                return .credentialRejected
            case .unavailable:
                return .unavailable
            case .timedOut:
                recordFailure(at: now())
                return .timedOut
            }
        }

        private func recordFailure(at timestamp: Date) {
            consecutiveFailures += 1
            if consecutiveFailures >= maxConsecutiveFailures {
                lockedOutUntil = timestamp.addingTimeInterval(lockoutDuration)
            }
        }
    }
#endif
