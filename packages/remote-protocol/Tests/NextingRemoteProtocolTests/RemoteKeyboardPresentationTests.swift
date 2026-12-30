import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteKeyboardPresentation")
struct RemoteKeyboardPresentationTests {
    private typealias Policy = RemoteKeyboardPresentation

    @Test
    func floatingControlsStayHiddenAcrossKeyboardTabsAndReturnOnDismissal() {
        var state = Policy()
        #expect(state.showsFloatingControls)
        state.open()
        #expect(!state.showsFloatingControls)
        state.select(.computer)
        state.systemKeyboard(visible: false)
        #expect(!state.showsFloatingControls)
        state.select(.ime)
        #expect(!state.showsFloatingControls)
        state.systemKeyboard(visible: true)
        state.systemKeyboard(visible: false)
        #expect(state.showsFloatingControls)
        state.open()
        state.select(.computer)
        state.close()
        #expect(state.showsFloatingControls)
        state.open()
        state.captureFocusLost(request: state.imeRequest)
        #expect(state.showsFloatingControls)
    }

    @Test
    func startsClosedAndOpensOnlyFromTheUser() {
        var state = Policy()
        #expect(!state.isOpen)
        #expect(!state.wantsIme)
        state.toggleFromUser()
        #expect(state.wantsIme)
        #expect(state.imeRequest == 1)
        state.toggleFromUser()
        #expect(!state.isOpen)
        #expect(state.imeRequest == 1)
    }

    @Test
    func bridgeFocusesOncePerUserRequest() {
        // The reported bug: every re-render re-asserted focus while the
        // capture view was unfocused, so the keyboard popped back up.
        #expect(
            Policy.captureCommand(
                wantsIme: true, request: 1, handledRequest: 0, captureFocused: false
            ) == .focus(request: 1)
        )
        #expect(
            Policy.captureCommand(
                wantsIme: true, request: 1, handledRequest: 1, captureFocused: false
            ) == .none
        )
        #expect(
            Policy.captureCommand(
                wantsIme: false, request: 1, handledRequest: 1, captureFocused: true
            ) == .release
        )
        #expect(
            Policy.captureCommand(
                wantsIme: false, request: 1, handledRequest: 1, captureFocused: false
            ) == .none
        )
    }

    @Test
    func systemKeyboardHideClosesOnlyAfterItWasShown() {
        var state = Policy()
        state.open()
        // Before the keyboard animates in there is no overlap yet.
        state.systemKeyboard(visible: false)
        #expect(state.isOpen)
        state.systemKeyboard(visible: true)
        state.systemKeyboard(visible: false)
        #expect(!state.isOpen)
        #expect(state.surface == .ime)
    }

    @Test
    func computerSurfaceIgnoresTheSystemKeyboard() {
        var state = Policy()
        state.open()
        state.systemKeyboard(visible: true)
        state.select(.computer)
        #expect(!state.wantsIme)
        state.systemKeyboard(visible: false)
        #expect(state.isOpen)
        #expect(state.surface == .computer)
        state.captureFocusLost(request: state.imeRequest)
        #expect(state.isOpen)
    }

    @Test
    func choosingImeAgainIsAnExplicitRequest() {
        var state = Policy()
        state.open()
        state.select(.computer)
        let before = state.imeRequest
        state.select(.ime)
        #expect(state.wantsIme)
        #expect(state.imeRequest == before + 1)
    }

    @Test
    func lostFocusClosesUnlessANewerRequestExists() {
        var state = Policy()
        state.open()
        let first = state.imeRequest
        state.captureFocusLost(request: first)
        #expect(!state.isOpen)

        state.open()
        state.captureFocusLost(request: first)
        #expect(state.isOpen, "a stale focus loss must not close a newer opening")
    }

    @Test
    func leavingTheForegroundClosesAnySurface() {
        var state = Policy()
        state.open()
        state.select(.computer)
        state.leftForeground()
        #expect(!state.isOpen)
        #expect(state.surface == .ime)
        // Nothing in the state re-requests the keyboard on return.
        #expect(
            Policy.captureCommand(
                wantsIme: state.wantsIme, request: state.imeRequest,
                handledRequest: state.imeRequest, captureFocused: false
            ) == .none
        )
    }
}
