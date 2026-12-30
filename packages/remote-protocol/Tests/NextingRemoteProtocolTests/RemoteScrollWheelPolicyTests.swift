import Testing

@testable import NextingRemoteProtocol

@Test
func fingerScrollMapsToMoreThanOneMacPixel() {
    let mapped = RemoteScrollWheelPolicy.pixels(dx: 0, dy: 10)
    #expect(mapped.dy >= 32)
    #expect(mapped.dx == 0)
}

@Test
func wheelStepIsAMouseNotchNotARetinaPixel() {
    let mapped = RemoteScrollWheelPolicy.pixels(
        dx: 0,
        dy: RemoteScrollWheelPolicy.stepPoints
    )
    #expect(mapped.dy >= 64)
}

@Test
func upArrowScrollsThePageUpAndDownArrowScrollsThePageDown() {
    #expect(
        RemoteScrollWheelPolicy.stepDelta(for: .up)
            == RemoteScrollWheelPolicy.stepPoints
    )
    #expect(
        RemoteScrollWheelPolicy.stepDelta(for: .down)
            == -RemoteScrollWheelPolicy.stepPoints
    )
}

@Test
func relocatingTheWheelFollowsTheFingerOneToOne() {
    let live = RemoteScrollWheelPolicy.liveRelocateCenter(
        originX: 100,
        originY: 200,
        translationX: 40,
        translationY: -15
    )
    #expect(live.x == 140)
    #expect(live.y == 185)

    let invalid = RemoteScrollWheelPolicy.liveRelocateCenter(
        originX: 100,
        originY: 200,
        translationX: .nan,
        translationY: 8
    )
    #expect(invalid.x == 100)
    #expect(invalid.y == 200)
}

@Test
func wheelPlacementPersistsOnlyWhenTheRelocateGestureEnds() {
    #expect(
        RemoteScrollWheelPolicy.shouldPersistPlacement(
            role: .relocate,
            phaseEnded: false
        ) == false
    )
    #expect(
        RemoteScrollWheelPolicy.shouldPersistPlacement(
            role: .undecided,
            phaseEnded: true
        ) == false
    )
    #expect(
        RemoteScrollWheelPolicy.shouldPersistPlacement(
            role: .relocate,
            phaseEnded: true
        )
    )
}

@Test
func scrollWheelHoldDoesNotRepeatBeforeTheDelay() {
    #expect(RemoteScrollWheelPolicy.extraHoldSteps(elapsed: 0) == 0)
    #expect(
        RemoteScrollWheelPolicy.extraHoldSteps(
            elapsed: RemoteScrollWheelPolicy.firstRepeatDelay - 0.01
        ) == 0
    )
}

@Test
func scrollWheelHoldRepeatsAfterTheDelay() {
    let delay = RemoteScrollWheelPolicy.firstRepeatDelay
    #expect(RemoteScrollWheelPolicy.extraHoldSteps(elapsed: delay) == 1)
    #expect(
        RemoteScrollWheelPolicy.extraHoldSteps(
            elapsed: delay + RemoteScrollWheelPolicy.repeatInterval * 2.4
        ) == 3
    )
}

@Test
func scrollWheelHoldRejectsInvalidElapsed() {
    #expect(RemoteScrollWheelPolicy.extraHoldSteps(elapsed: .nan) == 0)
    #expect(RemoteScrollWheelPolicy.extraHoldSteps(elapsed: -.infinity) == 0)
}

@Test
func anyGripDragMovesTheWheelAndNeverScrolls() {
    #expect(
        RemoteScrollWheelPolicy.dragRole(
            elapsed: 0.05,
            translationX: 0,
            translationY: 14
        ) == .relocate
    )
    #expect(
        RemoteScrollWheelPolicy.dragRole(
            elapsed: 0.05,
            translationX: 16,
            translationY: 2
        ) == .relocate
    )
    #expect(
        RemoteScrollWheelPolicy.dragRole(
            elapsed: 0.02,
            translationX: 0,
            translationY: 3
        ) == .undecided
    )
    #expect(
        RemoteScrollWheelPolicy.dragRole(
            elapsed: 0.1,
            translationX: 1,
            translationY: 1
        ) == .undecided
    )
    #expect(
        RemoteScrollWheelPolicy.dragRole(
            elapsed: RemoteScrollWheelPolicy.relocateHold,
            translationX: 0,
            translationY: 0
        ) == .relocate
    )
}

