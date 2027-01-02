import XCTest
@testable import AgentControlLite

final class CodexBlockProjectionTests: XCTestCase {
  private func line(_ block: CodexWireBlock) -> CodexPaperLine {
    CodexPaperLine(id: "history:\(block.seq)", role: block.kind, text: block.text ?? "", block: block)
  }
  private func explore(_ seq: Int, _ type: String, _ command: String) -> CodexWireBlock {
    CodexWireBlock(seq: seq, kind: "tool_use", uuid: "c\(seq)", name: "shell", inputJson: #"{"command":"\#(command)"}"#,
                   commandActions: [CodexCommandAction(type: type, command: command, path: "Sources")])
  }

  func testRecordsBecomeProductionBlocksWithAbsoluteIds() {
    let paper = CodexBlockProjection.paper(lines: [
      line(CodexWireBlock(seq: 40, kind: "user_text", text: "Go", timestamp: "2026-11-30T08:00:00.000Z")),
      line(CodexWireBlock(seq: 41, kind: "reasoning_summary", text: "  ")),
      line(CodexWireBlock(seq: 42, kind: "reasoning_summary", text: "**Plan**")),
      line(CodexWireBlock(seq: 43, kind: "assistant_text", text: "Done", outputTokens: 1200, timestamp: "2026-11-30T08:00:19.000Z")),
      line(CodexWireBlock(seq: 44, kind: "system", subtype: "context_compacted", totalTokens: 48200, replacementHistoryItems: 12)),
      line(CodexWireBlock(seq: 45, kind: "system", subtype: "something_else")),
      line(CodexWireBlock(seq: 46, kind: "mystery", text: "x")),
    ], live: nil)
    XCTAssertEqual(paper.blocks.map(\.id), ["e40", "e42", "e43", "e44"], "empty reasoning, hidden system rows and unknown kinds are not drawn")
    XCTAssertEqual(paper.blocks[2].statsLine, "↓ 1.2k tokens · 19s")
    XCTAssertTrue(paper.blocks[3].text.contains("12"))
    XCTAssertFalse(paper.isWorking)
  }

  func testHistoryUsesTheOriginalToolSourceUnderACollaborationLabel() throws {
    let source = #"{"__codex":{"projectionVersion":2,"sourceId":"event","turnId":"t1","itemIndex":0,"status":"running"}}"#
    let child = CodexSubagentActivity(id: "activity", kind: "started", parentThreadId: "thread",
                                     parentTurnId: "t1", agentThreadId: "helper", agentPath: "group/code_review")
    let records = [
      CodexWireBlock(seq: 7, kind: "tool_use", uuid: "call", inputJson: source, codexSubagent: child),
      CodexWireBlock(seq: 8, kind: "tool_result", uuid: "result", text: "ok"),
      CodexWireBlock(seq: 9, kind: "reasoning_summary", uuid: "step", text: "progress"),
    ]
    let rows = CodexBlockProjection.blocks(from: records).rows
    XCTAssertEqual(rows.count, 3)
    let first = try XCTUnwrap(rows.first)
    XCTAssertEqual(first.kind, .system)
    XCTAssertEqual(first.subagentActivity, child)
    XCTAssertTrue(first.text.contains("code review"))
    XCTAssertEqual(first.sourceMessageId, "call")
    XCTAssertEqual(first.sourceTurnId, "t1")
    XCTAssertEqual(first.sourceItemIndex, 0)
    XCTAssertFalse(first.isRunning)
    XCTAssertEqual(rows.dropFirst().first?.sourceMessageId, "result")
    XCTAssertEqual(rows.last?.streamKey, "step")
  }

  func testQuotedAnswersPreserveTheReceivedRowAndOriginalTurnTime() throws {
    let reply = CodexQuestionReply(question: "Which one?", answer: "second")
    let records = [
      CodexWireBlock(seq: 2, kind: "user_text", text: ""),
      CodexWireBlock(seq: 3, kind: "user_text", text: "", timestamp: "2026-12-15T12:00:01Z", questionReplies: [reply]),
      CodexWireBlock(seq: 4, kind: "thinking", text: "\n  "),
      CodexWireBlock(seq: 5, kind: "assistant_text", uuid: "answer", text: "Done", timestamp: "2026-12-15T12:00:06Z"),
    ]
    let encoded = try JSONEncoder().encode(records)
    let restored = try JSONDecoder().decode([CodexWireBlock].self, from: encoded)
    XCTAssertEqual(restored, records)
    let result = CodexBlockProjection.blocks(from: restored)
    XCTAssertEqual(result.rows.map(\.id), ["e3", "e5"])
    let first = try XCTUnwrap(result.rows.first)
    XCTAssertTrue(first.handoffConfirmed)
    XCTAssertEqual(first.questionReplies, [reply])
    XCTAssertEqual(first.sentAt, try XCTUnwrap(result.turnStart))
    XCTAssertEqual(result.rows.last?.statsLine, "5s")
    XCTAssertEqual(result.rows.last?.sourceMessageId, "answer")
  }

