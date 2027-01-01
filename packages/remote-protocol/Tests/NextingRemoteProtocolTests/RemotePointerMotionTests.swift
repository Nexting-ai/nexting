import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func pointerMotionRetainsFractionalPrecision() {
    var filter = RemotePointerMotionFilter()
    var emitted = 0.0

    for _ in 0..<10 {
        emitted += filter.apply(
            dx: 1.0 / 3.0,
            dy: 0,
            elapsedSeconds: 1.0 / 60.0
        ).dx
    }

    #expect(emitted > 2)
    #expect(emitted < 5)
    #expect(abs(filter.fractionalRemainder.dx) < 1)
}

@Test
func pointerMotionFollowsThePictureInsteadOfOutrunningIt() {
    var slow = RemotePointerMotionFilter()
    var fast = RemotePointerMotionFilter()

    let slowOutput = slow.apply(dx: 1, dy: 0, elapsedSeconds: 1.0 / 60.0)
    let fastOutput = fast.apply(dx: 100, dy: 0, elapsedSeconds: 1.0 / 120.0)

    // Encoded-pixel mapping is already 1:1 with the picture. Extra gain used
    // to be 2.4…4.2 from when deltas were phone-view points, which made the
    // overlay fly across a 1920×1080 stream in portrait.
    #expect(slowOutput.dx == 1)
    #expect(fastOutput.dx >= 150)
    #expect(fastOutput.dx <= 170)
    #expect(fastOutput.dy == 0)
}

@Test
func pointerMotionIsStableAcrossTouchSampleRates() {
    var sixtyHz = RemotePointerMotionFilter()
    var oneTwentyHz = RemotePointerMotionFilter()
    var sixtyTotal = 0.0
    var oneTwentyTotal = 0.0

    for _ in 0..<60 {
        sixtyTotal += sixtyHz.apply(
            dx: 10,
            dy: 0,
            elapsedSeconds: 1.0 / 60.0
        ).dx
    }
    for _ in 0..<120 {
        oneTwentyTotal += oneTwentyHz.apply(
            dx: 5,
            dy: 0,
            elapsedSeconds: 1.0 / 120.0
        ).dx
    }

    #expect(abs(sixtyTotal - oneTwentyTotal) <= 1)
}

@Test
func pointerMotionResetClearsFractionalCarry() {
    var filter = RemotePointerMotionFilter()
    _ = filter.apply(dx: 1, dy: 0, elapsedSeconds: 1.0 / 20.0)

    filter.reset()
    let afterReset = filter.apply(dx: 1, dy: 0, elapsedSeconds: 1.0 / 20.0)

    #expect(afterReset.dx == 1)
    #expect(abs(filter.fractionalRemainder.dx) < 1)
}

@Test
func pointerMotionRejectsInvalidSamples() {
    var filter = RemotePointerMotionFilter()

    #expect(filter.apply(dx: .nan, dy: 1, elapsedSeconds: 1.0 / 60.0) == .zero)
    #expect(filter.apply(dx: 1, dy: 1, elapsedSeconds: 0) == .zero)
    #expect(filter.apply(dx: 1, dy: .infinity, elapsedSeconds: 1.0 / 60.0) == .zero)
    #expect(filter.fractionalRemainder == .zero)
}
