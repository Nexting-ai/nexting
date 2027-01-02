import XCTest
@testable import AgentControlLite

final class CursorBlockProjectionTests: XCTestCase {
  private func line(_ block: CursorWireBlock) -> CursorPaperLine {
    CursorPaperLine(id: "cursor:" + block.key, role: block.kind, text: block.text, block: block)
  }
  private func tool(_ key: String, _ name: String, file: String? = nil, fileKey: String? = nil, command: String? = nil,
                    plus: Int? = nil, minus: Int? = nil) -> CursorPaperLine {
    line(CursorWireBlock(key: key, kind: "tool", toolName: name, toolFile: file, toolFileKey: fileKey, toolCommand: command,
                         additions: plus, deletions: minus))
  }

  func testBlocksBecomeTheProductionTurnRows() {
    let blocks = CursorBlockProjection.blocks(lines: [
      line(CursorWireBlock(key: "u", kind: "user", text: "<user_query>Raise the limit</user_query>", sentAt: "2026-11-30T08:00:00.000Z")),
      line(CursorWireBlock(key: "t", kind: "thought", text: "Find it")),
      tool("r1", "Read", file: "Paging.swift", fileKey: "a"),
      tool("r2", "Read", file: "Paging.swift", fileKey: "b"),
      tool("g", "Grep", command: "limit"),
      tool("e", "StrReplace", file: "Paging.swift", fileKey: "a", plus: 2, minus: 1),
      tool("s", "Shell", command: "swift test"),
      tool("x", "TodoWrite"),
      line(CursorWireBlock(key: "a", kind: "assistant", text: "Done.")),
      line(CursorWireBlock(key: "?", kind: "mystery", text: "not drawn")),
    ])
    XCTAssertEqual(blocks.count, 9, "an unknown kind is not drawn")
    XCTAssertTrue(blocks[0].handoffConfirmed)
    XCTAssertNotNil(blocks[0].sentAt)
    let rows = CursorTranscriptPresentation.rows(from: blocks, isZh: false)
    XCTAssertEqual(rows.map(\.kind), [.user, .worked, .thought, .activity, .assistant])
    XCTAssertEqual(rows[0].text, "Raise the limit", "Cursor's own wrappers are not shown")
    let activity = rows[3]
    XCTAssertEqual(activity.text, "Edited 1 file, explored 2 files, ran 1 command +2 -1",
                   "two files of the same name count twice; the search and an unknown tool add no file")
    XCTAssertEqual(activity.commands, ["swift test"])
  }

  func testToolRowsWithoutOpaqueKeysUseFileIdentityAndOnlyShowBasenames() {
    let files = ["one/Page.swift", "one/Page.swift", "two/Page.swift"]
    let tools = files.enumerated().map { index, path in
      CursorTranscriptBlock(id: "read-\(index)", kind: .tool, text: "", toolName: "Read", toolPath: path)
    }
    let activity = CursorActivityPolicy.row(from: tools, isZh: false)
    XCTAssertEqual(activity?.files, ["Page.swift", "Page.swift"])
    XCTAssertEqual(activity?.text, "Explored 2 files")
  }

  func testRestoringAnInFlightLineDoesNotPaintItTwice() {
    let waiting = CursorPaperLine(id: "a", role: "user", text: "Again", delivery: .waiting)
    let repeatSend = CursorPaperLine(id: "b", role: "user", text: "Again", delivery: .sending)
    let blocks = CursorBlockProjection.blocks(lines: [waiting, waiting, repeatSend])
    XCTAssertEqual(blocks.map(\.id), ["local-line:a", "local-line:b"])
    XCTAssertEqual(blocks.map(\.waiting), [true, false])
    XCTAssertEqual(blocks.map(\.sending), [false, true])
    XCTAssertEqual(CursorTranscriptPresentation.rows(from: blocks, isZh: false).map(\.id),
                   ["local-line:a", "local-line:b"])
  }

  func testOnlyAUserEchoForThisIntentCanReplaceALocalLine() {
    let pending = CursorPaperLine(id: "request", role: "user", text: "Again", delivery: .unknown)
    let echo = line(CursorWireBlock(key: "u", kind: "user", text: "Echo", intentId: "request"))
    let thought = line(CursorWireBlock(key: "t", kind: "thought", text: "Thinking", intentId: "request"))
    let old = line(CursorWireBlock(key: "old", kind: "user", text: "Again"))
    for lines in [[pending, echo, thought], [echo, pending, thought]] {
      let blocks = CursorBlockProjection.blocks(lines: lines)
      XCTAssertEqual(blocks.map(\.id), ["cursor:u", "cursor:t"])
      XCTAssertTrue(blocks.first?.handoffConfirmed == true)
      XCTAssertFalse(blocks.contains { $0.canRetry })
    }
    let separate = CursorBlockProjection.blocks(lines: [old, thought, pending])
    XCTAssertEqual(separate.map(\.id), ["cursor:old", "cursor:t", "local-line:request"])
    XCTAssertTrue(separate.last?.checkDelivery == true)
  }

  func testLocalRowIdentityDoesNotDependOnAnOptionalIntent() {
    var visible = CursorPendingRows()
    visible.observeUser(id: "local-a", intentId: nil)
    XCTAssertFalse(visible.claim(id: "local-a", intentId: "a"))
    XCTAssertTrue(visible.claim(id: "local-b", intentId: ""))
    XCTAssertTrue(visible.claim(id: "local-c", intentId: nil))
    XCTAssertTrue(visible.claim(id: "local-d", intentId: "d"))
    XCTAssertFalse(visible.claim(id: "other-d", intentId: "d"))
  }