  func testMediaAndPatchMetadataStayOnTheCorrectRecord() {
    let records = [
      CodexWireBlock(seq: 10, kind: "image", subtype: "inline"),
      CodexWireBlock(seq: 11, kind: "file_change", uuid: "a", fileChangeStatus: "inProgress"),
      CodexWireBlock(seq: 12, kind: "file_change", uuid: "b", fileChangeStatus: "completed"),
      CodexWireBlock(seq: 13, kind: "system", subtype: "turn_aborted"),
      CodexWireBlock(seq: 14, kind: "system", subtype: "codex_subagent_activity"),
    ]
    let rows = CodexBlockProjection.blocks(from: records).rows
    XCTAssertEqual(rows.map(\.kind), [.image, .fileChange, .fileChange, .system, .system])
    XCTAssertEqual(rows.map(\.isRunning), [false, true, false, false, false])
    XCTAssertEqual(rows.first?.subtype, "inline")
    XCTAssertEqual(rows.last?.text, L10n.Codex.subagent)
  }

  func testExploringCommandsFoldIntoOneRowAndImageViewsIntoAnother() {
    let paper = CodexBlockProjection.paper(lines: [
      line(explore(0, "listFiles", "ls Sources")),
      line(CodexWireBlock(seq: 1, kind: "tool_result", text: "a.swift")),
      line(explore(2, "search", "rg limit")),
      line(explore(3, "read", "cat a.swift")),
      line(CodexWireBlock(seq: 4, kind: "tool_use", name: "codex_activity", inputJson: #"{"activity":"image_view","file":"a.png"}"#)),
      line(CodexWireBlock(seq: 5, kind: "tool_use", name: "codex_activity", inputJson: #"{"activity":"image_view","file":"b.png"}"#)),
      line(CodexWireBlock(seq: 6, kind: "tool_use", name: "shell", inputJson: #"{"command":"swift test"}"#)),
    ], live: nil)
    XCTAssertEqual(paper.blocks.count, 3)
    XCTAssertEqual(paper.blocks[0].displayTitle?.hasPrefix("Explored"), true)
    XCTAssertEqual(paper.blocks[0].historyRange, 0..<4)
    XCTAssertEqual(CodexTUIFormatting.imageViewGroupFiles(paper.blocks[1].text, toolName: paper.blocks[1].toolName), ["a.png", "b.png"])
    XCTAssertFalse(paper.blocks[2].isRunning, "an idle conversation never animates a call")
  }

  func testRunningTurnMarksTheOpenCallAndShowsTheWorkLine() {
    let lines = [
      line(CodexWireBlock(seq: 0, kind: "user_text", text: "Run", timestamp: "2026-11-30T08:00:00.000Z")),
      line(CodexWireBlock(seq: 1, kind: "tool_use", name: "shell", inputJson: #"{"command":"swift test"}"#)),
      CodexPaperLine(id: "msg_live", role: "assistant", text: "Running"),
    ]
    let live = CodexWireLive(activity: CodexWireActivity(phase: "runningCommand", active: true, summary: "swift test"),
                             turnStartedAt: "2026-11-30T08:00:00.000Z", workTitle: "Running the suite", working: true)
    let now = ISO8601DateFormatter().date(from: "2026-11-30T08:00:30Z")!
    let paper = CodexBlockProjection.paper(lines: lines, live: live, now: now)
    XCTAssertTrue(paper.isWorking)
    XCTAssertTrue(paper.blocks[1].isRunning)
    XCTAssertTrue(paper.blocks[2].isStreaming)
    XCTAssertEqual(paper.workingSince, ISO8601DateFormatter().date(from: "2026-11-30T08:00:00Z"))
    XCTAssertEqual(paper.workStatus, CodexTurnWorkStatus(visible: true, animating: true, title: "Running the suite"))
    var waiting = live
    waiting.waiting = "approval"
    XCTAssertFalse(CodexBlockProjection.paper(lines: lines, live: waiting, now: now).workStatus.animating)
    XCTAssertFalse(CodexBlockProjection.paper(lines: lines, live: nil, now: now).workStatus.visible)
  }

  func testFileChangeRecordsOfOnePatchMergeByPathAndStayReadOnly() {
    let begin = CodexWireBlock(seq: 0, kind: "file_change", uuid: "p", fileChanges: [CodexFileUpdateChange(path: "a", kindType: "update", diff: "-1")], fileChangeStatus: "inProgress")
    let end = CodexWireBlock(seq: 1, kind: "file_change", uuid: "p", fileChanges: [
      CodexFileUpdateChange(path: "a", kindType: "update", diff: "-1\n+2"), CodexFileUpdateChange(path: "b", kindType: "add", diff: "+x")], fileChangeStatus: "completed")
    let paper = CodexBlockProjection.paper(lines: [line(begin), line(end)], live: nil)
    XCTAssertEqual(paper.blocks.count, 1)
    XCTAssertEqual(paper.blocks[0].fileChanges?.map(\.path), ["a", "b"])
    XCTAssertEqual(paper.blocks[0].fileChanges?.first?.diff, "-1\n+2")
    XCTAssertEqual(paper.blocks[0].fileChangeStatus, "completed")
    XCTAssertFalse(paper.blocks[0].isRunning)
    XCTAssertEqual(paper.blocks[0].fileChangeActionState, .unavailable(nil))
  }

  func testOwnMessagesCarryTheirDeliveryAndSubagentsAreReadOnly() {
    let paper = CodexBlockProjection.paper(lines: [
      line(CodexWireBlock(seq: 0, kind: "system", subtype: "codex_subagent_activity", codexSubagent: CodexSubagentActivity(
        id: "s", kind: "completed", parentThreadId: "t", parentTurnId: "u", agentThreadId: "c", agentPath: "reviewers/test_reviewer"))),
      CodexPaperLine(id: "1", role: "user", text: "sending", delivery: .sending),
      CodexPaperLine(id: "2", role: "user", text: "waiting", delivery: .waiting),
      CodexPaperLine(id: "3", role: "user", text: "refused", delivery: .refused, reason: "Declined"),
      CodexPaperLine(id: "4", role: "user", text: "<!-- nexting-send:abc -->"),
    ], live: nil)
    XCTAssertTrue(paper.blocks[0].text.contains("test reviewer"))
    XCTAssertFalse(paper.blocks[0].text.contains("›"))
    XCTAssertEqual(paper.blocks.count, 4, "a marker-only bubble is not drawn")
    XCTAssertEqual(paper.blocks[1].id, "pending-1")
    XCTAssertEqual(paper.blocks[1].deliveryStatus?.state, .confirming)
    XCTAssertEqual(paper.blocks[2].deliveryStatus?.state, .waitingForConnection)
    XCTAssertTrue(paper.blocks[3].failed)
    XCTAssertEqual(paper.blocks[3].failureDetail, "Declined")
  }

  func testWireDecodesTheSessionShapeAndIgnoresUnknownFields() throws {
    let json = #"""
    {"id":"history:3","role":"tool","text":"","codex":{"seq":3,"kind":"file_change","uuid":"p","extra":1,
      "fileChanges":[{"path":"a.swift","kind":{"type":"update","move_path":"b.swift"},"diff":"+1"}],
      "commandActions":[{"type":"read","command":"cat a","name":"a"}],"questionReplies":[{"question":"q","answer":"a"}]}}
    """#
    let decoded = try JSONDecoder().decode(SessionLine.self, from: Data(json.utf8))
    XCTAssertEqual(decoded.codex?.fileChanges?.first?.movePath, "b.swift")
    XCTAssertEqual(decoded.codex?.commandActions?.first?.name, "a")
    XCTAssertEqual(decoded.codex?.questionReplies, [CodexQuestionReply(question: "q", answer: "a")])
    XCTAssertNil(decoded.block)
  }

  func testPatchRecordsWithBackwardSequenceNeverTrapAndKeepEveryHunk() {
    // A rewritten transcript: the later record of one patch has a smaller index.
    let first = CodexWireBlock(seq: 5, kind: "file_change", uuid: "p", fileChanges: [CodexFileUpdateChange(path: "a", kindType: "update", diff: "@@ -1 +1 @@\n-1\n+2")])
    let second = CodexWireBlock(seq: 3, kind: "file_change", uuid: "p", fileChanges: [
      CodexFileUpdateChange(path: "a", kindType: "update", diff: "@@ -9 +9 @@\n-8\n+9"),
      CodexFileUpdateChange(path: "a", kindType: "update", diff: "@@ -9 +9 @@\n-8\n+9")])
    let paper = CodexBlockProjection.paper(lines: [line(first), line(second)], live: nil)
    XCTAssertEqual(paper.blocks.count, 1)
    XCTAssertEqual(paper.blocks[0].historyRange, 3..<6)
    XCTAssertEqual(paper.blocks[0].fileChanges?.count, 1)
    XCTAssertEqual(paper.blocks[0].fileChanges?.first?.diff, "@@ -1 +1 @@\n-1\n+2\n@@ -9 +9 @@\n-8\n+9", "hunks join once each")
  }

  func testRepeatedSequenceGetsDistinctRowIds() {
    let paper = CodexBlockProjection.paper(lines: [
      line(CodexWireBlock(seq: 7, kind: "assistant_text", text: "one")),
      line(CodexWireBlock(seq: 7, kind: "assistant_text", text: "two")),
      line(CodexWireBlock(seq: 8, kind: "assistant_text", text: "three")),
    ], live: nil)
    XCTAssertEqual(Set(paper.blocks.map(\.id)).count, 3)
    XCTAssertEqual(paper.blocks.map(\.historyRange), [7..<8, 7..<8, 8..<9])
  }

  func testLoopbackLinksAreRecognized() {
    for link in ["http://localhost:3000", "http://127.0.0.1/x", "https://127.1.2.3", "http://[::1]:8080", "http://app.localhost"] {
      XCTAssertTrue(CodexLinkPolicy.isLoopbackLink(URL(string: link)!), link)
    }
    XCTAssertFalse(CodexLinkPolicy.isLoopbackLink(URL(string: "https://example.com")!))
  }
}
