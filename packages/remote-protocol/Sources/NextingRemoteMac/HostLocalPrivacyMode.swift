#if os(macOS)
    import AppKit
    import Carbon.HIToolbox
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol
    import Observation
    import SwiftUI

    // MARK: - Cover identity (shared by the app and the remote host)

    /// 本机防窥模式 covers live in the Nexting app process; the remote host and
    /// the Agent frame grabber are other code paths that must leave them out of
    /// every picture. They find them by window title and owning bundle.
    public enum HostLocalPrivacyCover {
        public static let windowTitle = "Nexting Local Privacy"
        /// Distributed: the app posts it when covers appear or vanish so a
        /// live remote capture rebuilds its filter.
        public static let changedNotification = Notification.Name(RemoteProductIdentity.notificationPrefix + ".local-privacy.changed")
        /// Distributed: the remote host relays the phone's 「解除防窥」 to the app.
        /// Any local process could post it, but such a process could already
        /// end the mode (or quit Nexting); the mode guards against a person at
        /// the keyboard, not local software.
        public static let releaseRequestedNotification = Notification.Name(RemoteProductIdentity.notificationPrefix + ".local-privacy.release-requested")
        /// Presence feature while covers are up; the phone shows 「解除防窥」.
        public static let activeFeature = "local-privacy.active"
        /// Claim feature: this host understands `privacyRelease` claim replies.
        public static let releaseCapability = "local-privacy.release.v1"

        /// The remote host learns the app's state from the window server.
        public static func presenceFeatures() -> [String] {
            let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
            return windowIDs(in: windows).isEmpty ? [] : [activeFeature]
        }

        public static func isCover(
            title: String?,
            ownerBundleID: String?,
            ownBundleID: String? = Bundle.main.bundleIdentifier
        ) -> Bool {
            guard title == windowTitle else { return false }
            guard let ownBundleID else { return true }
            return ownerBundleID == ownBundleID
        }

        /// Cover window IDs in a `CGWindowListCopyWindowInfo` snapshot.
        static func windowIDs(
            in windows: [[String: Any]],
            ownBundleID: String? = Bundle.main.bundleIdentifier
        ) -> Set<UInt32> {
            var owners: [pid_t: String?] = [:]
            var result = Set<UInt32>()
            for info in windows {
                guard info[kCGWindowName as String] as? String == windowTitle,
                    let number = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                    let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
                else { continue }
                let owner = owners[pid] ?? NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
                owners[pid] = owner
                if isCover(title: windowTitle, ownerBundleID: owner, ownBundleID: ownBundleID) {
                    result.insert(number)
                }
            }
            return result
        }

        /// The permanent line never names the release chord (anyone walking
        /// past could read it); the chord shows only in the 10 s start
        /// countdown. Forgetting it is safe — locking the Mac ends the mode.
        static func lockedNotice(locale: String) -> (title: String, detail: String) {
            (RemoteMacL10n.text(.privacyLocked, locale: locale), RemoteMacL10n.text(.privacyUnlockFromPhone, locale: locale))
        }

        static func hint(locale: String) -> String {
            RemoteMacL10n.text(.privacyLocalHint, locale: locale)
        }

        static func hint(chinese: Bool) -> String {
            hint(locale: NextingLocale.legacyLanguage(chinese: chinese))
        }
    }

    // MARK: - Local input filter

    public enum HostLocalPrivacyInputDecision: Equatable, Sendable {
        case pass
        case swallow
        case release
    }

    /// Hardware input carries source PID 0; anything a process posts (the
    /// Agents, remote control, dictation) carries that process's PID and
    /// always passes. Power/media keys (system-defined) pass, so the
    /// Touch ID / power button can still lock the Mac.
    public enum HostLocalPrivacyInputFilter {
        static let blockedTypes: [CGEventType] = [
            .keyDown, .keyUp, .flagsChanged,
            .mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
            .otherMouseDown, .otherMouseUp, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
            .scrollWheel, .tabletPointer, .tabletProximity,
        ]
        /// Trackpad gesture types CGEventType does not name (NSEvent.EventType
        /// raw values): rotate, begin/end gesture, gesture, magnify, swipe,
        /// smart magnify, pressure, direct touch.
        static let gestureTypes: [UInt32] = [18, 19, 20, 29, 30, 31, 32, 34, 37]

        static let blockedRawTypes: Set<UInt32> = Set(blockedTypes.map(\.rawValue) + gestureTypes)

        public static let mask: CGEventMask = blockedRawTypes.reduce(0) { $0 | (CGEventMask(1) << $1) }

        public static func decide(
            type: UInt32,
            sourcePID: Int64,
            keyCode: UInt16,
            modifiers: RemoteKeyModifiers,
            isRepeat: Bool,
            releases: [HostPrivacyHotkey]
        ) -> HostLocalPrivacyInputDecision {
            guard sourcePID == 0 else { return .pass }
            if type == CGEventType.keyDown.rawValue,
                releases.contains(where: { $0.matches(keyCode: keyCode, modifiers: modifiers) })
            {
                return isRepeat ? .swallow : .release
            }
            return blockedRawTypes.contains(type) ? .swallow : .pass
        }

        /// Presses that mean a person is trying to use the Mac (not a nudge
        /// of the mouse): keys, clicks, scrolls.
        static func isFiddle(_ type: CGEventType) -> Bool {
            switch type {
            case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel: true
            default: false
            }
        }

        /// The configured chord plus the default, so a custom chord that some
        /// keyboard cannot produce never strands the user.
        static func releaseChords(configured: HostPrivacyHotkey) -> [HostPrivacyHotkey] {
            configured == .defaultRelease ? [configured] : [configured, .defaultRelease]
        }

        /// CGEventFlags and NSEvent.ModifierFlags share device-independent bits.
        static func modifiers(_ flags: CGEventFlags) -> RemoteKeyModifiers {
            HostPrivacyHotkeyCenter.remoteModifiers(NSEvent.ModifierFlags(rawValue: UInt(flags.rawValue)))
        }
    }

    /// Active HID tap that drops local hardware input. Needs Accessibility;
    /// it dies with the process, so a crash never leaves input blocked. It
    /// runs on its own thread: every Agent and remote event passes through
    /// it, and a busy main thread must neither delay them nor let the
    /// system disable the tap.
    @MainActor
    final class HostLocalPrivacyInputBlocker {
        private final class Box: @unchecked Sendable {
            let releases: [HostPrivacyHotkey]
            let onRelease: @MainActor @Sendable () -> Void
            let onFiddle: @MainActor @Sendable () -> Void
            var port: CFMachPort?
            /// Tap-thread only: throttles the 「键盘鼠标已锁定」 notice.
            var lastFiddle: TimeInterval = -.infinity

            init(
                releases: [HostPrivacyHotkey],
                onRelease: @escaping @MainActor @Sendable () -> Void,
                onFiddle: @escaping @MainActor @Sendable () -> Void
            ) {
                self.releases = releases
                self.onRelease = onRelease
                self.onFiddle = onFiddle
            }
        }

        nonisolated static let fiddleInterval: TimeInterval = 4

        /// Owned by the tap thread: only it tears the tap down, after its run
        /// loop has returned, so no callback can still be using the box.
        private final class Loop: @unchecked Sendable {
            let lock = NSLock()
            let box: Unmanaged<Box>
            let port: CFMachPort
            let source: CFRunLoopSource
            var runLoop: CFRunLoop?
            var stopped = false

            init(box: Unmanaged<Box>, port: CFMachPort, source: CFRunLoopSource) {
                self.box = box
                self.port = port
                self.source = source
            }

            func run() {
                let current = CFRunLoopGetCurrent()
                CFRunLoopAddSource(current, source, .commonModes)
                CGEvent.tapEnable(tap: port, enable: true)
                lock.withLock { runLoop = current }
                while !lock.withLock({ stopped }) {
                    _ = CFRunLoopRunInMode(.defaultMode, 1, false)
                }
                CFRunLoopRemoveSource(current, source, .commonModes)
                CFMachPortInvalidate(port)
                box.release()
            }

            func stop() {
                CGEvent.tapEnable(tap: port, enable: false)
                let runLoop = lock.withLock { () -> CFRunLoop? in
                    stopped = true
                    return self.runLoop
                }
                if let runLoop { CFRunLoopStop(runLoop) }
            }
        }

        private var loop: Loop?

        func start(
            releases: [HostPrivacyHotkey],
            onRelease: @escaping @MainActor @Sendable () -> Void,
            onFiddle: @escaping @MainActor @Sendable () -> Void = {}
        ) -> Bool {
            stop()
            let unmanaged = Unmanaged.passRetained(Box(releases: releases, onRelease: onRelease, onFiddle: onFiddle))
            guard let port = CGEvent.tapCreate(
                tap: .cghidEventTap, place: .headInsertEventTap, options: .defaultTap,
                eventsOfInterest: HostLocalPrivacyInputFilter.mask,
                callback: localPrivacyTapCallback, userInfo: unmanaged.toOpaque()
            ) else {
                unmanaged.release()
                return false
            }
            guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0) else {
                CFMachPortInvalidate(port)
                unmanaged.release()
                return false
            }
            unmanaged.takeUnretainedValue().port = port
            let loop = Loop(box: unmanaged, port: port, source: source)
            let thread = Thread { loop.run() }
            thread.name = "ai.nexting.local-privacy.input"
            thread.qualityOfService = .userInteractive
            thread.start()
            self.loop = loop
            return true
        }

        func stop() {
            loop?.stop()
            loop = nil
        }

        /// Runs on the tap thread.
        fileprivate nonisolated static func handle(_ type: CGEventType, _ event: CGEvent, _ userInfo: UnsafeMutableRawPointer) -> Bool {
            let box = Unmanaged<Box>.fromOpaque(userInfo).takeUnretainedValue()
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if let port = box.port { CGEvent.tapEnable(tap: port, enable: true) }
                return true
            }
            let sourcePID = event.getIntegerValueField(.eventSourceUnixProcessID)
            // Hot path (every mouse move): only a hardware key-down needs key fields.
            guard sourcePID == 0 else { return true }
            // Someone typing or clicking at the Mac: tell them how it ends.
            if HostLocalPrivacyInputFilter.isFiddle(type) {
                let now = ProcessInfo.processInfo.systemUptime
                if now - box.lastFiddle >= fiddleInterval {
                    box.lastFiddle = now
                    let onFiddle = box.onFiddle
                    DispatchQueue.main.async { MainActor.assumeIsolated { onFiddle() } }
                }
            }
            guard type == .keyDown else { return false }
            // The swallowed flagsChanged events never reach apps, but the HID
            // system state still tracks the physically held modifiers.
            let flags = event.flags.union(CGEventSource.flagsState(.hidSystemState))
            let decision = HostLocalPrivacyInputFilter.decide(
                type: type.rawValue,
                sourcePID: sourcePID,
                keyCode: UInt16(truncatingIfNeeded: event.getIntegerValueField(.keyboardEventKeycode)),
                modifiers: HostLocalPrivacyInputFilter.modifiers(flags),
                isRepeat: event.getIntegerValueField(.keyboardEventAutorepeat) != 0,
                releases: box.releases
            )
            switch decision {
            case .pass:
                return true
            case .swallow:
                return false
            case .release:
                // Never tear the tap down inside its own callback.
                let onRelease = box.onRelease
                DispatchQueue.main.async { MainActor.assumeIsolated { onRelease() } }
                return false
            }
        }
    }

    private func localPrivacyTapCallback(
        proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, userInfo: UnsafeMutableRawPointer?
    ) -> Unmanaged<CGEvent>? {
        guard let userInfo else { return Unmanaged.passUnretained(event) }
        let keep = HostLocalPrivacyInputBlocker.handle(type, event, userInfo)
        return keep ? Unmanaged.passUnretained(event) : nil
    }

    // MARK: - Mode

    /// 本机防窥模式: black covers on every display, local hardware input
    /// dropped, display and system kept awake so Agents keep working; only
    /// the release hotkey (or a screen lock) ends it.
    @MainActor
    @Observable
    public final class HostLocalPrivacyMode {
        public static let shared = HostLocalPrivacyMode()

        public enum EnterResult: Equatable, Sendable {
            case entered
            case alreadyActive
            /// The input tap needs Accessibility; nothing was covered.
            case needsAccessibility
        }

        /// Keeps the screen saver (which can lock) from starting while the
        /// display assertion holds the display on.
        static let activityInterval: TimeInterval = 30
        static let introSeconds = 10

        public private(set) var isActive = false

        @ObservationIgnored private let store = HostPrivacyPreferenceStore()
        @ObservationIgnored private let power: HostPowerAssertionBackend = SystemHostPowerAssertionBackend()
        @ObservationIgnored private let blocker = HostLocalPrivacyInputBlocker()
        @ObservationIgnored private var shield: HostPrivacyCoverShield?
        @ObservationIgnored private var assertionID: UInt32?
        @ObservationIgnored private var activityTimer: Timer?
        @ObservationIgnored private var observers: [(NotificationCenter, NSObjectProtocol)] = []
        @ObservationIgnored private var lockMonitor: HostScreenLockMonitor?
        @ObservationIgnored private var introEnd: Date?
        @ObservationIgnored private var locale = NextingLocale.defaultLocale

        private init() {}

        public func enter() -> EnterResult {
            guard !isActive else { return .alreadyActive }
            let releases = HostLocalPrivacyInputFilter.releaseChords(configured: store.releaseHotkey())
            guard blocker.start(
                releases: releases,
                onRelease: { [weak self] in self?.exit(reason: "hotkey") },
                onFiddle: { [weak self] in self?.showLockedNotice() }
            ) else {
                HostDiag.log("local privacy refused: input tap unavailable ax=\(AXIsProcessTrusted())")
                return .needsAccessibility
            }
            isActive = true
            let locale = HostPrivacyCoverCopy.currentLocale()
            self.locale = locale
            let shield = HostPrivacyCoverShield(
                title: HostLocalPrivacyCover.windowTitle,
                onScreensChanged: { Task { @MainActor in HostLocalPrivacyMode.shared.restage() } },
                hint: { HostLocalPrivacyCover.hint(locale: locale) }
            )
            self.shield = shield
            _ = shield.stage()
            shield.reveal()
            // The chord shows for a 10 s countdown (the owner
            // is still at the Mac), then only black remains.
            let release = releases[0]
            let introEnd = Date().addingTimeInterval(TimeInterval(Self.introSeconds))
            self.introEnd = introEnd
            shield.showOverlay(duration: TimeInterval(Self.introSeconds)) {
                NSHostingView(rootView: HostLocalPrivacyIntroView(
                    hotkey: release, locale: locale, seconds: Self.introSeconds, end: introEnd
                ))
            }
            assertionID = power.create(.preventIdleDisplaySleep, name: "Nexting privacy mode")
            power.declareUserActivity(name: "Nexting privacy mode")
            startActivityTimer()
            // Secure input hides keys from event taps; Carbon still delivers
            // the chord then. Outside secure input the tap decides, because
            // only it can tell a key at this Mac from an injected one.
            HostLocalPrivacyCarbonHotkeys.registerRelease(releases) {
                guard IsSecureEventInputEnabled() else { return }
                HostLocalPrivacyMode.shared.exit(reason: "carbon_secure_input")
            }
            if IsSecureEventInputEnabled() {
                HostDiag.log("local privacy: secure input is on; keys to that app bypass the block")
            }
            observeEndConditions()
            HostDiag.log("local privacy on assertion=\(assertionID != nil)")
            announceChange()
            return .entered
        }

        public func exit(reason: String) {
            guard isActive else { return }
            isActive = false
            blocker.stop()
            HostLocalPrivacyCarbonHotkeys.unregisterRelease()
            // A new hint (changed language) needs a new shield.
            shield?.invalidate()
            shield = nil
            if let assertionID { power.release(assertionID) }
            assertionID = nil
            activityTimer?.invalidate()
            activityTimer = nil
            for (center, token) in observers { center.removeObserver(token) }
            observers = []
            lockMonitor?.invalidate()
            lockMonitor = nil
            HostDiag.log("local privacy off reason=\(reason)")
            announceChange()
        }

        /// 3 s on every cover; never over the start countdown, which already
        /// says how to unlock.
        private func showLockedNotice() {
            guard isActive, let shield, introEnd.map({ Date() >= $0 }) ?? true else { return }
            let notice = HostLocalPrivacyCover.lockedNotice(locale: locale)
            shield.showOverlay(duration: 3) {
                NSHostingView(rootView: HostLocalPrivacyLockedNoticeView(title: notice.title, detail: notice.detail))
            }
        }

        private func restage() {
            guard isActive, let shield else { return }
            _ = shield.stage()
            shield.reveal()
            announceChange()
        }

        private func startActivityTimer() {
            let timer = Timer(timeInterval: Self.activityInterval, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.power.declareUserActivity(name: "Nexting privacy mode") }
            }
            RunLoop.main.add(timer, forMode: .common)
            activityTimer = timer
        }

        /// A lock (Touch ID / power key, Apple menu) or a user switch already
        /// hides the screen; the loginwindow must get clicks and keys, so the
        /// mode ends instead of blocking it.
        private func observeEndConditions() {
            lockMonitor = HostScreenLockMonitor { locked in
                guard locked else { return }
                Task { @MainActor in HostLocalPrivacyMode.shared.exit(reason: "screen_locked") }
            }
            let distributed = DistributedNotificationCenter.default()
            observers.append((distributed, distributed.addObserver(
                forName: HostLocalPrivacyCover.releaseRequestedNotification, object: nil, queue: .main
            ) { _ in
                MainActor.assumeIsolated { HostLocalPrivacyMode.shared.exit(reason: "phone") }
            }))
            observers.append((distributed, distributed.addObserver(
                forName: .init("com.apple.screensaver.didstart"), object: nil, queue: .main
            ) { _ in
                MainActor.assumeIsolated { HostLocalPrivacyMode.shared.exit(reason: "screensaver") }
            }))
            let workspace = NSWorkspace.shared.notificationCenter
            observers.append((workspace, workspace.addObserver(
                forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main
            ) { _ in
                MainActor.assumeIsolated { HostLocalPrivacyMode.shared.exit(reason: "session_resigned") }
            }))
        }

        /// The window server lists a new cover only after its next commit
        /// (~50 ms), so the remote host is told twice.
        private func announceChange() {
            for delay in [0.2, 1.0] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                    DistributedNotificationCenter.default().postNotificationName(
                        HostLocalPrivacyCover.changedNotification, object: nil, userInfo: nil, deliverImmediately: true
                    )
                }
            }
        }
    }

    // MARK: - Carbon hotkeys

    /// Global ⌃⌥L that enters the mode from anywhere.
    @MainActor
    public enum HostLocalPrivacyEnterHotkey {
        public nonisolated static let hotkey = HostPrivacyHotkey(keyCode: UInt16(kVK_ANSI_L), modifiers: [.control, .option])

        @discardableResult
        public static func install(onPress: @escaping @MainActor () -> Void) -> Bool {
            HostLocalPrivacyCarbonHotkeys.registerEnter(hotkey, onPress: onPress)
        }
    }

    /// Carbon hotkeys of this mode (no permission needed). The remote
    /// cover's handler ignores this signature and vice versa.
    @MainActor
    enum HostLocalPrivacyCarbonHotkeys {
        private static let signature: OSType = 0x4E58_4C50 // 'NXLP'
        private static let enterID: UInt32 = 1
        private static var handlerRef: EventHandlerRef?
        private static var enterRef: EventHotKeyRef?
        private static var releaseRefs: [EventHotKeyRef] = []
        private static var onEnter: (@MainActor () -> Void)?
        private static var onRelease: (@MainActor () -> Void)?

        static func registerEnter(_ hotkey: HostPrivacyHotkey, onPress: @escaping @MainActor () -> Void) -> Bool {
            guard enterRef == nil else { return true }
            onEnter = onPress
            enterRef = register(hotkey, id: enterID)
            if enterRef == nil { HostDiag.log("local privacy enter hotkey unavailable") }
            return enterRef != nil
        }

        static func registerRelease(_ hotkeys: [HostPrivacyHotkey], onPress: @escaping @MainActor () -> Void) {
            unregisterRelease()
            onRelease = onPress
            for (index, hotkey) in hotkeys.enumerated() {
                if let ref = register(hotkey, id: enterID + 1 + UInt32(index)) { releaseRefs.append(ref) }
            }
        }

        static func unregisterRelease() {
            releaseRefs.forEach { UnregisterEventHotKey($0) }
            releaseRefs = []
            onRelease = nil
        }

        private static func register(_ hotkey: HostPrivacyHotkey, id: UInt32) -> EventHotKeyRef? {
            guard installHandlerIfNeeded() else { return nil }
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(
                UInt32(hotkey.keyCode),
                HostPrivacyHotkeyCenter.carbonModifiers(hotkey.modifiers),
                EventHotKeyID(signature: signature, id: id),
                GetApplicationEventTarget(), 0, &ref
            )
            return status == noErr ? ref : nil
        }

        private static func installHandlerIfNeeded() -> Bool {
            if handlerRef != nil { return true }
            var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
            let status = InstallEventHandler(
                GetApplicationEventTarget(),
                { _, event, _ -> OSStatus in
                    var id = EventHotKeyID()
                    let status = GetEventParameter(
                        event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                        nil, MemoryLayout<EventHotKeyID>.size, nil, &id
                    )
                    guard status == noErr, id.signature == HostLocalPrivacyCarbonHotkeys.signature else {
                        return OSStatus(eventNotHandledErr)
                    }
                    MainActor.assumeIsolated {
                        let handler = id.id == HostLocalPrivacyCarbonHotkeys.enterID
                            ? HostLocalPrivacyCarbonHotkeys.onEnter : HostLocalPrivacyCarbonHotkeys.onRelease
                        handler?()
                    }
                    return noErr
                },
                1, &spec, nil, &handlerRef
            )
            return status == noErr
        }
    }

    // MARK: - Host capture refresh

    extension HostDisplayCapture {
        /// Rebuilds live filters whenever the app's local covers change.
        nonisolated static func observeLocalPrivacyCovers(_ capture: HostDisplayCapture) -> NSObjectProtocol {
            DistributedNotificationCenter.default().addObserver(
                forName: HostLocalPrivacyCover.changedNotification, object: nil, queue: nil
            ) { [weak capture] _ in
                Task { await capture?.refreshExclusionFilter() }
            }
        }
    }
#endif
