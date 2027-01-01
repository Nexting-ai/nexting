import CoreGraphics
import Foundation
import XCTest
@testable import NextingRemoteMac
import NextingRemoteProtocol

@MainActor
final class HostAppControlTests: XCTestCase {
    final class Target: HostAppControlTarget {
        let id: String
        let pid: Int
        init(id: String = "target-1", pid: Int = 100) { self.id = id; self.pid = pid }
        var metadata: [String: Any] { ["targetId": id, "kind": "window", "title": "Fixture \(id)", "pid": pid] }
    }
    final class Backend: HostAppControlBackend {
        var all: [Target] = [Target()]
        var target: Target { all[0] }
        var invalid: Set<String> = []
        var unknownFor: Set<String> = []
        var applications = 0
        var applied: [String] = []
        var changesFocus = false
        var values: [String: String] = [:]
        /// Value a postcondition reads; becomes `after` once `pending` presses have elapsed.
        var valueAfterPress: [String: String] = [:]
        func targets(app filter: String?) throws -> [any HostAppControlTarget] { all }
        func validate(_ target: any HostAppControlTarget) -> Bool { !invalid.contains(target.id) }
        func observe(_ target: any HostAppControlTarget, screenshot: Bool, maxEdge: Int, query: String? = nil) throws -> HostAppControlObservation {
            .init(fields: ["elements": [
                ["elementId": "e1", "role": "AXButton", "title": "Go", "actions": ["AXPress"], "value": ""],
                ["elementId": "e2", "role": "AXTextField", "title": "Name", "actions": [], "settable": true, "value": values[target.id] ?? ""],
                ["elementId": "e3", "role": "AXStaticText", "value": "Status: \(values[target.id] ?? "idle")", "actions": []],
            ], "truncated": false, "capturedAt": 1])
        }
        func apply(_ action: [String: Any], target: any HostAppControlTarget, observation: HostAppControlObservation) throws -> [String: Any] {
            guard ["e1", "e2"].contains(action["elementId"] as? String) else { throw HostAppControlError("element_not_observed") }
            applications += 1
            applied.append(target.id)
            if unknownFor.contains(target.id) { throw HostAppControlError("result_unknown") }
            if action["kind"] as? String == "set_value" { values[target.id] = action["value"] as? String }
            if let after = valueAfterPress[target.id] { values[target.id] = after }
            return ["applied": 1, "focusChanged": changesFocus, "delivery": "accessibility"]
        }
        func evaluate(_ expect: HostAppExpect, target: any HostAppControlTarget, observation: HostAppControlObservation) -> HostAppExpectReading {
            guard !invalid.contains(target.id) else { return .unknown }
            let current = values[target.id] ?? ""
            switch expect.match {
            case .equals(let wanted): return current == wanted ? .met : .notMet
            case .contains(let wanted): return current.contains(wanted) ? .met : .notMet
            case .absent: return current.isEmpty ? .met : .notMet
            }
        }
    }
    final class Signals: HostAppHumanSignalSource {
        var humanSignal = "activation_only"
        var front: Int32?
        var handler: ((Int32) -> Void)?
        var starts = 0, stops = 0
        func frontmostProcess() -> Int32? { front }
        func start(onHuman: @escaping @MainActor (Int32) -> Void) { starts += 1; handler = onHuman }
        func stop() { stops += 1; handler = nil }
    }
    final class Clock { var now: TimeInterval = 0 }

    func request(_ driver: HostAppControlCoordinator, _ writer: HostAgentConnectionWriter?, _ op: String, _ extra: [String: Any] = [:]) async -> [String: Any] {
        var body = extra; body["v"] = 1; body["id"] = "test"; body["op"] = op
        let bytes = try! JSONSerialization.data(withJSONObject: body)
        return try! JSONSerialization.jsonObject(with: await driver.handle(bytes, writer: writer)) as! [String: Any]
    }

    // MARK: Legacy single-session protocol (Remote Access host socket, older harnesses)

    func testTargetsRequireVerifiedConnectionAndCannotCrossConnections() async {
        let backend = Backend(), driver = HostAppControlCoordinator(backend: Backend())
        let missing = await request(driver, nil, "app_targets")
        XCTAssertEqual(missing["error"] as? String, "peer_required")
        let d = HostAppControlCoordinator(backend: backend)
        let a = HostAgentConnectionWriter(fd: -1), b = HostAgentConnectionWriter(fd: -1)
        let listed = await request(d, a, "app_targets")
        XCTAssertEqual(listed["ok"] as? Bool, true)
        let foreign = await request(d, b, "app_begin", ["sessionId": "s", "targetId": "target-1"])
        XCTAssertEqual(foreign["error"] as? String, "target_not_listed")
        let begun = await request(d, a, "app_begin", ["sessionId": "s", "targetId": "target-1"])
        XCTAssertEqual(begun["ok"] as? Bool, true)
        let crossed = await request(d, b, "app_capture", ["sessionId": "s"])
        XCTAssertEqual(crossed["error"] as? String, "owner_mismatch")
    }

