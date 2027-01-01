import CoreGraphics
import Foundation
import XCTest
@testable import NextingRemoteMac
@testable import NextingRemoteProtocol

final class HostAgentActionMapperTests: XCTestCase {
    let display = HostDisplayGeometry(id: "1", framePoints: .init(x: 0, y: 0, width: 1440, height: 900), pixelWidth: 2880, pixelHeight: 1800)

    func frame(blocked: [HostRect] = []) -> HostAgentFrame {
        HostAgentFrame(
            frameId: "f_1", epoch: 1, displayId: "1", capturedAt: 0, width: 720, height: 450, pointsPerPixel: 2.0,
            jpeg: Data(), cursor: nil, blockedRects: blocked, secureInput: false)
    }

    func testClickMapsPixelsToPointsAndPressesOnce() throws {
        var m = HostAgentActionMapper()
        let ev = try m.events(for: .click(x: 100, y: 50, button: .left, count: 1, note: nil), frame: frame(), display: display)
        XCTAssertEqual(ev.map(\.kind), [.pointerAbsolute, .button, .button])
        XCTAssertEqual(ev[0].positionX, 200)
        XCTAssertEqual(ev[0].positionY, 100)
        // The injector resolves normalized coordinates against the display's points.
        XCTAssertEqual(ev[0].normalizedX ?? -1, 200.0 / 1440.0, accuracy: 0.000001)
        XCTAssertEqual(ev.map(\.isDown), [nil, true, false])
        XCTAssertEqual(ev.map(\.sequence), [1, 2, 3])
        XCTAssertTrue(ev.allSatisfy { (try? $0.validate()) != nil })
    }

    func testDoubleClickIsTwoPressesTheSecondCountingTwo() throws {
        var m = HostAgentActionMapper()
        let ev = try m.events(for: .click(x: 10, y: 10, button: .right, count: 2, note: nil), frame: frame(), display: display)
        XCTAssertEqual(ev.map(\.kind), [.pointerAbsolute, .button, .button, .button, .button])
        XCTAssertEqual(ev.map(\.clickCount), [nil, nil, nil, 2, 2])
        XCTAssertEqual(ev[1].button, .right)
    }

    func testBlockedRectAndOutsideAreRefused() {
        var m = HostAgentActionMapper()
        XCTAssertThrowsError(try m.events(
            for: .click(x: 300, y: 5, button: .left, count: 1, note: nil),
            frame: frame(blocked: [.init(x: 260, y: 0, width: 200, height: 20)]), display: display)) {
            XCTAssertEqual($0 as? HostAgentActionError, .blockedByIndicator)
        }
        XCTAssertThrowsError(try m.events(
            for: .drag(from: .init(x: 10, y: 100), to: .init(x: 300, y: 10), note: nil),
            frame: frame(blocked: [.init(x: 260, y: 0, width: 200, height: 20)]), display: display)) {
            XCTAssertEqual($0 as? HostAgentActionError, .blockedByIndicator)
        }
        XCTAssertThrowsError(try m.events(for: .move(x: 720, y: 10), frame: frame(), display: display)) {
            XCTAssertEqual($0 as? HostAgentActionError, .outsideDisplay)
        }
        XCTAssertThrowsError(try m.events(for: .move(x: -1, y: 10), frame: frame(), display: display)) {
            XCTAssertEqual($0 as? HostAgentActionError, .outsideDisplay)
        }
    }

    func testDragInterpolatesWithButtonHeld() throws {
        var m = HostAgentActionMapper()
        let ev = try m.events(for: .drag(from: .init(x: 10, y: 10), to: .init(x: 90, y: 10), note: nil), frame: frame(), display: display)
        XCTAssertEqual(ev.first?.kind, .pointerAbsolute)
        XCTAssertEqual(ev[1].isDown, true)
        XCTAssertEqual(ev.last?.isDown, false)
        let moves = ev.filter { $0.kind == .pointerAbsolute }
        XCTAssertEqual(moves.count, 9)
        // Moves while held carry the button so the injector posts *MouseDragged.
        XCTAssertTrue(moves.dropFirst().allSatisfy { $0.pressedButtons == [.left] })
        XCTAssertEqual(moves.last?.positionX, 180)
    }

