import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteViewport")
struct RemoteViewportTests {
    private let viewport = RemoteSize(width: 390, height: 844)
    private let remote = RemoteSize(width: 1_920, height: 1_080)

    @Test
    func anchoredZoomKeepsTheRemotePixelUnderThePinchCenter() {
        var state = RemoteViewportState()
        let anchor = RemotePoint(x: 120, y: 422)
        let before = state.remotePoint(
            for: anchor,
            viewport: viewport,
            remotePixels: remote
        )

        state.zoom(
            to: 2,
            anchor: anchor,
            viewport: viewport,
            remotePixels: remote
        )

        let after = state.remotePoint(
            for: anchor,
            viewport: viewport,
            remotePixels: remote
        )
        #expect(abs(before.x - after.x) < 0.001)
        #expect(abs(before.y - after.y) < 0.001)
    }

    @Test
    func remoteDeltaMatchesTheFittedPicture() {
        let state = RemoteViewportState()
        let fit = min(390.0 / 1_920.0, 844.0 / 1_080.0)
        let delta = state.remoteDelta(
            viewDx: fit * 100,
            viewDy: 0,
            viewport: viewport,
            remotePixels: remote
        )
        #expect(abs(delta.dx - 100) < 0.001)
        #expect(abs(delta.dy) < 0.001)
    }

    @Test
    func scaleClampsToTheApprovedRange() {
        var state = RemoteViewportState()

        state.zoom(
            to: 0.25,
            anchor: .init(x: 195, y: 422),
            viewport: viewport,
            remotePixels: remote
        )
        #expect(state.scale == 1)

        state.zoom(
            to: 8,
            anchor: .init(x: 195, y: 422),
            viewport: viewport,
            remotePixels: remote
        )
        #expect(state.scale == 5)
    }

    @Test
    func panClampsToScaledContentAndKeepsLetterboxAxisCentered() {
        var state = RemoteViewportState()
        state.zoom(
            to: 2,
            anchor: .init(x: 195, y: 422),
            viewport: viewport,
            remotePixels: remote
        )
        state.pan(
            dx: 4_000,
            dy: -4_000,
            viewport: viewport,
            remotePixels: remote
        )

        let limit = state.offsetLimit(
            viewport: viewport,
            remotePixels: remote
        )
        #expect(state.offset.x == limit.x)
        #expect(state.offset.y == 0)
        #expect(limit.y == 0)
    }

    @Test
    func localTransformAndInverseTransformRoundTrip() {
        var state = RemoteViewportState()
        state.zoom(
            to: 4,
            anchor: .init(x: 80, y: 360),
            viewport: viewport,
            remotePixels: remote
        )
        state.pan(
            dx: -40,
            dy: 12,
            viewport: viewport,
            remotePixels: remote
        )
        let screenPoint = RemotePoint(x: 280, y: 510)
        let basePoint = state.untransformedPoint(
            screenPoint,
            viewport: viewport
        )
        let center = RemotePoint(
            x: viewport.width / 2,
            y: viewport.height / 2
        )
        let reconstructed = RemotePoint(
            x: center.x + state.scale * (basePoint.x - center.x) + state.offset.x,
            y: center.y + state.scale * (basePoint.y - center.y) + state.offset.y
        )

        #expect(abs(screenPoint.x - reconstructed.x) < 0.001)
        #expect(abs(screenPoint.y - reconstructed.y) < 0.001)
    }

    @Test
    func viewportMapsRemoteCursorThroughFitZoomAndPan() {
        var state = RemoteViewportState()
        state.zoom(
            to: 2,
            anchor: .init(x: 195, y: 422),
            viewport: viewport,
            remotePixels: remote
        )
        state.pan(
            dx: 30,
            dy: 0,
            viewport: viewport,
            remotePixels: remote
        )

        let local = state.viewportPoint(
            for: .init(x: 960, y: 540),
            viewport: viewport,
            remotePixels: remote
        )

        #expect(abs(local.x - 225) < 0.001)
        #expect(abs(local.y - 422) < 0.001)
    }

