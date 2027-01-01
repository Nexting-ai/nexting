import CoreGraphics
import Foundation
import XCTest
@testable import NextingRemoteMac
@testable import NextingRemoteProtocol

// MARK: - Fakes

final class FakeCloud: HostAgentCloud, @unchecked Sendable {
    private let lock = NSLock()
    var claimResult: HostAgentClaimResult
    var stateReply: HostAgentReportResult
    var beforeClaimReply: (@Sendable () -> Void)?
    var beforeReportReply: (@Sendable () -> Void)?
    private(set) var claims: [(String, String)] = []
    private var storedReports: [String] = []

    init(claim: HostAgentClaimResult, stateReply: HostAgentReportResult) {
        claimResult = claim
        self.stateReply = stateReply
    }

    var reports: [String] { lock.lock(); defer { lock.unlock() }; return storedReports }

    func claim(sessionId: String, tokenSha256: String) async -> HostAgentClaimResult {
        beforeClaimReply?()
        return lock.withLock {
            claims.append((sessionId, tokenSha256))
            return claimResult
        }
    }

    func report(sessionId: String, agentState: String, agentReason: String?, closeReason: String?) async -> HostAgentReportResult {
        beforeReportReply?()
        return lock.withLock {
            storedReports.append("\(agentState):\(agentReason ?? closeReason ?? "")")
            return agentState == "closed" ? .ok : stateReply
        }
    }
}

final class FakeFrames: HostAgentFrameSource, @unchecked Sendable {
    var display = HostDisplayGeometry(id: "1", framePoints: .init(x: 0, y: 0, width: 1440, height: 900), pixelWidth: 2880, pixelHeight: 1800)
    private let lock = NSLock()
    private var counter = 0
    var jpeg = Data([0xFF, 0xD8, 0xFF])
    func displays() -> [HostAgentDisplay] { [.init(displayId: "1", width: 1440, height: 900, main: true)] }
    func geometry(displayId: String) -> HostDisplayGeometry? { displayId == "1" ? display : nil }
    func capture(displayId: String, epoch: UInt64, maxEdge: Int, blocked: [HostRect], secureInput: Bool, now: Int64) throws -> HostAgentFrame {
        lock.lock(); counter += 1; let n = counter; lock.unlock()
        return HostAgentFrame(
            frameId: "f_\(n)", epoch: epoch, displayId: displayId, capturedAt: now, width: 1440, height: 900,
            pointsPerPixel: 1, jpeg: jpeg, cursor: nil,
            blockedRects: blocked.map { .init(x: $0.x, y: $0.y, width: $0.width, height: $0.height) }, secureInput: secureInput)
    }
}

actor FakeInjector: HostInputSession {
    private(set) var releasedCount = 0
    private(set) var typed: [String] = []
    private(set) var applied: [RemoteInputEvent] = []
    private(set) var displays: [HostDisplayGeometry] = []
    private var generation: RemoteConnectionGeneration?
    func begin(generation: RemoteConnectionGeneration, display: HostDisplayGeometry) async {
        self.generation = generation
        displays.append(display)
    }
    func apply(_ event: RemoteInputEvent, generation: RemoteConnectionGeneration) async throws -> Bool {
        guard generation == self.generation else { return false }
        applied.append(event)
        if let text = event.text { typed.append(text) }
        return true
    }
    func stop() async {
        releasedCount += 1
        generation = nil
    }
}

actor FakeIndicator: HostAgentIndicatorPort {
    private(set) var shown = false
    private(set) var updates: [AgentControlPhase] = []
    private var resume: (@Sendable () -> Void)?
    private var stopAction: (@Sendable () -> Void)?
    var drawable = true
    private(set) var phaseWhenShown: AgentControlPhase?
    func show(state: AgentControlState, reason: String, onResume: @escaping @Sendable () -> Void, onStop: @escaping @Sendable () -> Void) async -> Bool {
        guard drawable else { return false }
        shown = true
        phaseWhenShown = state.phase
        resume = onResume
        stopAction = onStop
        return true
    }
    func setDrawable(_ value: Bool) { drawable = value }
    func update(state: AgentControlState) async { updates.append(state.phase) }
    func hide() async { shown = false }
    func blockedRects() async -> [HostRect] { shown ? [.init(x: 440, y: 0, width: 560, height: 48)] : [] }
    func pressResume() { resume?() }
    func pressStop() { stopAction?() }
}

final class FakeMonitor: HostHumanInputMonitoring, @unchecked Sendable {
    let available: Bool
    private var onHuman: (@Sendable () -> Void)?
    private(set) var running = false
    init(available: Bool) { self.available = available }
    func start(onHuman: @escaping @Sendable () -> Void) -> Bool {
        guard available else { return false }
        self.onHuman = onHuman
        running = true
        return true
    }
    func stop() { running = false; onHuman = nil }
    func fireHuman() { onHuman?() }
}

final class FakeSignals: HostAgentSystemSignals, @unchecked Sendable {
    var isLocked = false
    var secureInputOn = false
    var dialog = false
    func locked() -> Bool { isLocked }
    func secureInput() -> Bool { secureInputOn }
    func needsHuman() -> AgentControlReason? {
        HostSystemDialogPolicy.needsHuman(
            locked: isLocked, secureInput: secureInputOn,
            windows: dialog ? [["kCGWindowOwnerName": "SecurityAgent", "kCGWindowLayer": 1000]] : [])
    }
}

final class FakeVoiceScreen: @unchecked Sendable {
    private let lock = NSLock()
    private var stored = HostVoiceScreen()
    private var count = 0
    var screen: HostVoiceScreen {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
    }
    var reads: Int { lock.withLock { count } }
    func read() -> HostVoiceScreen { lock.withLock { count += 1; return stored } }
}

final class FakeApps: HostVoiceAppLaunching, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [String] = []
    var entries = [
        HostVoiceAppEntry(bundleId: "com.apple.Notes", names: ["备忘录", "Notes"], url: URL(fileURLWithPath: "/System/Applications/Notes.app")),
        HostVoiceAppEntry(bundleId: "com.apple.Safari", names: ["Safari"], url: URL(fileURLWithPath: "/Applications/Safari.app")),
    ]
    var frontmost = true
    var onOpen: (@Sendable () -> Void)?
    var opened: [String] { lock.withLock { stored } }
    func catalog() async -> [HostVoiceAppEntry] { entries }
    func open(_ app: HostVoiceAppEntry) async -> HostVoiceAppOpenResult {
        lock.withLock { stored.append(app.bundleId) }
        onOpen?()
        return .opened(HostVoiceApp(name: app.names.last ?? "", bundleId: app.bundleId), frontmost: frontmost)
    }
}

actor FakePower: HostAgentPowerHolding {
    private(set) var holding = false
    func hold() async { holding = true }
    func release() async { holding = false }
}

final class CoordinatorHarness: @unchecked Sendable {
    let cloud: FakeCloud
    let frames = FakeFrames()
    let injector = FakeInjector()
    let indicator = FakeIndicator()
    let monitor: FakeMonitor
    let signals = FakeSignals()
    let power = FakePower()
    let voiceScreen = FakeVoiceScreen()
    let apps = FakeApps()
    let clock = TestClock(1_000_000)
    let leaseClock = TestClock(1_000_000)
    var remoteAccess = "ready"
    var humanActive = false
    var permissions = HostPermissionSnapshot(screenRecording: true, accessibility: true)
    private(set) var coordinator: HostAgentControlCoordinator!

