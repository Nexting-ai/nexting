import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteControlChromeCatalog")
struct RemoteControlChromeCatalogTests {
    @Test
    func sessionChromeDoesNotIncludeASecondDisconnect() {
        #expect(RemoteControlChromeCatalog.includesDisconnect == false)
        #expect(
            RemoteControlChromeCatalog.items(displayCount: 2) == [
                .mode,
                .keyboard,
                .voice,
                .display,
            ]
        )
    }

    @Test
    func displayMenuOwnsDesktopAndMissionControl() {
        #expect(
            RemoteControlChromeCatalog.displayMenuActions == [
                .showDesktop,
                .missionControl,
            ]
        )
        #expect(
            RemoteControlChromeCatalog.items(displayCount: 1).contains(.display)
        )
        #expect(
            !RemoteControlChromeCatalog.items(displayCount: 2).contains(
                .showDesktop
            )
        )
        #expect(
            !RemoteControlChromeCatalog.items(displayCount: 2).contains(
                .missionControl
            )
        )
        #expect(
            RemoteControlChromeCatalog.items(displayCount: 2)
                == [
                    .mode,
                    .keyboard,
                    .voice,
                    .display,
                ]
        )
    }

    @Test
    func modeSymbolsMatchTheDisplayLineIcon() {
        #expect(
            RemoteControlChromeCatalog.modeSymbol(isTrackpad: true)
                == "computermouse"
        )
        #expect(
            RemoteControlChromeCatalog.modeSymbol(isTrackpad: false)
                == "hand.point.up.left"
        )
        #expect(RemoteControlChromeCatalog.displaySymbol == "display")
    }
}
