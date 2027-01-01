import CoreGraphics
import Foundation
import XCTest
@testable import NextingRemoteMac

final class HostHumanInputMonitorTests: XCTestCase {
    func testOnlyUnmarkedEventsAreHuman() {
        XCTAssertTrue(HostHumanInputFilter.isHuman(type: .mouseMoved, userData: 0))
        XCTAssertTrue(HostHumanInputFilter.isHuman(type: .keyDown, userData: 7))
        XCTAssertTrue(HostHumanInputFilter.isHuman(type: .scrollWheel, userData: 0))
        XCTAssertTrue(HostHumanInputFilter.isHuman(type: .leftMouseDragged, userData: 0))
        XCTAssertFalse(HostHumanInputFilter.isHuman(type: .mouseMoved, userData: HostAgentInputMark))
        XCTAssertFalse(HostHumanInputFilter.isHuman(type: .keyDown, userData: HostAgentInputMark))
        XCTAssertFalse(HostHumanInputFilter.isHuman(type: .flagsChanged, userData: 0))
        XCTAssertFalse(HostHumanInputFilter.isHuman(type: .keyUp, userData: 0))
    }

    func testMaskCoversEveryHumanType() {
        for type in HostHumanInputFilter.types {
            XCTAssertNotEqual(HostHumanInputFilter.mask & (CGEventMask(1) << type.rawValue), 0)
        }
    }

    func testNoTapMeansUnavailable() {
        let m = HostHumanInputMonitor(tapFactory: { _, _ in nil })
        XCTAssertFalse(m.start(onHuman: {}))
    }

    func testHumanEventsReachTheCallbackAndStopTearsDown() {
        let feed = FeedBox()
        let stopped = expectation(description: "stopped")
        let m = HostHumanInputMonitor(tapFactory: { _, cb in
            feed.callback = cb
            return { stopped.fulfill() }
        })
        let hit = expectation(description: "human")
        hit.assertForOverFulfill = true
        XCTAssertTrue(m.start(onHuman: { hit.fulfill() }))
        feed.callback?(.mouseMoved, HostAgentInputMark)
        feed.callback?(.leftMouseDown, 0)
        wait(for: [hit], timeout: 1)
        m.stop()
        wait(for: [stopped], timeout: 1)
    }

    func testBurstsAreThrottledButNeverDropTheFirstEvent() {
        let feed = FeedBox()
        let count = Counter()
        let m = HostHumanInputMonitor(throttleSeconds: 10, tapFactory: { _, cb in
            feed.callback = cb
            return {}
        })
        XCTAssertTrue(m.start(onHuman: { count.increment() }))
        for _ in 0..<50 { feed.callback?(.mouseMoved, 0) }
        XCTAssertEqual(count.value, 1)
    }
}

final class FeedBox: @unchecked Sendable {
    var callback: ((CGEventType, Int64) -> Void)?
}

final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var stored = 0
    func increment() { lock.lock(); stored += 1; lock.unlock() }
    var value: Int { lock.lock(); defer { lock.unlock() }; return stored }
}