    @Test
    func remotePointUsesTheInverseViewportBeforeAspectFitMapping() {
        var state = RemoteViewportState()
        state.zoom(
            to: 3,
            anchor: .init(x: 110, y: 422),
            viewport: viewport,
            remotePixels: remote
        )
        state.pan(
            dx: 30,
            dy: 0,
            viewport: viewport,
            remotePixels: remote
        )
        let screenPoint = RemotePoint(x: 250, y: 430)
        let basePoint = state.untransformedPoint(
            screenPoint,
            viewport: viewport
        )
        let expected = RemoteDisplayTransform(
            remotePixels: remote,
            viewportPoints: viewport,
            contentMode: .fit
        ).remotePoint(for: basePoint)

        #expect(
            state.remotePoint(
                for: screenPoint,
                viewport: viewport,
                remotePixels: remote
            ) == expected
        )
    }

    @Test
    func resetReturnsToFitToScreen() {
        var state = RemoteViewportState(
            scale: 3,
            offset: .init(x: 30, y: -10)
        )

        state.reset()

        #expect(state == RemoteViewportState())
    }

    @Test
    func twoFingerRoleFreezesFromTheScaleAtGestureBegin() {
        #expect(RemoteTwoFingerPanRole(scaleAtBegan: 1, trackpad: false) == .remoteScroll)
        #expect(RemoteTwoFingerPanRole(scaleAtBegan: 1.01, trackpad: false) == .viewportPan)
    }

    @Test
    func trackpadTwoFingerSlideScrollsTheRemoteEvenWhenZoomed() {
        #expect(RemoteTwoFingerPanRole(scaleAtBegan: 1, trackpad: true) == .remoteScroll)
        #expect(RemoteTwoFingerPanRole(scaleAtBegan: 2.4, trackpad: true) == .remoteScroll)
    }

    private func zoomedState(
        remotePixels: RemoteSize? = nil
    ) -> RemoteViewportState {
        var state = RemoteViewportState()
        state.zoom(
            to: 2,
            anchor: .init(x: 195, y: 422),
            viewport: viewport,
            remotePixels: remotePixels ?? remote
        )
        return state
    }

    @Test
    func panToRevealKeepsPointsInsideBoundsUntouched() {
        var state = zoomedState()

        state.panToReveal(
            .init(x: 300, y: 400),
            viewport: viewport,
            remotePixels: remote
        )

        #expect(state.offset == .init(x: 0, y: 0))
    }

    @Test
    func panToRevealDragsByTheExactOverflowPastTheRightEdge() {
        var state = zoomedState()

        state.panToReveal(
            .init(x: 390 + 40, y: 400),
            viewport: viewport,
            remotePixels: remote
        )

        #expect(state.offset == .init(x: -40, y: 0))
    }

    @Test
    func edgeInsetBeginsFollowingBeforeTheCursorLeavesTheCanvas() {
        let portraitRemote = RemoteSize(width: 1_080, height: 1_920)
        var state = zoomedState(remotePixels: portraitRemote)

        state.panToReveal(
            .init(x: 370, y: 824),
            viewport: viewport,
            remotePixels: portraitRemote,
            edgeInset: 18
        )
        #expect(state.offset == .init(x: 0, y: 0))

        state.panToReveal(
            .init(x: 382, y: 836),
            viewport: viewport,
            remotePixels: portraitRemote,
            edgeInset: 18
        )
        #expect(state.offset == .init(x: -10, y: -10))
    }

    @Test
    func keyboardLetsThePointerRevealBothVerticalEdgesOfTheZoomedDesktop() {
        let canvas = RemoteSize(width: 400, height: 800)
        let desktop = RemoteSize(width: 1_600, height: 900)
        let keyboardCover = 400.0
        var state = RemoteViewportState(scale: 2, offset: .init(x: 0, y: -225))
        let top = RemotePoint(x: 800, y: 0)
        let bottom = RemotePoint(x: 800, y: 900)

        func screenPoint(_ point: RemotePoint) -> RemotePoint {
            state.displayedViewport(
                viewport: canvas, remotePixels: desktop, safeInsets: .init(bottom: keyboardCover)
            ).viewportPoint(for: point, viewport: canvas, remotePixels: desktop)
        }

        // At this zoom the desktop fits the full canvas vertically, but the
        // keyboard makes the usable area shorter than the desktop.
        #expect(state.offsetLimit(viewport: canvas, remotePixels: desktop).y == 0)
        #expect(screenPoint(top).y == -50)
        #expect(screenPoint(bottom).y == 400)

        let initialTop = screenPoint(top)
        state.panToReveal(
            initialTop, viewport: canvas, remotePixels: desktop,
            safeInsets: .init(bottom: keyboardCover), edgeInset: 18
        )
        #expect(screenPoint(top).y == 0)
        #expect(screenPoint(bottom).y == 450)

        let atBottom = screenPoint(.init(x: 800, y: 850))
        state.panToReveal(
            atBottom, viewport: canvas, remotePixels: desktop,
            safeInsets: .init(bottom: keyboardCover), edgeInset: 18
        )
        #expect(screenPoint(.init(x: 800, y: 850)).y == 382)

        let coveredBottom = screenPoint(bottom)
        state.panToReveal(
            coveredBottom, viewport: canvas, remotePixels: desktop,
            safeInsets: .init(bottom: keyboardCover), edgeInset: 18
        )
        #expect(screenPoint(bottom).y == 400)
    }

    @Test
    func keyboardLiftKeepsThePinchAnchorWhenThereIsRoomToPan() {
        let canvas = RemoteSize(width: 400, height: 800)
        let desktop = RemoteSize(width: 1_600, height: 900)
        let keyboardCover = 400.0
        let anchor = RemotePoint(x: 170, y: 170)
        var state = RemoteViewportState(scale: 2, offset: .init(x: 0, y: -200))

        func remotePointAtAnchor() -> RemotePoint {
            state.displayedViewport(
                viewport: canvas, remotePixels: desktop, safeInsets: .init(bottom: keyboardCover)
            ).remotePoint(for: anchor, viewport: canvas, remotePixels: desktop)
        }

        let before = remotePointAtAnchor()
        state.zoom(
            to: 2.4, anchor: anchor, viewport: canvas, remotePixels: desktop,
            safeInsets: .init(bottom: keyboardCover)
        )

        let after = remotePointAtAnchor()
        #expect(abs(after.x - before.x) < 0.001)
        #expect(abs(after.y - before.y) < 0.001)
    }

    @Test
    func panToRevealMovesAxesIndependently() {
        var state = zoomedState()

        // Landscape remote letterboxes vertically at this scale, so only the
        // x overflow may pan even when y also leaves the bounds.
        state.panToReveal(
            .init(x: -30, y: 844 + 25),
            viewport: viewport,
            remotePixels: remote
        )

        #expect(state.offset == .init(x: 30, y: 0))
    }

    @Test
    func panToRevealRevealsTheVerticalOverflowOnPortraitContent() {
        let portraitRemote = RemoteSize(width: 1_080, height: 1_920)
        var state = zoomedState(remotePixels: portraitRemote)

        state.panToReveal(
            .init(x: 200, y: 844 + 60),
            viewport: viewport,
            remotePixels: portraitRemote
        )

        #expect(state.offset == .init(x: 0, y: -60))
    }

    @Test
    func panToRevealStopsNaturallyAtTheOffsetLimit() {
        var state = zoomedState()
        let limit = state.offsetLimit(
            viewport: viewport,
            remotePixels: remote
        )

        state.panToReveal(
            .init(x: 390 + 1_000, y: 400),
            viewport: viewport,
            remotePixels: remote
        )

        #expect(state.offset == .init(x: -limit.x, y: 0))
    }

    @Test
    func panToRevealSkipsFittingAxesAndInvalidSizes() {
        var state = RemoteViewportState()

        state.panToReveal(
            .init(x: 390 + 50, y: 200),
            viewport: viewport,
            remotePixels: remote,
            safeInsets: .init(bottom: 500),
            edgeInset: 18
        )
        #expect(state.offset == .init(x: 0, y: 0))

        var zoomed = zoomedState()
        zoomed.panToReveal(
            .init(x: 390 + 50, y: 400),
            viewport: .init(width: 0, height: 844),
            remotePixels: remote
        )
        #expect(zoomed.offset == .init(x: 0, y: 0))
    }

    @Test
    func landscapeFitStillPansToBothEdgesAboveTheKeyboard() {
        let canvas = RemoteSize(width: 800, height: 400)
        let remote = RemoteSize(width: 1600, height: 800)
        let insets = RemoteViewportSafeInsets(top: 8, bottom: 180, leading: 16, trailing: 60)
        var state = RemoteViewportState()
        state.pan(dx: 1000, dy: 1000, viewport: canvas, remotePixels: remote, safeInsets: insets)
        #expect(state.viewportPoint(for: .init(x: 0, y: 0), viewport: canvas, remotePixels: remote) == .init(x: 16, y: 8))
        state.pan(dx: -1000, dy: -1000, viewport: canvas, remotePixels: remote, safeInsets: insets)
        #expect(state.viewportPoint(for: .init(x: 1600, y: 800), viewport: canvas, remotePixels: remote) == .init(x: 740, y: 220))
        state.panToReveal(.init(x: 100, y: -180), viewport: canvas, remotePixels: remote, safeInsets: insets, edgeInset: 20)
        #expect(state.offset.y == 8)
        #expect(state.scale == 1)
    }

    @Test
    func nearFitSnapsButZoomAboveThresholdPreservesItsOffset() {
        var state = RemoteViewportState(scale: 1.08, offset: .init(x: 6, y: 10))
        state.snapToFit()
        #expect(state == .init())
        let zoomed = RemoteViewportState(scale: 1.081, offset: .init(x: 6, y: 10))
        state = zoomed
        state.snapToFit()
        #expect(state == zoomed)
    }

    @Test
    func expandedSafeFrameRetainsCenteredLetterboxWhenItAlreadyFits() {
        let fit = RemoteViewportState(offset: .init(x: 0, y: -12))
        let state = fit.displayedViewport(viewport: viewport, remotePixels: remote,
            safeInsets: .init(top: 52, bottom: 66))
        #expect(state == .init())
    }

}