    let token = String(repeating: "A", count: 43)
    var beginJSON: String {
        #"{"v":1,"id":"1","op":"begin","sessionId":"s","token":"\#(token)","reason":"在 Figma 中导出图片","maxSeconds":900,"source":{"deviceId":"computer-aa","name":"Mac mini"},"initiator":{"kind":"nexting","label":"Nexting Agent"}}"#
    }

    init(
        cloudClaim: HostAgentClaimResult, stateReply: HostAgentReportResult = .ok, tapAvailable: Bool = true,
        locked: Bool = false
    ) {
        cloud = FakeCloud(claim: cloudClaim, stateReply: stateReply)
        monitor = FakeMonitor(available: tapAvailable)
        signals.isLocked = locked
        let clock = clock
        let leaseClock = leaseClock
        let voiceScreen = voiceScreen
        coordinator = HostAgentControlCoordinator(
            dependencies: .init(
                cloud: cloud, frames: frames, injector: injector, indicator: indicator, monitor: monitor,
                signals: signals, power: power, permissions: { [unowned self] in self.permissions },
                remoteAccess: { [unowned self] in self.remoteAccess },
                humanSessionActive: { [unowned self] in self.humanActive }, clock: { clock.now }, leaseClock: { leaseClock.now },
                voiceScreen: { _ in voiceScreen.read() }, apps: apps),
            tickInterval: nil, reportInterval: nil)
    }

