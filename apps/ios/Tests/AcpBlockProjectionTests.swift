import XCTest
@testable import AgentControlLite

final class AcpBlockProjectionTests: XCTestCase {
  private func line(_ block: AcpWireBlock) -> AcpPaperLine {
    AcpPaperLine(id: "acp:\(block.seq)", role: block.kind, text: block.text ?? "", block: block)
  }
  private let tool = AcpWireBlock(seq: 3, kind: "tool", toolCallId: "t", title: "Read a.md", toolKind: "read", status: "completed",
                                  input: #"{"path":"a.md"}"#, output: #"{"ok":true}"#,
                                  content: [AcpWireContent(type: "text", text: "A\n"),
                                            AcpWireContent(type: "diff", path: "a.md", oldText: "a", newText: "b")])

  func testKimiPaperSplitsToolAndOutputAndPrintsJsonLikeProduction() {
    let rows = AcpBlockProjection.rows(lines: [
      line(AcpWireBlock(seq: 0, kind: "user", text: "<system-reminder>ctx</system-reminder>\n")),
      line(AcpWireBlock(seq: 1, kind: "user", text: "Go")),
      line(AcpWireBlock(seq: 2, kind: "thought", text: "Think")),
      line(tool),
      line(AcpWireBlock(seq: 4, kind: "plan", entries: [AcpWirePlanEntry(content: "Build", status: "pending")])),
      line(AcpWireBlock(seq: 5, kind: "activity", update: "future_kind")),
      line(AcpWireBlock(seq: 6, kind: "assistant", text: "Done")),
    ], engine: "kimi")
    XCTAssertEqual(rows.map(\.id), ["acp:0", "acp:1", "acp:2", "acp:3", "acp:3:result", "acp:4", "acp:5", "acp:6"])
    XCTAssertEqual(rows.map(\.role), [.activity, .user, .thought, .tool, .activity, .activity, .activity, .assistant])
    XCTAssertEqual(rows[1].targetDelivered, true)
    XCTAssertEqual(rows[3].title, "Read a.md")
    XCTAssertEqual(rows[3].text, "{\n  \"path\" : \"a.md\"\n}")
    XCTAssertEqual(rows[3].detail, "completed")
    XCTAssertEqual(rows[4].text, "A\n\n{\n  \"newText\" : \"b\",\n  \"oldText\" : \"a\",\n  \"path\" : \"a.md\",\n  \"type\" : \"diff\"\n}")
    XCTAssertTrue(rows[5].text.contains("\"sessionUpdate\" : \"plan\""))
    XCTAssertEqual(rows[6].text, "{\n  \"sessionUpdate\" : \"future_kind\"\n}")
  }

