import XCTest
@testable import AgentControlLite

final class SessionCacheTests: XCTestCase {
  private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  override func tearDownWithError() throws {
    if FileManager.default.fileExists(atPath: root.path) { try FileManager.default.removeItem(at: root) }
  }
  private func cache(device: String = "phone", account: String = "owner", bridge: String = "bridge") throws -> SessionCache {
    try XCTUnwrap(SessionCache(origin: URL(fileURLWithPath: "/test-origin"), grant: [
      "accountScope": account, "web": ["deviceId": device, "bridges": ["cc": bridge]]
    ], root: root))
  }
  private func active() throws -> SessionScreen {
    var screen = SessionScreen()
    screen.engine = "cc"; screen.selected = "s"; screen.state = "ready"; screen.historyLoaded = true
    let row = #"{"id":"s","source":"mac","title":"Synthetic","folder":"/project","projectPath":"/project","status":"idle","isLiveSync":true,"externalTerminal":false}"#
    screen.rows = [try JSONDecoder().decode(SessionRow.self, from: Data(row.utf8))]
    screen.messages = [.init(id: "one", role: "user", text: "Synthetic only"),
                       .init(id: "two", role: "user", text: "Not yet delivered", delivery: "sending")]
    return screen
  }
  private func launch() -> SessionScreen {
    var screen = SessionScreen()
    screen.engine = "cc"; screen.restoreSource = "mac"; screen.restoreID = "s"
    return screen
  }
  func testRestoreIsReadOnlyScopedAndIncludesDraftAndAnchor() throws {
    let first = try cache()
    var live = try active()
    try first.apply(&live)
    try first.saveDraft("未发送", engine: "cc", source: "mac", id: "s")
    try first.remember(.init(id: "one", page: 0, offset: 17), engine: "cc", source: "mac", id: "s")
    var saved = launch()
    try cache().apply(&saved)
    XCTAssertEqual(saved.isLastContent, true)
    // Undelivered bubbles come back from the protocol's outbox, not the page.
    XCTAssertEqual(saved.messages.map(\.id), ["one"])
    XCTAssertEqual(saved.localDraft, "未发送")
    XCTAssertEqual(saved.bookmark?.offset, 17)
    XCTAssertFalse(saved.editable)
    XCTAssertFalse(saved.canStop)
    for isolated in [try cache(device: "other"), try cache(account: "other"), try cache(bridge: "other")] {
      var fresh = launch(); try isolated.apply(&fresh)
      XCTAssertTrue(fresh.messages.isEmpty); XCTAssertTrue(fresh.localDraft?.isEmpty == true)
    }
    var wrongSource = launch(); wrongSource.restoreSource = "other"; try first.apply(&wrongSource)
    XCTAssertTrue(wrongSource.messages.isEmpty)
    var wrongID = launch(); wrongID.restoreID = "another"; try first.apply(&wrongID)
    XCTAssertTrue(wrongID.messages.isEmpty)
  }
  func testConfirmedEmptyHistoryAndLocalErasure() throws {
    let store = try cache()
    var live = try active(); try store.apply(&live)
    live.messages = []; try store.apply(&live)
    var saved = launch(); try store.apply(&saved); XCTAssertTrue(saved.messages.isEmpty)
    try store.saveDraft("erase", engine: "cc", source: "mac", id: "s"); try store.erase()
    saved = launch(); try cache().apply(&saved)
    XCTAssertTrue(saved.messages.isEmpty); XCTAssertEqual(saved.localDraft, "")
  }
  func testOutboxIsScopedPerConversationAndClearsWhenEmpty() throws {
    let store = try cache()
    try store.saveOutbox(#"[{"id":"x"}]"#, engine: "cc", source: "mac", id: "s")
    XCTAssertEqual(try cache().outbox(engine: "cc", source: "mac", id: "s"), #"[{"id":"x"}]"#)
    XCTAssertNil(try cache(device: "other").outbox(engine: "cc", source: "mac", id: "s"))
    XCTAssertNil(store.outbox(engine: "cc", source: "mac", id: "other"))
    try store.saveOutbox("", engine: "cc", source: "mac", id: "s")
    XCTAssertNil(store.outbox(engine: "cc", source: "mac", id: "s"))
  }
  private func row(_ id: String) throws -> SessionRow {
    try JSONDecoder().decode(SessionRow.self, from: Data(#"{"id":"\#(id)","source":"mac","title":"Synthetic \#(id)","folder":"/project","projectPath":"/project","status":"idle","isLiveSync":false,"externalTerminal":false}"#.utf8))
  }
  func testSavedListPaintsOnColdStartAndIsReplacedOnlyByTheComputersList() throws {
    let store = try cache()
    var live = SessionScreen(); live.engine = "cc"; live.directoryLoaded = true
    live.rows = [try row("a"), try row("b")]
    try store.apply(&live)
    // Cold start: nothing from the computer yet. The saved list shows, marked unconfirmed.
    var cold = SessionScreen(); cold.engine = "cc"
    try cache().apply(&cold)
    XCTAssertEqual(cold.rows.map(\.id), ["a", "b"])
    XCTAssertEqual(cold.rowsFromCache, true)
    // A failure or a reconnect never clears it.
    var failed = SessionScreen(); failed.engine = "cc"; failed.state = "error"
    try cache().apply(&failed)
    XCTAssertEqual(failed.rows.map(\.id), ["a", "b"])
    // Only the computer's confirmed list replaces it, including a confirmed empty list.
    var confirmed = SessionScreen(); confirmed.engine = "cc"; confirmed.directoryLoaded = true
    try store.apply(&confirmed)
    var after = SessionScreen(); after.engine = "cc"
    try cache().apply(&after)
    XCTAssertTrue(after.rows.isEmpty)
    // Scoped to pairing and mode.
    var other = SessionScreen(); other.engine = "cc"
    try cache(bridge: "other").apply(&other)
    XCTAssertTrue(other.rows.isEmpty)
  }
  func testRestoredConversationIsNotDuplicatedInTheSavedList() throws {
    let store = try cache()
    var live = try active(); live.directoryLoaded = true
    try store.apply(&live)
    var saved = launch()
    try cache().apply(&saved)
    XCTAssertEqual(saved.rows.filter { $0.id == "s" }.count, 1)
    XCTAssertEqual(saved.selected, "s")
    XCTAssertEqual(saved.isLastContent, true)
  }
  func testColdStartKeepsClaudeCodeBlocksForTheProductionPaper() throws {
    var live = try active()
    live.messages = [.init(id: "toolu_1", role: "tool", text: "Bash\n{}",
      block: CCWireBlock(seq: 7, kind: "tool_use", uuid: "toolu_1", name: "Bash", inputJson: #"{"command":"ls"}"#))]
    try cache().apply(&live)
    var saved = launch(); try cache().apply(&saved)
    XCTAssertEqual(saved.messages.first?.block?.name, "Bash")
    XCTAssertEqual(saved.messages.first?.block?.seq, 7)
    let paper = CCBlockProjection.paper(lines: saved.messages.map {
      CCPaperLine(id: $0.id, role: $0.role, text: $0.text, block: $0.block)
    }, live: saved.cc)
    XCTAssertEqual(paper.blocks.first?.toolName, "Bash")
    XCTAssertFalse(paper.isWorking, "a cached page never animates")
  }
}
