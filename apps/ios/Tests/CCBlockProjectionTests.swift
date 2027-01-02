import XCTest
@testable import AgentControlLite

final class CCBlockProjectionTests: XCTestCase {
  private let askInput = #"{"questions":[{"question":"Ship it?","options":[{"label":"Yes"},{"label":"No"}]}]}"#
  private let answer = #"Your questions have been answered: "Ship it?"="Yes". You can now continue with these answers in mind."#

  private func line(_ block: CCWireBlock) -> CCPaperLine {
    CCPaperLine(id: block.uuid ?? "history:\(block.seq)", role: block.kind, text: block.text ?? "", block: block)
  }

  func testAnswerMarksTheAskInTheSameBatch() {
    let paper = CCBlockProjection.paper(lines: [
      line(CCWireBlock(seq: 0, kind: "tool_use", uuid: "ask", name: "AskUserQuestion", inputJson: askInput)),
      line(CCWireBlock(seq: 1, kind: "tool_result", text: answer, toolUseId: "ask")),
    ], live: nil)
    XCTAssertEqual(paper.blocks.first?.askAnswers, ["Ship it?": "Yes"])
    XCTAssertTrue(paper.blocks[1].text.contains("Ship it? → Yes"))
  }

  func testAnswerSharingTheAskSequenceNeverIndexesOutOfRange() {
    // A rewritten transcript can repeat a sequence number inside one batch.
    let paper = CCBlockProjection.paper(lines: [
      line(CCWireBlock(seq: 5, kind: "assistant_text", text: "before")),
      line(CCWireBlock(seq: 6, kind: "tool_use", uuid: "ask", name: "AskUserQuestion", inputJson: askInput)),
      line(CCWireBlock(seq: 6, kind: "tool_result", text: answer, toolUseId: "ask")),
    ], live: nil)
    XCTAssertEqual(paper.blocks.count, 3)
    XCTAssertEqual(paper.blocks[1].askAnswers, ["Ship it?": "Yes"])
  }

  func testAnswerAfterALocalBubbleIsBackPatched() {
    let paper = CCBlockProjection.paper(lines: [
      line(CCWireBlock(seq: 0, kind: "tool_use", uuid: "ask", name: "AskUserQuestion", inputJson: askInput)),
      CCPaperLine(id: "local", role: "user", text: "hm", delivery: .sending),
      line(CCWireBlock(seq: 1, kind: "tool_result", text: answer, toolUseId: "ask")),
    ], live: nil)
    XCTAssertEqual(paper.blocks.first?.askAnswers, ["Ship it?": "Yes"])
  }

  func testMixedAttachmentsKeepFileNamesAndOriginalImageOffsets() {
    let result = CCBlockProjection.blocks(from: [
      CCWireBlock(seq: 19, kind: "user_text", uuid: "m", text: "Notes\n<!-- nexting-send:abc-123 -->",
                  timestamp: "2026-03-01T01:02:03Z", media: CCTranscriptMedia(attachments: [
                    CCTranscriptMedia(filename: "notes.txt", kind: "file"),
                    CCTranscriptMedia(filename: "photo.png", mimeType: "image/png"),
                    CCTranscriptMedia(kind: "image"),
                  ])),
      CCWireBlock(seq: 22, kind: "assistant_text", text: "done", outputTokens: 18,
                  timestamp: "2026-03-01T01:02:07Z"),
    ], carry: .init())
    let rows = result.rows
    XCTAssertEqual(rows.map(\.text), ["Notes\n\n📎 notes.txt", "photo.png", "[image]", "done"])
    XCTAssertEqual(rows.map(\.id), ["m", "m#att1", "m#att2", "history:22"])
    XCTAssertEqual(rows.map(\.sourceKey), ["19.0", "19.1", "19.2", "22.0"])
    XCTAssertEqual(rows.map(\.sourceIndex), [19, 19, 19, 22])
    XCTAssertEqual(rows.map(\.isUserImage), [false, true, true, false])
    XCTAssertNil(rows.first?.media)
    XCTAssertEqual(rows.first?.handoffConfirmed, true)
    XCTAssertEqual(rows.last?.statsLine, "↓ 18 tokens · 4s")
  }

