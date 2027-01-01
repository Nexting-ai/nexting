#if os(macOS)
    import AppKit
    import AudioToolbox
    import Carbon.HIToolbox
    import CoreAudio
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol

    // MARK: - Cover windows

    /// Borderless black panels, one per physical display. They sit just below
    /// the loginwindow shield, never take focus or clicks, join every Space
    /// and vanish with the process (a crash is fail-visible, never stuck).
    @MainActor
    final class HostPrivacyCoverShield {
        final class CoverPanel: NSPanel {
            override var canBecomeKey: Bool { false }
            override var canBecomeMain: Bool { false }
            override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
                frameRect
            }
        }

        static let windowLevel = NSWindow.Level(rawValue: Int(CGShieldingWindowLevel()) - 1)

        /// An opaque full-screen window makes the window server mark every
        /// window under it occluded: apps become App Nap eligible and
        /// Chromium/WebKit stop painting, so Agents and computer use stall
        /// behind the cover. A not-quite-opaque cover is not an occluder yet
        /// still renders black (measured: alpha 1 → covered
        /// window not visible; 0.9999 → visible).
        static let coverAlpha: CGFloat = 0.9999

        /// Screen-parameter notifications arrive in bursts (and AppKit can
        /// post them while windows reorder); settle before re-staging.
        static let screenChangeSettle: TimeInterval = 0.3
        /// While covered, how often a same-level window above a cover is
        /// looked for (UU's window-level protector).
        static let levelCheckInterval: TimeInterval = 1

        private var panels: [CGDirectDisplayID: CoverPanel] = [:]
        private var hints: [CGDirectDisplayID: NSTextField] = [:]
        private var overlays: [NSView] = []
        private var overlayEnd: DispatchWorkItem?
        private var invalidated = false
        private var screenObserver: NSObjectProtocol?
        private var pendingScreenChange: DispatchWorkItem?
        private var stagedScreens: [CGDirectDisplayID: NSRect] = [:]
        private var levelTimer: Timer?
        private var lastLevelRaise: Date?
        /// Displays whose revealed cover was missing at the last check.
        private var suspectDisplays: Set<CGDirectDisplayID> = []
        private let onScreensChanged: @Sendable () -> Void
        private let hint: @MainActor () -> String
        private let title: String

        init(
            title: String = "Nexting Privacy",  // see coverTitles
            onScreensChanged: @escaping @Sendable () -> Void,
            hint: @escaping @MainActor () -> String
        ) {
            self.title = title
            self.onScreensChanged = onScreensChanged
            self.hint = hint
        }

        func stage() -> HostPrivacyCoverLayout {
            guard !invalidated else {
                return .init(windowIDs: [], coveredDisplays: 0, uncoveredDisplays: 0)
            }
            observeScreens()
            stagedScreens = Self.currentScreens()
            let hintText = hint()
            var present = Set<CGDirectDisplayID>()
            for screen in NSScreen.screens {
                guard let number = screen.deviceDescription[
                    NSDeviceDescriptionKey("NSScreenNumber")
                ] as? NSNumber else { continue }
                let displayID = CGDirectDisplayID(number.uint32Value)
                present.insert(displayID)
                let panel: CoverPanel
                if let existing = panels[displayID] {
                    panel = existing
                } else {
                    panel = Self.makePanel(frame: screen.frame, title: title)
                    // Transparent until capture proves it excludes the window.
                    panel.alphaValue = 0
                    panels[displayID] = panel
                    hints[displayID] = Self.addHint(to: panel)
                }
                if panel.frame != screen.frame {
                    panel.setFrame(screen.frame, display: true)
                }
                if let label = hints[displayID], label.stringValue != hintText {
                    label.stringValue = hintText
                }
                panel.orderFrontRegardless()
            }
            for (displayID, panel) in panels where !present.contains(displayID) {
                panel.orderOut(nil)
                panels[displayID] = nil
                hints[displayID] = nil
            }
            return layout()
        }

        func reveal() {
            guard !invalidated else { return }
            for panel in panels.values where panel.alphaValue < 1 {
                panel.alphaValue = 1
                panel.orderFrontRegardless()
            }
            startLevelProtection()
        }

        /// A temporary centered view on every current cover (part of the
        /// cover window, so capture excludes it too); fades out after `duration`.
        func showOverlay(duration: TimeInterval, _ make: @MainActor () -> NSView) {
            removeOverlays()
            for panel in panels.values {
                guard let content = panel.contentView else { continue }
                let view = make()
                view.translatesAutoresizingMaskIntoConstraints = false
                content.addSubview(view)
                NSLayoutConstraint.activate([
                    view.centerXAnchor.constraint(equalTo: content.centerXAnchor),
                    view.centerYAnchor.constraint(equalTo: content.centerYAnchor),
                    view.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor),
                ])
                overlays.append(view)
            }
            let end = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated { self?.fadeOutOverlays() }
            }
            overlayEnd = end
            DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: end)
        }

        private func fadeOutOverlays() {
            let fading = overlays
            overlays = []
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.4
                for view in fading { view.animator().alphaValue = 0 }
            } completionHandler: {
                MainActor.assumeIsolated { for view in fading { view.removeFromSuperview() } }
            }
        }

        var overlayCount: Int { overlays.count }

        private func removeOverlays() {
            overlayEnd?.cancel()
            overlayEnd = nil
            overlays.forEach { $0.removeFromSuperview() }
            overlays = []
        }

        func remove() {
            removeOverlays()
            stopLevelProtection()
            suspectDisplays = []
            for panel in panels.values {
                panel.orderOut(nil)
            }
            panels.removeAll()
            hints.removeAll()
            stagedScreens.removeAll()
            pendingScreenChange?.cancel()
            pendingScreenChange = nil
            if let screenObserver {
                NotificationCenter.default.removeObserver(screenObserver)
                self.screenObserver = nil
            }
        }

        func invalidate() {
            invalidated = true
            remove()
        }

        private func observeScreens() {
            guard screenObserver == nil else { return }
            screenObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.scheduleScreenChange() }
            }
        }

        /// Coalesces a burst into one re-stage, and drops it when the
        /// displays are unchanged (the covers are already right).
        private func scheduleScreenChange() {
            pendingScreenChange?.cancel()
            let work = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated { self?.screenChangeSettled() }
            }
            pendingScreenChange = work
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.screenChangeSettle, execute: work)
        }

        private func screenChangeSettled() {
            pendingScreenChange = nil
            guard !invalidated, !panels.isEmpty else { return }
            guard Self.currentScreens() != stagedScreens else {
                // Same displays: keep the covers, just make sure they are front.
                for panel in panels.values { panel.orderFrontRegardless() }
                return
            }
            HostDiag.log("privacy screens changed; re-staging covers")
            onScreensChanged()
        }

        private static func currentScreens() -> [CGDirectDisplayID: NSRect] {
            var result: [CGDirectDisplayID: NSRect] = [:]
            for screen in NSScreen.screens {
                guard let number = screen.deviceDescription[
                    NSDeviceDescriptionKey("NSScreenNumber")
                ] as? NSNumber else { continue }
                result[CGDirectDisplayID(number.uint32Value)] = screen.frame
            }
            return result
        }

        // MARK: Window level protection

        private func startLevelProtection() {
            guard levelTimer == nil, !panels.isEmpty else { return }
            let timer = Timer(timeInterval: Self.levelCheckInterval, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.protectLevel() }
            }
            timer.tolerance = Self.levelCheckInterval / 2
            RunLoop.main.add(timer, forMode: .common)
            levelTimer = timer
        }

        private func stopLevelProtection() {
            levelTimer?.invalidate()
            levelTimer = nil
        }

        /// Another app's window at the cover level and above a cover would
        /// show through to the person at the Mac. Re-front the covers; the
        /// level itself stays below the loginwindow shield.
        private func protectLevel() {
            guard !invalidated else { return }
            protectCoverage()
            let ours = Set(panels.values.compactMap { $0.windowNumber > 0 ? UInt32($0.windowNumber) : nil })
            let raised = panels.values.contains { panel in
                guard panel.windowNumber > 0, panel.alphaValue >= 1 else { return false }
                return Self.sameLevelWindowAbove(
                    windowID: UInt32(panel.windowNumber),
                    level: panel.level.rawValue,
                    ignoring: ours
                )
            }
            guard raised else { return }
            for panel in panels.values {
                panel.orderFrontRegardless()
            }
            if lastLevelRaise.map({ Date().timeIntervalSince($0) > 30 }) ?? true {
                HostDiag.log("privacy re-fronted covers above a same-level window")
            }
            lastLevelRaise = Date()
        }

        /// A revealed cover the window server stops listing (display sleep,
        /// reconnect with identical geometry) is re-fronted once; if it is
        /// still missing a tick later the coordinator re-stages and reports.
        private func protectCoverage() {
            // The loginwindow shield owns the displays while locked; capture
            // reports that state and unlock re-stages through the source.
            guard !HostScreenLockMonitor.isLocked() else {
                suspectDisplays = []
                return
            }
            var missing = Set<CGDirectDisplayID>()
            for (displayID, panel) in panels where panel.alphaValue >= 1 && panel.windowNumber > 0 {
                if !Self.windowCovers(windowID: UInt32(panel.windowNumber), display: displayID) {
                    missing.insert(displayID)
                    panel.orderFrontRegardless()
                }
            }
            let persistent = missing.intersection(suspectDisplays)
            suspectDisplays = missing
            guard !persistent.isEmpty else { return }
            suspectDisplays = []
            HostDiag.log("privacy cover missing on \(persistent.count) display(s); re-staging")
            onScreensChanged()
        }

        nonisolated static let coverTitles: Set<String> = ["Nexting Privacy", HostLocalPrivacyCover.windowTitle]

        static func sameLevelWindowAbove(
            windowID: UInt32,
            level: Int,
            ignoring ours: Set<UInt32>
        ) -> Bool {
            guard let own = (CGWindowListCopyWindowInfo(
                [.optionIncludingWindow], CGWindowID(windowID)
            ) as? [[String: Any]])?.first,
                let ownBoundsInfo = own[kCGWindowBounds as String] as? NSDictionary,
                let ownBounds = CGRect(dictionaryRepresentation: ownBoundsInfo),
                let above = CGWindowListCopyWindowInfo(
                    [.optionOnScreenAboveWindow, .excludeDesktopElements], CGWindowID(windowID)
                ) as? [[String: Any]]
            else { return false }
            return above.contains { info in
                guard let number = info[kCGWindowNumber as String] as? UInt32,
                    !ours.contains(number),
                    // The other privacy cover (local mode vs remote session) is
                    // black too; re-fronting over it every second only churns.
                    !coverTitles.contains(info[kCGWindowName as String] as? String ?? ""),
                    let layer = info[kCGWindowLayer as String] as? Int,
                    layer == level,
                    let boundsInfo = info[kCGWindowBounds as String] as? NSDictionary,
                    let bounds = CGRect(dictionaryRepresentation: boundsInfo)
                else { return false }
                return bounds.intersects(ownBounds)
            }
        }

        // MARK: Hint

        /// Small, quiet, centered near the bottom. Part of the cover window,
        /// so capture excludes it with the cover.
        private static func addHint(to panel: CoverPanel) -> NSTextField? {
            guard let content = panel.contentView else { return nil }
            let label = NSTextField(labelWithString: "")
            label.font = .systemFont(ofSize: 12, weight: .regular)
            label.textColor = NSColor(white: 1, alpha: 0.42)
            label.alignment = .center
            label.lineBreakMode = .byTruncatingTail
            label.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(label)
            NSLayoutConstraint.activate([
                label.centerXAnchor.constraint(equalTo: content.centerXAnchor),
                label.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -28),
                label.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor, constant: -48),
            ])
            return label
        }

        private func layout() -> HostPrivacyCoverLayout {
            let physical = Self.physicalDisplays()
            var covered = 0
            var windowIDs = Set<UInt32>()
            for (displayID, panel) in panels {
                guard panel.windowNumber > 0 else { continue }
                let windowID = UInt32(panel.windowNumber)
                windowIDs.insert(windowID)
                if physical.contains(displayID),
                    Self.windowCovers(windowID: windowID, display: displayID)
                {
                    covered += 1
                }
            }
            return .init(
                windowIDs: windowIDs,
                coveredDisplays: covered,
                uncoveredDisplays: max(0, physical.count - covered)
            )
        }

        static func makePanel(frame: NSRect, title: String) -> CoverPanel {
            let panel = CoverPanel(
                contentRect: frame,
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            panel.backgroundColor = NSColor(white: 0, alpha: coverAlpha)
            panel.isOpaque = false
            panel.hasShadow = false
            panel.ignoresMouseEvents = true
            panel.isReleasedWhenClosed = false
            panel.hidesOnDeactivate = false
            panel.becomesKeyOnlyIfNeeded = true
            panel.isMovable = false
            panel.animationBehavior = .none
            panel.isExcludedFromWindowsMenu = true
            panel.level = windowLevel
            panel.collectionBehavior = [
                .canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle,
            ]
            panel.title = title
            return panel
        }

        /// Active displays that are not hardware mirrors of another display.
        static func physicalDisplays() -> Set<CGDirectDisplayID> {
            var count: UInt32 = 0
            guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
            var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
            guard CGGetActiveDisplayList(count, &displays, &count) == .success else { return [] }
            return Set(displays.prefix(Int(count)).filter {
                CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay
            })
        }

        /// The window server, not AppKit, is the evidence: the window must be
        /// on screen and its bounds must contain the whole display.
        static func windowCovers(windowID: UInt32, display: CGDirectDisplayID) -> Bool {
            guard let info = (CGWindowListCopyWindowInfo(
                [.optionIncludingWindow], CGWindowID(windowID)
            ) as? [[String: Any]])?.first,
                (info[kCGWindowIsOnscreen as String] as? Bool) == true,
                let boundsInfo = info[kCGWindowBounds as String] as? NSDictionary,
                let bounds = CGRect(dictionaryRepresentation: boundsInfo)
            else { return false }
            return bounds.insetBy(dx: -1, dy: -1).contains(CGDisplayBounds(display))
        }
    }

    /// Sendable bridge from the session actors to the main-thread shield.
    public final class HostPrivacyCoverWindows: HostPrivacyCovering, @unchecked Sendable {
        @MainActor private var shield: HostPrivacyCoverShield?
        private let onScreensChanged: @Sendable () -> Void
        private let store: HostPrivacyPreferenceStore

        public init(
            store: HostPrivacyPreferenceStore = HostPrivacyPreferenceStore(),
            onScreensChanged: @escaping @Sendable () -> Void
        ) {
            self.store = store
            self.onScreensChanged = onScreensChanged
        }

        @MainActor private func resolvedShield() -> HostPrivacyCoverShield {
            if let shield { return shield }
            let store = store
            let created = HostPrivacyCoverShield(onScreensChanged: onScreensChanged) {
                // The hotkey the host registers now, read at every stage.
                HostPrivacyCoverCopy.hint(
                    for: store.releaseHotkey(),
                    locale: HostPrivacyCoverCopy.currentLocale()
                )
            }
            shield = created
            return created
        }

        public func stageCovers() async -> HostPrivacyCoverLayout {
            await MainActor.run { resolvedShield().stage() }
        }

        public func revealCovers() async {
            await MainActor.run { shield?.reveal() }
        }

        public func removeCovers() async {
            await MainActor.run { shield?.remove() }
        }

        public func invalidate() async {
            await MainActor.run { resolvedShield().invalidate() }
        }
    }

    // MARK: - Output mute

    public struct HostOutputMuteError: Error, Equatable, Sendable {
        public let code: String
    }

    /// Default output device mute via CoreAudio; devices without a settable
    /// mute fall back to the virtual main volume.
    public struct HostCoreAudioOutputMuter: HostOutputMuting {
        public init() {}

        public func isMuted() -> Bool {
            guard let device = Self.defaultOutputDevice() else { return false }
            if let muted = Self.uint32(device, kAudioDevicePropertyMute) {
                return muted != 0
            }
            if let volume = Self.float(device, kAudioHardwareServiceDeviceProperty_VirtualMainVolume) {
                return volume <= 0.0001
            }
            return false
        }

        public func mute() throws -> HostOutputMuteRecord {
            guard let device = Self.defaultOutputDevice(),
                let uid = Self.deviceUID(device)
            else { throw HostOutputMuteError(code: "no_output_device") }
            if Self.isSettable(device, kAudioDevicePropertyMute),
                let prior = Self.uint32(device, kAudioDevicePropertyMute)
            {
                if Self.setUInt32(device, kAudioDevicePropertyMute, 1),
                    Self.uint32(device, kAudioDevicePropertyMute) == 1
                {
                    return .init(deviceUID: uid, method: .mute, priorMuted: prior != 0, priorVolume: 0)
                }
            }
            let volume = kAudioHardwareServiceDeviceProperty_VirtualMainVolume
            if Self.isSettable(device, volume), let prior = Self.float(device, volume),
                Self.setFloat(device, volume, 0),
                let now = Self.float(device, volume), now <= 0.0001
            {
                return .init(deviceUID: uid, method: .volume, priorMuted: false, priorVolume: prior)
            }
            throw HostOutputMuteError(code: "mute_unsupported")
        }

        public func restore(_ record: HostOutputMuteRecord) {
            guard let device = Self.device(uid: record.deviceUID) else {
                HostDiag.log("privacy mute restore skipped: device gone")
                return
            }
            switch record.method {
            case .mute:
                _ = Self.setUInt32(device, kAudioDevicePropertyMute, record.priorMuted ? 1 : 0)
            case .volume:
                _ = Self.setFloat(
                    device, kAudioHardwareServiceDeviceProperty_VirtualMainVolume, record.priorVolume
                )
            }
        }

        private static func address(
            _ selector: AudioObjectPropertySelector,
            scope: AudioObjectPropertyScope = kAudioDevicePropertyScopeOutput
        ) -> AudioObjectPropertyAddress {
            AudioObjectPropertyAddress(
                mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain
            )
        }

        static func defaultOutputDevice() -> AudioDeviceID? {
            var addr = address(
                kAudioHardwarePropertyDefaultOutputDevice, scope: kAudioObjectPropertyScopeGlobal
            )
            var device = AudioDeviceID(0)
            var size = UInt32(MemoryLayout<AudioDeviceID>.size)
            let status = AudioObjectGetPropertyData(
                AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &device
            )
            return status == noErr && device != 0 ? device : nil
        }

        static func deviceUID(_ device: AudioDeviceID) -> String? {
            var addr = address(kAudioDevicePropertyDeviceUID, scope: kAudioObjectPropertyScopeGlobal)
            var uid: Unmanaged<CFString>?
            var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            let status = AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &uid)
            guard status == noErr, let uid else { return nil }
            return uid.takeRetainedValue() as String
        }

        static func device(uid: String) -> AudioDeviceID? {
            var addr = address(kAudioHardwarePropertyDevices, scope: kAudioObjectPropertyScopeGlobal)
            var size: UInt32 = 0
            let system = AudioObjectID(kAudioObjectSystemObject)
            guard AudioObjectGetPropertyDataSize(system, &addr, 0, nil, &size) == noErr, size > 0 else {
                return nil
            }
            var devices = [AudioDeviceID](
                repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size
            )
            guard AudioObjectGetPropertyData(system, &addr, 0, nil, &size, &devices) == noErr else {
                return nil
            }
            return devices.first { deviceUID($0) == uid }
        }

        private static func isSettable(_ device: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> Bool {
            var addr = address(selector)
            guard AudioObjectHasProperty(device, &addr) else { return false }
            var settable: DarwinBoolean = false
            return AudioObjectIsPropertySettable(device, &addr, &settable) == noErr && settable.boolValue
        }

        private static func uint32(_ device: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> UInt32? {
            var addr = address(selector)
            guard AudioObjectHasProperty(device, &addr) else { return nil }
            var value: UInt32 = 0
            var size = UInt32(MemoryLayout<UInt32>.size)
            return AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &value) == noErr ? value : nil
        }

        private static func setUInt32(
            _ device: AudioDeviceID, _ selector: AudioObjectPropertySelector, _ value: UInt32
        ) -> Bool {
            var addr = address(selector)
            var value = value
            return AudioObjectSetPropertyData(
                device, &addr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value
            ) == noErr
        }

        private static func float(_ device: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> Float? {
            var addr = address(selector)
            guard AudioObjectHasProperty(device, &addr) else { return nil }
            var value: Float32 = 0
            var size = UInt32(MemoryLayout<Float32>.size)
            return AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &value) == noErr ? value : nil
        }

        private static func setFloat(
            _ device: AudioDeviceID, _ selector: AudioObjectPropertySelector, _ value: Float
        ) -> Bool {
            var addr = address(selector)
            var value = Float32(value)
            return AudioObjectSetPropertyData(
                device, &addr, 0, nil, UInt32(MemoryLayout<Float32>.size), &value
            ) == noErr
        }
    }

    // MARK: - Lock on end

    /// Locks with the public ⌃⌘Q shortcut through the existing injector.
    /// No private loginwindow API.
    public struct HostShortcutScreenLocker: HostScreenLocking {
        private let poster: any HostEventPosting
        private let isLocked: @Sendable () -> Bool
        private let accessibilityTrusted: @Sendable () -> Bool

        public init() {
            self.init(
                poster: CGEventPoster(),
                isLocked: { HostScreenLockMonitor.isLocked() },
                accessibilityTrusted: { HostPermissions().accessibilityTrusted() }
            )
        }

        init(
            poster: any HostEventPosting,
            isLocked: @escaping @Sendable () -> Bool,
            accessibilityTrusted: @escaping @Sendable () -> Bool
        ) {
            self.poster = poster
            self.isLocked = isLocked
            self.accessibilityTrusted = accessibilityTrusted
        }

        public func lockScreen() async -> HostScreenLockOutcome {
            if isLocked() { return .alreadyLocked }
            guard accessibilityTrusted() else { return .accessibilityUnavailable }
            let q = HostPrivacyKeyNames.ansiQ
            let chord: RemoteKeyModifiers = [.control, .command]
            let sequence: [HostPostedEvent] = [
                .key(RemoteMacKeyCode.control, true, [.control]),
                .key(RemoteMacKeyCode.command, true, chord),
                .key(q, true, chord),
                .key(q, false, chord),
                .key(RemoteMacKeyCode.command, false, [.control]),
                .key(RemoteMacKeyCode.control, false, []),
            ]
            for event in sequence {
                try? await poster.post(event)
            }
            for _ in 0..<30 {
                if isLocked() { return .locked }
                try? await Task.sleep(for: .milliseconds(100))
            }
            return isLocked() ? .locked : .notConfirmed
        }
    }

    // MARK: - Local release hotkey

    /// Carbon `RegisterEventHotKey` needs no extra permission and works in
    /// the activation-policy-prohibited host process. A global key monitor
    /// (Accessibility, already granted for control) is the fallback when
    /// another app owns the chord or Carbon never delivers it; a Carbon
    /// hotkey consumes the press, so normally only one path sees it, and
    /// the deduper keeps one press to one release either way.
    @MainActor
    final class HostPrivacyHotkeyCenter {
        static let shared = HostPrivacyHotkeyCenter()
        private static let signature: OSType = 0x4E58_5056 // 'NXPV'

        private var hotKeyRef: EventHotKeyRef?
        private var handlerRef: EventHandlerRef?
        private var globalMonitor: Any?
        private var localMonitor: Any?
        private var hotkey: HostPrivacyHotkey?
        private var deduper = HostPrivacyReleaseDeduper()
        private var handler: (@Sendable () -> Void)?

        func register(_ hotkey: HostPrivacyHotkey, handler: @escaping @Sendable () -> Void) -> Bool {
            unregister()
            let carbon = registerCarbon(hotkey)
            let monitor = installMonitors()
            guard carbon || monitor else { return false }
            self.hotkey = hotkey
            self.handler = handler
            HostDiag.log("privacy release paths carbon=\(carbon) monitor=\(monitor) ax=\(AXIsProcessTrusted())")
            return true
        }

        func unregister() {
            if let hotKeyRef {
                UnregisterEventHotKey(hotKeyRef)
            }
            hotKeyRef = nil
            if let globalMonitor { NSEvent.removeMonitor(globalMonitor) }
            if let localMonitor { NSEvent.removeMonitor(localMonitor) }
            globalMonitor = nil
            localMonitor = nil
            hotkey = nil
            handler = nil
        }

        private func registerCarbon(_ hotkey: HostPrivacyHotkey) -> Bool {
            guard installHandlerIfNeeded() else { return false }
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(
                UInt32(hotkey.keyCode),
                Self.carbonModifiers(hotkey.modifiers),
                EventHotKeyID(signature: Self.signature, id: 1),
                GetApplicationEventTarget(),
                0,
                &ref
            )
            guard status == noErr, let ref else { return false }
            hotKeyRef = ref
            return true
        }

        private func installMonitors() -> Bool {
            globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { event in
                let keyCode = event.keyCode
                let modifiers = Self.remoteModifiers(event.modifierFlags)
                let isRepeat = event.isARepeat
                MainActor.assumeIsolated {
                    HostPrivacyHotkeyCenter.shared.monitored(keyCode: keyCode, modifiers: modifiers, isRepeat: isRepeat)
                }
            }
            // Global monitors never see keys sent to this process.
            localMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                let keyCode = event.keyCode
                let modifiers = Self.remoteModifiers(event.modifierFlags)
                let isRepeat = event.isARepeat
                MainActor.assumeIsolated {
                    HostPrivacyHotkeyCenter.shared.monitored(keyCode: keyCode, modifiers: modifiers, isRepeat: isRepeat)
                }
                return event
            }
            return globalMonitor != nil
        }

        private func monitored(keyCode: UInt16, modifiers: RemoteKeyModifiers, isRepeat: Bool) {
            guard !isRepeat, let hotkey, hotkey.matches(keyCode: keyCode, modifiers: modifiers) else {
                return
            }
            fire(source: "monitor")
        }

        fileprivate func fire(source: String) {
            guard let hotkey, let handler else { return }
            // A controller typing the same chord is injected through the
            // HID tap; only a key at this Mac releases the cover.
            if HostInjectedKeyLedger.wasInjected(hotkey.keyCode) {
                HostDiag.log("privacy release hotkey ignored: injected by controller")
                return
            }
            guard deduper.shouldFire(at: ProcessInfo.processInfo.systemUptime) else { return }
            HostDiag.log("privacy release hotkey pressed source=\(source)")
            handler()
        }

        nonisolated static func remoteModifiers(_ flags: NSEvent.ModifierFlags) -> RemoteKeyModifiers {
            var modifiers: RemoteKeyModifiers = []
            if flags.contains(.control) { modifiers.insert(.control) }
            if flags.contains(.option) { modifiers.insert(.option) }
            if flags.contains(.shift) { modifiers.insert(.shift) }
            if flags.contains(.command) { modifiers.insert(.command) }
            return modifiers
        }

        private func installHandlerIfNeeded() -> Bool {
            if handlerRef != nil { return true }
            var spec = EventTypeSpec(
                eventClass: OSType(kEventClassKeyboard),
                eventKind: UInt32(kEventHotKeyPressed)
            )
            var ref: EventHandlerRef?
            let status = InstallEventHandler(
                GetApplicationEventTarget(),
                { _, event, _ -> OSStatus in
                    var id = EventHotKeyID()
                    let status = GetEventParameter(
                        event,
                        EventParamName(kEventParamDirectObject),
                        EventParamType(typeEventHotKeyID),
                        nil,
                        MemoryLayout<EventHotKeyID>.size,
                        nil,
                        &id
                    )
                    guard status == noErr, id.signature == HostPrivacyHotkeyCenter.signature else {
                        return OSStatus(eventNotHandledErr)
                    }
                    MainActor.assumeIsolated {
                        HostPrivacyHotkeyCenter.shared.fire(source: "carbon")
                    }
                    return noErr
                },
                1,
                &spec,
                nil,
                &ref
            )
            guard status == noErr else { return false }
            handlerRef = ref
            return true
        }

        static func carbonModifiers(_ modifiers: RemoteKeyModifiers) -> UInt32 {
            var value: UInt32 = 0
            if modifiers.contains(.command) { value |= UInt32(cmdKey) }
            if modifiers.contains(.option) { value |= UInt32(optionKey) }
            if modifiers.contains(.control) { value |= UInt32(controlKey) }
            if modifiers.contains(.shift) { value |= UInt32(shiftKey) }
            return value
        }
    }

    public struct HostCarbonPrivacyHotkeys: HostPrivacyHotkeyRegistering {
        public init() {}

        public func register(
            _ hotkey: HostPrivacyHotkey,
            handler: @escaping @Sendable () -> Void
        ) async -> Bool {
            await MainActor.run {
                HostPrivacyHotkeyCenter.shared.register(hotkey, handler: handler)
            }
        }

        public func unregister() async {
            await MainActor.run { HostPrivacyHotkeyCenter.shared.unregister() }
        }
    }

    /// Persistent fail-closed cover holder used when `lockOnEnd` could not be
    /// confirmed and Local Privacy Mode could not take over (e.g. Accessibility
    /// unavailable). Keeps the screen covered until the Mac owner presses the
    /// Carbon release hotkey, locks the screen, or a new session clears it.
    @MainActor
    public final class HostPostSessionPrivacyHold {
        public static let shared = HostPostSessionPrivacyHold()

        private let store = HostPrivacyPreferenceStore()
        private var shield: HostPrivacyCoverShield?
        private var lockMonitor: HostScreenLockMonitor?
        private var releaseObserver: NSObjectProtocol?
        public private(set) var isActive = false

        private init() {}

        public func activate() {
            if isActive {
                _ = shield?.stage()
                shield?.reveal()
                return
            }
            isActive = true
            let store = store
            let shield = HostPrivacyCoverShield(
                title: HostLocalPrivacyCover.windowTitle,
                onScreensChanged: {
                    Task { @MainActor in
                        guard HostPostSessionPrivacyHold.shared.isActive else { return }
                        _ = HostPostSessionPrivacyHold.shared.shield?.stage()
                        HostPostSessionPrivacyHold.shared.shield?.reveal()
                    }
                },
                hint: {
                    HostPrivacyCoverCopy.hint(
                        for: store.releaseHotkey(),
                        chinese: HostPrivacyCoverCopy.prefersChinese()
                    )
                }
            )
            self.shield = shield
            _ = shield.stage()
            shield.reveal()
            _ = HostPrivacyHotkeyCenter.shared.register(store.releaseHotkey()) {
                Task { @MainActor in HostPostSessionPrivacyHold.shared.release(reason: "hotkey") }
            }
            lockMonitor = HostScreenLockMonitor { locked in
                guard locked else { return }
                Task { @MainActor in HostPostSessionPrivacyHold.shared.release(reason: "screen_locked") }
            }
            releaseObserver = DistributedNotificationCenter.default().addObserver(
                forName: HostLocalPrivacyCover.releaseRequestedNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated { HostPostSessionPrivacyHold.shared.release(reason: "remote_release") }
            }
            HostDiag.log("privacy post-session fail-closed hold active")
        }

        public func release(reason: String) {
            guard isActive else { return }
            isActive = false
            HostPrivacyHotkeyCenter.shared.unregister()
            shield?.invalidate()
            shield = nil
            lockMonitor?.invalidate()
            lockMonitor = nil
            if let releaseObserver {
                DistributedNotificationCenter.default().removeObserver(releaseObserver)
                self.releaseObserver = nil
            }
            HostDiag.log("privacy post-session hold released reason=\(reason)")
        }
    }
#endif