    func testDiscoveryExpiryAndApplicationFocusChangeStopFurtherActions() async {
        let backend = Backend(), writer = HostAgentConnectionWriter(fd: -1), clock = Clock()
        let driver = HostAppControlCoordinator(backend: backend, clock: { clock.now })
        _ = await request(driver, writer, "app_targets")
        clock.now = 61
        let late = await request(driver, writer, "app_begin", ["sessionId": "s", "targetId": "target-1"])
        XCTAssertEqual(late["error"] as? String, "target_not_listed")
        _ = await request(driver, writer, "app_targets")
        _ = await request(driver, writer, "app_begin", ["sessionId": "s", "targetId": "target-1"])
        backend.changesFocus = true
        let frame = await request(driver, writer, "app_capture", ["sessionId": "s"])["frame"] as! [String: Any]
        let args: [String: Any] = ["sessionId": "s", "epoch": 1, "frameId": frame["frameId"]!, "actions": [["kind": "press", "elementId": "e1"]]]
        let applied = await request(driver, writer, "app_act", args)
        XCTAssertEqual((applied["state"] as? [String: Any])?["phase"] as? String, "needs_human")
        let observed = await request(driver, writer, "app_capture", ["sessionId": "s"])
        XCTAssertEqual((observed["state"] as? [String: Any])?["phase"] as? String, "needs_human")
        let blocked = await request(driver, writer, "app_act", args)
        XCTAssertEqual(blocked["error"] as? String, "application_changed_focus")
        XCTAssertEqual(backend.applications, 1)
        clock.now = 1000
        let hello = await request(driver, writer, "app_hello")
        XCTAssertTrue(hello["activeSessionId"] is NSNull)
    }

    func testStaleTargetConsumedFramesAndNoGlobalInputFallback() async {
        let backend = Backend(), writer = HostAgentConnectionWriter(fd: -1), clock = Clock()
        let driver = HostAppControlCoordinator(backend: backend, clock: { clock.now })
        _ = await request(driver, writer, "app_targets")
        _ = await request(driver, writer, "app_begin", ["sessionId": "s", "targetId": "target-1"])
        let frame = await request(driver, writer, "app_capture", ["sessionId": "s"])["frame"] as! [String: Any]
        var args: [String: Any] = ["sessionId": "s", "frameId": frame["frameId"]!, "epoch": 1, "actions": [["kind": "key", "key": "space"]]]
        let key = await request(driver, writer, "app_act", args)
        XCTAssertEqual(key["error"] as? String, "background_action_required")
        XCTAssertEqual(backend.applications, 0)
        args["actions"] = [["kind": "press", "elementId": "e1", "action": "AXPress"]]
        let first = await request(driver, writer, "app_act", args)
        XCTAssertEqual(first["applied"] as? Int, 1)
        let reused = await request(driver, writer, "app_act", args)
        XCTAssertEqual(reused["error"] as? String, "frame_stale")
        let next = await request(driver, writer, "app_capture", ["sessionId": "s"])["frame"] as! [String: Any]
        args["frameId"] = next["frameId"]
        clock.now = 31
        let expired = await request(driver, writer, "app_act", args)
        XCTAssertEqual(expired["error"] as? String, "frame_stale")
        backend.invalid = ["target-1"]
        let changed = await request(driver, writer, "app_capture", ["sessionId": "s"])
        XCTAssertEqual(changed["error"] as? String, "target_changed")
        let ended = await request(driver, writer, "app_end", ["sessionId": "s"])
        XCTAssertEqual(ended["ok"] as? Bool, true)
        XCTAssertEqual(backend.applications, 1)
    }

    func testLegacyModeKeepsOneSessionAndHasNoBatchOps() async {
        let writer = HostAgentConnectionWriter(fd: -1)
        let driver = HostAppControlCoordinator(backend: Backend(), signals: Signals())
        _ = await request(driver, writer, "app_targets")
        _ = await request(driver, writer, "app_begin", ["sessionId": "a", "targetId": "target-1"])
        let second = await request(driver, writer, "app_begin", ["sessionId": "b", "targetId": "target-1"])
        XCTAssertEqual(second["error"] as? String, "session_busy")
        let hello = await request(driver, writer, "app_hello")
        XCTAssertNil(hello["multi"])
        XCTAssertEqual(hello["activeSessionId"] as? String, "a")
        XCTAssertEqual(Set(hello.keys), ["ok", "starting", "activeSessionId", "v", "id"])
        for op in ["app_capture_many", "app_act_many", "app_receipts"] {
            let refused = await request(driver, writer, op, ["items": [["sessionId": "a", "itemKey": "k"]]])
            XCTAssertEqual(refused["error"] as? String, "bad_request")
        }
        let frame = await request(driver, writer, "app_capture", ["sessionId": "a"])
        XCTAssertNil((frame["frame"] as? [String: Any])?["detail"])
        let state = frame["state"] as? [String: Any]
        XCTAssertEqual(state?["phase"] as? String, "active")
        XCTAssertEqual(state?["epoch"] as? Int, 1)
        XCTAssertEqual(state?.count, 2)
    }