  func testKimiOutputSkipsEchoedArgumentsAndWaitsForOutput() {
    let echo = AcpWireBlock(seq: 0, kind: "tool", toolCallId: "e", title: "Write", status: "in_progress", input: #"{"a":1}"#,
                            content: [AcpWireContent(type: "text", text: #"{ "a": 1 }"#)])
    XCTAssertEqual(AcpBlockProjection.rows(lines: [line(echo)], engine: "opencode").map(\.id), ["acp:0"], "an argument echo is not output")
    var done = echo; done.status = "completed"; done.output = #""written""#
    let rows = AcpBlockProjection.rows(lines: [line(done)], engine: "opencode")
    XCTAssertEqual(rows.last?.text, "written")
    let pending = AcpWireBlock(seq: 0, kind: "tool", toolCallId: "p", title: "Run", status: "pending")
    XCTAssertEqual(AcpBlockProjection.rows(lines: [line(pending)], engine: "kimi").count, 1)
  }

  func testDshAndPiKeepTheirOwnPapers() {
    let dsh = AcpBlockProjection.rows(lines: [line(tool), line(AcpWireBlock(seq: 4, kind: "plan", entries: []))], engine: "dsh")
    XCTAssertEqual(dsh.map(\.id), ["acp:3", "acp:4"])
    XCTAssertTrue(dsh[0].text.hasPrefix("Read a.md · completed\n{"))
    XCTAssertTrue(dsh[0].text.contains("\"ok\" : true"))
    let pi = AcpBlockProjection.rows(lines: [line(tool)], engine: "pi")
    XCTAssertEqual(pi.map(\.id), ["acp:3", "acp:3:output:0", "acp:3:output:1"])
    XCTAssertEqual(pi[0].title, (L10n.isZh ? "Read a.md · 完成" : "Read a.md · Completed"))
    var running = tool; running.status = "in_progress"; running.content = nil; running.output = nil
    XCTAssertEqual(AcpBlockProjection.rows(lines: [line(running)], engine: "pi").first?.isStreaming, true)
  }

  func testPermissionNotesFollowTheRequest() {
    var block = tool
    XCTAssertNil(AcpBlockProjection.permissionNote(block))
    block.permission = "pending"
    XCTAssertEqual(AcpBlockProjection.permissionNote(block), L10n.isZh ? "等待你批准" : "Waiting for your approval")
    XCTAssertEqual(AcpBlockProjection.rows(lines: [line(block)], engine: "kimi").first?.detail, AcpBlockProjection.permissionNote(block))
    block.permission = "denied"
    var notes = Set<String>()
    for reason in ["rejected", "stopped", "ended", "unavailable"] {
      block.permissionReason = reason
      notes.insert(AcpBlockProjection.permissionNote(block) ?? "")
    }
    XCTAssertEqual(notes.count, 4, "each ending reads differently")
    XCTAssertFalse(notes.contains(""))
    // An older computer sends no reason: the original refusal note.
    block.permissionReason = nil
    XCTAssertEqual(AcpBlockProjection.permissionNote(block), L10n.isZh ? "手机端不能批准，已拒绝这次权限请求" : "Permission requests cannot be approved from the phone; this one was declined")
    let json = #"{"seq":1,"kind":"tool","toolCallId":"t","permission":"denied","permissionReason":"stopped"}"#
    let decoded = try! JSONDecoder().decode(AcpWireBlock.self, from: Data(json.utf8))
    XCTAssertEqual(decoded.permissionReason, "stopped")
  }

  func testPicturesPermissionAndBubbles() {
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    var denied = tool; denied.permission = "denied"
    let rows = AcpBlockProjection.rows(lines: [
      line(AcpWireBlock(seq: 0, kind: "image", role: "user", mimeType: "image/png", data: png)),
      line(AcpWireBlock(seq: 1, kind: "image", role: "assistant", mimeType: "image/png", omitted: "too_large")),
      line(denied),
      AcpPaperLine(id: "req", role: "user", text: "hi", delivery: "refused", reason: "no"),
      AcpPaperLine(id: "x", role: "error", text: "failed"),
    ], engine: "kimi")
    XCTAssertNotNil(rows[0].imageData); XCTAssertEqual(rows[0].role, .user)
    XCTAssertNil(rows[1].imageData); XCTAssertFalse(rows[1].detail.isEmpty)
    XCTAssertNotEqual(rows[2].detail, "completed")
    XCTAssertEqual(rows[4].id, AcpBlockProjection.localPrefix + "req"); XCTAssertTrue(rows[4].detail.hasSuffix("no"))
    XCTAssertEqual(rows[5].role, .status)
  }

  func testAntigravityNamesEachStepLikeItsTerminal() {
    let rows = AcpBlockProjection.rows(lines: AcpPaperFixture.antigravityRecords().map(line), engine: "antigravity")
    let tools = rows.filter { $0.role == .tool }
    XCTAssertEqual(tools.map(\.title), [
      "Explored 1 file (Paging.swift)", "Edited 1 file (Paging.swift)", "Run (swift test --filter PagingTests)",
      "Edit 1 file (PagingTests.swift)", "Run (rm -rf .build)",
      "Running (swift test --filter PagingTests --parallel --enable-code-coverage --configuration release)",
    ], "a read and an edit share a native title; a step that did not finish never reads as done")
    XCTAssertEqual(tools[2].detail, "failed")
    XCTAssertEqual(tools[3].detail, L10n.isZh ? "等待你批准" : "Waiting for your approval")
    XCTAssertEqual(tools[4].detail, L10n.isZh ? "你已拒绝这次权限请求" : "You declined this permission request")
    XCTAssertTrue(tools[1].text.contains("Replacement"), "the exact input stays readable")
    XCTAssertEqual(rows.first { $0.id == "acp:2:result" }?.text, "@@ Paging.swift +1 -1\n  import Foundation\n  \n- let limit = 10\n+ let limit = 200")
  }

  @MainActor func testASpinnerConfiguredBeforeItIsOnScreenStillShows() {
    let spinner = CCSpinnerLabel()
    spinner.isAnimating = true
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 100, height: 100))
    window.addSubview(spinner)
    XCTAssertEqual(spinner.text, CCSpinnerLabel.braille.first)
    RunLoop.main.run(until: Date().addingTimeInterval(0.5))
    XCTAssertNotEqual(spinner.text, nil)
    spinner.removeFromSuperview()
  }

  func testAntigravityKeepsUnknownStepsAndMissingInput() {
    typealias Step = AntigravityToolPresentation
    XCTAssertEqual(Step.line(title: "Open page", kind: "fetch", input: nil, status: "completed").text, "Open page")
    XCTAssertEqual(Step.line(title: "File a.md", kind: "read", input: nil, status: "completed").text, "Explored (File a.md)")
    XCTAssertEqual(Step.line(title: "ls", kind: "execute", input: [:], status: "").text, "Run (ls)")
    XCTAssertEqual(Step.line(title: "x", kind: "edit", input: ["Path": #"C:\work\a.txt"#], status: "completed").text, "Edited 1 file (a.txt)")
    XCTAssertEqual(Step.diff(path: "/w/new.txt", old: nil, new: "a\nb\n"), "@@ new.txt +2 -0\n+ a\n+ b")
    XCTAssertEqual(Step.diff(path: "a", old: "x\nx\n", new: "x\n"), "@@ a +0 -1\n  x\n- x")
    XCTAssertEqual(Step.diff(path: "a", old: "same", new: "same"), "@@ a +0 -0\n  same")
  }

  /// The computer sends the first 16 KB of each side of an edit.
  func testAntigravityEditInALargeFileShowsOnlyItsOwnChange() {
    let file = (1...1000).map { "let value\($0) = 10\n" }.joined()
    func sent(_ text: String) -> String { String(text.prefix(16 * 1024)) }
    let near = file.replacingOccurrences(of: "value9 = 10\n", with: "value9 = 200\n")
    let far = file.replacingOccurrences(of: "value999 = 10\n", with: "value999 = 200\n")
    for (line, edited) in [(9, near), (999, far)] {
      var edit = AcpWireBlock(seq: 0, kind: "tool", toolCallId: "e", title: "File a.swift", toolKind: "edit", status: "completed")
      edit.input = #"{"Path":"/w/a.swift","Target":"let value\#(line) = 10","Replacement":"let value\#(line) = 200"}"#
      edit.content = [AcpWireContent(type: "diff", path: "/w/a.swift", oldText: sent(file), newText: sent(edited))]
      XCTAssertEqual(AcpBlockProjection.rows(lines: [self.line(edit)], engine: "antigravity").last?.text,
                     "@@ a.swift +1 -1\n- let value\(line) = 10\n+ let value\(line) = 200")
      edit.input = #"{"Path":"/w/a.swift"}"#
      XCTAssertEqual(AcpBlockProjection.rows(lines: [self.line(edit)], engine: "antigravity").last?.text,
                     "@@ a.swift\n" + (L10n.isZh ? "文件太大，无法在这里逐行比较" : "Too large to compare here"))
    }
  }

  func testOtherEnginesKeepTheirRows() {
    for engine in ["kimi", "opencode", "hermes"] {
      let rows = AcpBlockProjection.rows(lines: [line(tool)], engine: engine)
      XCTAssertEqual(rows[0].title, "Read a.md"); XCTAssertTrue(rows[1].text.contains("\"newText\""))
    }
  }

  @MainActor func testEveryRowPreparesWithAFiniteHeight() {
    for engine in AcpBlockProjection.engines {
      let lines = AcpPaperFixture.lines(part: 1, engine: engine) + AcpPaperFixture.lines(part: 2)
      let rows = AcpBlockProjection.rows(lines: lines.map { AcpPaperLine(id: $0.id, role: $0.role, text: $0.text, block: $0.acp, delivery: $0.delivery) }, engine: engine)
      XCTAssertEqual(Set(rows.map(\.id)).count, rows.count, engine)
      for row in rows {
        let prepared = AgentTranscriptMessageCell.prepare(row, width: 390, expanded: false, engineTitle: AcpBlockProjection.engineTitle(engine))
        XCTAssertTrue(prepared.height.isFinite && prepared.height > 0, "\(engine) \(row.id)")
      }
    }
  }

  func testWireDecodesTheWebShape() throws {
    let json = #"{"seq":7,"kind":"tool","toolCallId":"t","status":"failed","permission":"denied","content":[{"type":"terminal","terminalId":"x"}]}"#
    let block = try JSONDecoder().decode(AcpWireBlock.self, from: Data(json.utf8))
    XCTAssertEqual(block.seq, 7); XCTAssertEqual(block.content?.first?.terminalId, "x"); XCTAssertEqual(block.permission, "denied")
    let lineJson = #"{"id":"acp:7","role":"tool","text":"t","acp":"# + json + #"}"#
    XCTAssertEqual(try JSONDecoder().decode(SessionLine.self, from: Data(lineJson.utf8)).acp, block)
  }
}
