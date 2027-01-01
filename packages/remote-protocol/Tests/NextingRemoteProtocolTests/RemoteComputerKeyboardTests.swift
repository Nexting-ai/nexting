import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteComputerKeyboard")
struct RemoteComputerKeyboardTests {
    @Test
    func targetModifierNamesKeepTheHostsPhysicalKeyMapping() {
        let mac = RemoteComputerKeyboard.modifierKeys(for: .macOS)
        let windows = RemoteComputerKeyboard.modifierKeys(for: .windows)
        let linux = RemoteComputerKeyboard.modifierKeys(for: .linux)
        let unknown = RemoteComputerKeyboard.modifierKeys(for: .unknown)
        #expect(mac.map(\.label) == ["Control", "Shift", "Option", "⌘"])
        #expect(windows.map(\.label) == ["Ctrl", "Shift", "Alt", "Win"])
        #expect(linux.map(\.label) == ["Ctrl", "Shift", "Alt", "Meta"])
        #expect(unknown.map(\.label) == ["Ctrl", "Shift", "Alt", "Meta"])
        for keys in [mac, windows, linux, unknown] {
            #expect(keys.map(\.keyCode) == [59, 56, 58, 55])
            #expect(keys.map(\.stickyModifier) == [.control, .shift, .option, .command])
        }
    }

    @Test
    func commonShortcutsUseTheTargetsModifierRatherThanSwappingControlAndCommand() {
        let cases: [(RemoteTargetPlatform, String, UInt16, UInt16)] = [
            (.windows, "Ctrl", 8, 2),
            (.windows, "Alt", 48, 4),
            (.windows, "Win", 15, 8),
            (.macOS, "⌘", 8, 8),
            (.macOS, "⌘", 48, 8),
            (.macOS, "Control", 8, 2),
        ]
        for (platform, label, code, rawModifier) in cases {
            let keys = RemoteComputerKeyboard.letterPageRows.flatMap { $0 }
                + RemoteComputerKeyboard.functionPageRows(for: platform).flatMap { $0 }
            let key = keys.first { $0.keyCode == code && !$0.label.isEmpty }!
            let modifier = RemoteComputerKeyboard.modifierKeys(for: platform).first { $0.label == label }!
            var chord = RemoteComputerKeyboardChordState()
            chord.toggleModifier(modifier.stickyModifier!)
            var mapper = RemoteControllerGestureMapper()
            let events = mapper.physicalKey(keyCode: key.keyCode, modifiers: chord.modifiers, isDown: true)
            #expect(events.first?.keyCode == code)
            #expect(events.first?.modifiers.rawValue == rawModifier)
            chord.consumeAfterCharacter()
            #expect(chord.modifiers.isEmpty)
        }
    }

    @Test
    func targetDeleteAndSpecialKeyLabelsMatchWhatWillBeInjected() {
        let mac = RemoteComputerKeyboard.functionPageRows(for: .macOS).flatMap { $0 }
        let windows = RemoteComputerKeyboard.functionPageRows(for: .windows).flatMap { $0 }
        let linux = RemoteComputerKeyboard.functionPageRows(for: .linux).flatMap { $0 }
        #expect(mac.first { $0.label == "Del" }?.keyCode == 51)
        #expect(windows.first { $0.label == "Del" }?.keyCode == 117)
        #expect(linux.first { $0.label == "Del" }?.keyCode == 117)
        #expect(mac.first { $0.label == "Help" }?.keyCode == 114)
        #expect(windows.first { $0.label == "Ins" }?.keyCode == 114)
        #expect(linux.first { $0.label == "Ins" }?.keyCode == 114)
        #expect(RemoteComputerKeyboard.letterPageRows.flatMap { $0 }.first { $0.id == "delete" }?.keyCode == 51)
        for keys in [mac, windows, linux] {
            #expect(keys.first { $0.label == "F13" }?.keyCode == 105)
            #expect(keys.first { $0.label == "F14" }?.keyCode == 107)
            #expect(keys.first { $0.label == "F15" }?.keyCode == 113)
            #expect(!keys.contains { ["PrtScr", "ScrLK", "Pause"].contains($0.label) })
        }
        #expect(RemoteComputerKeyboard.letterPageRows.flatMap { $0 }.first { $0.label == "-" }?.shiftLabel == "_")
    }

    @Test
    func functionPageHasEscFKeysAndNavigation() {
        let labels = RemoteComputerKeyboard.functionPageRows
            .flatMap { $0.map(\.label) }
        #expect(labels.contains("Esc"))
        #expect(labels.contains("F11"))
        #expect(labels.contains("Home"))
        #expect(labels.contains("Del"))
        let codes = RemoteComputerKeyboard.functionPageRows.flatMap { $0.map(\.keyCode) }
        #expect(codes.contains(RemoteMacKeyCode.f11))
    }

