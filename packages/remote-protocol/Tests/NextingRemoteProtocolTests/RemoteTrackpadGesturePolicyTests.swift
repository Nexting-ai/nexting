import Testing

@testable import NextingRemoteProtocol

@Suite("RemoteTrackpadGesturePolicy")
struct RemoteTrackpadGesturePolicyTests {
    @Test
    func panStartsWithoutWaitingForLongPress() {
        #expect(RemoteTrackpadGesturePolicy.current.panWaitsForLongPressFailure == false)
    }

    @Test
    func tapFiresOnLiftWithoutWaitingForClickHold() {
        #expect(
            RemoteTrackpadGesturePolicy.current.tapWaitsForLongPressFailure
                == false
        )
    }

    @Test
    func clickHoldDoesNotShareDeltasWithPan() {
        #expect(RemoteTrackpadGesturePolicy.current.panRecognizesWithLongPress)
    }

    @Test
    func aShortNudgeStillClicksWhenTheFingerLifts() {
        let policy = RemoteTrackpadGesturePolicy.current
        #expect(
            policy.shouldClickOnRelease(
                travelX: 12,
                travelY: 4,
                dragBegan: false
            )
        )
        #expect(
            !policy.shouldClickOnRelease(
                travelX: 80,
                travelY: 0,
                dragBegan: false
            )
        )
        #expect(
            !policy.shouldClickOnRelease(
                travelX: 0,
                travelY: 0,
                dragBegan: true
            )
        )
    }

    @Test
    func longPressCanTakeOwnershipWhilePanIsActive() {
        #expect(RemoteTrackpadGesturePolicy.current.panRecognizesWithLongPress)
    }

    @Test
    func holdIsLongEnoughThatANormalSwipeIsNotADrag() {
        let policy = RemoteTrackpadGesturePolicy.current
        #expect(policy.longPressDuration >= 0.3)
        #expect(policy.longPressMovementAllowance >= 16)
    }

    @Test
    func trackpadClickUsesTheVisibleOverlayPoint() {
        let cursor = RemoteCursorState(
            sequence: 3,
            displayId: "2",
            normalizedX: 0.25,
            normalizedY: 0.5,
            logicalWidth: 1_920,
            logicalHeight: 1_080,
            isVisible: true
        )
        let target = RemoteTrackpadClickTarget.absolute(
            cursor: cursor,
            remotePixels: .init(width: 1_920, height: 1_080)
        )

        #expect(target?.x == 480)
        #expect(target?.y == 540)
        #expect(target?.normalizedX == 0.25)
        #expect(target?.normalizedY == 0.5)
    }

    @Test
    func trackpadClickStaysUnlocatedWhenTheOverlayIsHidden() {
        let hidden = RemoteCursorState(
            sequence: 1,
            displayId: "2",
            normalizedX: 0.5,
            normalizedY: 0.5,
            logicalWidth: 1_920,
            logicalHeight: 1_080,
            isVisible: false
        )
        #expect(
            RemoteTrackpadClickTarget.absolute(
                cursor: hidden,
                remotePixels: .init(width: 1_920, height: 1_080)
            ) == nil
        )
        #expect(
            RemoteTrackpadClickTarget.absolute(
                cursor: nil,
                remotePixels: .init(width: 1_920, height: 1_080)
            ) == nil
        )
    }
}
