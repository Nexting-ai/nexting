import XCTest
@testable import NextingCommunity

final class CommunityTests: XCTestCase {
  func testCodexNewSessionOptions() {
    XCTAssertNil(CodexDraftDestination(rawValue: ""))
    XCTAssertNil(CodexDraftDestination(rawValue: "invalid"))
    XCTAssertEqual(CodexDraftDestination(rawValue: "desktop_app"), .bridge)
    XCTAssertEqual(CodexDraftDestination(rawValue: "managed_pty"), .terminal)
    XCTAssertEqual([-20, 15, 105, 195, 285, 400].map {
      CodexEffortTrack.index(x: CGFloat($0), width: 300, count: 4)
    }, [0, 0, 1, 2, 3, 3])
    XCTAssertEqual(CodexEffortTrack.index(x: 100, width: 20, count: 1), 0)
  }

  func testPaperRefreshHonorsAppLifecycleBeforeForce() {
    XCTAssertTrue(AgentTranscriptPaintPolicy.shouldFlushPaper(isOnScreen: true))
    XCTAssertFalse(AgentTranscriptPaintPolicy.shouldFlushPaper(isOnScreen: false, force: false))
    XCTAssertTrue(AgentTranscriptPaintPolicy.shouldFlushPaper(isOnScreen: false, force: true))
    for visible in [false, true] {
      for force in [false, true] {
        XCTAssertFalse(AgentTranscriptPaintPolicy.shouldFlushPaper(
          isOnScreen: visible, inBackground: true, force: force))
      }
    }
  }

  @MainActor func testDelayedRevocationCannotRemoveReplacementPairing() throws {
    let origin = try XCTUnwrap(URL(string: "https://\(UUID().uuidString).example"))
    let key = "grant:" + origin.absoluteString
    let replacement = SessionTransport.json(["web": ["token": "replacement"]])
    try SessionKeys.write(key, replacement)
    try SessionKeys.discardRevokedGrant(origin: origin, token: "old")
    XCTAssertEqual(try SessionKeys.read(key), replacement)
    try SessionKeys.discardRevokedGrant(origin: origin, token: "replacement")
    XCTAssertNil(try SessionKeys.read(key))
  }

  func testIsolatedIdentityAndNativeProtocol() throws {
    XCTAssertEqual(Bundle.main.bundleIdentifier, "org.nexting.community.ios")
    XCTAssertEqual(HostedPairingCode.scheme, "nexting-community")
    XCTAssertTrue(HostedPairingCode.engines.contains("scheduler"))
    XCTAssertFalse(PushPolicy.canUseRemotePush(bundleID: Bundle.main.bundleIdentifier))
    let url = try XCTUnwrap(Bundle.main.url(forResource: "SessionProtocol", withExtension: "js"))
    let protocolCode = try String(contentsOf: url, encoding: .utf8)
    XCTAssertTrue(protocolCode.contains("task-origin:"))
    XCTAssertTrue(protocolCode.contains("scheduler_work_approve"))
  }

  func testStorageIsScopedToThePhoneAndComputer() throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let origin = try XCTUnwrap(URL(string: "https://relay.example"))
    func store(_ account: String, _ device: String, _ bridge: String?) throws -> SessionCache {
      try XCTUnwrap(SessionCache(origin: origin, grant: ["accountScope": account,
        "web": ["deviceId": device, "bridges": bridge.map { ["scheduler": $0] } ?? [:]] as [String: Any]], root: home))
    }
    let first = try store("one", "phone-a", "first")
    XCTAssertNil(try first.readTask("key"))
    try first.writeTask("key", "result")
    XCTAssertEqual(try store("one", "phone-a", "first").readTask("key"), "result")
    XCTAssertNil(try store("two", "phone-a", "first").readTask("key"))
    XCTAssertNil(try store("one", "phone-b", "first").readTask("key"))
    XCTAssertNil(try store("one", "phone-a", "other").readTask("key"))
    XCTAssertThrowsError(try store("one", "phone-a", nil).readTask("key"))
  }

  func testApprovalIntentHasNoEditableProtocolFields() throws {
    let fixture = #"""
    {"view":"rev-a","state":"ready","notice":"","editable":true,"connected":true,"canCreate":true,
     "pending":false,"engines":["codex"],"omitted":1,"directory":{"offset":0,"ids":["a","b"],"total":2},
     "works":[{"id":"a","title":"Review","status":"waiting_you","cwd":"/sample","progress":[],
      "gates":[{"id":"tool-1","action":"write","brief":"demo","tool":true,"actionable":true,"scope":[],"outside":["demo"]}],
      "questions":[],"changes":[],"canStart":false,"canCancel":true,"canFollowUp":false,"reportTruncated":false}]}
    """#
    let state = try JSONDecoder().decode(CommunityTasks.self, from: Data(fixture.utf8))
    XCTAssertEqual(state.attention, 1)
    XCTAssertEqual(state.visibleDirectory, ["b"])
    XCTAssertEqual(state.intent("approve", work: "a", step: "tool-1"),
      ["action": "approve", "view": "rev-a", "workId": "a", "stepId": "tool-1"])
  }
}
