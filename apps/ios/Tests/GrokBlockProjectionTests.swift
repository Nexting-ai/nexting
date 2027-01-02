import XCTest
@testable import AgentControlLite

final class GrokBlockProjectionTests: XCTestCase {
  private func record(_ kind: String, _ offset: Int, issue: GrokWireBlock.Issue? = nil) -> GrokWireBlock {
    GrokWireBlock(v: 1, kind: kind, id: "e:\(offset):0", epoch: "e", offset: offset, sub: 0, issue: issue)
  }

  func testWireRecordDecodesAndDropsUnknownFields() throws {
    let json = #"{"id":"h1","role":"tool","text":"Read a.swift\n1 import UIKit","grok":{"v":1,"kind":"tool_call","id":"e:300:0","epoch":"e","offset":300,"sub":0,"slot":7,"toolCallId":"call-1","rawInput":{"path":"/x"},"media":[{"ref":"e:300:0:0","state":"pending","mimeType":"image/png"}]}}"#
    let line = try JSONDecoder().decode(SessionLine.self, from: Data(json.utf8))
    XCTAssertEqual(line.grok?.kind, "tool_call")
    XCTAssertEqual(line.grok?.slot, 7)
    XCTAssertEqual(line.grok?.toolCallId, "call-1")
    XCTAssertEqual(line.grok?.media?.first?.ref, "e:300:0:0")
    let live = try JSONDecoder().decode(GrokWireLive.self, from: Data(#"{"active":true,"label":"Responding","phase":"streaming_text","startedAt":"2026-11-30T08:00:00Z"}"#.utf8))
    XCTAssertEqual(live.label, "Responding")
  }

  func testRowsFollowTheProductionKinds() {
    let lines = [
      GrokPaperLine(id: "u", role: "user", text: "Raise the limit", block: record("user", 0)),
      GrokPaperLine(id: "t", role: "thought", text: "Looking", block: record("thought", 100)),
      GrokPaperLine(id: "r", role: "tool", text: "Read a.swift\n1 import UIKit", block: record("tool_call", 200)),
      GrokPaperLine(id: "x", role: "tool", text: "$ swift test\n1\n2\n3\n4\n5\n6", block: record("tool_call", 300)),
      GrokPaperLine(id: "d", role: "tool", text: "Edit a.swift\n-let a = 1\n+let a = 2", block: record("tool_call", 400)),
      GrokPaperLine(id: "a", role: "assistant", text: "Done.", block: record("text", 500)),
      GrokPaperLine(id: "q", role: "error", text: "", block: record("unavailable", 600, issue: .init(code: "record_unreadable", retryable: true))),
    ]
    let paper = GrokBlockProjection.paper(lines: lines, live: nil)
    let turns = GrokTUIFold.turns(from: paper.blocks)
    XCTAssertEqual(turns.count, 1)
    let rows = GrokTUIFold.displayRows(in: turns[0]).map { row -> String in
      switch row {
      case .user: return "user"
      case .thinking: return "thinking"
      case .tool: return "tool"
      case .toolGroup: return "group"
      case .execute: return "execute"
      case .edit: return "edit"
      case .assistant: return "assistant"
      case .unavailable: return "unavailable"
      }
    }
    XCTAssertEqual(rows, ["user", "thinking", "tool", "execute", "edit", "assistant", "unavailable"])
    XCTAssertFalse(paper.working.visible)
  }

  func testControlNoiseErrorsAndEmptyRowsAreNotPainted() {
    let lines = [
      GrokPaperLine(id: "e1", role: "error", text: "cancelled", block: record("error", 0)),
      GrokPaperLine(id: "e2", role: "error", text: "The network connection was lost.", block: record("error", 100)),
      GrokPaperLine(id: "e3", role: "error", text: "rate limited", block: record("error", 200)),
      GrokPaperLine(id: "empty", role: "assistant", text: "", block: record("text", 300)),
    ]
    XCTAssertEqual(GrokBlockProjection.paper(lines: lines, live: nil).blocks.map(\.id), ["e3"])
  }

  func testOwnBubblesKeepTheirDeliveryAndLiveStatusShowsTheTuiLine() {
    let sent = Date(timeIntervalSince1970: 1_800_000_000)
    let lines = [
      GrokPaperLine(id: "a", role: "assistant", text: "Working", block: record("text", 0)),
      GrokPaperLine(id: "w", role: "user", text: "later", delivery: .waiting, sentAt: sent),
      GrokPaperLine(id: "f", role: "user", text: "refused", delivery: .refused, sentAt: sent, reason: "电脑未接受这条消息"),
      GrokPaperLine(id: "u", role: "user", text: "unsure", delivery: .unknown, sentAt: sent),
      GrokPaperLine(id: "s", role: "user", text: "now", delivery: .sending, sentAt: sent),
    ]
    let paper = GrokBlockProjection.paper(lines: lines, live: nil)
    XCTAssertEqual(paper.blocks.map(\.id), ["a", "local:w", "local:f", "local:u", "local:s"])
    XCTAssertEqual(paper.blocks.map(\.delivery), [nil, "waiting", "failed", "failed", "pending"])
    XCTAssertEqual(paper.blocks[2].deliveryReason, "电脑未接受这条消息")
    XCTAssertEqual(paper.blocks[3].deliveryReason, GrokSendReason.unconfirmed)
    // Right after a phone send the working line waits for the computer.
    XCTAssertEqual(paper.working, GrokWorkingStatus(visible: true, label: "Waiting for response", since: sent))
    let live = GrokBlockProjection.paper(lines: Array(lines.prefix(1)),
      live: GrokWireLive(active: true, label: nil, phase: "streaming_text", startedAt: "2026-11-30T08:00:00Z"))
    XCTAssertEqual(live.working.label, "Responding")
    XCTAssertNotNil(live.working.since)
    XCTAssertEqual(live.streamingId, "a")
  }

  func testWorkingWordsReadInTheAppLanguage() {
    // The production app's words in Chinese; the official TUI words in English.
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Waiting for response", zh: true), "等模型回复")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Waiting for response", zh: false), "Waiting for response")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Thinking", zh: true), "思考中")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Responding", zh: true), "在回复")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Running tool", zh: true), "在用工具")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Running: Read", zh: true), "在读文件")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Running: run_terminal_cmd", zh: true), "在用 run_terminal_cmd")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Running: rm -rf /", zh: true), "在用工具")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Retrying (2/3)", zh: true), "在重试")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Action Required", zh: true), "等待批准")
    XCTAssertEqual(GrokTuiStatusPolicy.displayLabel("Compacting", zh: true), "Compacting")
  }

  func testCaptionKeepsTheFileNameOnlyWhenTheStripDoesNotHaveTheFile() {
    let caption = "Review\n\n[report.pdf](https://example.test/files/1)"
    let file = GrokTranscriptMedia(filename: "report.pdf", mimeType: "application/pdf")
    XCTAssertEqual(GrokTUIImageThumbs.visibleCaption(caption), "Review\n\nreport.pdf")
    XCTAssertEqual(GrokTUIImageThumbs.visibleCaption(caption, media: [file]), "Review")
    let local = "[Preview](http://localhost:8000)"
    XCTAssertEqual(GrokTUIImageThumbs.visibleCaption(local, media: [file]), local)
  }

  func testMediaOnRecordTakesPriorityOverMarkdownWithoutDroppingImages() {
    let markdown = "图 🧪 ![a](https://example.test/1) ![x](file:///tmp/x) ![b](HTTP://example.test/2)"
    let images = (0..<6).map { GrokTranscriptMedia(mediaId: "id-\($0)") }
    XCTAssertEqual(GrokTUIImageThumbs.resolved(images, markdown: markdown), images)
    XCTAssertEqual(GrokTUIImageThumbs.resolved([], markdown: markdown).map(\.url),
                   ["https://example.test/1", "HTTP://example.test/2"])
  }

  func testImagesNeverComeFromALocalPath() {
    XCTAssertTrue(GrokTUIImageThumbs.markdownImageMedia("![a](/Users/dev/a.png) ![b](file:///tmp/b.png)").isEmpty)
    XCTAssertEqual(GrokTUIImageThumbs.markdownImageMedia("![c](https://example.test/c.png)").first?.url, "https://example.test/c.png")
    XCTAssertEqual(GrokTUIImageThumbs.visibleCaption("look ![c](https://example.test/c.png)"), "look")
  }
}