    // MARK: Multi-session

    func multiDriver(_ backend: Backend, _ clock: Clock = Clock(), signals: Signals = Signals()) -> HostAppControlCoordinator {
        HostAppControlCoordinator(backend: backend, clock: { clock.now }, multiSession: true, signals: signals, sleep: { clock.now += $0 })
    }

    func testMultiSessionCapsPerConnectionAndPerHost() async {
        let backend = Backend()
        let driver = multiDriver(backend)
        let writers = (0..<3).map { _ in HostAgentConnectionWriter(fd: -1) }
        for writer in writers { _ = await request(driver, writer, "app_targets") }
        for index in 0..<32 {
            let begun = await request(driver, writers[0], "app_begin", ["sessionId": "a\(index)", "targetId": "target-1"])
            XCTAssertEqual(begun["ok"] as? Bool, true)
        }
        let duplicate = await request(driver, writers[0], "app_begin", ["sessionId": "a0", "targetId": "target-1"])
        XCTAssertEqual(duplicate["error"] as? String, "session_busy")
        let overConnection = await request(driver, writers[0], "app_begin", ["sessionId": "a32", "targetId": "target-1"])
        XCTAssertEqual(overConnection["error"] as? String, "surface_capacity")
        for index in 0..<32 {
            _ = await request(driver, writers[1], "app_begin", ["sessionId": "b\(index)", "targetId": "target-1"])
        }
        let overHost = await request(driver, writers[2], "app_begin", ["sessionId": "c0", "targetId": "target-1"])
        XCTAssertEqual(overHost["error"] as? String, "surface_capacity")
        let hello = await request(driver, writers[0], "app_hello")
        XCTAssertEqual(hello["multi"] as? Int, 1)
        XCTAssertEqual((hello["sessions"] as? [[String: Any]])?.count, 32)
        XCTAssertEqual(hello["activeSessionId"] as? String, "a31")
        // Closing one connection ends only that connection's sessions.
        writers[1].markClosed()
        for _ in 0..<100 where driver.sessionCount != 32 { await Task.yield() }
        XCTAssertEqual(driver.sessionCount, 32)
        let roomAgain = await request(driver, writers[2], "app_begin", ["sessionId": "c0", "targetId": "target-1"])
        XCTAssertEqual(roomAgain["ok"] as? Bool, true)
    }

    func testPerSessionExpiryAndFramesAreIndependent() async {
        let backend = Backend(), clock = Clock(), writer = HostAgentConnectionWriter(fd: -1)
        backend.all = [Target(id: "t1", pid: 100), Target(id: "t2", pid: 200)]
        let driver = multiDriver(backend, clock)
        _ = await request(driver, writer, "app_targets")
        _ = await request(driver, writer, "app_begin", ["sessionId": "short", "targetId": "t1", "maxSeconds": 60])
        _ = await request(driver, writer, "app_begin", ["sessionId": "long", "targetId": "t2", "maxSeconds": 600])
        let frames = await request(driver, writer, "app_capture_many", ["items": [["sessionId": "short"], ["sessionId": "long"]]])["results"] as! [[String: Any]]
        let shortFrame = frames[0]["frame"] as! [String: Any], longFrame = frames[1]["frame"] as! [String: Any]
        XCTAssertNotEqual(shortFrame["frameId"] as? String, longFrame["frameId"] as? String)
        // A frame of another session never authorizes this one.
        let crossed = await request(driver, writer, "app_act", ["sessionId": "long", "epoch": 1, "frameId": shortFrame["frameId"]!, "actions": [["kind": "press", "elementId": "e1"]]])
        XCTAssertEqual(crossed["error"] as? String, "frame_stale")
        clock.now = 61
        let expired = await request(driver, writer, "app_capture", ["sessionId": "short"])
        XCTAssertEqual(expired["error"] as? String, "owner_mismatch")
        let survivor = await request(driver, writer, "app_capture", ["sessionId": "long"])
        XCTAssertEqual(survivor["ok"] as? Bool, true)
    }