  func testEmptyUserMarkersResetTurnTimeAndVisibility() {
    let result = CCBlockProjection.blocks(from: [
      CCWireBlock(seq: 10, kind: "user_text", text: "<!-- nexting-send:abc-123 -->",
                  timestamp: "2026-03-01T01:02:03Z", hiddenOnOfficialWindow: true),
      CCWireBlock(seq: 11, kind: "assistant_text", text: "hidden", timestamp: "2026-03-01T01:02:08Z"),
      CCWireBlock(seq: 12, kind: "user_text", text: "<!-- nexting-send:abc-456 -->"),
      CCWireBlock(seq: 13, kind: "assistant_text", text: "visible"),
    ], carry: .init())
    XCTAssertEqual(result.rows.map(\.text), ["hidden", "visible"])
    XCTAssertEqual(result.rows.map(\.hiddenOnOfficialWindow), [true, false])
    XCTAssertEqual(result.rows.first?.statsLine, "5s")
    XCTAssertNil(result.rows.last?.statsLine)
    XCTAssertFalse(result.carryOut.hideFollowing)
    XCTAssertNil(result.carryOut.turnStart)
  }

  func testReplyLayoutDoesNotMoveTheQuestionToAnotherRecord() {
    let page = CCBlockPresentation.history(
      from: [
        CCWireBlock(seq: 3, kind: "assistant_text", text: "a b"),
        CCWireBlock(seq: 4, kind: "tool_use", uuid: "q", name: "AskUserQuestion", inputJson: askInput),
        CCWireBlock(seq: 5, kind: "tool_result", text: answer, toolUseId: "q"),
      ], carry: .init(),
      location: { entry, offset in (30 + offset, entry.uuid ?? "row\(offset)") },
      parseTime: { _ in nil }, decode: { $0 == "a b" ? "one two" : $0 }
    ) { block, rows in
      for (i, word) in block.text.split(separator: " ").enumerated() {
        var part = block
        part.text = String(word)
        part.sourceKey = "30.\(i)"
        rows.append(part)
      }
    }
    XCTAssertEqual(page.rows.prefix(2).map(\.text), ["one", "two"])
    XCTAssertEqual(page.rows.map(\.rowKey), ["30.0", "30.1", "31.0", "32.0"])
    XCTAssertEqual(page.rows.first(where: { $0.id == "q" })?.askAnswers, ["Ship it?": "Yes"])
    XCTAssertTrue(page.backPatches.isEmpty)
    XCTAssertNil(page.carryOut.openAsk)
  }

  func testSendMarkerIsNotShown() {
    let paper = CCBlockProjection.paper(lines: [
      line(CCWireBlock(seq: 0, kind: "user_text", text: "deploy now\n<!-- nexting-send:abc-123 -->")),
      line(CCWireBlock(seq: 1, kind: "user_text", text: "<!-- nexting-send:only-marker -->")),
    ], live: nil)
    XCTAssertEqual(paper.blocks.map(\.text), ["deploy now"])
  }

  func testTrailingToolRunsOnlyWhileTheTurnIsLive() {
    let lines = [
      line(CCWireBlock(seq: 0, kind: "user_text", text: "go")),
      line(CCWireBlock(seq: 1, kind: "tool_use", uuid: "t", name: "Bash", inputJson: "{}")),
    ]
    XCTAssertTrue(CCBlockProjection.paper(lines: lines, live: CCWireLive(working: true)).blocks[1].isRunning)
    XCTAssertFalse(CCBlockProjection.paper(lines: lines, live: CCWireLive(working: false)).blocks[1].isRunning)
  }
}
