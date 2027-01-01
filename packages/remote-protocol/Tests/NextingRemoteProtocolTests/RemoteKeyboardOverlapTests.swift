import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteKeyboardOverlap")
struct RemoteKeyboardOverlapTests {
    @Test
    func landscapeComputerKeyboardLeavesDesktopAboveItsHeader() {
        let panel = RemoteKeyboardOverlap.computerPanelHeight(containerHeight: 354, reservedChromeHeight: 66)
        #expect(354 - panel - 54 >= 80)

        let phoneLandscape = RemoteKeyboardOverlap.computerPanelHeight(containerHeight: 390, reservedChromeHeight: 56)
        #expect(abs(phoneLandscape - 214.5) < 0.001)
        #expect(390 - phoneLandscape - 44 >= 131)
    }
    @Test
    func computerKeyboardLeavesControlsVisibleOnShortCanvases() {
        for (height, chrome) in [(300.0, 134.0), (354, 134), (390, 134), (354, 192), (844, 134)] {
            let panel = RemoteKeyboardOverlap.computerPanelHeight(
                containerHeight: height, reservedChromeHeight: chrome)
            #expect(panel > 0)
            #expect(panel <= 324)
            #expect(panel + chrome <= height)
        }
        #expect(RemoteKeyboardOverlap.computerPanelHeight(
            containerHeight: 844, reservedChromeHeight: 134) == 324)
    }

    @Test
    func prelayoutAndInvalidSizesDoNotProduceAnOffscreenPanel() {
        #expect(RemoteKeyboardOverlap.computerPanelHeight(
            containerHeight: 0, reservedChromeHeight: 134) == 0)
        #expect(RemoteKeyboardOverlap.computerPanelHeight(
            containerHeight: 100, reservedChromeHeight: 134) == 0)
        #expect(RemoteKeyboardOverlap.computerPanelHeight(
            containerHeight: .nan, reservedChromeHeight: 134) == 0)
    }

    @Test
    func canvasLocalOverlapDoesNotSubtractTheSafeAreaAgain() {
        // A keyboard starting at window y=508 overlaps a canvas ending at
        // y=810 by 302pt. Lifting that local canvas by 302 meets the keyboard.
        let lift = RemoteKeyboardOverlap.chromeLift(keyboardOverlap: 810 - 508, bottomSafeArea: 0)
        #expect(810 - lift == 508)
    }

    @Test
    func dockedKeyboardLiftsChromeByOverlapOnly() {
        #expect(
            RemoteKeyboardOverlap.height(
                keyboardMinY: 508,
                containerHeight: 844
            ) == 336
        )
    }

    @Test
    func dismissedKeyboardDoesNotLiftChrome() {
        #expect(
            RemoteKeyboardOverlap.height(
                keyboardMinY: 844,
                containerHeight: 844
            ) == 0
        )
    }

    @Test
    func fullWindowFrameDoesNotPinChromeToTheTop() {
        let height = RemoteKeyboardOverlap.height(
            keyboardMinY: 0,
            containerHeight: 844
        )
        #expect(height > 0)
        #expect(height <= 844 * 0.55)
        #expect(844 - height > 200)
    }
}
