import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteKeyboardPictureLift")
struct RemoteKeyboardPictureLiftTests {
    private let canvas = RemoteSize(width: 400, height: 800)
    private let desktop = RemoteSize(width: 1600, height: 900)
    private let insets = RemoteViewportSafeInsets(top: 8, bottom: 400)

    @Test
    func cursorAndItsContextAlreadyVisibleKeepOriginalViewport() {
        let state = RemoteViewportState(scale: 3, offset: .init(x: 10, y: -10))
        for y in [28.0, 100, 344] {
            let displayed = RemoteKeyboardPictureLift.reveal(viewport: state,
                canvas: canvas, remotePixels: desktop, cursorY: y, safeInsets: insets)
            #expect(displayed == state)
        }
    }

    @Test
    func liftsOnlyTheRequiredDistanceAndStopsAtDesktopBottom() {
        let state = RemoteViewportState(scale: 3, offset: .init(x: 0, y: -100))
        let lifted = RemoteKeyboardPictureLift.reveal(viewport: state,
            canvas: canvas, remotePixels: desktop, cursorY: 360, safeInsets: insets)
        #expect(lifted.offset.y == -116)
        let clamped = RemoteKeyboardPictureLift.reveal(viewport: state,
            canvas: canvas, remotePixels: desktop, cursorY: 750, safeInsets: insets)
        #expect(clamped.offset.y == -337.5)
    }

    @Test
    func menuBarCursorAboveSafeAreaMovesDownByTheMinimum() {
        let state = RemoteViewportState(scale: 4, offset: .init(x: 0, y: -25))
        let revealed = RemoteKeyboardPictureLift.reveal(viewport: state,
            canvas: canvas, remotePixels: desktop, cursorY: 12, safeInsets: insets)
        #expect(revealed.offset.y == -9)
    }

    @Test
    func invisibleCursorRevealsDesktopBottomWithoutChangingFit() {
        let lifted = RemoteKeyboardPictureLift.reveal(viewport: .init(),
            canvas: canvas, remotePixels: desktop, cursorY: nil, safeInsets: insets)
        #expect(lifted.scale == 1)
        #expect(lifted.offset.y == -112.5)
        let alreadyVisible = RemoteKeyboardPictureLift.reveal(viewport: lifted,
            canvas: canvas, remotePixels: desktop, cursorY: nil, safeInsets: insets)
        #expect(alreadyVisible == lifted)
    }

    @Test
    func snapshotRestoresOnlyUntilManualAdjustment() {
        let original = RemoteViewportState(scale: 2, offset: .init(x: 40, y: 10))
        let lifted = RemoteViewportState(scale: 2, offset: .init(x: 40, y: -80))
        var state = RemoteKeyboardViewportRestoration()
        state.begin(with: original)
        state.begin(with: lifted)
        #expect(state.end(current: lifted) == original)
        state.begin(with: original)
        state.noteUserAdjustment()
        #expect(state.end(current: lifted) == lifted)
        #expect(state.end(current: original) == original)
    }

    @Test
    func hiddenKeyboardDoesNotReserveAccessoryHeight() {
        #expect(RemoteKeyboardPictureLift.coveredFromBottom(keyboardLift: 300, chromeHeight: 44) == 344)
        #expect(RemoteKeyboardPictureLift.coveredFromBottom(keyboardLift: 0, chromeHeight: 44) == 0)
    }
}