@Test
func dockedPortraitWheelSitsToTheRightOfTheFourButtons() {
    let metrics = RemoteControlChromeLayout.metrics(
        availableLength: 390 - 24,
        buttonCount: 4,
        includesDivider: false
    )
    let cluster = RemoteScrollWheelPlacement.chromeClusterSize(
        landscape: false,
        metrics: metrics,
        buttonCount: 4
    )
    let frame = RemoteScrollWheelPlacement.docked(
        landscape: false,
        containerWidth: 390,
        containerHeight: 844,
        metrics: metrics,
        buttonCount: 4
    ).frame(
        containerWidth: 390,
        containerHeight: 844,
        wheelWidth: RemoteScrollWheelPolicy.wheelWidth,
        wheelHeight: RemoteScrollWheelPolicy.wheelHeight,
        insetTop: 8,
        insetLeading: 8,
        insetBottom: 8,
        insetTrailing: 8
    )
    let clusterRight = 390 / 2 + cluster.width / 2
    let clusterBottom = 844 - RemoteScrollWheelPolicy.portraitClusterPadding
    #expect(frame.x >= clusterRight + RemoteScrollWheelPolicy.dockGap - 0.5)
    #expect(frame.x + frame.width <= 390 - 8 + 0.001)
    #expect(abs((frame.y + frame.height) - clusterBottom) < 0.5)
}

@Test
func dockedLandscapeWheelSitsToTheLeftOfTheFourButtons() {
    let metrics = RemoteControlChromeLayout.metrics(
        availableLength: 390 - 24,
        buttonCount: 4,
        includesDivider: false
    )
    let cluster = RemoteScrollWheelPlacement.chromeClusterSize(
        landscape: true,
        metrics: metrics,
        buttonCount: 4
    )
    let frame = RemoteScrollWheelPlacement.docked(
        landscape: true,
        containerWidth: 844,
        containerHeight: 390,
        metrics: metrics,
        buttonCount: 4
    ).frame(
        containerWidth: 844,
        containerHeight: 390,
        wheelWidth: RemoteScrollWheelPolicy.wheelWidth,
        wheelHeight: RemoteScrollWheelPolicy.wheelHeight,
        insetTop: 8,
        insetLeading: 8,
        insetBottom: 8,
        insetTrailing: 8
    )
    let clusterLeft = 844 - RemoteScrollWheelPolicy.landscapeClusterPadding
        - cluster.width
    #expect(frame.x + frame.width <= clusterLeft - RemoteScrollWheelPolicy.dockGap + 0.5)
    #expect(frame.x >= 8 - 0.001)
    #expect(abs((frame.y + frame.height / 2) - 390 / 2) < 1)
}

@Test
func unmovedDefaultResolvesToTheDockedChromePosition() {
    let metrics = RemoteControlChromeLayout.metrics(
        availableLength: 390 - 24,
        buttonCount: 4,
        includesDivider: false
    )
    let resolved = RemoteScrollWheelPlacement.trailingDefault.resolved(
        landscape: false,
        containerWidth: 390,
        containerHeight: 844,
        metrics: metrics,
        buttonCount: 4
    )
    let docked = RemoteScrollWheelPlacement.docked(
        landscape: false,
        containerWidth: 390,
        containerHeight: 844,
        metrics: metrics,
        buttonCount: 4
    )
    #expect(resolved == docked)
    #expect(resolved.isUnmovedDefault == false)
}

@Test
func aMovedWheelKeepsItsStoredPosition() {
    let metrics = RemoteControlChromeLayout.metrics(
        availableLength: 390 - 24,
        buttonCount: 4,
        includesDivider: false
    )
    let custom = RemoteScrollWheelPlacement(normalizedX: 0.2, normalizedY: 0.3)
    let resolved = custom.resolved(
        landscape: false,
        containerWidth: 390,
        containerHeight: 844,
        metrics: metrics,
        buttonCount: 4
    )
    #expect(resolved == custom)
}

@Test
func scrollWheelPlacementStaysOnScreen() {
    let placed = RemoteScrollWheelPlacement(
        normalizedX: 1.4,
        normalizedY: -0.2
    ).center(
        containerWidth: 390,
        containerHeight: 844,
        wheelWidth: 48,
        wheelHeight: 148,
        insetTop: 8,
        insetLeading: 8,
        insetBottom: 90,
        insetTrailing: 10
    )
    #expect(placed.x == 390 - 10 - 24)
    #expect(placed.y == 8 + 74)

    let moved = RemoteScrollWheelPlacement.fromCenter(
        x: 80,
        y: 400,
        containerWidth: 390,
        containerHeight: 844,
        wheelWidth: 48,
        wheelHeight: 148,
        insetTop: 8,
        insetLeading: 8,
        insetBottom: 90,
        insetTrailing: 10
    )
    let roundTrip = moved.center(
        containerWidth: 390,
        containerHeight: 844,
        wheelWidth: 48,
        wheelHeight: 148,
        insetTop: 8,
        insetLeading: 8,
        insetBottom: 90,
        insetTrailing: 10
    )
    #expect(abs(roundTrip.x - 80) < 0.001)
    #expect(abs(roundTrip.y - 400) < 0.001)
}

@Test
func scrollWheelFrameMatchesTheVisibleCapsule() {
    let frame = RemoteScrollWheelPlacement.trailingDefault.frame(
        containerWidth: 390,
        containerHeight: 844,
        wheelWidth: 48,
        wheelHeight: 148,
        insetTop: 8,
        insetLeading: 8,
        insetBottom: 90,
        insetTrailing: 10
    )
    #expect(frame.width == 48)
    #expect(frame.height == 148)
    #expect(frame.x + frame.width <= 390 - 10 + 0.001)
}
