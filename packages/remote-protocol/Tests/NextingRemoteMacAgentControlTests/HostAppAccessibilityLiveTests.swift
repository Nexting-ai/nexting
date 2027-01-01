import AppKit
import XCTest
@testable import NextingRemoteMac

@MainActor
final class HostAppAccessibilityLiveTests: XCTestCase {
    func testBackgroundFixtureUpdatesControlsWithoutActivation() throws {
        guard let pid = ProcessInfo.processInfo.environment["NEXTING_APP_CONTROL_FIXTURE_PID"], let process = Int32(pid),
              let app = NSRunningApplication(processIdentifier: process), app.bundleIdentifier == "ai.nexting.tests.appcontrol" else {
            throw XCTSkip("Opt-in isolated background AppKit fixture required")
        }
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let pointer = CGEvent(source: nil)!.location
        XCTAssertNotEqual(front, process, "Fixture must stay behind the user's app")
        let backend = HostAppAccessibility()
        let targets = try backend.targets(app: pid)
        let target = try XCTUnwrap(targets.first { $0.metadata["kind"] as? String == "window" && $0.metadata["title"] as? String == "Nexting background control fixture" })
        var observation = try backend.observe(target, screenshot: false, maxEdge: 1440)
        var nodes = try XCTUnwrap(observation.fields["elements"] as? [[String: Any]])
        let input = try XCTUnwrap(nodes.first { $0["role"] as? String == "AXTextField" })
        XCTAssertEqual(input["settable"] as? Bool, true)
        let set = try backend.apply(["kind": "set_value", "elementId": input["elementId"]!, "value": "BACKGROUND-69"], target: target, observation: observation)
        XCTAssertEqual(set["focusChanged"] as? Bool, false)
        observation = try backend.observe(target, screenshot: false, maxEdge: 1440)
        nodes = try XCTUnwrap(observation.fields["elements"] as? [[String: Any]])
        let button = try XCTUnwrap(nodes.first { $0["title"] as? String == "Submit fixture" })
        let press = try backend.apply(["kind": "press", "elementId": button["elementId"]!, "action": "AXPress"], target: target, observation: observation)
        XCTAssertEqual(press["focusChanged"] as? Bool, false)
        let final = try backend.observe(target, screenshot: false, maxEdge: 1440)
        let result = try XCTUnwrap(final.fields["elements"] as? [[String: Any]])
        XCTAssertTrue(result.contains { ($0["value"] as? String) == "Submitted: BACKGROUND-69" }, "Independent result must reflect both real AX actions")
        let foregroundUnchanged = NSWorkspace.shared.frontmostApplication?.processIdentifier == front
        let pointerUnchanged = CGEvent(source: nil)!.location == pointer
        print("Background fixture observations: foregroundUnchanged=\(foregroundUnchanged), pointerUnchanged=\(pointerUnchanged)")
        // On a shared workstation the person may move the mouse during the test.
        // Strict position comparison is an explicit idle-machine diagnostic, not
        // an assertion that all concurrent physical movement came from this driver.
        if ProcessInfo.processInfo.environment["NEXTING_APP_CONTROL_IDLE_MACHINE"] == "1" {
            XCTAssertTrue(foregroundUnchanged)
            XCTAssertTrue(pointerUnchanged)
        }
    }
    func testBackgroundWebKitTabUsesBoundWebArea() async throws {
        guard let pid = ProcessInfo.processInfo.environment["NEXTING_APP_CONTROL_FIXTURE_PID"], let process = Int32(pid),
              NSRunningApplication(processIdentifier: process)?.bundleIdentifier == "ai.nexting.tests.appcontrol" else { throw XCTSkip("Isolated WebKit fixture required") }
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let pointer = CGEvent(source: nil)!.location
        let backend = HostAppAccessibility(browserBundleIdentifiers: ["ai.nexting.tests.appcontrol"])
        let targets = try backend.targets(app: pid)
        let target = try XCTUnwrap(targets.first { $0.metadata["kind"] as? String == "tab" })
        let observation = try backend.observe(target, screenshot: false, maxEdge: 1440)
        let nodes = try XCTUnwrap(observation.fields["elements"] as? [[String: Any]])
        XCTAssertFalse(nodes.contains { $0["title"] as? String == "Submit fixture" }, "Native window controls must not leak into the tab scope")
        let input = try XCTUnwrap(nodes.first { $0["role"] as? String == "AXTextField" })
        XCTAssertEqual(input["settable"] as? Bool, false, "WebKit AXValue can acknowledge without changing DOM; use browser DOM for text")
        XCTAssertThrowsError(try backend.apply(["kind": "set_value", "elementId": input["elementId"]!, "value": "WEB-BACKGROUND"], target: target, observation: observation))
        let button = try XCTUnwrap(nodes.first { $0["role"] as? String == "AXButton" && (($0["title"] as? String) == "Submit web fixture" || ($0["description"] as? String) == "Submit web fixture") })
        _ = try backend.apply(["kind": "press", "elementId": button["elementId"]!, "action": "AXPress"], target: target, observation: observation)
        var result: [[String: Any]] = []
        for _ in 0..<20 {
            let final = try backend.observe(target, screenshot: false, maxEdge: 1440)
            result = try XCTUnwrap(final.fields["elements"] as? [[String: Any]])
            if result.contains(where: { ($0["value"] as? String) == "Web submitted:" }) { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertTrue(result.contains { ($0["value"] as? String) == "Web submitted:" }, String(describing: result))
        let foregroundUnchanged = NSWorkspace.shared.frontmostApplication?.processIdentifier == front
        let pointerUnchanged = CGEvent(source: nil)!.location == pointer
        print("Background fixture observations: foregroundUnchanged=\(foregroundUnchanged), pointerUnchanged=\(pointerUnchanged)")
        // On a shared workstation the person may move the mouse during the test.
        // Strict position comparison is an explicit idle-machine diagnostic, not
        // an assertion that all concurrent physical movement came from this driver.
        if ProcessInfo.processInfo.environment["NEXTING_APP_CONTROL_IDLE_MACHINE"] == "1" {
            XCTAssertTrue(foregroundUnchanged)
            XCTAssertTrue(pointerUnchanged)
        }
    }

}
