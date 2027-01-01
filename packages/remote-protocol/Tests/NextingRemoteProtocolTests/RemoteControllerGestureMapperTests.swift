import Testing

@testable import NextingRemoteProtocol

@Test
func mapperKeepsPointerAndReliableTransitionsInOneSequence() {
    var mapper = RemoteControllerGestureMapper()

    let move = mapper.movePointer(dx: 12, dy: -4)
    let tap = mapper.tapPrimary()
    let scroll = mapper.scroll(dx: 0, dy: -18)
    let secondaryTap = mapper.tapSecondary()

    #expect((move + tap + scroll + secondaryTap).map(\.sequence) == [1, 2, 3, 4, 5, 6])
    #expect(move.map(\.kind) == [.pointerMove])
    #expect(tap.map(\.isDown) == [true, false])
    #expect(scroll.map(\.kind) == [.scroll])
    #expect(secondaryTap.map(\.button) == [.right, .right])
    #expect(secondaryTap.map(\.isDown) == [true, false])
}

@Test
func mapperHoverAbsoluteDoesNotPressAButton() {
    var mapper = RemoteControllerGestureMapper()
    let hover = mapper.hoverAbsolute(
        x: 120,
        y: 40,
        normalizedX: 0.25,
        normalizedY: 0.5
    )
    #expect(hover.map(\.kind) == [.pointerAbsolute])
    #expect(hover.first?.positionX == 120)
    #expect(hover.first?.button == nil)
}

@Test
func mapperPublishesCumulativePointerTravel() {
    var mapper = RemoteControllerGestureMapper()

    let first = mapper.movePointer(dx: 3, dy: -2).first
    let second = mapper.movePointer(dx: 5, dy: 7).first

    #expect(first?.motionX == 3)
    #expect(first?.motionY == -2)
    #expect(second?.motionX == 8)
    #expect(second?.motionY == 5)
}

@Test
func mapperBeginsDragOnceAndAlwaysReleasesIt() {
    var mapper = RemoteControllerGestureMapper()

    #expect(mapper.beginPrimaryDrag().map(\.isDown) == [true])
    #expect(mapper.beginPrimaryDrag().isEmpty)
    let move = mapper.movePointer(dx: 8, dy: 3)
    #expect(move.map(\.kind) == [.pointerMove])
    #expect(move.first?.pressedButtons == [.left])
    #expect(mapper.endPrimaryDrag().map(\.isDown) == [false])
    #expect(mapper.endPrimaryDrag().isEmpty)
}

@Test
func mapperCancellationReleasesHeldInputBeforeSnapshot() {
    var mapper = RemoteControllerGestureMapper()
    _ = mapper.beginPrimaryDrag()

    let cancellation = mapper.cancel(generation: "generation-2")

    #expect(cancellation.map(\.kind) == [.button, .releasedState])
    #expect(cancellation.first?.isDown == false)
    #expect(cancellation.last?.generation == "generation-2")
}

@Test
func mapperDirectTouchClampsCoordinatesAndReleasesOnCancel() {
    var mapper = RemoteControllerGestureMapper()

    let began = mapper.directTouch(x: -20, y: 900, phase: .began)
    let moved = mapper.directTouch(x: 250, y: 400, phase: .moved)
    let cancelled = mapper.directTouch(x: 250, y: 400, phase: .cancelled)

    #expect(began.map(\.kind) == [.button])
    #expect(began.first?.positionX == 0)
    #expect(began.first?.positionY == 900)
    #expect(began.first?.isReliable == true)
    #expect(moved.map(\.kind) == [.pointerAbsolute])
    #expect(moved.first?.pressedButtons == [.left])
    #expect(cancelled.map(\.kind) == [.button])
    #expect(cancelled.first?.positionX == 250)
    #expect(cancelled.first?.positionY == 400)
    #expect(cancelled.first?.isDown == false)
    #expect(cancelled.first?.isReliable == true)
}

@Test
func mapperDirectTouchCarriesNormalizedCoordinates() {
    var mapper = RemoteControllerGestureMapper()

    let began = mapper.directTouch(
        x: 960,
        y: 540,
        normalizedX: 0.5,
        normalizedY: 0.5,
        phase: .began
    )
    let moved = mapper.directTouch(
        x: 1_920,
        y: 1_080,
        normalizedX: 1,
        normalizedY: 1,
        phase: .moved
    )

    #expect(began.first?.normalizedX == 0.5)
    #expect(began.first?.normalizedY == 0.5)
    #expect(moved.first?.normalizedX == 1)
    #expect(moved.first?.normalizedY == 1)
}