    @Test
    func everyVisibleKeyHasAnInjectableMacKeyCode() {
        let keys = RemoteComputerKeyboard.modifierKeys
            + RemoteComputerKeyboard.letterPageRows.flatMap { $0 }
            + RemoteComputerKeyboard.functionPageRows.flatMap { $0 }
        let visible = keys.filter { !$0.label.isEmpty }

        // Key code 0 is the valid macOS code for A; only the layout spacer
        // is allowed to have an empty label.
        #expect(visible.allSatisfy { $0.keyCode <= RemoteMacKeyCode.upArrow })
        #expect(keys.filter { $0.label.isEmpty }.allSatisfy { $0.id.hasPrefix("blank-") })
        #expect(Set(visible.map(\.id)).count == visible.count)
    }

    @Test
    func delUsesTheNormalDeleteAction() {
        let del = RemoteComputerKeyboard.functionPageRows
            .flatMap { $0 }
            .first { $0.id == "fwd-del" }

        #expect(del?.keyCode == RemoteMacKeyCode.delete)
        #expect(del?.sendsFunctionBit == false)
    }

    @Test
    func everyNonModifierKeyEmitsDownAndUpEvents() {
        let keys = RemoteComputerKeyboard.letterPageRows.flatMap { $0 }
            + RemoteComputerKeyboard.functionPageRows.flatMap { $0 }
        var mapper = RemoteControllerGestureMapper()

        for key in keys where !key.label.isEmpty {
            let modifiers: RemoteKeyModifiers = key.sendsFunctionBit ? [.function] : []
            let down = mapper.physicalKey(
                keyCode: key.keyCode,
                modifiers: modifiers,
                isDown: true
            )
            let up = mapper.physicalKey(
                keyCode: key.keyCode,
                modifiers: modifiers,
                isDown: false
            )

            #expect(down.count == 1)
            #expect(up.count == 1)
            #expect(down.first?.kind == .keyboard)
            #expect(up.first?.kind == .keyboard)
            #expect(down.first?.keyCode == key.keyCode)
            #expect(up.first?.keyCode == key.keyCode)
            #expect(down.first?.isDown == true)
            #expect(up.first?.isDown == false)
        }
    }

    @Test
    func letterPageHasSymbolsNumbersAndQwerty() {
        let labels = RemoteComputerKeyboard.letterPageRows
            .flatMap { $0.map(\.label) }
        #expect(labels.contains("Q"))
        #expect(labels.contains("1"))
        #expect(labels.contains("Enter"))
        #expect(RemoteComputerKeyboard.key(for: "a")?.keyCode == 0)
    }

    @Test
    func comboModeKeepsControlShiftOptionAfterAKey() {
        var state = RemoteComputerKeyboardChordState()
        state.comboMode = true
        state.toggleModifier(.control)
        state.toggleModifier(.shift)
        state.toggleModifier(.option)
        state.consumeAfterCharacter()
        #expect(state.modifiers.contains(.control))
        #expect(state.modifiers.contains(.shift))
        #expect(state.modifiers.contains(.option))
    }

    @Test
    func oneShotModifiersClearAfterAKey() {
        var state = RemoteComputerKeyboardChordState()
        state.toggleModifier(.command)
        state.consumeAfterCharacter()
        #expect(state.modifiers.isEmpty)
    }

    @Test
    func modifierBarMatchesUULabels() {
        #expect(
            RemoteComputerKeyboard.modifierKeys.map(\.label)
                == ["Control", "Shift", "Option", "⌘"]
        )
        let allSticky = RemoteComputerKeyboard.modifierKeys.allSatisfy {
            $0.isStickyModifier
        }
        #expect(allSticky)
    }

    @Test
    func englishMacKeyboardWrapsInTheOld108PointCell() {
        let title = RemoteKeyboardHeaderCopy.title(for: .computer, chinese: false, platform: .macOS)
        #expect(title == "Mac Keyboard")
        #expect(
            RemoteKeyboardHeaderLayout.wouldWrap(
                title,
                in: RemoteKeyboardHeaderLayout.wrappingCellWidth
            )
        )
    }

    @Test
    func chineseComputerTitleFitsTheOldCell() {
        let title = RemoteKeyboardHeaderCopy.title(for: .computer, chinese: true, platform: .macOS)
        #expect(title == "电脑键盘")
        #expect(
            !RemoteKeyboardHeaderLayout.wouldWrap(
                title,
                in: RemoteKeyboardHeaderLayout.wrappingCellWidth
            )
        )
    }

    @Test
    func computerTitleNamesTheMacOnlyForMacTargets() {
        let english = { (platform: RemoteTargetPlatform) in
            RemoteKeyboardHeaderCopy.title(for: .computer, chinese: false, platform: platform)
        }
        #expect(english(.macOS) == "Mac Keyboard")
        #expect(english(.windows) == "PC Keyboard")
        #expect(english(.linux) == "PC Keyboard")
        #expect(english(.unknown) == "Keyboard")
        for platform in [RemoteTargetPlatform.macOS, .windows, .linux, .unknown] {
            #expect(RemoteKeyboardHeaderCopy.title(for: .computer, chinese: true, platform: platform) == "电脑键盘")
            #expect(RemoteKeyboardHeaderCopy.title(for: .ime, chinese: false, platform: platform) == "IME")
        }
    }
}