    func testCaptureManyReturnsCompactPerItemResults() async {
        let backend = Backend(), writer = HostAgentConnectionWriter(fd: -1)
        backend.all = [Target(id: "t1", pid: 100), Target(id: "t2", pid: 200)]
        backend.values = ["t1": "Ada"]
        let driver = multiDriver(backend)
        _ = await request(driver, writer, "app_targets")
        _ = await request(driver, writer, "app_begin", ["sessionId": "s1", "targetId": "t1"])
        _ = await request(driver, writer, "app_begin", ["sessionId": "s2", "targetId": "t2"])
        backend.invalid = ["t2"]
        let answer = await request(driver, writer, "app_capture_many", ["items": [["sessionId": "s1"], ["sessionId": "s2"], ["sessionId": "nope"], ["sessionId": "s1x", "detail": "full"]]])
        let results = answer["results"] as! [[String: Any]]
        XCTAssertEqual(answer["humanSignal"] as? String, "activation_only")
        XCTAssertEqual(results.map { $0["ok"] as? Bool }, [true, false, false, false])
        XCTAssertEqual(results.map { $0["error"] as? String }, [nil, "target_changed", "owner_mismatch", "owner_mismatch"])
        let frame = results[0]["frame"] as! [String: Any]
        XCTAssertEqual(frame["detail"] as? String, "compact")
        XCTAssertEqual(frame["epoch"] as? Int, 1)
        let controls = frame["controls"] as! [[String: Any]]
        XCTAssertEqual(controls.map { $0["elementId"] as? String }, ["e1", "e2"])
        XCTAssertEqual(controls[1]["value"] as? String, "Ada")
        XCTAssertNil(controls[0]["bounds"])
        XCTAssertEqual(frame["text"] as? String, "Status: Ada")
        XCTAssertNil(frame["elements"])
        // Changed-since-last markers on the next compact observation.
        backend.invalid = []
        backend.values["t1"] = "Grace"
        let again = await request(driver, writer, "app_capture_many", ["items": [["sessionId": "s1"], ["sessionId": "s2", "detail": "full"]]])["results"] as! [[String: Any]]
        let marked = (again[0]["frame"] as! [String: Any])["controls"] as! [[String: Any]]
        XCTAssertEqual(marked[1]["changed"] as? Bool, true)
        XCTAssertNil(marked[0]["changed"])
        let full = again[1]["frame"] as! [String: Any]
        XCTAssertEqual(full["detail"] as? String, "full")
        XCTAssertEqual((full["elements"] as? [[String: Any]])?.count, 3)
        XCTAssertNotNil(again[1]["target"])
        // Batch shape refusals.
        for items in [[["sessionId": "s1"], ["sessionId": "s1"]], [["sessionId": "s1", "detail": "full"], ["sessionId": "s2", "detail": "full"]], Array(repeating: ["sessionId": "s1"], count: 13), []] {
            let refused = await request(driver, writer, "app_capture_many", ["items": items])
            XCTAssertEqual(refused["error"] as? String, "invalid_batch")
        }
    }

    func compactFrame(_ driver: HostAppControlCoordinator, _ writer: HostAgentConnectionWriter, _ sessions: [String]) async -> [String: [String: Any]] {
        let results = await request(driver, writer, "app_capture_many", ["items": sessions.map { ["sessionId": $0] }])["results"] as! [[String: Any]]
        return Dictionary(uniqueKeysWithValues: results.map { ($0["sessionId"] as! String, $0["frame"] as? [String: Any] ?? [:]) })
    }

    func item(_ key: String, _ session: String, _ frame: [String: Any]?, _ action: [String: Any] = ["kind": "press", "elementId": "e1"], extra: [String: Any] = [:]) -> [String: Any] {
        var item: [String: Any] = ["itemKey": key, "sessionId": session, "epoch": frame?["epoch"] ?? 1, "frameId": frame?["frameId"] ?? "none", "action": action]
        item.merge(extra) { _, new in new }
        return item
    }

