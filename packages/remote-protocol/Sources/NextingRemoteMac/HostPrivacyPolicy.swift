#if os(macOS)
    import Foundation
    import NextingRemoteProtocol

    /// Host-local key that ends the privacy cover for the current session.
    /// Stored as a Mac virtual key code plus modifiers so the dashboard app
    /// (recorder) and the `--remote-host` agent (Carbon hotkey) agree.
    public struct HostPrivacyHotkey: Codable, Equatable, Sendable {
        public var keyCode: UInt16
        public var modifiers: RemoteKeyModifiers

        public init(keyCode: UInt16, modifiers: RemoteKeyModifiers) {
            self.keyCode = keyCode
            self.modifiers = modifiers
        }

        /// ⌃⌥⌘P.
        public static let defaultRelease = Self(
            keyCode: HostPrivacyKeyNames.ansiP,
            modifiers: [.control, .option, .command]
        )

        /// A release key must not swallow normal typing: it needs ⌃ or ⌘
        /// and cannot itself be a modifier key.
        public var isAcceptable: Bool {
            (modifiers.contains(.control) || modifiers.contains(.command))
                && !HostPrivacyKeyNames.modifierKeyCodes.contains(keyCode)
                && HostPrivacyKeyNames.name(for: keyCode) != nil
        }

        /// Apple menu order: ⌃⌥⇧⌘ then the key.
        public var displayString: String {
            var text = ""
            if modifiers.contains(.control) { text += "⌃" }
            if modifiers.contains(.option) { text += "⌥" }
            if modifiers.contains(.shift) { text += "⇧" }
            if modifiers.contains(.command) { text += "⌘" }
            return text + (HostPrivacyKeyNames.name(for: keyCode) ?? "?")
        }
    }

    extension HostPrivacyHotkey {
        /// A key-down at this Mac that is the release chord. Caps Lock, Fn
        /// and keypad flags never matter; ⌃⌥⇧⌘ must match exactly.
        public func matches(keyCode: UInt16, modifiers: RemoteKeyModifiers) -> Bool {
            let relevant: RemoteKeyModifiers = [.control, .option, .shift, .command]
            return keyCode == self.keyCode
                && modifiers.intersection(relevant) == self.modifiers.intersection(relevant)
        }
    }

    /// The release fires from a Carbon hotkey and, as a fallback, a global
    /// key monitor. One physical press must release once.
    public struct HostPrivacyReleaseDeduper: Sendable {
        public let window: TimeInterval
        private var lastFire: TimeInterval?

        public init(window: TimeInterval = 0.5) {
            self.window = window
        }

        public mutating func shouldFire(at now: TimeInterval) -> Bool {
            if let lastFire, now - lastFire >= 0, now - lastFire < window { return false }
            lastFire = now
            return true
        }
    }

    /// The small line at the bottom of every cover. Only the person at the
    /// Mac sees it; capture excludes the cover window.
    public enum HostPrivacyCoverCopy {
        public static func hint(for hotkey: HostPrivacyHotkey, locale: String) -> String {
            RemoteMacL10n.text(.privacyRemoteHint, locale: locale, params: ["shortcut": hotkey.displayString])
        }

        public static func hint(for hotkey: HostPrivacyHotkey, chinese: Bool) -> String {
            hint(for: hotkey, locale: NextingLocale.legacyLanguage(chinese: chinese))
        }

        /// The language chosen in the Mac app (shared by both processes of
        /// the same bundle) wins; otherwise the system.
        public static func currentLocale(
            appLanguage: String? = UserDefaults.standard.string(forKey: NextingLocale.preferenceKey),
            systemLanguages: [String] = Locale.preferredLanguages
        ) -> String {
            NextingLocale.resolve(appLanguage, preferredLanguages: systemLanguages)
        }

        public static func prefersChinese(
            appLanguage: String? = UserDefaults.standard.string(forKey: NextingLocale.preferenceKey),
            systemLanguages: [String] = Locale.preferredLanguages
        ) -> Bool {
            currentLocale(appLanguage: appLanguage, systemLanguages: systemLanguages) == "zh-Hans"
        }
    }

    public enum HostPrivacyKeyNames {
        public static let ansiP: UInt16 = 35
        public static let ansiQ: UInt16 = 12

        static let modifierKeyCodes: Set<UInt16> = [
            54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
        ]

        private static let ansi: [UInt16: String] = [
            0: "A", 1: "S", 2: "D", 3: "F", 4: "H", 5: "G", 6: "Z", 7: "X",
            8: "C", 9: "V", 11: "B", 12: "Q", 13: "W", 14: "E", 15: "R",
            16: "Y", 17: "T", 18: "1", 19: "2", 20: "3", 21: "4", 22: "6",
            23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8", 29: "0",
            30: "]", 31: "O", 32: "U", 33: "[", 34: "I", 35: "P", 37: "L",
            38: "J", 39: "'", 40: "K", 41: ";", 42: "\\", 43: ",", 44: "/",
            45: "N", 46: "M", 47: ".", 50: "`",
            36: "↩", 48: "⇥", 49: "Space", 51: "⌫", 53: "⎋", 117: "⌦",
            115: "↖", 119: "↘", 116: "⇞", 121: "⇟",
            123: "←", 124: "→", 125: "↓", 126: "↑",
        ]

        public static func name(for keyCode: UInt16) -> String? {
            if let name = ansi[keyCode] { return name }
            for index in 1...12 where RemoteMacKeyCode.functionKey(index) == keyCode {
                return "F\(index)"
            }
            return nil
        }
    }

    /// What the host covered on its displays during the last reconcile.
    public enum HostPrivacyCoverOutcome: Equatable, Sendable {
        case off
        /// Covers exist but are transparent until capture proves exclusion.
        case applying(displays: Int)
        case covered(displays: Int, uncovered: Int, screenLocked: Bool)
        case exclusionUnavailable
        case noDisplay
    }

    /// Pure mapping from host facts to the wire state. Controllers render
    /// only this, so every reason code is decided here.
    public enum HostPrivacyStatePolicy {
        public static func state(
            settings: RemotePrivacySettings,
            releasedLocally: Bool,
            cover: HostPrivacyCoverOutcome,
            muted: Bool,
            muteUnavailable: Bool,
            requestId: UInt64?
        ) -> RemotePrivacyState {
            var enforced = settings
            if releasedLocally { enforced.screen = false }
            let screen: RemotePrivacyScreenStatus
            let covered: Int
            var reason: String?
            switch cover {
            case .off:
                screen = .off
                covered = 0
                if releasedLocally, settings.screen {
                    reason = RemotePrivacyReason.releasedLocally
                }
            case .applying:
                screen = .applying
                covered = 0
            case .covered(let displays, let uncovered, let locked):
                covered = displays
                if uncovered > 0 {
                    screen = .failed
                    reason = RemotePrivacyReason.displayUncovered
                } else {
                    screen = .on
                    if locked { reason = RemotePrivacyReason.screenLocked }
                }
            case .exclusionUnavailable:
                screen = .failed
                covered = 0
                reason = RemotePrivacyReason.captureExclusionUnavailable
            case .noDisplay:
                screen = .failed
                covered = 0
                reason = RemotePrivacyReason.displayUncovered
            }
            if reason == nil, settings.mute, muteUnavailable {
                reason = RemotePrivacyReason.muteUnavailable
            }
            return RemotePrivacyState(
                settings: enforced,
                screen: screen,
                coveredDisplays: min(covered, RemoteHostMessageCodec.maximumDisplays),
                muted: muted,
                reason: reason,
                requestId: requestId
            )
        }
    }

    /// Prior output state captured before the host muted it. Persisted so a
    /// host that dies mid-session restores the user's audio next time.
    public struct HostOutputMuteRecord: Codable, Equatable, Sendable {
        public enum Method: String, Codable, Sendable {
            case mute
            case volume
        }

        public let deviceUID: String
        public let method: Method
        public let priorMuted: Bool
        public let priorVolume: Float

        public init(deviceUID: String, method: Method, priorMuted: Bool, priorVolume: Float) {
            self.deviceUID = deviceUID
            self.method = method
            self.priorMuted = priorMuted
            self.priorVolume = priorVolume
        }
    }

    /// Shared by the dashboard app and the `--remote-host` agent. Both run
    /// the same Nexting.app executable, so `UserDefaults.standard` is the
    /// same (non-sandboxed) bundle domain in either process.
    public final class HostPrivacyPreferenceStore: @unchecked Sendable {
        public static let settingsKey = "nexting.remote.privacy.settings"
        public static let hotkeyKey = "nexting.remote.privacy.releaseHotkey"
        public static let muteRecordKey = "nexting.remote.privacy.muteRestore"

        private let defaults: UserDefaults

        public init(defaults: UserDefaults = .standard) {
            self.defaults = defaults
        }

        /// The last controller choice; first use is all off.
        public func rememberedSettings() -> RemotePrivacySettings {
            RemotePrivacySettings.decode(defaults.string(forKey: Self.settingsKey)) ?? .off
        }

        public func remember(_ settings: RemotePrivacySettings) {
            defaults.set(settings.encodedText(), forKey: Self.settingsKey)
        }

        public func releaseHotkey() -> HostPrivacyHotkey {
            guard let data = defaults.data(forKey: Self.hotkeyKey),
                let hotkey = try? JSONDecoder().decode(HostPrivacyHotkey.self, from: data),
                hotkey.isAcceptable
            else { return .defaultRelease }
            return hotkey
        }

        public func setReleaseHotkey(_ hotkey: HostPrivacyHotkey?) {
            guard let hotkey, hotkey != .defaultRelease,
                let data = try? JSONEncoder().encode(hotkey)
            else {
                defaults.removeObject(forKey: Self.hotkeyKey)
                return
            }
            defaults.set(data, forKey: Self.hotkeyKey)
        }

        public func pendingMuteRecord() -> HostOutputMuteRecord? {
            guard let data = defaults.data(forKey: Self.muteRecordKey) else { return nil }
            return try? JSONDecoder().decode(HostOutputMuteRecord.self, from: data)
        }

        public func setPendingMuteRecord(_ record: HostOutputMuteRecord?) {
            guard let record, let data = try? JSONEncoder().encode(record) else {
                defaults.removeObject(forKey: Self.muteRecordKey)
                return
            }
            defaults.set(data, forKey: Self.muteRecordKey)
        }
    }

    /// Process-wide set of window IDs every capture excludes. Each owner
    /// (privacy covers, the Agent-control indicator) replaces only its own
    /// IDs; readers see the union.
    public final class HostCaptureExclusionRegistry: @unchecked Sendable {
        public static let shared = HostCaptureExclusionRegistry()
        public static let privacyOwner = "privacy"
        public static let agentIndicatorOwner = "agent-indicator"
        public static let remoteMicIndicatorOwner = "remote-mic-indicator"

        private let lock = NSLock()
        private var owners: [String: Set<UInt32>] = [:]

        public init() {}

        public var windowIDs: Set<UInt32> {
            lock.lock()
            defer { lock.unlock() }
            return owners.values.reduce(into: Set<UInt32>()) { $0.formUnion($1) }
        }

        public func windowIDs(for owner: String) -> Set<UInt32> {
            lock.lock()
            defer { lock.unlock() }
            return owners[owner] ?? []
        }

        /// Privacy covers (the original single owner).
        public func set(_ windowIDs: Set<UInt32>) {
            set(windowIDs, for: Self.privacyOwner)
        }

        public func set(_ windowIDs: Set<UInt32>, for owner: String) {
            lock.lock()
            owners[owner] = windowIDs.isEmpty ? nil : windowIDs
            lock.unlock()
        }
    }

    /// Remote key presses are injected through the HID tap, so a controller
    /// typing the release chord would fire the host-local hotkey. Recent
    /// injected key-downs mark such presses as remote.
    public enum HostInjectedKeyLedger {
        private static let lock = NSLock()
        nonisolated(unsafe) private static var recent: [UInt16: TimeInterval] = [:]

        public static func recordKeyDown(_ keyCode: UInt16, at time: TimeInterval = ProcessInfo.processInfo.systemUptime) {
            lock.lock()
            recent[keyCode] = time
            lock.unlock()
        }

        public static func wasInjected(
            _ keyCode: UInt16,
            within window: TimeInterval = 0.75,
            now: TimeInterval = ProcessInfo.processInfo.systemUptime
        ) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard let time = recent[keyCode] else { return false }
            return now - time <= window
        }
    }
#endif
