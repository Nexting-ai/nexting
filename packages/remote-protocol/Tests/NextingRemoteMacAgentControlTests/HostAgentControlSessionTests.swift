import Foundation
import XCTest
@testable import NextingRemoteMac
@testable import NextingRemoteProtocol

final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int64

    init(_ value: Int64 = 1_000) { self.value = value }

    var now: Int64 {
        get { lock.lock(); defer { lock.unlock() }; return value }
        set { lock.lock(); value = newValue; lock.unlock() }
    }
}

final class HostAgentControlSessionTests: XCTestCase {
    private let clock = TestClock()

    private func make(max: Int = 900) -> HostAgentControlSession {
        let clock = clock
        return HostAgentControlSession(
            sessionId: "s", source: .init(deviceId: "computer-aa", name: "Mac mini"),
            initiator: .init(kind: "nexting", label: "Nexting Agent"), maxSeconds: max,
            clock: { clock.now })
    }

    func testStartsAndActivatesAtEpochOne() async {
        let s = make()
        let starting = await s.state
        XCTAssertEqual(starting.phase, .starting)
        XCTAssertEqual(starting.endsAt, 1_000 + 900_000)
        await s.activate()
        let st = await s.state
        XCTAssertEqual(st.phase, .active)
        XCTAssertEqual(st.epoch, 1)
    }

    func testMaxSecondsIsClamped() async {
        let short = make(max: 5)
        do { let value = await short.state.endsAt; XCTAssertEqual(value, 1_000 + 60_000) }
        let long = make(max: 99_999)
        do { let value = await long.state.endsAt; XCTAssertEqual(value, 1_000 + 3_600_000) }
    }

    func testLocalInputPausesAndBumpsEpoch() async {
        let s = make()
        await s.activate()
        let before = await s.state.epoch
        await s.observeLocalInput(at: 2_000)
        let st = await s.state
        XCTAssertEqual(st.phase, .paused)
        XCTAssertEqual(st.reason, .person)
        XCTAssertEqual(st.epoch, before + 1)
        guard case .failure(let r) = await s.admitAct(epoch: st.epoch, frameEpoch: st.epoch, at: 2_100) else {
            return XCTFail("paused session admitted input")
        }
        XCTAssertEqual(r, .pausedByPerson)
    }

    func testSourceResumeNeedsThreeQuietSeconds() async {
        let s = make()
        await s.activate()
        await s.observeLocalInput(at: 2_000)
        guard case .failure(let r) = await s.resume(by: .source, at: 4_000, signalsClear: true) else {
            return XCTFail("resumed while a person was active")
        }
        XCTAssertEqual(r, .personActive)
        // More input while paused restarts the quiet window.
        await s.observeLocalInput(at: 4_500)
        if case .success = await s.resume(by: .source, at: 6_000, signalsClear: true) { XCTFail("quiet window ignored") }
        guard case .success(let st) = await s.resume(by: .source, at: 7_501, signalsClear: true) else {
            return XCTFail("quiet resume refused")
        }
        XCTAssertEqual(st.phase, .active)
        XCTAssertNil(st.reason)
    }

    func testIndicatorResumeHasOneSecondGrace() async {
        let s = make()
        await s.activate()
        await s.observeLocalInput(at: 2_000)
        _ = await s.resume(by: .indicator, at: 2_500, signalsClear: true)
        await s.observeLocalInput(at: 3_400)
        do { let value = await s.state.phase; XCTAssertEqual(value, .active) }
        await s.observeLocalInput(at: 3_600)
        do { let value = await s.state.phase; XCTAssertEqual(value, .paused) }
    }