    func testActManyMixedOutcomesPostconditionsAndNextObservation() async {
        let backend = Backend(), clock = Clock(), writer = HostAgentConnectionWriter(fd: -1)
        backend.all = [Target(id: "t1", pid: 100), Target(id: "t2", pid: 200), Target(id: "t3", pid: 300), Target(id: "t4", pid: 400), Target(id: "t5", pid: 500)]
        backend.unknownFor = ["t3"]
        backend.values = ["t4": "already"]
        backend.valueAfterPress = ["t5": "later"]
        let driver = multiDriver(backend, clock)
        _ = await request(driver, writer, "app_targets")
        for index in 1...5 { _ = await request(driver, writer, "app_begin", ["sessionId": "s\(index)", "targetId": "t\(index)"]) }
        let frames = await compactFrame(driver, writer, ["s1", "s2", "s3", "s4", "s5"])
        let expectValue: (String) -> [String: Any] = { ["elementId": "e2", "field": "value", "equals": $0, "waitMs": 500] }
        let answer = await request(driver, writer, "app_act_many", ["items": [
            item("b:1", "s1", frames["s1"], ["kind": "set_value", "elementId": "e2", "value": "Ada"], extra: ["expect": expectValue("Ada")]),
            item("b:2", "s2", ["frameId": "stale", "epoch": 1]),
            item("b:3", "s3", frames["s3"], extra: ["expect": expectValue("x")]),
            item("b:4", "s4", frames["s4"], extra: ["expect": expectValue("already")]),
            item("b:5", "s5", frames["s5"], extra: ["expect": expectValue("never"), "observe": "none"]),
            item("b:6", "s6", frames["s1"]),
        ]])
        let results = answer["results"] as! [[String: Any]]
        XCTAssertEqual(results.map { $0["result"] as? String }, ["applied", "rejected", "unknown", "rejected", "applied", "rejected"])
        XCTAssertEqual(results.map { $0["code"] as? String }, [nil, "frame_stale", "result_unknown", "verify_not_discriminative", nil, "owner_mismatch"])
        XCTAssertEqual(results.map { $0["postcondition"] as? String }, ["met", nil, "unknown", nil, "not_met", nil])
        XCTAssertEqual(backend.applied, ["t1", "t3", "t5"])
        // Applied items (and pre-input refusals) carry the next compact, single-use frame unless observe:"none".
        let next = results[0]["frame"] as! [String: Any]
        XCTAssertEqual(next["detail"] as? String, "compact")
        XCTAssertNotEqual(next["frameId"] as? String, frames["s1"]?["frameId"] as? String)
        XCTAssertNotNil(results[1]["frame"])
        XCTAssertNil(results[4]["frame"])
        XCTAssertNil(results[5]["frame"])
        // One shared settle (300 ms default) plus postcondition polling for the 500 ms waits.
        XCTAssertGreaterThanOrEqual(clock.now, 0.8)
        XCTAssertLessThan(clock.now, 2)
        // The returned frame authorizes exactly one further action.
        let follow = await request(driver, writer, "app_act_many", ["items": [item("c:1", "s1", next, extra: ["observe": "none"])]])
        XCTAssertEqual((follow["results"] as! [[String: Any]])[0]["result"] as? String, "applied")
        let replay = await request(driver, writer, "app_act_many", ["items": [item("c:2", "s1", next, extra: ["observe": "none"])]])
        XCTAssertEqual((replay["results"] as! [[String: Any]])[0]["code"] as? String, "frame_stale")
        // Item-level shape refusals deliver nothing.
        let shapes = await request(driver, writer, "app_act_many", ["items": [
            item("d:1", "s2", frames["s2"], ["kind": "key", "elementId": "e1"]),
            item("d:2", "s4", frames["s4"], extra: ["expect": ["field": "value", "equals": "x"]]),
        ]])
        XCTAssertEqual((shapes["results"] as! [[String: Any]]).map { $0["code"] as? String }, ["background_action_required", "invalid_expect"])
        let duplicateKeys = await request(driver, writer, "app_act_many", ["items": [item("e", "s1", nil), item("e", "s2", nil)]])
        XCTAssertEqual(duplicateKeys["error"] as? String, "invalid_batch")
        let twoForOne = await request(driver, writer, "app_act_many", ["items": [item("f:1", "s1", nil), item("f:2", "s1", nil)]])
        XCTAssertEqual(twoForOne["error"] as? String, "invalid_batch")
        XCTAssertEqual(backend.applied, ["t1", "t3", "t5", "t1"])
    }

    func testDuplicateItemKeyReturnsTheSameReceiptWithoutSecondDelivery() async {
        let backend = Backend(), writer = HostAgentConnectionWriter(fd: -1)
        let driver = multiDriver(backend)
        _ = await request(driver, writer, "app_targets")
        _ = await request(driver, writer, "app_begin", ["sessionId": "s", "targetId": "target-1"])
        let frame = await compactFrame(driver, writer, ["s"])["s"]
        let sent = item("batch:1", "s", frame, extra: ["observe": "none"])
        let first = (await request(driver, writer, "app_act_many", ["items": [sent]])["results"] as! [[String: Any]])[0]
        XCTAssertEqual(first["result"] as? String, "applied")
        let again = (await request(driver, writer, "app_act_many", ["items": [sent]])["results"] as! [[String: Any]])[0]
        XCTAssertEqual(again["result"] as? String, "applied")
        XCTAssertEqual(again["duplicate"] as? Bool, true)
        XCTAssertEqual(backend.applications, 1)
        var changed = sent; changed["action"] = ["kind": "set_value", "elementId": "e2", "value": "other"]
        let conflict = (await request(driver, writer, "app_act_many", ["items": [changed]])["results"] as! [[String: Any]])[0]
        XCTAssertEqual(conflict["code"] as? String, "operation_conflict")
        XCTAssertEqual(backend.applications, 1)
        let receipts = await request(driver, writer, "app_receipts", ["items": [["sessionId": "s", "itemKey": "batch:1"], ["sessionId": "s", "itemKey": "never"], ["sessionId": "gone", "itemKey": "x"]]])
        let rows = receipts["results"] as! [[String: Any]]
        XCTAssertEqual(rows[0]["found"] as? Bool, true)
        XCTAssertEqual(rows[0]["result"] as? String, "applied")
        XCTAssertEqual(rows[1]["found"] as? Bool, false)
        XCTAssertEqual(rows[2]["code"] as? String, "owner_mismatch")
    }