@Test
func mapperRejectsInvalidMotionAndEmptyText() {
    var mapper = RemoteControllerGestureMapper()

    #expect(mapper.movePointer(dx: .nan, dy: 1).isEmpty)
    #expect(mapper.scroll(dx: 0, dy: .infinity).isEmpty)
    #expect(mapper.committedText("").isEmpty)
    #expect(mapper.committedText("你好").map(\.kind) == [.text])
    let long = String(repeating: "长段语音", count: 400)
    let pieces = mapper.committedText(long)
    #expect(pieces.count == 2)
    #expect(pieces.allSatisfy { $0.kind == .text })
    #expect(pieces.compactMap(\.text).joined() == long)
    #expect(pieces.compactMap(\.text).allSatisfy { $0.utf8.count <= 4_096 })
}

@Test
func mapperKeepsPhysicalKeysInTheSameReliableSequence() {
    var mapper = RemoteControllerGestureMapper(initialSequence: 40)

    let keyDown = mapper.physicalKey(
        keyCode: 36,
        modifiers: [.command],
        isDown: true
    )
    let text = mapper.committedText("A")

    #expect((keyDown + text).map(\.sequence) == [41, 42])
    #expect(keyDown.first?.kind == .keyboard)
    #expect(keyDown.first?.modifiers == [.command])
    #expect(text.first?.kind == .text)
}

@Test
func mapperEmitsSelectDisplayInTheSharedSequence() {
    var mapper = RemoteControllerGestureMapper(initialSequence: 10)

    let move = mapper.movePointer(dx: 1, dy: 1)
    let select = mapper.selectDisplay(displayId: "display-2")
    let tap = mapper.tapPrimary()

    #expect(move.map(\.sequence) == [11])
    #expect(select.map(\.kind) == [.selectDisplay])
    #expect(select.map(\.sequence) == [12])
    #expect(select.first?.displayId == "display-2")
    #expect(select.first?.isReliable == true)
    #expect(tap.map(\.sequence) == [13, 14])
    #expect(mapper.selectDisplay(displayId: "").isEmpty)
}

@Test
func mapperTapPrimaryCanLandOnTheOverlayPoint() {
    var mapper = RemoteControllerGestureMapper()
    let tap = mapper.tapPrimary(
        x: 480,
        y: 540,
        normalizedX: 0.25,
        normalizedY: 0.5
    )

    #expect(tap.map(\.kind) == [.button, .button])
    #expect(tap.map(\.isDown) == [true, false])
    #expect(tap.map(\.positionX) == [480, 480])
    #expect(tap.map(\.positionY) == [540, 540])
    #expect(tap.map(\.normalizedX) == [0.25, 0.25])
    #expect(tap.map(\.normalizedY) == [0.5, 0.5])
}

@Test func rightClickRetainsTargetWhenMotionUsesAnotherChannel() throws {
    var mapper = RemoteControllerGestureMapper()
    let move = mapper.movePointer(dx: 400, dy: 300)
    let tap = mapper.tapSecondary(x: 480, y: 540, normalizedX: 0.25, normalizedY: 0.5)
    #expect(move.first?.isReliable == false)
    #expect(tap.map(\.sequence) == [2, 3])
    #expect(tap.map(\.isReliable) == [true, true])
    #expect(tap.map(\.button) == [.right, .right])
    #expect(tap.map(\.isDown) == [true, false])
    #expect(tap.map(\.normalizedX) == [0.25, 0.25])
    #expect(tap.map(\.normalizedY) == [0.5, 0.5])
    for event in tap { try event.validate() }
}

@Test
func mapperDoubleTapPrimaryCarriesMacClickCounts() {
    var mapper = RemoteControllerGestureMapper()
    let tap = mapper.doubleTapPrimary(
        x: 480,
        y: 540,
        normalizedX: 0.25,
        normalizedY: 0.5
    )

    #expect(tap.map(\.isDown) == [true, false, true, false])
    #expect(tap.map(\.clickCount) == [1, 1, 2, 2])
    #expect(tap.map(\.positionX) == [480, 480, 480, 480])
    #expect(tap.map(\.positionY) == [540, 540, 540, 540])
    #expect(tap.allSatisfy { $0.button == .left })
}
