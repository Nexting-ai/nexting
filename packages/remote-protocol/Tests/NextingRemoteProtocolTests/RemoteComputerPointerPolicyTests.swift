import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func computerPointerMapsFittedClickToRemotePixels() {
    let remote = RemoteComputerAbsolutePointerPolicy.remotePoint(
        viewPoint: .init(x: 200, y: 200),
        viewport: .init(width: 400, height: 400),
        remotePixels: .init(width: 400, height: 200)
    )
    #expect(remote == RemotePoint(x: 200, y: 100))
}

@Test
func computerPointerIgnoresLetterboxClicks() {
    let miss = RemoteComputerAbsolutePointerPolicy.remotePoint(
        viewPoint: .init(x: 200, y: 40),
        viewport: .init(width: 400, height: 400),
        remotePixels: .init(width: 400, height: 200)
    )
    #expect(miss == nil)
}

@Test
func computerPointerCenterOfMatchingViewportHitsCenter() {
    let remote = RemoteComputerAbsolutePointerPolicy.remotePoint(
        viewPoint: .init(x: 960, y: 540),
        viewport: .init(width: 1_920, height: 1_080),
        remotePixels: .init(width: 1_920, height: 1_080)
    )
    #expect(remote == RemotePoint(x: 960, y: 540))
}

@Test
func computerLocalShortcutsStayOnThisMac() {
    #expect(
        RemoteComputerLocalShortcutPolicy.shouldKeepLocal(
            keyCode: 12,
            modifiers: .command
        )
    )
    #expect(
        RemoteComputerLocalShortcutPolicy.shouldKeepLocal(
            keyCode: 13,
            modifiers: .command
        )
    )
    #expect(
        !RemoteComputerLocalShortcutPolicy.shouldKeepLocal(
            keyCode: RemoteMacKeyCode.returnKey,
            modifiers: []
        )
    )
}