    func testDuplicateDuringSettleReadsPendingAndNeverDeliversTwice() async {
        let backend = Backend(), clock = Clock(), writer = HostAgentConnectionWriter(fd: -1)
        var duplicate: [String: Any]?
        var driverRef: HostAppControlCoordinator?
        var sent: [String: Any] = [:]
        let driver = HostAppControlCoordinator(backend: backend, clock: { clock.now }, multiSession: true, signals: Signals(), sleep: { seconds in
            clock.now += seconds
            if duplicate == nil, let driverRef {
                duplicate = (await self.request(driverRef, writer, "app_act_many", ["items": [sent]])["results"] as! [[String: Any]])[0]
            }
        })
        driverRef = driver
        _ = await request(driver, writer, "app_targets")
        _ = await request(driver, writer, "app_begin", ["sessionId": "s", "targetId": "target-1"])
        sent = item("k", "s", await compactFrame(driver, writer, ["s"])["s"])
        let first = (await request(driver, writer, "app_act_many", ["items": [sent]])["results"] as! [[String: Any]])[0]
        XCTAssertEqual(first["result"] as? String, "applied")
        XCTAssertEqual(duplicate?["result"] as? String, "pending")
        XCTAssertEqual(backend.applications, 1)
    }

    // MARK: Human priority per App

    func testHumanActivationPausesEverySurfaceOfThatPidOnlyAndResumesAfterQuiet() async {
        let backend = Backend(), clock = Clock(), signals = Signals(), writer = HostAgentConnectionWriter(fd: -1)
        backend.all = [Target(id: "w1", pid: 100), Target(id: "w2", pid: 100), Target(id: "other", pid: 200)]
        let driver = multiDriver(backend, clock, signals: signals)
        _ = await request(driver, writer, "app_targets")
        XCTAssertEqual(signals.starts, 0)
        for (session, target) in [("a", "w1"), ("b", "w2"), ("c", "other")] {
            _ = await request(driver, writer, "app_begin", ["sessionId": session, "targetId": target])
        }
        XCTAssertEqual(signals.starts, 1)
        let frames = await compactFrame(driver, writer, ["a", "b", "c"])
        signals.front = 100
        signals.handler?(100)
        let hello = await request(driver, writer, "app_hello")
        let phases = Dictionary(uniqueKeysWithValues: (hello["sessions"] as! [[String: Any]]).map { ($0["sessionId"] as! String, ($0["phase"] as! String, $0["epoch"] as! Int)) })
        XCTAssertEqual(phases["a"]?.0, "paused_human"); XCTAssertEqual(phases["a"]?.1, 2)
        XCTAssertEqual(phases["b"]?.0, "paused_human")
        XCTAssertEqual(phases["c"]?.0, "active"); XCTAssertEqual(phases["c"]?.1, 1)
        let batch = await request(driver, writer, "app_act_many", ["items": [item("x:a", "a", frames["a"]), item("x:c", "c", frames["c"])]])
        let results = batch["results"] as! [[String: Any]]
        XCTAssertEqual(results[0]["code"] as? String, "human_active")
        XCTAssertNil(results[0]["frame"])
        XCTAssertEqual(results[1]["result"] as? String, "applied")
        XCTAssertEqual(backend.applied, ["other"])
        // Still frontmost: no resume however long it is quiet.
        clock.now += 10
        var observed = await request(driver, writer, "app_capture_many", ["items": [["sessionId": "a"]]])["results"] as! [[String: Any]]
        XCTAssertEqual((observed[0]["state"] as? [String: Any])?["phase"] as? String, "paused_human")
        // Left the front, but a human touch 1 s ago: still paused.
        signals.front = 200
        signals.handler?(100)
        clock.now += 1
        observed = await request(driver, writer, "app_capture_many", ["items": [["sessionId": "a"]]])["results"] as! [[String: Any]]
        XCTAssertEqual((observed[0]["state"] as? [String: Any])?["phase"] as? String, "paused_human")
        // ≥ 2 s quiet and not frontmost: the next observation resumes with a new epoch.
        clock.now += 1.5
        observed = await request(driver, writer, "app_capture_many", ["items": [["sessionId": "a"]]])["results"] as! [[String: Any]]
        let state = observed[0]["state"] as! [String: Any]
        XCTAssertEqual(state["phase"] as? String, "active")
        XCTAssertEqual(state["epoch"] as? Int, 3)
        XCTAssertEqual((observed[0]["frame"] as? [String: Any])?["epoch"] as? Int, 3)
        // An old-epoch frame never authorizes input after a resume; no automatic replay happened.
        let stale = await request(driver, writer, "app_act_many", ["items": [item("y:a", "a", frames["a"])]])
        XCTAssertEqual((stale["results"] as! [[String: Any]])[0]["code"] as? String, "frame_stale")
        XCTAssertEqual(backend.applied, ["other"])
        // b was never observed again, so it stays paused (resume only on observation).
        let bState = (await request(driver, writer, "app_hello"))["sessions"] as! [[String: Any]]
        XCTAssertEqual(bState.first { $0["sessionId"] as? String == "b" }?["phase"] as? String, "paused_human")
        for session in ["a", "b", "c"] { _ = await request(driver, writer, "app_end", ["sessionId": session]) }
        XCTAssertEqual(signals.stops, 1)
    }

