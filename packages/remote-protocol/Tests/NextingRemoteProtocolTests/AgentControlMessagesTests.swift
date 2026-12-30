import XCTest
@testable import NextingRemoteProtocol

final class AgentControlMessagesTests: XCTestCase {
    func testActionsRoundTripByKind() throws {
        let json = #"[{"kind":"click","x":812,"y":433,"button":"left","count":1,"note":"导出"},{"kind":"type","text":"hero"},{"kind":"key","key":"return","modifiers":["command"]},{"kind":"wait","ms":300}]"#
        let actions = try JSONDecoder().decode([AgentControlAction].self, from: Data(json.utf8))
        XCTAssertEqual(actions.count, 4)
        XCTAssertEqual(actions[0], .click(x: 812, y: 433, button: .left, count: 1, note: "导出"))
        let again = try JSONDecoder().decode([AgentControlAction].self, from: JSONEncoder().encode(actions))
        XCTAssertEqual(again, actions)
    }

    func testUnknownKindIsRejected() {
        XCTAssertThrowsError(try JSONDecoder().decode([AgentControlAction].self, from: Data(#"[{"kind":"teleport"}]"#.utf8)))
    }

    func testLimits() {
        XCTAssertThrowsError(try AgentControlAction.validate(actions: Array(repeating: .move(x: 1, y: 1), count: 21)))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: []))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.type(text: String(repeating: "a", count: 2001), note: nil)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.type(text: "", note: nil)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.wait(ms: 2000), .wait(ms: 1001)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.wait(ms: -1)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.key(key: "q", modifiers: [.command], note: nil)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.key(key: "Q", modifiers: [.command, .shift], note: nil)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.key(key: "q", modifiers: [.command, .control], note: nil)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.key(key: "teleport", modifiers: [], note: nil)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.click(x: 1, y: 1, button: .left, count: 3, note: nil)]))
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.move(x: .nan, y: 1)]))
        XCTAssertNoThrow(try AgentControlAction.validate(actions: [.key(key: "s", modifiers: [.command], note: nil)]))
        XCTAssertNoThrow(try AgentControlAction.validate(actions: [.key(key: "f12", modifiers: [], note: nil), .wait(ms: 3000)]))
    }

    func testForbiddenShortcutIsNamed() {
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.key(key: "q", modifiers: [.command], note: nil)])) {
            XCTAssertEqual($0 as? AgentControlWireError, .invalidAction("forbidden_shortcut"))
        }
    }

    func testSessionEndingShortcutsAreRefused() {
        let refused: [(String, [AgentControlModifier])] = [
            ("q", [.command]), ("Q", [.command]),
            ("q", [.command, .shift]), ("Q", [.shift, .command]),
            ("q", [.command, .option, .shift]),
            ("q", [.control, .command]), ("Q", [.command, .control]),
            ("q", [.command, .option]), ("q", [.command, .option, .shift, .control]),
            ("escape", [.command, .option]), ("escape", [.option, .command]),
            ("escape", [.command, .option, .shift]),
            ("escape", [.command, .option, .control]),
            ("escape", [.command, .option, .shift, .control]),
            ("Escape", [.command, .option]), ("ESCAPE", [.command, .option, .shift]),
        ]
        for (key, modifiers) in refused {
            XCTAssertThrowsError(
                try AgentControlAction.validate(actions: [.key(key: key, modifiers: modifiers, note: nil)]),
                "\(key) \(modifiers)"
            ) {
                XCTAssertEqual($0 as? AgentControlWireError, .invalidAction("forbidden_shortcut"), "\(key) \(modifiers)")
            }
        }
        // One refused shortcut refuses the whole batch.
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [
            .click(x: 1, y: 1, button: .left, count: 1, note: nil),
            .key(key: "escape", modifiers: [.option, .command], note: nil),
        ])) {
            XCTAssertEqual($0 as? AgentControlWireError, .invalidAction("forbidden_shortcut"))
        }
    }

    func testClosingDeletingAndOrdinaryShortcutsStayAllowed() {
        let allowed: [(String, [AgentControlModifier])] = [
            ("w", [.command]), ("W", [.command]), ("w", [.command, .shift]), ("w", [.command, .option]),
            ("delete", [.command]), ("delete", [.command, .option]), ("forwardDelete", [.command]),
            ("escape", []), ("escape", [.command]), ("escape", [.option]), ("escape", [.shift]),
            ("escape", [.control]), ("escape", [.command, .shift]), ("escape", [.option, .shift, .control]),
            ("q", []), ("Q", [.shift]), ("q", [.control]), ("q", [.option]), ("q", [.control, .option, .shift]),
            ("tab", [.command]), ("space", [.command]), ("h", [.command]), ("m", [.command]),
            ("f4", [.command, .option]), ("f12", []),
        ]
        for (key, modifiers) in allowed {
            XCTAssertNoThrow(
                try AgentControlAction.validate(actions: [.key(key: key, modifiers: modifiers, note: nil)]),
                "\(key) \(modifiers)")
        }
        // A misspelt key name that is not a refused shortcut is still just a bad key.
        XCTAssertThrowsError(try AgentControlAction.validate(actions: [.key(key: "Escape", modifiers: [.command], note: nil)])) {
            XCTAssertEqual($0 as? AgentControlWireError, .invalidAction("key"))
        }
    }

    func testFrameLengthBounds() throws {
        let body = Data("{}".utf8)
        let framed = try AgentControlFrameLength.encode(body)
        XCTAssertEqual(framed.prefix(4), Data([0, 0, 0, 2]))
        XCTAssertEqual(try AgentControlFrameLength.decodeLength(framed.prefix(4)), 2)
        XCTAssertThrowsError(try AgentControlFrameLength.decodeLength(Data([0, 0, 0, 0])))
        XCTAssertThrowsError(try AgentControlFrameLength.decodeLength(Data([0, 0x08, 0, 1])))
        XCTAssertEqual(try AgentControlFrameLength.decodeLength(Data([0, 0x08, 0, 0])), 524_288)
        XCTAssertThrowsError(try AgentControlFrameLength.encode(Data()))
    }

    func testStateDecodesClosedReasons() throws {
        let json = #"{"sessionId":"s","phase":"ended","reason":"idle_timeout","epoch":3,"startedAt":1,"lastRequestAt":2,"endsAt":3,"source":{"deviceId":"computer-aa","name":"Mac mini"},"initiator":{"kind":"nexting","label":"Nexting Agent"},"frames":1,"actions":0}"#
        let s = try JSONDecoder().decode(AgentControlState.self, from: Data(json.utf8))
        XCTAssertEqual(s.reason, .idleTimeout)
        XCTAssertThrowsError(try JSONDecoder().decode(AgentControlState.self, from: Data(json.replacingOccurrences(of: "idle_timeout", with: "bored").utf8)))
    }

    func testStateEncodesNullReasonExplicitly() throws {
        let state = AgentControlState(sessionId: "s", phase: .active, reason: nil, epoch: 1, startedAt: 1, lastRequestAt: 1, endsAt: 2, source: .init(deviceId: "computer-aa", name: nil), initiator: .init(kind: "nexting", label: "Nexting Agent"), frames: 0, actions: 0)
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String: Any]
        XCTAssertTrue(object?["reason"] is NSNull)
    }
}
