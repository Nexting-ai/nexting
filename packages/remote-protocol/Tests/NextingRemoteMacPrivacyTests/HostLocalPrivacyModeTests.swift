#if os(macOS)
    import AppKit
    import CoreGraphics
    import Foundation
    import Testing
    import NextingRemoteProtocol
    @testable import NextingRemoteMac

    private let release = HostPrivacyHotkey(keyCode: HostPrivacyKeyNames.ansiP, modifiers: [.control, .option])

    private func decide(
        _ type: CGEventType,
        pid: Int64 = 0,
        keyCode: UInt16 = 0,
        modifiers: RemoteKeyModifiers = [],
        isRepeat: Bool = false
    ) -> HostLocalPrivacyInputDecision {
        HostLocalPrivacyInputFilter.decide(
            type: type.rawValue, sourcePID: pid, keyCode: keyCode,
            modifiers: modifiers, isRepeat: isRepeat, releases: [release]
        )
    }

    @Test
    func hardwareInputIsSwallowed() {
        for type: CGEventType in [.keyDown, .keyUp, .flagsChanged, .mouseMoved, .leftMouseDown, .scrollWheel, .rightMouseDragged] {
            #expect(decide(type) == .swallow, "\(type.rawValue)")
        }
        // Trackpad gesture (NSEvent.EventType.gesture / magnify).
        #expect(HostLocalPrivacyInputFilter.decide(
            type: 29, sourcePID: 0, keyCode: 0, modifiers: [], isRepeat: false, releases: [release]) == .swallow)
    }

    @Test
    func injectedInputAlwaysPasses() {
        // Agents, remote control and dictation post with their own PID.
        #expect(decide(.keyDown, pid: 4242, keyCode: 0) == .pass)
        #expect(decide(.leftMouseDown, pid: 4242) == .pass)
        // Even the release chord typed by a controller never releases.
        #expect(decide(.keyDown, pid: 4242, keyCode: HostPrivacyKeyNames.ansiP, modifiers: [.control, .option]) == .pass)
    }

    @Test
    func onlyTheExactLocalChordReleases() {
        #expect(decide(.keyDown, keyCode: HostPrivacyKeyNames.ansiP, modifiers: [.control, .option]) == .release)
        #expect(decide(.keyDown, keyCode: HostPrivacyKeyNames.ansiP, modifiers: [.control, .option], isRepeat: true) == .swallow)
        #expect(decide(.keyDown, keyCode: HostPrivacyKeyNames.ansiP, modifiers: [.control]) == .swallow)
        #expect(decide(.keyDown, keyCode: HostPrivacyKeyNames.ansiP, modifiers: [.control, .option, .shift]) == .swallow)
        #expect(decide(.keyUp, keyCode: HostPrivacyKeyNames.ansiP, modifiers: [.control, .option]) == .swallow)
    }

    @Test
    func systemDefinedKeysPassSoThePowerKeyCanLock() {
        // NX_SYSDEFINED (power, media keys) = 14.
        #expect(HostLocalPrivacyInputFilter.decide(
            type: 14, sourcePID: 0, keyCode: 0, modifiers: [], isRepeat: false, releases: [release]) == .pass)
        #expect(HostLocalPrivacyInputFilter.mask & (CGEventMask(1) << 14) == 0)
    }

    @Test
    func maskCoversEveryBlockedType() {
        for raw in HostLocalPrivacyInputFilter.blockedRawTypes {
            #expect(HostLocalPrivacyInputFilter.mask & (CGEventMask(1) << raw) != 0)
        }
    }

    @Test
    func modifierFlagsMapToRemoteModifiers() {
        let flags: CGEventFlags = [.maskControl, .maskAlternate, .maskAlphaShift]
        #expect(HostLocalPrivacyInputFilter.modifiers(flags) == [.control, .option])
    }

    @Test
    func coverIdentityRequiresTitleAndOwnBundle() {
        let title = HostLocalPrivacyCover.windowTitle
        #expect(HostLocalPrivacyCover.isCover(title: title, ownerBundleID: "a.b", ownBundleID: "a.b"))
        #expect(!HostLocalPrivacyCover.isCover(title: title, ownerBundleID: "x.y", ownBundleID: "a.b"))
        #expect(!HostLocalPrivacyCover.isCover(title: "Nexting Privacy", ownerBundleID: "a.b", ownBundleID: "a.b"))
        #expect(HostLocalPrivacyCover.isCover(title: title, ownerBundleID: nil, ownBundleID: nil))
    }

    @Test
    func coverWindowIDsComeFromTheWindowListByTitle() {
        let pid = ProcessInfo.processInfo.processIdentifier
        let windows: [[String: Any]] = [
            [kCGWindowName as String: HostLocalPrivacyCover.windowTitle,
             kCGWindowNumber as String: NSNumber(value: 11), kCGWindowOwnerPID as String: NSNumber(value: pid)],
            [kCGWindowName as String: "Terminal",
             kCGWindowNumber as String: NSNumber(value: 12), kCGWindowOwnerPID as String: NSNumber(value: pid)],
        ]
        // The test runner is not an app bundle, so only the title decides.
        #expect(HostLocalPrivacyCover.windowIDs(in: windows, ownBundleID: nil) == [11])
    }

    @Test
    func hintNeverRevealsTheReleaseChord() {
        #expect(HostLocalPrivacyCover.hint(chinese: true) == "防窥中 · Agent 照常工作")
        #expect(!HostLocalPrivacyCover.hint(chinese: false).contains("⌃"))
    }

    @Test
    func keycapsFollowAppleMenuOrderWithPrintedNames() {
        let caps = HostPrivacyHotkey.defaultRelease.keycaps
        #expect(caps.map(\.symbol) == ["⌃", "⌥", "⌘", "P"])
        #expect(caps.map(\.name) == ["control", "option", "command", nil])
        let shifted = HostPrivacyHotkey(keyCode: 31, modifiers: [.command, .shift])
        #expect(shifted.keycaps.map(\.id) == ["shift", "command", "key"])
    }

    @Test
    func heldKeysLightTheirKeycaps() {
        #expect(HostPrivacyHotkey.heldKeycapIDs(modifiers: [.control, .option], keyDown: false) == ["control", "option"])
        #expect(HostPrivacyHotkey.heldKeycapIDs(modifiers: [.command], keyDown: true) == ["command", "key"])
        #expect(HostPrivacyHotkey.heldKeycapIDs(modifiers: [], keyDown: false).isEmpty)
    }

    @Test
    func practiceLightsHeldCapsAndConfirmsOnlyTheExactChord() {
        let chord = HostPrivacyHotkey.defaultRelease
        var practice = HostPrivacyChordPractice()
        practice.flagsChanged([.control, .option], hotkey: chord)
        #expect(practice.lit == ["control", "option"])
        // P with a missing modifier lights P but explains instead of entering.
        #expect(practice.keyDown(chord.keyCode, modifiers: [.control, .option], isRepeat: false, hotkey: chord) == .wrongModifiers)
        #expect(practice.lit == ["control", "option", "key"])
        practice.keyUp(chord.keyCode, modifiers: [.control, .option], hotkey: chord)
        practice.flagsChanged([.control, .option, .command, .shift], hotkey: chord)
        #expect(practice.lit == ["control", "option", "command"]) // shift is not part of the chord
        #expect(practice.keyDown(chord.keyCode, modifiers: [.control, .option, .command], isRepeat: false, hotkey: chord) == .confirm)
        #expect(practice.keyDown(chord.keyCode, modifiers: [.control, .option, .command], isRepeat: true, hotkey: chord) == .none)
        #expect(practice.keyDown(0, modifiers: [], isRepeat: false, hotkey: chord) == .none)
        practice.reset()
        #expect(practice.lit.isEmpty)
    }

    @Test
    func releaseChordCanNeverBeTheEnterChord() {
        #expect(HostPrivacyHotkey.defaultRelease.isAcceptableRelease)
        #expect(!HostLocalPrivacyEnterHotkey.hotkey.isAcceptableRelease)
        #expect(!HostPrivacyHotkey(keyCode: 35, modifiers: [.option]).isAcceptableRelease)
        #expect(HostPrivacyHotkey.releaseRejection(chinese: true).contains("⌃⌥L"))
    }

    @Test
    func countdownNeverShowsZeroAndFollowsTheEndDate() {
        let end = Date(timeIntervalSince1970: 100)
        #expect(HostLocalPrivacyIntroView.remaining(until: end, now: Date(timeIntervalSince1970: 90), seconds: 10) == 10)
        #expect(HostLocalPrivacyIntroView.remaining(until: end, now: Date(timeIntervalSince1970: 95.5), seconds: 10) == 5)
        #expect(HostLocalPrivacyIntroView.remaining(until: end, now: Date(timeIntervalSince1970: 101), seconds: 10) == 1)
    }

    @Test
    func onlyRealPressesCountAsSomeoneTryingTheMac() {
        #expect(HostLocalPrivacyInputFilter.isFiddle(.keyDown))
        #expect(HostLocalPrivacyInputFilter.isFiddle(.leftMouseDown))
        #expect(HostLocalPrivacyInputFilter.isFiddle(.scrollWheel))
        #expect(!HostLocalPrivacyInputFilter.isFiddle(.mouseMoved))
        #expect(!HostLocalPrivacyInputFilter.isFiddle(.keyUp))
        #expect(HostLocalPrivacyCover.lockedNotice(locale: "zh-Hans") == ("键盘鼠标已锁定", "可在手机上的 Nexting 解除防窥"))
        #expect(HostLocalPrivacyCover.presenceFeatures().isEmpty) // no covers in the test process
    }

    @Test
    func theDefaultChordAlwaysReleasesToo() {
        let custom = HostPrivacyHotkey(keyCode: 31, modifiers: [.control, .command])
        let chords = HostLocalPrivacyInputFilter.releaseChords(configured: custom)
        #expect(chords == [custom, .defaultRelease])
        #expect(HostLocalPrivacyInputFilter.releaseChords(configured: .defaultRelease) == [.defaultRelease])
        let defaultChord = HostPrivacyHotkey.defaultRelease
        #expect(HostLocalPrivacyInputFilter.decide(
            type: CGEventType.keyDown.rawValue, sourcePID: 0, keyCode: defaultChord.keyCode,
            modifiers: defaultChord.modifiers, isRepeat: false, releases: chords) == .release)
    }

    @Test
    func coverLevelGuardIgnoresBothCoverKinds() {
        #expect(HostPrivacyCoverShield.coverTitles.contains(HostLocalPrivacyCover.windowTitle))
        #expect(HostPrivacyCoverShield.coverTitles.contains("Nexting Privacy"))
    }

    /// An opaque cover would mark every window under it occluded, so apps
    /// nap and stop painting while Agents work behind it.
    @Test @MainActor
    func coverIsBlackButNeverAnOccluder() {
        let panel = HostPrivacyCoverShield.makePanel(frame: NSRect(x: 0, y: 0, width: 10, height: 10), title: "Nexting Privacy")
        #expect(!panel.isOpaque)
        let alpha = panel.backgroundColor.alphaComponent
        #expect(alpha < 1 && alpha >= 0.999)
        #expect(panel.backgroundColor.usingColorSpace(.deviceRGB)?.redComponent == 0)
        #expect(panel.ignoresMouseEvents)
    }
#endif
