import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteVoiceSendChrome")
struct RemoteVoiceSendChromeTests {
    @Test
    func sendStaysHiddenUntilTheMicrophoneIsPressed() {
        var chrome = RemoteVoiceSendChromeState()
        #expect(!chrome.isVisible)
        #expect(
            !RemoteVoiceSendChromePolicy.canSubmit(
                visible: chrome.isVisible,
                canAcceptInput: true
            )
        )
    }

    @Test
    func firstMicPressRevealsSendForTheRestOfTheSession() {
        var chrome = RemoteVoiceSendChromeState()
        chrome.noteMicPressBegan()
        #expect(chrome.isVisible)
        chrome.noteMicPressBegan()
        #expect(chrome.isVisible)
        chrome.noteVoiceReleased()
        #expect(chrome.isVisible)
        #expect(
            RemoteVoiceSendChromePolicy.canSubmit(
                visible: chrome.isVisible,
                canAcceptInput: true
            )
        )
    }

    @Test
    func displaySwitchDoesNotHideOrResetSend() {
        var chrome = RemoteVoiceSendChromeState()
        chrome.noteMicPressBegan()
        chrome.noteDisplaySwitchBegan()
        #expect(chrome.isVisible)
        chrome.noteDisplaySwitchEnded()
        #expect(chrome.isVisible)
        #expect(!RemoteVoiceSendChromePolicy.shouldHideOnDisplaySwitch)
        #expect(
            !RemoteVoiceSendChromePolicy.canSubmit(
                visible: true,
                canAcceptInput: false
            ),
            "Chip stays, but Return waits until the new display is live"
        )
    }

    @Test
    func keyboardAndModeChangesDoNotHideSend() {
        var chrome = RemoteVoiceSendChromeState()
        chrome.noteMicPressBegan()
        chrome.noteKeyboardPresented()
        chrome.noteInteractionModeChanged()
        #expect(chrome.isVisible)
    }

    @Test
    func sendSitsAboveTheMicrophoneItem() {
        let items = RemoteControlChromeCatalog.items(displayCount: 2)
        #expect(items.firstIndex(of: .voice) == 2)
    }

    @Test
    func leavingRemoteControlHidesSend() {
        var chrome = RemoteVoiceSendChromeState()
        chrome.noteMicPressBegan()
        chrome.resetForSessionEnd()
        #expect(!chrome.isVisible)
        #expect(RemoteVoiceSendChromePolicy.shouldHideOnSessionEnd)
    }

    @Test
    func deliveredVoiceTextRevealsSend() {
        var chrome = RemoteVoiceSendChromeState()
        #expect(!chrome.isVisible)
        chrome.noteTextDelivered()
        #expect(chrome.isVisible)
    }
}