    func testNeedsHumanNeverAutoResumesAndFrontmostBeginIsReadOnly() async {
        let backend = Backend(), clock = Clock(), signals = Signals(), writer = HostAgentConnectionWriter(fd: -1)
        backend.all = [Target(id: "w1", pid: 100), Target(id: "front", pid: 300)]
        let driver = multiDriver(backend, clock, signals: signals)
        signals.front = 300
        _ = await request(driver, writer, "app_targets")
        let readOnly = await request(driver, writer, "app_begin", ["sessionId": "f", "targetId": "front"])
        XCTAssertEqual((readOnly["state"] as? [String: Any])?["phase"] as? String, "paused_human")
        let observed = await request(driver, writer, "app_capture", ["sessionId": "f"])
        XCTAssertEqual(observed["ok"] as? Bool, true)
        let frame = observed["frame"] as! [String: Any]
        let refused = await request(driver, writer, "app_act", ["sessionId": "f", "epoch": frame["epoch"]!, "frameId": frame["frameId"]!, "actions": [["kind": "press", "elementId": "e1"]]])
        XCTAssertEqual(refused["error"] as? String, "human_active")
        XCTAssertEqual(backend.applications, 0)

        _ = await request(driver, writer, "app_begin", ["sessionId": "n", "targetId": "w1"])
        backend.changesFocus = true
        let frames = await compactFrame(driver, writer, ["n"])
        let acted = await request(driver, writer, "app_act_many", ["items": [item("n:1", "n", frames["n"])]])
        XCTAssertEqual(((acted["results"] as! [[String: Any]])[0]["state"] as? [String: Any])?["phase"] as? String, "needs_human")
        signals.handler?(100)
        clock.now += 30
        let later = await request(driver, writer, "app_capture_many", ["items": [["sessionId": "n"]]])["results"] as! [[String: Any]]
        XCTAssertEqual((later[0]["state"] as? [String: Any])?["phase"] as? String, "needs_human")
        let blocked = await request(driver, writer, "app_act_many", ["items": [item("n:2", "n", later[0]["frame"] as? [String: Any])]])
        XCTAssertEqual((blocked["results"] as! [[String: Any]])[0]["code"] as? String, "application_changed_focus")
        XCTAssertEqual(backend.applications, 1)
    }

    func testHumanSignalIsReportedAndEndAllStopsSignals() async {
        let backend = Backend(), signals = Signals(), writer = HostAgentConnectionWriter(fd: -1)
        signals.humanSignal = "hid"
        let driver = multiDriver(backend, signals: signals)
        _ = await request(driver, writer, "app_targets")
        let begun = await request(driver, writer, "app_begin", ["sessionId": "s", "targetId": "target-1"])
        XCTAssertEqual((begun["state"] as? [String: Any])?["humanSignal"] as? String, "hid")
        let hello = await request(driver, writer, "app_hello")
        XCTAssertEqual(hello["humanSignal"] as? String, "hid")
        driver.endAll()
        XCTAssertEqual(signals.stops, 1)
        let gone = await request(driver, writer, "app_capture", ["sessionId": "s"])
        XCTAssertEqual(gone["error"] as? String, "owner_mismatch")
    }

    func testCompactObservationStaysWithinBudget() {
        let nodes: [[String: Any]] = (0..<400).map { ["elementId": "e\($0)", "role": "AXButton", "title": String(repeating: "label", count: 30), "value": String(repeating: "v", count: 500), "actions": ["AXPress"]] }
            + (0..<200).map { _ in ["role": "AXStaticText", "value": String(repeating: "文", count: 100), "actions": []] }
        let (compact, _) = HostAppControlCoordinator.compact(["elements": nodes, "truncated": false], previous: [:])
        let bytes = try! JSONSerialization.data(withJSONObject: compact).count
        XCTAssertLessThanOrEqual(bytes, 8192)
        XCTAssertLessThanOrEqual((compact["controls"] as! [Any]).count, 60)
        XCTAssertLessThanOrEqual((compact["text"] as! String).count, 2000)
        XCTAssertEqual(compact["truncated"] as? Bool, true)
        XCTAssertEqual(compact["controlCount"] as? Int, 400)
    }

    func testExpectParsing() throws {
        XCTAssertNil(try HostAppExpect.parse(nil))
        let parsed = try HostAppExpect.parse(["query": "Total", "field": "value", "contains": "42"])
        XCTAssertEqual(parsed, HostAppExpect(elementId: nil, query: "Total", field: .value, match: .contains("42"), waitMs: 1000))
        let bad: [[String: Any]] = [
            ["field": "value", "equals": "x"], // no element or query
            ["elementId": "e", "query": "q", "field": "value", "equals": "x"],
            ["elementId": "e", "field": "value", "equals": "x", "contains": "y"],
            ["elementId": "e", "field": "selected", "equals": "yes"],
            ["elementId": "e", "field": "exists", "contains": "x"],
            ["elementId": "e", "field": "value", "equals": "x", "waitMs": 6000],
            ["elementId": "e", "field": "color", "equals": "x"],
        ]
        for body in bad { XCTAssertThrowsError(try HostAppExpect.parse(body)) }
    }

