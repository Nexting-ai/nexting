import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteControllerTextInput")
struct RemoteControllerTextInputTests {
    @Test
    func keyboardLayoutKeepsPhysicalKeys() {
        #expect(
            RemoteControllerKeyRouting.route(
                modifiers: [],
                inputSourceIsInputMethod: false,
                hasMarkedText: false
            ) == .physical
        )
    }

    @Test
    func inputMethodRoutesPlainKeysThroughControllerIME() {
        #expect(
            RemoteControllerKeyRouting.route(
                modifiers: [.shift],
                inputSourceIsInputMethod: true,
                hasMarkedText: false
            ) == .inputMethod
        )
    }

    @Test
    func commandAndControlShortcutsStayPhysicalUnderIME() {
        for modifiers: RemoteKeyModifiers in [[.command], [.control], [.command, .shift]] {
            #expect(
                RemoteControllerKeyRouting.route(
                    modifiers: modifiers,
                    inputSourceIsInputMethod: true,
                    hasMarkedText: false
                ) == .physical
            )
        }
    }

    @Test
    func openCompositionOwnsEveryKey() {
        #expect(
            RemoteControllerKeyRouting.route(
                modifiers: [.control],
                inputSourceIsInputMethod: false,
                hasMarkedText: true
            ) == .inputMethod
        )
    }
}
