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