    func testScrollMovesThenScrollsInPixels() throws {
        var m = HostAgentActionMapper()
        let ev = try m.events(for: .scroll(x: 100, y: 100, dx: 0, dy: -480), frame: frame(), display: display)
        XCTAssertEqual(ev.map(\.kind), [.pointerAbsolute, .scroll])
        XCTAssertEqual(ev[1].scrollUnit, "pixel")
        XCTAssertEqual(ev[1].deltaY, -480)
    }

    func testKeysAndText() throws {
        var m = HostAgentActionMapper()
        let ret = try m.events(for: .key(key: "return", modifiers: [.command], note: nil), frame: frame(), display: display)
        XCTAssertEqual(ret.map(\.isDown), [true, false])
        XCTAssertEqual(ret.first?.keyCode, 36)
        XCTAssertEqual(ret.first?.modifiers, [.command])
        let save = try m.events(for: .key(key: "s", modifiers: [.command], note: nil), frame: frame(), display: display)
        XCTAssertEqual(save.first?.keyCode, 1)
        let plain = try m.events(for: .key(key: "é", modifiers: [], note: nil), frame: frame(), display: display)
        XCTAssertEqual(plain.map(\.kind), [.text])
        XCTAssertThrowsError(try m.events(for: .key(key: "é", modifiers: [.command], note: nil), frame: frame(), display: display))
        let txt = try m.events(for: .type(text: "hero@2x", note: nil), frame: frame(), display: display)
        XCTAssertEqual(txt.map(\.kind), [.text])
        XCTAssertEqual(txt.first?.text, "hero@2x")
        XCTAssertTrue(try m.events(for: .wait(ms: 100), frame: frame(), display: display).isEmpty)
    }

    func testLongTextIsChunkedUnderTheWireLimit() throws {
        var m = HostAgentActionMapper()
        let text = String(repeating: "导出图片", count: 500)
        let ev = try m.events(for: .type(text: text, note: nil), frame: frame(), display: display)
        XCTAssertGreaterThan(ev.count, 1)
        XCTAssertEqual(ev.compactMap(\.text).joined(), text)
        XCTAssertTrue(ev.allSatisfy { (try? $0.validate()) != nil })
    }

    func testKeyCodes() {
        XCTAssertEqual(HostAgentKeyCodes.code(for: "tab"), 48)
        XCTAssertEqual(HostAgentKeyCodes.code(for: "f12"), 111)
        XCTAssertEqual(HostAgentKeyCodes.code(for: "pageDown"), 121)
        XCTAssertNil(HostAgentKeyCodes.code(for: "teleport"))
    }

    func testMarkedEventsReachTheInjectorOnTheDisplay() async throws {
        let poster = RecordingPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "agent-s-1")
        await injector.begin(generation: generation, display: display)
        var m = HostAgentActionMapper()
        for event in try m.events(for: .click(x: 100, y: 50, button: .left, count: 1, note: nil), frame: frame(), display: display) {
            let applied = try await injector.apply(event, generation: generation)
            XCTAssertTrue(applied)
        }
        let posted = await poster.events
        XCTAssertTrue(posted.contains(.button(.left, true, .init(x: 200, y: 100))))
        XCTAssertTrue(posted.contains(.button(.left, false, .init(x: 200, y: 100))))
    }

    func testPosterMarksEveryEvent() async throws {
        let marks = MarkLog()
        let poster = CGEventPoster(
            userDataMark: HostAgentInputMark, delivery: { .hidTap },
            deliver: { event, _ in marks.append(event.getIntegerValueField(.eventSourceUserData)) })
        try await poster.post(.key(36, true, []))
        try await poster.post(.text("a"))
        XCTAssertFalse(marks.values.isEmpty)
        XCTAssertTrue(marks.values.allSatisfy { $0 == HostAgentInputMark })
    }
}

actor RecordingPoster: HostEventPosting {
    private(set) var events: [HostPostedEvent] = []
    func pointerLocation() async -> HostPoint { .init(x: 10, y: 10) }
    func post(_ event: HostPostedEvent) async throws { events.append(event) }
}

final class MarkLog: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [Int64] = []
    func append(_ value: Int64) { lock.lock(); stored.append(value); lock.unlock() }
    var values: [Int64] { lock.lock(); defer { lock.unlock() }; return stored }
}
