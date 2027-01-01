import Testing
@testable import NextingRemoteProtocol

@Suite("Remote mobile gestures")
struct RemoteMobileGestureArbiterTests {
    private let origin = RemotePoint(x: 100, y: 100)

    @Test
    func tapStreamEmitsOnePairPerTapWithIncreasingClickCount() {
        var tracker = RemoteTapClickTracker()
        var mapper = RemoteControllerGestureMapper()
        for (index, expected) in [UInt8(1), 2, 3, 1].enumerated() {
            let count = tracker.registerTap(at: Double(index) * 0.12, point: origin)
            #expect(count == expected)
            let click = mapper.tapPrimary(clickCount: count)
            #expect(click.map(\.clickCount) == [expected, expected])
            #expect(click.map(\.isDown) == [true, false])
            #expect(click.map(\.sequence) == [UInt64(index * 2 + 1), UInt64(index * 2 + 2)])
        }
        #expect(mapper.tapPrimary(clickCount: 0).isEmpty)
        #expect(mapper.tapPrimary(clickCount: 4).isEmpty)
    }

    @Test
    func tapSequenceRespectsTimeDistanceAndExplicitReset() {
        var tracker = RemoteTapClickTracker()
        #expect(tracker.registerTap(at: 0, point: origin) == 1)
        #expect(tracker.registerTap(at: 0.30, point: .init(x: 132, y: 100)) == 2)
        #expect(tracker.registerTap(at: 0.32, point: .init(x: 165, y: 100)) == 1)
        #expect(tracker.registerTap(at: 0.65, point: .init(x: 165, y: 100)) == 1)
        tracker.reset()
        #expect(tracker.registerTap(at: 0.70, point: .init(x: 165, y: 100)) == 1)
    }

    @Test(arguments: [1.0, 5.0])
    func pinchNeverLeaksScrollBeforeLockOrAtEitherZoomLimit(scale: Double) {
        var arbiter = RemoteMobileGestureArbiter()
        arbiter.begin(center: origin, span: 100, time: 0, scale: scale, trackpad: true, paused: false)
        #expect(arbiter.move(center: .init(x: 107, y: 100), span: 106) == .none)
        #expect(arbiter.intent == .undecided)
        #expect(arbiter.move(center: .init(x: 115, y: 100), span: 108) == .none)
        let lock = arbiter.move(center: .init(x: 115, y: 100), span: 110)
        #expect(lock == .pinch(anchor: origin, scaleFactor: 1.1, translation: .init(dx: 15, dy: 0)))
        #expect(arbiter.move(center: .init(x: 155, y: 100), span: 110)
            == .pinch(anchor: .init(x: 115, y: 100), scaleFactor: 1, translation: .init(dx: 40, dy: 0)))
        #expect(arbiter.end(at: 0.5) == .snapToFit)
    }

    @Test(arguments: [true, false], [true, false])
    func slideKeepsItsModeAndDoesNotSwitchToPinch(trackpad: Bool, paused: Bool) {
        var arbiter = RemoteMobileGestureArbiter()
        arbiter.begin(center: origin, span: 60, time: 0, scale: 2, trackpad: trackpad, paused: paused)
        #expect(arbiter.move(center: .init(x: 111, y: 100), span: 61) == .none)
        let motion = arbiter.move(center: .init(x: 112, y: 100), span: 62)
        let delta = RemotePointerDelta(dx: 12, dy: 0)
        #expect(motion == (trackpad && !paused ? .scroll(delta) : .pan(delta)))
        let next = arbiter.move(center: .init(x: 124, y: 100), span: 82)
        #expect(next == motion)
        #expect(arbiter.end(at: 0.20) == .none)
    }

    @Test
    func directTouchFitSlideScrollsAndShortUndecidedTapRightClicks() {
        var arbiter = RemoteMobileGestureArbiter()
        arbiter.begin(center: origin, span: 50, time: 0, scale: 1, trackpad: false, paused: false)
        #expect(!arbiter.allowsSingleFinger(at: 0.01))
        #expect(arbiter.move(center: .init(x: 100, y: 113), span: 50) == .scroll(.init(dx: 0, dy: 13)))
        #expect(arbiter.end(at: 0.20) == .none)
        #expect(!arbiter.allowsSingleFinger(at: 0.27))
        #expect(arbiter.allowsSingleFinger(at: 0.281))

        arbiter.begin(center: origin, span: 50, time: 1, scale: 1, trackpad: false, paused: false)
        #expect(arbiter.end(at: 1.259) == .secondaryTap)
        arbiter.begin(center: origin, span: 50, time: 2, scale: 1, trackpad: false, paused: false)
        #expect(arbiter.end(at: 2.261) == .none)
        arbiter.begin(center: origin, span: 50, time: 3, scale: 1, trackpad: false, paused: false)
        #expect(arbiter.end(at: 3.01, cancelled: true) == .none)
        #expect(!arbiter.allowsSingleFinger(at: 3.08))
        #expect(arbiter.allowsSingleFinger(at: 3.10))
    }
}
