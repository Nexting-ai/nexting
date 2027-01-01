import Testing

@testable import NextingRemoteProtocol

@Suite("Remote control polish")
struct RemoteControlPolishTests {
    @Test
    func keyboardChromeSubtractsTheAlreadyReservedBottomSafeArea() {
        #expect(
            RemoteKeyboardOverlap.chromeLift(
                keyboardOverlap: 379,
                bottomSafeArea: 34
            ) == 345
        )
        #expect(
            RemoteKeyboardOverlap.chromeLift(
                keyboardOverlap: 20,
                bottomSafeArea: 34
            ) == 0
        )
    }

    @Test
    func displayControlEmbedsOnlyTheCurrentMacOrderedOrdinal() {
        #expect(
            RemoteControlChromeCatalog.displayIndicator(
                displays: [],
                activeDisplayId: nil
            ) == .init(ordinal: 1, label: "1")
        )

        let displays = [
            display("main", main: true),
            display("right", main: false),
            display("left", main: false),
        ]
        #expect(
            RemoteControlChromeCatalog.displayIndicator(
                displays: displays,
                activeDisplayId: "right"
            ) == .init(ordinal: 2, label: "2")
        )
        #expect(
            RemoteControlChromeCatalog.displayIndicator(
                displays: displays,
                activeDisplayId: "unknown"
            ) == .init(ordinal: 1, label: "1")
        )
        #expect(
            RemoteControlChromeCatalog.displayBadgeAnchor == .bottomTrailing
        )
        #expect(
            RemoteControlChromeCatalog.displayBadgeFontSize(buttonSide: 42) >= 12
        )
        #expect(
            RemoteControlChromeCatalog.occupiedButtonCount(displayCount: 3)
                == 4
        )
    }

    @Test
    func transientPanelsAreExclusiveAndDismissOnOutsideTap() {
        var state = RemoteControlPanelState()
        state.toggle(.display)
        #expect(state.presented == .display)
        state.toggle(.mode)
        #expect(state.presented == .mode)
        state.dismiss()
        #expect(state.presented == nil)
    }

    @Test
    func evenOneMacDisplayIsReportedForStableNumbering() {
        #expect(!RemoteDisplayReportPolicy.shouldReport(displayCount: 0))
        #expect(RemoteDisplayReportPolicy.shouldReport(displayCount: 1))
        #expect(RemoteDisplayReportPolicy.shouldReport(displayCount: 3))
    }

    private func display(_ id: String, main: Bool) -> RemoteDisplayInfo {
        .init(
            id: id,
            frameX: 0,
            frameY: 0,
            frameWidth: 1_512,
            frameHeight: 982,
            pixelWidth: 3_024,
            pixelHeight: 1_964,
            isMain: main
        )
    }
}
