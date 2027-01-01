import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteControlChromeLayout")
struct RemoteControlChromeLayoutTests {
    @Test
    func portraitPhoneFitsEightButtonsAndDivider() {
        let phones: [Double] = [375, 390, 393, 402, 430, 440]
        for width in phones {
            let available = width - 24
            let metrics = RemoteControlChromeLayout.metrics(
                availableLength: available,
                buttonCount: 8,
                includesDivider: true
            )
            #expect(
                metrics.occupiedLength(buttonCount: 8, includesDivider: true)
                    <= available,
                "chrome overflowed \(width)pt portrait"
            )
            #expect(metrics.buttonSide >= 34)
        }
    }

    @Test
    func usesComfortableSizeWhenThereIsRoom() {
        let metrics = RemoteControlChromeLayout.metrics(
            availableLength: 768,
            buttonCount: 8,
            includesDivider: true
        )
        #expect(metrics.buttonSide == 42)
        #expect(metrics.spacing == 10)
        #expect(metrics.tracks == 1)
    }

    @Test
    func wrapsToTwoTracksBeforeShrinkingBelowCompact() {
        let metrics = RemoteControlChromeLayout.metrics(
            availableLength: 351,
            buttonCount: 8,
            includesDivider: true
        )
        #expect(metrics.tracks == 2)
        #expect(metrics.buttonSide >= 36)
        #expect(
            metrics.occupiedLength(buttonCount: 8, includesDivider: true) <= 351
        )
    }

    @Test
    func landscapePhoneFitsVerticalBar() {
        let metrics = RemoteControlChromeLayout.metrics(
            availableLength: 320,
            buttonCount: 8,
            includesDivider: true
        )
        #expect(
            metrics.occupiedLength(buttonCount: 8, includesDivider: true) <= 320
        )
        #expect(metrics.buttonSide >= 34)
    }

    @Test
    func sevenButtonsWithoutDisplaySwitcherFitSingleCompactRow() {
        let metrics = RemoteControlChromeLayout.metrics(
            availableLength: 366,
            buttonCount: 7,
            includesDivider: true
        )
        #expect(metrics.tracks == 1)
        #expect(
            metrics.occupiedLength(buttonCount: 7, includesDivider: true) <= 366
        )
    }
}