    func call(_ json: String) async throws -> [String: Any] {
        let data = await coordinator.handle(Data(json.utf8), writer: nil) ?? Data()
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func actJSON(epoch: Int, frame: String, actions: String = #"[{"kind":"click","x":100,"y":200}]"#) -> String {
        #"{"v":1,"id":"a","op":"act","sessionId":"s","epoch":\#(epoch),"frameId":"\#(frame)","actions":\#(actions)}"#
    }

    func captureFrame() async throws -> (id: String, epoch: Int) {
        clock.now += 600
        let reply = try await call(#"{"v":1,"id":"c","op":"capture","sessionId":"s","purpose":"agent"}"#)
        let frame = try XCTUnwrap(reply["frame"] as? [String: Any])
        return (try XCTUnwrap(frame["frameId"] as? String), try XCTUnwrap((frame["epoch"] as? NSNumber)?.intValue))
    }

    /// Lets the Task hops from monitor / indicator callbacks run.
    func settle() async throws {
        for _ in 0..<20 {
            await Task.yield()
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    func tickReport() async { await coordinator.reportNow() }
}

/// A local voice session on its own verified connection.
struct VoiceHarness {
    let h: CoordinatorHarness
    let writer: HostAgentConnectionWriter
    let started: [String: Any]

    static func start() async throws -> VoiceHarness {
        let h = CoordinatorHarness(cloudClaim: .failed("offline"))
        let writer = HostAgentConnectionWriter(fd: -1)
        let request = h.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin_local","voice":true,"voiceVersion":2"#)
        let data = await h.coordinator.handle(Data(request.utf8), writer: writer) ?? Data()
        let started = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        return VoiceHarness(h: h, writer: writer, started: started)
    }

    func call(_ json: String) async throws -> [String: Any] {
        let data = await h.coordinator.handle(Data(json.utf8), writer: writer) ?? Data()
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func capture(_ options: String = "") async throws -> [String: Any] {
        h.clock.now += 600
        let response = try await call(#"{"v":1,"id":"c","op":"capture","sessionId":"s"\#(options)}"#)
        return try XCTUnwrap(response["frame"] as? [String: Any])
    }
}

// MARK: - Tests

final class HostAgentControlCoordinatorTests: XCTestCase {
    func testVoiceFrameAuthorisesSeveralActsUntilANewerPicture() async throws {
        let v = try await VoiceHarness.start()
        defer { v.writer.markClosed() }
        XCTAssertEqual(v.started["voice"] as? Bool, true)
        XCTAssertEqual(v.started["voiceVersion"] as? Int, 2)
        XCTAssertEqual(v.started["excludesOpenSkydive"] as? Bool, true)
        let first = try await v.capture()
        XCTAssertNil(first["voiceChecked"])
        XCTAssertNil(first["elements"])
        let tap = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1"))
        XCTAssertEqual(tap["applied"] as? Int, 1)
        let batch = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1", actions: """
            [{"kind":"click","x":100,"y":200,"button":"right"},{"kind":"click","x":300,"y":400,"count":2},
             {"kind":"type","text":"报告"},{"kind":"key","key":"return"},{"kind":"key","key":"s","modifiers":["command"]},
             {"kind":"drag","from":{"x":10,"y":100},"to":{"x":90,"y":180}},{"kind":"scroll","x":50,"y":300,"dx":0,"dy":-120},
             {"kind":"move","x":5,"y":105},{"kind":"wait","ms":1}]
            """))
        XCTAssertEqual(batch["ok"] as? Bool, true)
        XCTAssertEqual(batch["applied"] as? Int, 9)
        XCTAssertEqual(((batch["state"] as? [String: Any])?["actions"] as? NSNumber)?.intValue, 9)
        let events = await v.h.injector.applied
        XCTAssertTrue(events.contains { $0.kind == .button && $0.button == .right })
        XCTAssertTrue(events.contains { $0.kind == .button && $0.clickCount == 2 })
        XCTAssertTrue(events.contains { $0.kind == .keyboard && $0.keyCode == 36 })
        XCTAssertTrue(events.contains { $0.kind == .keyboard && $0.keyCode == 1 && $0.modifiers.contains(.command) })
        XCTAssertTrue(events.contains { $0.kind == .scroll })
        let typed = await v.h.injector.typed
        XCTAssertEqual(typed, ["报告"])
        // The fences every local session has still apply.
        let quit = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1", actions: #"[{"kind":"key","key":"q","modifiers":["command"]}]"#))
        XCTAssertEqual(quit["error"] as? String, "forbidden_shortcut")
        let before = await v.h.injector.applied.count
        let forceQuit = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1", actions: """
            [{"kind":"click","x":100,"y":200},{"kind":"key","key":"escape","modifiers":["command","option"]}]
            """))
        XCTAssertEqual(forceQuit["ok"] as? Bool, false)
        XCTAssertEqual(forceQuit["error"] as? String, "forbidden_shortcut")
        XCTAssertEqual((forceQuit["applied"] as? NSNumber)?.intValue, 0)
        let after = await v.h.injector.applied.count
        XCTAssertEqual(after, before)
        // Closing a window is the harness's countdown to give, not the host's to refuse.
        let close = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1", actions: #"[{"kind":"key","key":"w","modifiers":["command"]}]"#))
        XCTAssertEqual(close["applied"] as? Int, 1)
        let blocked = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1", actions: #"[{"kind":"click","x":10,"y":100},{"kind":"click","x":500,"y":20}]"#))
        XCTAssertEqual(blocked["error"] as? String, "blocked_by_indicator")
        XCTAssertEqual(blocked["applied"] as? Int, 1)
        let outside = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1", actions: #"[{"kind":"click","x":1440,"y":10}]"#))
        XCTAssertEqual(outside["error"] as? String, "outside_display")
        let tooMany = "[" + Array(repeating: #"{"kind":"move","x":5,"y":105}"#, count: 21).joined(separator: ",") + "]"
        let many = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1", actions: tooMany))
        XCTAssertEqual(many["error"] as? String, "invalid_action")
        // A newer picture retires the older one.
        _ = try await v.capture()
        let old = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1"))
        XCTAssertEqual(old["error"] as? String, "frame_stale")
        let current = try await v.call(v.h.actJSON(epoch: 1, frame: "f_2"))
        XCTAssertEqual(current["applied"] as? Int, 1)
        XCTAssertTrue(v.h.cloud.claims.isEmpty)
    }

    func testVoiceFrameExpiresAndFollowsTheDisplay() async throws {
        for changeDisplay in [true, false] {
            let v = try await VoiceHarness.start()
            defer { v.writer.markClosed() }
            _ = try await v.capture()
            let ok = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1"))
            XCTAssertEqual(ok["applied"] as? Int, 1)
            if changeDisplay {
                v.h.frames.display = HostDisplayGeometry(id: "1", framePoints: .init(x: -1440, y: 0, width: 1440, height: 900), pixelWidth: 2880, pixelHeight: 1800)
            } else {
                v.h.leaseClock.now += 30_001
            }
            let late = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1"))
            XCTAssertEqual(late["error"] as? String, changeDisplay ? "display_changed" : "frame_stale")
            let read = try await v.call(#"{"v":1,"id":"e","op":"capture","sessionId":"s","picture":false}"#)
            XCTAssertEqual(read["error"] as? String, changeDisplay ? "display_changed" : "frame_stale")
            let applied = await v.h.injector.applied
            XCTAssertEqual(applied.filter { $0.kind == .button }.count, 2)
        }
    }

    func testVoiceCaptureListsElementsInPicturePixels() async throws {
        let v = try await VoiceHarness.start()
        defer { v.writer.markClosed() }
        v.h.voiceScreen.screen = HostVoiceScreen(
            app: .init(name: "Notes", bundleId: "com.apple.Notes"),
            elements: [
                .init(role: "AXButton", title: "Save\n now", frame: .init(x: 100, y: 200, width: 80, height: 24)),
                .init(role: "AXTextField", subrole: "AXSearchField", placeholder: "Search", value: "private words",
                      frame: .init(x: 300, y: 100, width: 200, height: 22), focused: true),
                .init(role: "AXStaticText", title: "Heading", frame: .init(x: 10, y: 100, width: 80, height: 20)),
                .init(role: "AXButton", title: "Under the bar", frame: .init(x: 480, y: 10, width: 40, height: 20)),
                .init(role: "AXButton", title: "Off", frame: .init(x: 100, y: 300, width: 80, height: 24), enabled: false),
            ])
        let plain = try await v.capture()
        XCTAssertNil(plain["elements"])
        XCTAssertEqual(v.h.voiceScreen.reads, 0)
        let frame = try await v.capture(#","elements":true"#)
        XCTAssertEqual(frame["frameId"] as? String, "f_2")
        XCTAssertNotNil(frame["jpegBase64"])
        XCTAssertEqual((frame["app"] as? [String: Any])?["bundleId"] as? String, "com.apple.Notes")
        XCTAssertEqual((frame["app"] as? [String: Any])?["name"] as? String, "Notes")
        let elements = try XCTUnwrap(frame["elements"] as? [[String: Any]])
        XCTAssertEqual(elements.map { $0["role"] as? String }, ["Button", "SearchField"])
        XCTAssertEqual(elements.map { $0["label"] as? String }, ["Save now", "Search"])
        XCTAssertEqual(elements[0]["x"] as? Double, 100)
        XCTAssertEqual(elements[0]["y"] as? Double, 200)
        XCTAssertEqual(elements[0]["width"] as? Double, 80)
        XCTAssertEqual(elements[0]["height"] as? Double, 24)
        XCTAssertNil(elements[0]["focused"])
        XCTAssertEqual(elements[1]["focused"] as? Bool, true)
    }

    func testElementsOnlyReadIsNotPacedAndKeepsTheFrame() async throws {
        let v = try await VoiceHarness.start()
        defer { v.writer.markClosed() }
        let read = #"{"v":1,"id":"e","op":"capture","sessionId":"s","picture":false}"#
        let early = try await v.call(read)
        XCTAssertEqual(early["error"] as? String, "frame_stale")
        _ = try await v.capture()
        v.h.voiceScreen.screen = HostVoiceScreen(
            app: .init(name: "Safari", bundleId: "com.apple.Safari"),
            elements: [.init(role: "AXLink", value: "Docs", frame: .init(x: 20, y: 120, width: 60, height: 18))])
        for _ in 0..<3 {
            let reply = try await v.call(read)
            XCTAssertEqual(reply["ok"] as? Bool, true)
            let frame = try XCTUnwrap(reply["frame"] as? [String: Any])
            XCTAssertEqual(frame["width"] as? Int, 1440)
            XCTAssertEqual(frame["height"] as? Int, 900)
            XCTAssertNil(frame["frameId"])
            XCTAssertNil(frame["jpegBase64"])
            XCTAssertEqual((frame["app"] as? [String: Any])?["name"] as? String, "Safari")
            XCTAssertEqual((frame["elements"] as? [[String: Any]])?.first?["label"] as? String, "Docs")
            XCTAssertEqual(((reply["state"] as? [String: Any])?["frames"] as? NSNumber)?.intValue, 1)
        }
        // A picture straight after is still paced, and the first frame still acts.
        let paced = try await v.call(#"{"v":1,"id":"c","op":"capture","sessionId":"s"}"#)
        XCTAssertEqual(paced["error"] as? String, "capture_rate_limited")
        let acted = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1"))
        XCTAssertEqual(acted["applied"] as? Int, 1)
        v.h.signals.secureInputOn = true
        let secure = try await v.call(read)
        XCTAssertEqual(secure["error"] as? String, "needs_human")
        v.h.signals.secureInputOn = false
        _ = try await v.call(#"{"v":1,"id":"e","op":"end","sessionId":"s","reason":"stopped_by_source"}"#)
        let ended = try await v.call(read)
        XCTAssertEqual(ended["error"] as? String, "session_not_active")
    }

    func testVoiceYieldsToAPersonAndNeverTypesIntoSecureInput() async throws {
        let v = try await VoiceHarness.start()
        defer { v.writer.markClosed() }
        _ = try await v.capture()
        v.h.signals.secureInputOn = true
        let secret = try await v.call(v.h.actJSON(epoch: 1, frame: "f_1", actions: #"[{"kind":"type","text":"hunter2"}]"#))
        XCTAssertEqual(secret["error"] as? String, "secure_input")
        let typed = await v.h.injector.typed
        XCTAssertEqual(typed, [])
        v.h.signals.secureInputOn = false

        let w = try await VoiceHarness.start()
        defer { w.writer.markClosed() }
        _ = try await w.capture()
        w.h.monitor.fireHuman()
        try await w.h.settle()
        let paused = try await w.call(w.h.actJSON(epoch: 1, frame: "f_1"))
        XCTAssertEqual(paused["error"] as? String, "paused_by_person")
        w.h.clock.now += 600
        let look = try await w.call(#"{"v":1,"id":"c","op":"capture","sessionId":"s","elements":true}"#)
        XCTAssertEqual(look["error"] as? String, "needs_human")
        let read = try await w.call(#"{"v":1,"id":"e","op":"capture","sessionId":"s","picture":false}"#)
        XCTAssertEqual(read["error"] as? String, "needs_human")
        w.h.clock.now += 4_000
        let resumed = try await w.call(#"{"v":1,"id":"r","op":"resume","sessionId":"s","by":"source"}"#)
        let epoch = try XCTUnwrap(((resumed["state"] as? [String: Any])?["epoch"] as? NSNumber)?.intValue)
        XCTAssertGreaterThan(epoch, 1)
        let oldEpoch = try await w.call(w.h.actJSON(epoch: 1, frame: "f_1"))
        XCTAssertEqual(oldEpoch["error"] as? String, "input_epoch_stale")
        let oldFrame = try await w.call(w.h.actJSON(epoch: epoch, frame: "f_1"))
        XCTAssertEqual(oldFrame["error"] as? String, "frame_stale")
        let staleRead = try await w.call(#"{"v":1,"id":"e","op":"capture","sessionId":"s","picture":false}"#)
        XCTAssertEqual(staleRead["error"] as? String, "frame_stale")
        let applied = await w.h.injector.applied
        XCTAssertTrue(applied.isEmpty)
        _ = try await w.capture()
        let fresh = try await w.call(w.h.actJSON(epoch: epoch, frame: "f_2"))
        XCTAssertEqual(fresh["applied"] as? Int, 1)
    }

    func testVoiceOpensAnApplicationByName() async throws {
        let v = try await VoiceHarness.start()
        defer { v.writer.markClosed() }
        func open(_ app: String, epoch: Int = 1) async throws -> [String: Any] {
            try await v.call(#"{"v":1,"id":"o","op":"open","sessionId":"s","epoch":\#(epoch),"app":"\#(app)"}"#)
        }
        let notes = try await open("备忘录")
        XCTAssertEqual(notes["ok"] as? Bool, true)
        XCTAssertEqual((notes["app"] as? [String: Any])?["bundleId"] as? String, "com.apple.Notes")
        XCTAssertEqual((notes["app"] as? [String: Any])?["name"] as? String, "Notes")
        XCTAssertNil(notes["frontmost"])
        XCTAssertEqual(((notes["state"] as? [String: Any])?["actions"] as? NSNumber)?.intValue, 1)
        v.h.apps.frontmost = false
        let slow = try await open(" safari ")
        XCTAssertEqual(slow["ok"] as? Bool, true)
        XCTAssertEqual(slow["frontmost"] as? Bool, false)
        let missing = try await open("Nonexistent")
        XCTAssertEqual(missing["error"] as? String, "app_not_found")
        let empty = try await open("  ")
        XCTAssertEqual(empty["error"] as? String, "invalid_action")
        let stale = try await open("Notes", epoch: 7)
        XCTAssertEqual(stale["error"] as? String, "input_epoch_stale")
        v.h.monitor.fireHuman()
        try await v.h.settle()
        let paused = try await open("Notes")
        XCTAssertEqual(paused["error"] as? String, "paused_by_person")
        for refused in [missing, empty, stale, paused] {
            XCTAssertEqual(refused["ok"] as? Bool, false)
            XCTAssertNil(refused["applied"])
            XCTAssertEqual(((refused["state"] as? [String: Any])?["actions"] as? NSNumber)?.intValue, 2)
        }
        XCTAssertEqual(v.h.apps.opened, ["com.apple.Notes", "com.apple.Safari"])
    }

    func testOpenIsForVoiceSessionsOnly() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let cloud = try await h.call(#"{"v":1,"id":"o","op":"open","sessionId":"s","epoch":1,"app":"Notes"}"#)
        XCTAssertEqual(cloud["error"] as? String, "invalid_action")
        // The voice-only capture options change nothing for other sessions.
        let frame = try await h.call(#"{"v":1,"id":"c","op":"capture","sessionId":"s","picture":false,"elements":true}"#)
        XCTAssertNotNil((frame["frame"] as? [String: Any])?["jpegBase64"])
        XCTAssertNil((frame["frame"] as? [String: Any])?["elements"])
        XCTAssertTrue(h.apps.opened.isEmpty)
        XCTAssertEqual(h.voiceScreen.reads, 0)
    }

    func testLocalFramesRejectChangedDisplayAndExpiredObservation() async throws {
        for changeDisplay in [true, false] {
            let h = CoordinatorHarness(cloudClaim: .failed("offline"))
            let writer = HostAgentConnectionWriter(fd: -1)
            func call(_ json: String) async throws -> [String: Any] {
                let data = await h.coordinator.handle(Data(json.utf8), writer: writer)!
                return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            }
            _ = try await call(h.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin_local""#))
            let captured = try await call(#"{"v":1,"id":"c","op":"capture","sessionId":"s"}"#)
            let frame = try XCTUnwrap(captured["frame"] as? [String: Any])
            if changeDisplay {
                h.frames.display = HostDisplayGeometry(id: "1", framePoints: .init(x: -1440, y: 0, width: 1440, height: 900), pixelWidth: 2880, pixelHeight: 1800)
            } else {
                h.leaseClock.now += 30_001
            }
            let reply = try await call(h.actJSON(epoch: frame["epoch"] as! Int, frame: frame["frameId"] as! String))
            XCTAssertEqual(reply["error"] as? String, changeDisplay ? "display_changed" : "frame_stale")
            let applied = await h.injector.applied
            XCTAssertTrue(applied.isEmpty)
            writer.markClosed()
        }
    }

    func testLocalControlUsesVerifiedConnectionNotCloudAndConsumesItsFrame() async throws {
        let h = CoordinatorHarness(cloudClaim: .failed("cloud_unreachable"))
        let writer = HostAgentConnectionWriter(fd: -1)
        func call(_ json: String, _ peer: HostAgentConnectionWriter?) async throws -> [String: Any] {
            let data = await h.coordinator.handle(Data(json.utf8), writer: peer) ?? Data()
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let request = h.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin_local""#)
        let denied = try await call(request, nil)
        XCTAssertEqual(denied["ok"] as? Bool, false)
        let started = try await call(request, writer)
        XCTAssertEqual(started["ok"] as? Bool, true)
        XCTAssertTrue(h.cloud.claims.isEmpty)
        let other = try await call(#"{"v":1,"id":"c","op":"capture","sessionId":"s"}"#, HostAgentConnectionWriter(fd: -1))
        XCTAssertEqual(other["error"] as? String, "owner_mismatch")
        let captured = try await call(#"{"v":1,"id":"c","op":"capture","sessionId":"s"}"#, writer)
        let frame = try XCTUnwrap(captured["frame"] as? [String: Any])
        let epoch = try XCTUnwrap(frame["epoch"] as? Int)
        let frameId = try XCTUnwrap(frame["frameId"] as? String)
        let acted = try await call(h.actJSON(epoch: epoch, frame: frameId), writer)
        XCTAssertEqual(acted["applied"] as? Int, 1)
        let replay = try await call(h.actJSON(epoch: epoch, frame: frameId), writer)
        XCTAssertEqual(replay["error"] as? String, "frame_stale")
        h.frames.display = HostDisplayGeometry(id: "1", framePoints: .init(x: -1440, y: 0, width: 1440, height: 900), pixelWidth: 2880, pixelHeight: 1800)
        h.clock.now += 600
        let nextCapture = try await call(#"{"v":1,"id":"c2","op":"capture","sessionId":"s"}"#, writer)
        let nextFrame = try XCTUnwrap(nextCapture["frame"] as? [String: Any])
        let nextAction = try await call(h.actJSON(epoch: nextFrame["epoch"] as! Int, frame: nextFrame["frameId"] as! String), writer)
        XCTAssertEqual(nextAction["applied"] as? Int, 1)
        let injectorDisplays = await h.injector.displays
        XCTAssertEqual(injectorDisplays.count, 2)
        XCTAssertEqual(injectorDisplays.last, h.frames.display)
        await h.coordinator.reportNow()
        XCTAssertTrue(h.cloud.reports.isEmpty)
        writer.markClosed()
        try await h.settle()
        let active = await h.coordinator.activeSessionId
        XCTAssertNil(active)
        let shown = await h.indicator.shown
        XCTAssertFalse(shown)
    }

    func testLocalControlStillHonorsRemoteAccessAndHumanOccupancy() async throws {
        let h = CoordinatorHarness(cloudClaim: .failed("cloud_unreachable"))
        let writer = HostAgentConnectionWriter(fd: -1)
        let request = h.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin_local""#)
        h.remoteAccess = "off"
        let data = await h.coordinator.handle(Data(request.utf8), writer: writer)!
        let reply = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(reply["error"] as? String, "remote_access_off")
        h.remoteAccess = "ready"; h.humanActive = true
        let busyData = await h.coordinator.handle(Data(request.utf8), writer: writer)!
        let busy = try XCTUnwrap(JSONSerialization.jsonObject(with: busyData) as? [String: Any])
        XCTAssertEqual(busy["error"] as? String, "session_busy")
    }

    func testCloudReportFailureCannotKeepInputAliveAfterTheLeaseExpires() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil), stateReply: .failed)
        _ = try await h.call(h.beginJSON)
        h.leaseClock.now += 30_000
        await h.tickReport()
        let early = try await h.call(#"{"v":1,"id":"q","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((early["state"] as? [String: Any])?["phase"] as? String, "active")
        h.leaseClock.now += 30_001
        await h.coordinator.tick()
        let late = try await h.call(#"{"v":1,"id":"q","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((late["state"] as? [String: Any])?["phase"] as? String, "ended")
        XCTAssertEqual((late["state"] as? [String: Any])?["reason"] as? String, "access_lost")
        let shown = await h.indicator.shown
        XCTAssertFalse(shown)
    }

    func testCloudLeaseIsCheckedBeforeInputEvenWhenTheTimerHasNotRun() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        h.leaseClock.now += 58_000
        let frame = try await h.captureFrame()
        h.leaseClock.now += 2_001
        let result = try await h.call(h.actJSON(epoch: frame.epoch, frame: frame.id))
        XCTAssertEqual(result["ok"] as? Bool, false)
        let applied = await h.injector.applied
        XCTAssertTrue(applied.isEmpty)
    }

    func testSuccessfulCloudReportRenewsOnlyItsCurrentLease() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        h.leaseClock.now += 40_000
        await h.tickReport()
        h.leaseClock.now += 30_000
        await h.coordinator.tick()
        let early = try await h.call(#"{"v":1,"id":"q","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((early["state"] as? [String: Any])?["phase"] as? String, "active")
        h.leaseClock.now += 30_001
        await h.coordinator.tick()
        let late = try await h.call(#"{"v":1,"id":"q","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((late["state"] as? [String: Any])?["phase"] as? String, "ended")
    }

    func testDelayedSuccessfulReportCannotReviveAnExpiredLease() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        h.leaseClock.now += 59_000
        h.cloud.beforeReportReply = { h.leaseClock.now += 1_001 }
        await h.tickReport()
        let result = try await h.call(#"{"v":1,"id":"q","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((result["state"] as? [String: Any])?["phase"] as? String, "ended")
    }

    func testSlowClaimCannotStartWithAnExpiredLease() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        h.cloud.beforeClaimReply = { h.leaseClock.now += 60_001 }
        let result = try await h.call(h.beginJSON)
        XCTAssertEqual(result["error"] as? String, "access_lost")
        let shown = await h.indicator.shown
        XCTAssertFalse(shown)
        let applied = await h.injector.applied
        XCTAssertTrue(applied.isEmpty)
    }

    func testHelloAnnouncesTheFeature() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        let r = try await h.call(#"{"v":1,"id":"h","op":"hello"}"#)
        XCTAssertEqual(r["ok"] as? Bool, true)
        XCTAssertEqual(r["id"] as? String, "h")
        XCTAssertEqual(r["features"] as? [String], ["agent.control.v1", "computer.use.local.v1", "computer.use.voice.v2"])
        XCTAssertEqual(r["remoteAccess"] as? String, "ready")
        XCTAssertTrue(r["activeSessionId"] is NSNull)
        // The shipped voice harness sends no version and treats this as "update the Mac app".
        XCTAssertEqual(r["excludesOpenSkydive"] as? Bool, false)
        XCTAssertEqual(r["voiceVersion"] as? Int, 2)
    }

    func testHelloConfirmsTheVoiceVersionOnlyToAHarnessThatNamesIt() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        let current = try await h.call(#"{"v":1,"id":"h","op":"hello","voiceVersion":2}"#)
        XCTAssertEqual(current["ok"] as? Bool, true)
        XCTAssertEqual(current["excludesOpenSkydive"] as? Bool, true)
        XCTAssertEqual(current["voiceVersion"] as? Int, 2)
        XCTAssertEqual(current["features"] as? [String], ["agent.control.v1", "computer.use.local.v1", "computer.use.voice.v2"])
        XCTAssertEqual(current["remoteAccess"] as? String, "ready")
        for body in [#""voiceVersion":1"#, #""voiceVersion":3"#, #""voiceVersion":"2""#, #""voiceVersion":true"#, #""voiceVersion":null"#] {
            let other = try await h.call(#"{"v":1,"id":"h","op":"hello",\#(body)}"#)
            XCTAssertEqual(other["ok"] as? Bool, true, body)
            XCTAssertEqual(other["excludesOpenSkydive"] as? Bool, false, body)
            XCTAssertEqual(other["voiceVersion"] as? Int, 2, body)
            XCTAssertEqual(other["remoteAccess"] as? String, "ready", body)
        }
    }

    func testVoiceBeginWithoutTheVersionAsksForAnUpdateAndTakesNothing() async throws {
        let h = CoordinatorHarness(cloudClaim: .failed("offline"))
        let writer = HostAgentConnectionWriter(fd: -1)
        defer { writer.markClosed() }
        func call(_ json: String) async throws -> [String: Any] {
            let data = await h.coordinator.handle(Data(json.utf8), writer: writer) ?? Data()
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        for fields in [#""voice":true"#, #""voice":true,"voiceVersion":1"#, #""voice":true,"voiceVersion":"2""#] {
            let old = try await call(h.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin_local",\#(fields)"#))
            XCTAssertEqual(old["ok"] as? Bool, false, fields)
            XCTAssertEqual(old["error"] as? String, "update_required", fields)
            XCTAssertNil(old["state"], fields)
            let shown = await h.indicator.shown
            XCTAssertFalse(shown, fields)
            XCTAssertFalse(h.monitor.running, fields)
            let holding = await h.power.holding
            XCTAssertFalse(holding, fields)
            let active = await h.coordinator.activeSessionId
            XCTAssertNil(active, fields)
            // What the shipped harness does next finds no session either.
            let capture = try await call(#"{"v":1,"id":"c","op":"capture","sessionId":"s","check":{}}"#)
            XCTAssertEqual(capture["error"] as? String, "session_not_active", fields)
        }
        let hello = try await call(#"{"v":1,"id":"h","op":"hello"}"#)
        XCTAssertTrue(hello["activeSessionId"] is NSNull)
        XCTAssertEqual(hello["starting"] as? Bool, false)
        XCTAssertTrue(h.cloud.claims.isEmpty)
        // The refusal comes first, so it is the answer even when the Mac is not ready.
        h.remoteAccess = "off"
        let off = try await call(h.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin_local","voice":true"#))
        XCTAssertEqual(off["error"] as? String, "update_required")
        h.remoteAccess = "ready"
        // Nothing was left behind: the current harness starts on the same connection.
        let started = try await call(h.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin_local","voice":true,"voiceVersion":2"#))
        XCTAssertEqual(started["ok"] as? Bool, true)
        XCTAssertEqual(started["voice"] as? Bool, true)
        XCTAssertEqual(started["voiceVersion"] as? Int, 2)
        XCTAssertEqual(started["excludesOpenSkydive"] as? Bool, true)
        XCTAssertTrue(h.monitor.running)
    }

    func testPlainLocalAndCloudBeginsNeedNoVoiceVersion() async throws {
        let local = CoordinatorHarness(cloudClaim: .failed("offline"))
        let writer = HostAgentConnectionWriter(fd: -1)
        defer { writer.markClosed() }
        for fields in ["", #","voice":false"#] {
            let request = local.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin_local"\#(fields)"#)
            let data = await local.coordinator.handle(Data(request.utf8), writer: writer) ?? Data()
            let started = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            XCTAssertEqual(started["ok"] as? Bool, true, fields)
            XCTAssertNil(started["voice"], fields)
            XCTAssertNil(started["voiceVersion"], fields)
            let ended = await local.coordinator.handle(Data(#"{"v":1,"id":"e","op":"end","sessionId":"s","reason":"stopped_by_source"}"#.utf8), writer: writer) ?? Data()
            XCTAssertEqual((try JSONSerialization.jsonObject(with: ended) as? [String: Any])?["ok"] as? Bool, true, fields)
        }
        // `voice` means nothing on a cloud begin, so neither does its version.
        let cloud = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        let plain = try await cloud.call(cloud.beginJSON.replacingOccurrences(of: #""op":"begin""#, with: #""op":"begin","voice":true"#))
        XCTAssertEqual(plain["ok"] as? Bool, true)
        XCTAssertNil(plain["voice"])
        XCTAssertEqual(cloud.cloud.claims.count, 1)
    }

    func testBeginVerifiesWithCloudBeforeShowingAnything() async throws {
        let h = CoordinatorHarness(cloudClaim: .failed("agent_token_mismatch"))
        let r = try await h.call(h.beginJSON)
        XCTAssertEqual(r["error"] as? String, "agent_token_mismatch")
        let shown = await h.indicator.shown
        XCTAssertFalse(shown)
        XCTAssertFalse(h.monitor.running)
        // Only the hash reaches Cloud, never the token.
        XCTAssertEqual(h.cloud.claims.first?.1, HostAgentControlCoordinator.sha256Hex(h.token))
        XCTAssertNotEqual(h.cloud.claims.first?.1, h.token)
    }

    func testBeginShowsIndicatorAndReturnsDisplays() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: .init(deviceId: "computer-aa", name: "MacBook Pro"), initiator: nil))
        let r = try await h.call(h.beginJSON)
        XCTAssertEqual(r["ok"] as? Bool, true)
        let state = try XCTUnwrap(r["state"] as? [String: Any])
        XCTAssertEqual(state["phase"] as? String, "active")
        XCTAssertEqual((state["source"] as? [String: Any])?["name"] as? String, "MacBook Pro")
        XCTAssertEqual((r["displays"] as? [[String: Any]])?.first?["displayId"] as? String, "1")
        let shown = await h.indicator.shown
        XCTAssertTrue(shown)
        let holding = await h.power.holding
        XCTAssertTrue(holding)
        let busy = try await h.call(h.beginJSON)
        XCTAssertEqual(busy["error"] as? String, "session_busy")
    }

    func testIndicatorIsUpBeforeInputIsAdmitted() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let phase = await h.indicator.phaseWhenShown
        XCTAssertEqual(phase, .starting)
    }

    func testNoDrawableScreenRefusesToStart() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        await h.indicator.setDrawable(false)
        let r = try await h.call(h.beginJSON)
        XCTAssertEqual(r["error"] as? String, "display_lost")
        XCTAssertEqual(h.cloud.reports.last, "closed:display_lost")
        let holding = await h.power.holding
        XCTAssertFalse(holding)
    }

    func testHarnessDisconnectEndsTheSession() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }
        let writer = HostAgentConnectionWriter(fd: fds[0])
        _ = await h.coordinator.handle(Data(h.beginJSON.utf8), writer: writer)
        writer.markClosed()
        try await h.settle()
        XCTAssertEqual(h.cloud.reports.last, "closed:stopped_by_target")
        let shown = await h.indicator.shown
        XCTAssertFalse(shown)
    }

    func testCloudSourceMismatchIsRefused() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: .init(deviceId: "computer-zz", name: "Other"), initiator: nil))
        let r = try await h.call(h.beginJSON)
        XCTAssertEqual(r["error"] as? String, "agent_session_not_authorized")
        let shown = await h.indicator.shown
        XCTAssertFalse(shown)
    }

    func testBadTokenShapeIsABadRequest() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        let r = try await h.call(h.beginJSON.replacingOccurrences(of: h.token, with: "short"))
        XCTAssertEqual(r["error"] as? String, "bad_request")
        XCTAssertTrue(h.cloud.claims.isEmpty)
    }

    func testBeginRefusesWithoutHumanMonitor() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil), tapAvailable: false)
        let r = try await h.call(h.beginJSON)
        XCTAssertEqual(r["error"] as? String, "human_monitor_unavailable")
        XCTAssertEqual(h.cloud.reports.last, "closed:permission_lost")
        XCTAssertTrue(h.cloud.claims.isEmpty)
    }

    func testStartRefusals() async throws {
        let locked = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil), locked: true)
        let lockedReply = try await locked.call(locked.beginJSON)
        XCTAssertEqual(lockedReply["error"] as? String, "screen_locked")

        let off = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        off.remoteAccess = "paused"
        let offReply = try await off.call(off.beginJSON)
        XCTAssertEqual(offReply["error"] as? String, "remote_access_off")

        let human = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        human.humanActive = true
        let humanReply = try await human.call(human.beginJSON)
        XCTAssertEqual(humanReply["error"] as? String, "session_busy")

        let perms = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        perms.permissions = .init(screenRecording: true, accessibility: false)
        let permsReply = try await perms.call(perms.beginJSON)
        XCTAssertEqual(permsReply["error"] as? String, "permission_missing")
        XCTAssertTrue(perms.cloud.claims.isEmpty)
    }

    func testCaptureReturnsAFrameAndIsRateLimited() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let first = try await h.call(#"{"v":1,"id":"2","op":"capture","sessionId":"s","purpose":"agent"}"#)
        let frame = try XCTUnwrap(first["frame"] as? [String: Any])
        XCTAssertEqual(frame["jpegBase64"] as? String, Data([0xFF, 0xD8, 0xFF]).base64EncodedString())
        XCTAssertEqual((frame["blockedRects"] as? [[String: Any]])?.count, 1)
        XCTAssertEqual(((first["state"] as? [String: Any])?["frames"] as? NSNumber)?.intValue, 1)
        h.clock.now += 100
        let second = try await h.call(#"{"v":1,"id":"3","op":"capture","sessionId":"s","purpose":"watch"}"#)
        XCTAssertEqual(second["error"] as? String, "capture_rate_limited")
        XCTAssertEqual((second["retryAfterMs"] as? NSNumber)?.intValue, 400)
    }

    func testActInjectsOnTheCurrentFrame() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let frame = try await h.captureFrame()
        let r = try await h.call(h.actJSON(epoch: frame.epoch, frame: frame.id, actions: #"[{"kind":"click","x":100,"y":200},{"kind":"type","text":"hero"}]"#))
        XCTAssertEqual(r["ok"] as? Bool, true)
        XCTAssertEqual((r["applied"] as? NSNumber)?.intValue, 2)
        let typed = await h.injector.typed
        XCTAssertEqual(typed, ["hero"])
    }

    func testWaitUsesRealTimeAndCountsAsAStep() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let frame = try await h.captureFrame()
        let started = ContinuousClock.now
        let r = try await h.call(h.actJSON(epoch: frame.epoch, frame: frame.id, actions: #"[{"kind":"wait","ms":60},{"kind":"move","x":5,"y":5}]"#))
        XCTAssertEqual((r["applied"] as? NSNumber)?.intValue, 2)
        XCTAssertGreaterThanOrEqual(ContinuousClock.now - started, .milliseconds(60))
    }

    func testIndicatorAreaAndForbiddenShortcutsAreRefused() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let frame = try await h.captureFrame()
        let blocked = try await h.call(h.actJSON(epoch: frame.epoch, frame: frame.id, actions: #"[{"kind":"click","x":700,"y":20}]"#))
        XCTAssertEqual(blocked["error"] as? String, "blocked_by_indicator")
        XCTAssertEqual((blocked["applied"] as? NSNumber)?.intValue, 0)
        let quit = try await h.call(h.actJSON(epoch: frame.epoch, frame: frame.id, actions: #"[{"kind":"key","key":"q","modifiers":["command"]}]"#))
        XCTAssertEqual(quit["error"] as? String, "forbidden_shortcut")
        let unknownFrame = try await h.call(h.actJSON(epoch: frame.epoch, frame: "f_nope"))
        XCTAssertEqual(unknownFrame["error"] as? String, "frame_stale")
        let applied = await h.injector.applied
        XCTAssertTrue(applied.isEmpty)
    }

    func testHumanInputPausesReleasesInputAndReportsToCloud() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let frame = try await h.captureFrame()
        h.monitor.fireHuman()
        try await h.settle()
        let released = await h.injector.releasedCount
        XCTAssertEqual(released, 1)
        XCTAssertEqual(h.cloud.reports.last, "paused:person")
        let updates = await h.indicator.updates
        XCTAssertEqual(updates.last, .paused)
        let act = try await h.call(h.actJSON(epoch: frame.epoch, frame: frame.id))
        XCTAssertEqual(act["error"] as? String, "paused_by_person")
        let applied = await h.injector.applied
        XCTAssertTrue(applied.isEmpty)
    }

    func testSourceResumeNeedsQuietThenOldFramesAreStale() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let old = try await h.captureFrame()
        h.monitor.fireHuman()
        try await h.settle()
        h.clock.now += 1_000
        let early = try await h.call(#"{"v":1,"id":"r","op":"resume","sessionId":"s","by":"source"}"#)
        XCTAssertEqual(early["error"] as? String, "person_active")
        h.clock.now += 3_000
        let resumed = try await h.call(#"{"v":1,"id":"r","op":"resume","sessionId":"s","by":"source"}"#)
        XCTAssertEqual(resumed["ok"] as? Bool, true)
        XCTAssertEqual(h.cloud.reports.last, "active:")
        let stale = try await h.call(h.actJSON(epoch: old.epoch, frame: old.id))
        XCTAssertEqual(stale["error"] as? String, "input_epoch_stale")
        let fresh = try await h.captureFrame()
        let ok = try await h.call(h.actJSON(epoch: fresh.epoch, frame: fresh.id))
        XCTAssertEqual(ok["ok"] as? Bool, true)
    }

    func testSecureInputBlocksTyping() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let frame = try await h.captureFrame()
        h.signals.secureInputOn = true
        let r = try await h.call(h.actJSON(epoch: frame.epoch, frame: frame.id, actions: #"[{"kind":"type","text":"hunter2"}]"#))
        XCTAssertEqual(r["error"] as? String, "secure_input")
        let typed = await h.injector.typed
        XCTAssertEqual(typed, [])
        XCTAssertEqual(h.cloud.reports.last, "needs_human:secure_input")
        // The signal clearing alone never resumes.
        h.signals.secureInputOn = false
        let state = try await h.call(#"{"v":1,"id":"9","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((state["state"] as? [String: Any])?["phase"] as? String, "needs_human")
    }

    func testSystemDialogDuringTickNeedsAHuman() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        h.signals.dialog = true
        await h.coordinator.tick()
        XCTAssertEqual(h.cloud.reports.last, "needs_human:system_dialog")
        let resume = try await h.call(#"{"v":1,"id":"r","op":"resume","sessionId":"s","by":"source"}"#)
        XCTAssertEqual(resume["error"] as? String, "needs_human")
    }

    func testIndicatorButtonsResumeAndStop() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        h.monitor.fireHuman()
        try await h.settle()
        await h.indicator.pressResume()
        try await h.settle()
        let resumed = try await h.call(#"{"v":1,"id":"9","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((resumed["state"] as? [String: Any])?["phase"] as? String, "active")
        await h.indicator.pressStop()
        try await h.settle()
        let ended = try await h.call(#"{"v":1,"id":"9","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((ended["state"] as? [String: Any])?["phase"] as? String, "ended")
        XCTAssertEqual((ended["state"] as? [String: Any])?["reason"] as? String, "stopped_by_target")
        XCTAssertEqual(h.cloud.reports.last, "closed:stopped_by_target")
    }

    func testEndHidesReleasesAndReportsBeforeAnsweringEnded() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let r = try await h.call(#"{"v":1,"id":"e","op":"end","sessionId":"s","reason":"stopped_by_source"}"#)
        XCTAssertEqual((r["state"] as? [String: Any])?["phase"] as? String, "ended")
        let shown = await h.indicator.shown
        XCTAssertFalse(shown)
        let holding = await h.power.holding
        XCTAssertFalse(holding)
        XCTAssertFalse(h.monitor.running)
        XCTAssertEqual(h.cloud.reports.last, "closed:stopped_by_source")
        let again = try await h.call(#"{"v":1,"id":"e","op":"end","sessionId":"s","reason":"stopped_by_source"}"#)
        XCTAssertEqual((again["state"] as? [String: Any])?["phase"] as? String, "ended")
        XCTAssertEqual(h.cloud.reports.filter { $0.hasPrefix("closed") }.count, 1)
        let bad = try await h.call(#"{"v":1,"id":"e","op":"end","sessionId":"s","reason":"idle_timeout"}"#)
        XCTAssertEqual(bad["error"] as? String, "bad_request")
        // A new session may start after the old one ended.
        let next = try await h.call(h.beginJSON)
        XCTAssertEqual(next["ok"] as? Bool, true)
    }

    func testRuntimeClosedMapsToTheCloudCloseSet() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        _ = try await h.call(#"{"v":1,"id":"e","op":"end","sessionId":"s","reason":"runtime_closed"}"#)
        XCTAssertEqual(h.cloud.reports.last, "closed:stopped_by_target")
    }

    func testHumanRemoteClaimEndsTheAgentFirst() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        await h.coordinator.endForHumanClaim()
        let shown = await h.indicator.shown
        XCTAssertFalse(shown)
        XCTAssertEqual(h.cloud.reports.last, "closed:remote_access_off")
    }

    func testCloudClosedRowEndsLocally() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil), stateReply: .closed("link_disabled"))
        _ = try await h.call(h.beginJSON)
        await h.tickReport()
        let st = try await h.call(#"{"v":1,"id":"9","op":"state","sessionId":"s"}"#)
        XCTAssertEqual((st["state"] as? [String: Any])?["reason"] as? String, "link_disabled")
        XCTAssertFalse(h.cloud.reports.contains("closed:link_disabled"), "Cloud already closed the row")
    }

    func testIdleTimeoutEndsTheSession() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        h.clock.now += 120_000
        await h.coordinator.tick()
        XCTAssertEqual(h.cloud.reports.last, "closed:idle_timeout")
    }

    func testPermissionLossEndsTheSession() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        h.permissions = .init(screenRecording: false, accessibility: true)
        await h.coordinator.tick()
        XCTAssertEqual(h.cloud.reports.last, "closed:permission_lost")
    }

    func testSubscribePushesUntilEnded() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }
        let writer = HostAgentConnectionWriter(fd: fds[0])
        let immediate = await h.coordinator.handle(Data(#"{"v":1,"id":"sub","op":"subscribe","sessionId":"s"}"#.utf8), writer: writer)
        XCTAssertNil(immediate)
        h.monitor.fireHuman()
        try await h.settle()
        _ = try await h.call(#"{"v":1,"id":"e","op":"end","sessionId":"s","reason":"stopped_by_source"}"#)
        var phases: [String] = []
        while phases.last != "ended" {
            let text = try UnixFrameClient.readFrame(fds[1])
            let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
            XCTAssertEqual(object["id"] as? String, "sub")
            phases.append(((object["state"] as? [String: Any])?["phase"] as? String) ?? "?")
        }
        XCTAssertEqual(phases, ["active", "paused", "ending", "ended"])
    }

    func testRequestsForAnotherSessionAreRefused() async throws {
        let h = CoordinatorHarness(cloudClaim: .claimed(source: nil, initiator: nil))
        _ = try await h.call(h.beginJSON)
        let r = try await h.call(#"{"v":1,"id":"2","op":"capture","sessionId":"other","purpose":"agent"}"#)
        XCTAssertEqual(r["error"] as? String, "session_not_active")
        let bad = try await h.call(#"{"v":2,"id":"2","op":"hello"}"#)
        XCTAssertEqual(bad["error"] as? String, "bad_request")
    }
}

final class HostAgentIndicatorPolicyTests: XCTestCase {
    func state(_ phase: AgentControlPhase, _ reason: AgentControlReason? = nil) -> AgentControlState {
        .init(
            sessionId: "s", phase: phase, reason: reason, epoch: 1, startedAt: 0, lastRequestAt: 0, endsAt: 1,
            source: .init(deviceId: "computer-aa", name: "MacBook Pro"), initiator: .init(kind: "claude", label: "Claude Code"),
            frames: 0, actions: 0)
    }

    func testBarSitsUnderTheMenuBarCentered() {
        let f = HostAgentIndicatorPolicy.barFrame(screen: CGRect(x: 0, y: 0, width: 1440, height: 900), visible: CGRect(x: 0, y: 0, width: 1440, height: 875))
        XCTAssertEqual(f.width, 560)
        XCTAssertEqual(f.midX, 720)
        XCTAssertEqual(f.maxY, 867)
        XCTAssertEqual(HostAgentIndicatorPolicy.barFrame(screen: CGRect(x: 0, y: 0, width: 400, height: 900), visible: CGRect(x: 0, y: 0, width: 400, height: 875)).width, 352)
    }

    func testGlobalRectFlipsToTopLeft() {
        XCTAssertEqual(
            HostAgentIndicatorPolicy.globalRect(CGRect(x: 440, y: 827, width: 560, height: 40), primaryHeight: 900),
            HostRect(x: 440, y: 33, width: 560, height: 40))
    }

    func testCopy() {
        let a = HostAgentIndicatorPolicy.copy(state: state(.active), reason: "在 Figma 中导出图片", zh: true)
        XCTAssertEqual(a.title, "Claude Code 正在操控这台 Mac")
        XCTAssertEqual(a.detail, "来自 MacBook Pro · 在 Figma 中导出图片")
        XCTAssertEqual(a.actions, [.stop])
        XCTAssertEqual(a.tint, .dark)
        let p = HostAgentIndicatorPolicy.copy(state: state(.paused, .person), reason: "", zh: true)
        XCTAssertEqual(p.title, "已暂停 · 检测到有人在用这台 Mac")
        XCTAssertEqual(p.actions, [.resume, .stop])
        XCTAssertEqual(p.tint, .amber)
        let n = HostAgentIndicatorPolicy.copy(state: state(.needs_human, .secureInput), reason: "", zh: true)
        XCTAssertEqual(n.title, "需要你处理 · 系统要求输入密码")
        XCTAssertEqual(n.detail, "Nexting Agent 不会输入密码")
        let l = HostAgentIndicatorPolicy.copy(state: state(.needs_human, .screenLocked), reason: "", zh: true)
        XCTAssertEqual(l.title, "需要你处理 · 这台 Mac 已锁定")
        XCTAssertEqual(l.detail, "解锁后点继续")
        let en = HostAgentIndicatorPolicy.copy(state: state(.active), reason: "export", zh: false)
        XCTAssertEqual(en.title, "Claude Code is controlling this Mac")
        XCTAssertEqual(en.detail, "From MacBook Pro · export")
        XCTAssertEqual(HostAgentIndicatorPolicy.copy(state: state(.paused, .person), reason: "", zh: false).title, "Paused · Someone is using this Mac")
        XCTAssertEqual(HostAgentIndicatorPolicy.buttonTitle(.resume, zh: true), "继续")
        XCTAssertEqual(HostAgentIndicatorPolicy.buttonTitle(.stop, zh: false), "Stop")
    }
}