    func testNeedsHumanStaysUntilResumedEvenAfterSignalClears() async {
        let s = make()
        await s.activate()
        let epoch = await s.state.epoch
        await s.observeNeedsHuman(.secureInput)
        let st = await s.state
        XCTAssertEqual(st.phase, .needs_human)
        XCTAssertEqual(st.reason, .secureInput)
        XCTAssertGreaterThan(st.epoch, epoch)
        guard case .failure(let r) = await s.resume(by: .source, at: 9_000, signalsClear: false) else {
            return XCTFail("resumed with the signal still present")
        }
        XCTAssertEqual(r, .needsHuman)
        do { let value = await s.state.phase; XCTAssertEqual(value, .needs_human) }
        guard case .success = await s.resume(by: .source, at: 9_000, signalsClear: true) else {
            return XCTFail("resume refused after the signal cleared")
        }
    }

    func testPausedSessionCanEscalateToNeedsHuman() async {
        let s = make()
        await s.activate()
        await s.observeLocalInput(at: 2_000)
        await s.observeNeedsHuman(.screenLocked)
        let st = await s.state
        XCTAssertEqual(st.phase, .needs_human)
        XCTAssertEqual(st.reason, .screenLocked)
    }

    func testResumeOnActiveIsNotPaused() async {
        let s = make()
        await s.activate()
        guard case .failure(let r) = await s.resume(by: .source, at: 9_000, signalsClear: true) else {
            return XCTFail("active session resumed")
        }
        XCTAssertEqual(r, .notPaused)
    }

    func testOldFramesAndEpochsAreRefused() async {
        let s = make()
        await s.activate()
        let e1 = await s.state.epoch
        await s.observeLocalInput(at: 2_000)
        _ = await s.resume(by: .indicator, at: 2_100, signalsClear: true)
        let e3 = await s.state.epoch
        XCTAssertEqual(e3, e1 + 2)
        if case .failure(let r) = await s.admitAct(epoch: e1, frameEpoch: e1, at: 5_000) {
            XCTAssertEqual(r, .epochStale)
        } else { XCTFail("stale epoch admitted") }
        if case .failure(let r) = await s.admitAct(epoch: e3, frameEpoch: e1, at: 5_000) {
            XCTAssertEqual(r, .frameStale)
        } else { XCTFail("stale frame admitted") }
        guard case .success = await s.admitAct(epoch: e3, frameEpoch: e3, at: 5_000) else {
            return XCTFail("current epoch refused")
        }
    }

    func testStartingSessionAdmitsNothing() async {
        let s = make()
        guard case .failure(let r) = await s.admitAct(epoch: 0, frameEpoch: 0, at: 1_000) else {
            return XCTFail("starting session admitted input")
        }
        XCTAssertEqual(r, .notActive)
    }

    func testIdleTimeout() async {
        let s = make()
        await s.activate()
        await s.noteRequest(at: 1_000)
        do { let value = await s.idleOrExpired(at: 120_999); XCTAssertNil(value) }
        do { let value = await s.idleOrExpired(at: 121_000); XCTAssertEqual(value, .idleTimeout) }
    }

    func testMaxDuration() async {
        let s = make(max: 60)
        await s.activate()
        await s.noteRequest(at: 60_000)
        do { let value = await s.idleOrExpired(at: 60_999); XCTAssertNil(value) }
        do { let value = await s.idleOrExpired(at: 61_000); XCTAssertEqual(value, .maxDuration) }
    }

    func testCountersAndLastRequest() async {
        let s = make()
        await s.activate()
        await s.noteRequest(at: 1_500)
        await s.noteFrame()
        await s.noteActions(3)
        let st = await s.state
        XCTAssertEqual(st.lastRequestAt, 1_500)
        XCTAssertEqual(st.frames, 1)
        XCTAssertEqual(st.actions, 3)
    }

    func testEndingIsTerminal() async {
        let s = make()
        await s.activate()
        await s.beginEnding(.stoppedByTarget)
        await s.observeLocalInput(at: 3_000)
        await s.observeNeedsHuman(.secureInput)
        await s.beginEnding(.idleTimeout)
        do { let value = await s.state.phase; XCTAssertEqual(value, .ending) }
        await s.finish()
        let st = await s.state
        XCTAssertEqual(st.phase, .ended)
        XCTAssertEqual(st.reason, .stoppedByTarget)
    }
}