    // MARK: Live signal source (no real tap; never prompts)

    func testLiveSignalsNeverCreateATapWithoutAnExistingGrant() {
        var taps = 0
        let source = HostAppLiveHumanSignals(listenAccess: { false }, tapFactory: { _, _ in taps += 1; return {} })
        source.start { _ in }
        XCTAssertEqual(source.humanSignal, "activation_only")
        XCTAssertEqual(taps, 0)
        source.stop()
        let granted = HostAppLiveHumanSignals(listenAccess: { true }, tapFactory: { _, _ in taps += 1; return {} })
        granted.start { _ in }
        XCTAssertEqual(granted.humanSignal, "hid")
        XCTAssertEqual(taps, 1)
        granted.stop()
        let refused = HostAppLiveHumanSignals(listenAccess: { true }, tapFactory: { _, _ in nil })
        refused.start { _ in }
        XCTAssertEqual(refused.humanSignal, "activation_only")
        refused.stop()
    }

    func testLiveSignalsAttributeHumanEventsToThePidUnderThePointerOrFront() {
        let clock = Clock()
        var delivered: [Int32] = []
        var tap: ((CGEventType, CGPoint, Int64) -> Void)?
        let source = HostAppLiveHumanSignals(
            listenAccess: { true }, tapFactory: { _, handler in tap = handler; return {} },
            frontmost: { 7 }, windowOwner: { $0.x < 100 ? 100 : 200 }, clock: { clock.now })
        source.start { delivered.append($0) }
        tap?(.leftMouseDown, CGPoint(x: 10, y: 10), 0)
        tap?(.rightMouseDown, CGPoint(x: 500, y: 10), 0)
        tap?(.keyDown, .zero, 0)
        tap?(.leftMouseDown, CGPoint(x: 10, y: 10), HostAgentInputMark) // agent-marked: ignored
        tap?(.scrollWheel, CGPoint(x: 10, y: 10), 0)
        tap?(.scrollWheel, CGPoint(x: 10, y: 10), 0) // throttled within 100 ms
        clock.now += 0.2
        tap?(.scrollWheel, CGPoint(x: 500, y: 10), 0)
        XCTAssertEqual(delivered, [100, 200, 7, 100, 200])
        source.stop()
    }
}

/// The app endpoint is its own signed-peer socket: no Remote Access, screen coordinator,
/// injector, indicator or power state is involved in starting or serving it.
final class HostAppControlEndpointTests: XCTestCase {
    private struct Accept: HostAgentPeerVerifier {
        func verify(socket: Int32) -> HostAgentPeerVerdict { .accepted }
    }

    func testEndpointServesMultiSessionAppOpsOnlyAndFollowsTheAccount() async throws {
        let dir = URL(fileURLWithPath: "/tmp/nx-app-\(UUID().uuidString.prefix(6))")
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("app-control.sock")
        let created = Counter()
        let endpoint = await HostAppControlEndpoint(path: path, verifier: Accept()) {
            created.increment()
            return HostAppControlCoordinator(backend: HostAppControlTests.Backend(), multiSession: true, signals: HostAppControlTests.Signals())
        }
        let started = await endpoint.activate(account: "acct-a")
        XCTAssertTrue(started)
        let hello = try await Task.detached { try UnixFrameClient.roundTrip(path: path, json: #"{"v":1,"id":"h","op":"app_hello"}"#) }.value
        XCTAssertTrue(hello.contains(#""multi":1"#), hello)
        let screen = try await Task.detached { try UnixFrameClient.roundTrip(path: path, json: #"{"v":1,"id":"s","op":"begin"}"#) }.value
        XCTAssertTrue(screen.contains(#""error":"unsupported_op""#), screen)
        _ = await endpoint.activate(account: "acct-a")
        XCTAssertEqual(created.value, 1)
        _ = await endpoint.activate(account: "acct-b")
        XCTAssertEqual(created.value, 2)
        let account = await endpoint.activeAccount
        XCTAssertEqual(account, "acct-b")
        await endpoint.deactivate()
        XCTAssertFalse(FileManager.default.fileExists(atPath: path.path))
        let none = await endpoint.activeAccount
        XCTAssertNil(none)
    }

    func testSocketPathPolicy() {
        XCTAssertEqual(HostAppControlEndpoint.socketPath(home: URL(fileURLWithPath: "/Users/sample"))?.path, "/Users/sample/\(RemoteProductIdentity.stateDirectoryName)/app-control/app-control.sock")
        XCTAssertNil(HostAppControlEndpoint.socketPath(home: URL(fileURLWithPath: "/Users/" + String(repeating: "x", count: 90))))
    }
}