  func testThePersonsOwnBubblesCarryTheirDeliveryState() {
    let lines: [CursorPaperLine] = [
      CursorPaperLine(id: "1", role: "user", text: "sending", delivery: .sending),
      CursorPaperLine(id: "2", role: "user", text: "waiting", delivery: .waiting),
      CursorPaperLine(id: "3", role: "user", text: "refused", delivery: .refused, reason: nil),
      CursorPaperLine(id: "4", role: "user", text: "unknown", delivery: .unknown),
      CursorPaperLine(id: "5", role: "user", text: "", delivery: .failed),
      CursorPaperLine(id: "6", role: "assistant", text: "older computer row"),
      CursorPaperLine(id: "7", role: "tool", text: "Read\n{}"),
    ]
    let blocks = CursorBlockProjection.blocks(lines: lines)
    XCTAssertEqual(blocks.map(\.id), ["local-line:1", "local-line:2", "local-line:3", "local-line:4", "6"])
    XCTAssertTrue(blocks[0].sending)
    XCTAssertTrue(blocks[1].waiting && !blocks[1].canRetry)
    XCTAssertTrue(blocks[2].failed && blocks[2].canRetry)
    XCTAssertEqual(blocks[2].deliveryText, L10n.Cursor.deliveryFailedRetryable)
    XCTAssertTrue(blocks[3].failed && blocks[3].checkDelivery)
    XCTAssertEqual(blocks[4].kind, .assistant)
    let rows = CursorTranscriptPresentation.rows(from: blocks, isZh: false)
    XCTAssertEqual(rows.filter { $0.kind == .user }.count, 4)
  }

  func testPlansImagesAndStreamingKeepProductionMeaning() {
    let image = CursorWireMedia(thumbUrl: "https://relay.example/t", encrypted: true, e2eSessionId: "s", width: 1200, height: 800)
    let blocks = CursorBlockProjection.blocks(lines: [
      line(CursorWireBlock(key: "u", kind: "user", text: "Like this")),
      line(CursorWireBlock(key: "i", kind: "user", media: [image])),
      line(CursorWireBlock(key: "p", kind: "plan")),
      line(CursorWireBlock(key: "a", kind: "assistant", text: "Working", streaming: true)),
    ])
    XCTAssertEqual(blocks[2].text, L10n.Cursor.plan, "a plan without text shows production's line")
    XCTAssertTrue(blocks[3].isStreaming)
    let rows = CursorTranscriptPresentation.rows(from: blocks, isZh: false)
    XCTAssertEqual(rows.count, 3)
    XCTAssertEqual(rows[0].media?.count, 1, "an image-only record joins the prompt above it")
    XCTAssertEqual(rows[0].media?.first?.isReadable, true)
    XCTAssertEqual(CursorTranscriptPresentation.thumbnailSize(rows[0].media![0]), CGSize(width: 160, height: 107))
    XCTAssertEqual(rows[0].media?.first?.transcriptMedia.encrypted, true)
  }

  func testWireDecodingToleratesMissingAndUnknownFields() throws {
    let json = #"""
    {"id":"cursor:k","role":"assistant","text":"Hi","cursor":{"v":1,"key":"k","kind":"assistant","text":"Hi","future":{"x":1}}}
    """#
    let decoded = try JSONDecoder().decode(SessionLine.self, from: Data(json.utf8))
    XCTAssertEqual(decoded.cursor?.key, "k")
    let bare = try JSONDecoder().decode(SessionLine.self, from: Data(#"{"id":"x","role":"user","text":"t"}"#.utf8))
    XCTAssertNil(bare.cursor)
    XCTAssertThrowsError(try JSONDecoder().decode(CursorWireBlock.self, from: Data(#"{"kind":"assistant"}"#.utf8)),
                         "a block without its key is not a block")
    let live = try JSONDecoder().decode(CursorWireLive.self, from: Data(#"{"todos":[],"tasks":[],"artifacts":[],"reviewable":true}"#.utf8))
    XCTAssertTrue(live.reviewable)
    XCTAssertNil(live.review)
  }

  func testReviewIsReadOnlyAndSummarised() {
    let review = CursorBlockProjection.review(CursorWireReview(diff: "+a", truncated: true, files: ["a"], additions: 1, deletions: 0, changed: 1))
    XCTAssertEqual(review.files, ["a"])
    XCTAssertTrue(review.summary.contains("1"))
    let artifacts = CursorBlockProjection.artifacts(CursorWireLive(artifacts: [CursorWireArtifact(id: "a", imageData: "not base64")]))
    XCTAssertNil(artifacts.first?.imageData)
    XCTAssertEqual(artifacts.first?.title, L10n.Cursor.generatedImage)
  }

  func testAReviewTheComputerCouldNotReadSaysWhy() throws {
    let json = #"{"todos":[],"tasks":[],"artifacts":[],"reviewable":true,"reviewError":"cursor_scm_not_repository"}"#
    let live = try JSONDecoder().decode(CursorWireLive.self, from: Data(json.utf8))
    let review = try XCTUnwrap(CursorBlockProjection.review(live))
    XCTAssertTrue(review.unavailable)
    XCTAssertEqual(review.summary, L10n.Cursor.reviewUnavailable("cursor_scm_not_repository"))
    XCTAssertTrue(review.files.isEmpty)
    XCTAssertNotEqual(L10n.Cursor.reviewUnavailable("cursor_scm_not_repository"), L10n.Cursor.reviewUnavailable("other"))
    // Changes the computer did read win over an older failure.
    let read = CursorWireLive(review: CursorWireReview(diff: "+a", truncated: false, files: ["a"], additions: 1, deletions: 0, changed: 1), reviewError: "x")
    XCTAssertEqual(CursorBlockProjection.review(read)?.unavailable, false)
    XCTAssertNil(CursorBlockProjection.review(CursorWireLive()))
  }
}
