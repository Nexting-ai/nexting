#if DEBUG
import SwiftUI
import UIKit

/// Debug-only synthetic Codex conversation for checking the paper in the
/// Simulator: `-codexPaperFixture <part>` (1…5) at launch. Nothing connects
/// to a computer; the image and the opened file are made here.
enum CodexPaperFixture {
  static var part: Int? {
    let value = UserDefaults.standard.integer(forKey: "codexPaperFixture")
    return value > 0 ? value : nil
  }

  private static func at(_ s: Int) -> String {
    let base = Date().addingTimeInterval(-120)
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: base.addingTimeInterval(TimeInterval(s)))
  }

  private static func json(_ value: Any) -> String {
    String(decoding: (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data(), as: UTF8.self)
  }

  private static let diff = """
  @@ -1,6 +1,8 @@
   import Foundation
  -let limit = 10
  +/// Pages hold at most this many rows.
  +let limit = 200
   func page(_ rows: [Row]) -> [Row] {
  -    rows
  +    Array(rows.prefix(limit))
   }
  +// Older pages load on demand.
  """

  /// Every record kind the Codex paper draws, in transcript order.
  static func records() -> [CodexWireBlock] {
    var out: [CodexWireBlock] = []
    func add(_ kind: String, _ build: (inout CodexWireBlock) -> Void = { _ in }) {
      var block = CodexWireBlock(seq: out.count, kind: kind)
      build(&block)
      out.append(block)
    }
    // Part 1: prompt, reasoning summary, Markdown answer with code and a table.
    add("user_text") { $0.text = "分页为什么只显示 10 行？帮我改成 200 行，并说明原因。"; $0.timestamp = at(0) }
    add("reasoning_summary") { $0.text = "**Locating the page limit**\n\nThe limit is a constant in the paging helper; I should read it and the tests."; $0.timestamp = at(1) }
    add("assistant_text") {
      $0.text = """
      ## 原因

      `page(_:)` 直接返回全部行，但调用方用 `limit = 10` 截断。修法：

      ```swift
      let limit = 200
      func page(_ rows: [Row]) -> [Row] { Array(rows.prefix(limit)) }
      ```

      | 文件 | 改动 |
      | --- | --- |
      | Paging.swift | 上限改为 200 |
      | PagingTests.swift | 新增边界测试 |
      """
      $0.outputTokens = 640; $0.timestamp = at(8)
    }
    // Part 2: exploring (read/list/search folded), a command with output and
    // a failed exit, a web search, a plan, an MCP call and a tool error.
    add("tool_use") { $0.uuid = "call_ls"; $0.name = "shell"; $0.timestamp = at(9)
      $0.inputJson = json(["command": "ls Sources/Paging"])
      $0.commandActions = [CodexCommandAction(type: "listFiles", command: "ls Sources/Paging", path: "Sources/Paging")] }
    add("tool_result") { $0.uuid = "tool-result-call_ls"; $0.text = "Paging.swift\nRow.swift"; $0.timestamp = at(9) }
    add("tool_use") { $0.uuid = "call_rg"; $0.name = "shell"; $0.timestamp = at(10)
      $0.inputJson = json(["command": "rg -n \"limit\" Sources"])
      $0.commandActions = [CodexCommandAction(type: "search", command: "rg -n \"limit\" Sources", path: "Sources", query: "limit")] }
    add("tool_result") { $0.uuid = "tool-result-call_rg"; $0.text = "Sources/Paging/Paging.swift:2:let limit = 10"; $0.timestamp = at(10) }
    add("tool_use") { $0.uuid = "call_cat"; $0.name = "shell"; $0.timestamp = at(11)
      $0.inputJson = json(["command": "sed -n 1,40p Sources/Paging/Paging.swift"])
      $0.commandActions = [CodexCommandAction(type: "read", command: "sed -n 1,40p Sources/Paging/Paging.swift", name: "Paging.swift", path: "Sources/Paging/Paging.swift")] }
    add("tool_result") { $0.uuid = "tool-result-call_cat"; $0.text = "import Foundation\nlet limit = 10"; $0.timestamp = at(11) }
    add("tool_use") { $0.uuid = "call_test"; $0.name = "shell"; $0.timestamp = at(12)
      $0.inputJson = json(["command": "swift test --filter PagingTests"]) }
    add("tool_result") { $0.uuid = "tool-result-call_test"; $0.isError = true; $0.timestamp = at(20)
      $0.text = "Test Suite 'PagingTests' started\nPagingTests.swift:14: error: XCTAssertEqual failed: (\"10\") is not equal to (\"200\")\nExecuted 3 tests, with 1 failure" }
    add("tool_use") { $0.uuid = "ws_1"; $0.name = "web_search"; $0.timestamp = at(21)
      $0.inputJson = json(["query": "Swift Array prefix performance"]) }
    add("tool_use") { $0.uuid = "plan_1"; $0.name = "todo_list"; $0.timestamp = at(22)
      $0.inputJson = json(["items": [["text": "Raise the page limit", "completed": true],
                                     ["text": "Add a boundary test", "completed": false],
                                     ["text": "Run the suite", "completed": false]]]) }
    add("tool_use") { $0.uuid = "mcp_1"; $0.name = "mcp_tool"; $0.timestamp = at(23)
      $0.inputJson = json(["server": "docs", "tool": "search", "arguments": ["q": "paging"],
                           "__codex": ["projectionVersion": 2, "sourceType": "mcpToolCall", "sourceId": "mcp_1", "status": "completed"]]) }
    add("tool_result") { $0.uuid = "tool-result-mcp_1"; $0.text = "3 results: Paging guide, Row model, Limits"; $0.timestamp = at(24) }
    add("tool_use") { $0.uuid = "err_1"; $0.name = "codex_error"; $0.timestamp = at(25)
      $0.inputJson = json(["message": "Stream disconnected before completion; retrying", "willRetry": true]) }
    // Part 3: file changes (review), viewed and generated images, quoted
    // answers, compaction, subagent and an interrupt.
    add("file_change") { $0.uuid = "patch_1"; $0.fileChangeStatus = "completed"; $0.timestamp = at(30)
      $0.fileChanges = [
        CodexFileUpdateChange(path: "/Users/dev/app/Sources/Paging/Paging.swift", kindType: "update", diff: diff),
        CodexFileUpdateChange(path: "/Users/dev/app/Tests/PagingTests.swift", kindType: "add",
                              diff: "@@ -0,0 +1,5 @@\n+import XCTest\n+final class PagingTests: XCTestCase {\n+    func testLimit() { XCTAssertEqual(limit, 200) }\n+}\n+"),
      ] }
    add("tool_use") { $0.uuid = "iv_1"; $0.name = "codex_activity"; $0.timestamp = at(31)
      $0.inputJson = json(["title": "Viewed image · before.png", "activity": "image_view", "file": "before.png"]) }
    add("tool_use") { $0.uuid = "iv_2"; $0.name = "codex_activity"; $0.timestamp = at(31)
      $0.inputJson = json(["title": "Viewed image · after.png", "activity": "image_view", "file": "after.png"]) }
    add("assistant_text") { $0.text = "已把上限改成 200，并补了边界测试。下面是生成的分页示意图。"; $0.outputTokens = 210; $0.timestamp = at(40) }
    add("image") { $0.subtype = "codex_generated_image"; $0.timestamp = at(41)
      $0.media = CCTranscriptMedia(mediaId: "codex-fixture-image", url: "https://relay.example.invalid/selfhost/media/fixture",
                                   filename: "paging.png", mimeType: "image/png", width: 1200, height: 800, encrypted: true) }
    add("user_text") { $0.text = "用 200"; $0.timestamp = at(50)
      $0.questionReplies = [CodexQuestionReply(question: "分页上限用多少？", answer: "用 200")] }
    add("system") { $0.subtype = "context_compacted"; $0.totalTokens = 48200; $0.replacementHistoryItems = 12; $0.timestamp = at(51) }
    add("system") { $0.subtype = "codex_subagent_activity"; $0.timestamp = at(52)
      $0.codexSubagent = CodexSubagentActivity(id: "sa_1", kind: "completed", parentThreadId: "t", parentTurnId: "turn",
                                               agentThreadId: "child", agentPath: "reviewers/test_reviewer") }
    add("user_text") { $0.text = "先停一下"; $0.timestamp = at(55) }
    add("system") { $0.subtype = "turn_aborted"; $0.timestamp = at(56) }
    // Part 4/5: a live turn — a command still running.
    add("user_text") { $0.text = "继续，把测试跑完。"; $0.timestamp = at(100) }
    add("reasoning_summary") { $0.text = "**Running the suite**"; $0.timestamp = at(101) }
    add("tool_use") { $0.uuid = "call_run"; $0.name = "shell"; $0.timestamp = at(102)
      $0.inputJson = json(["command": "swift test"]) }
    return out
  }

  static let partEnds = [3, 16, 26, 29, 29, 19]

  static func lines(part: Int) -> [SessionLine] {
    let all = records()
    let end = partEnds[min(max(part, 1), partEnds.count) - 1]
    let start = part == 3 || part == 6 ? 16 : 0
    var lines = all[start..<end].map { SessionLine(id: "history:\($0.seq)", role: $0.kind, text: $0.text ?? "", codex: $0) }
    let now = Date().timeIntervalSince1970 * 1000
    if part == 3 {
      // The person's own messages still on their way.
      lines.append(SessionLine(id: "local-1", role: "user", text: "这条正在发送", delivery: "sending", at: now))
      lines.append(SessionLine(id: "local-2", role: "user", text: "这条等网络恢复后自动发", delivery: "waiting", at: now))
      lines.append(SessionLine(id: "local-3", role: "user", text: "这条电脑没有接收", delivery: "refused", at: now, reason: "电脑未接受这条消息"))
    }
    if part == 5 {
      // A live answer still streaming, not yet in the rollout.
      lines.append(SessionLine(id: "msg_live", role: "assistant", text: "测试正在运行，目前 12 个通过，"))
    }
    return lines
  }

  static func live(part: Int) -> CodexWireLive? {
    guard part == 4 || part == 5 else { return nil }
    let started = at(100)
    return CodexWireLive(
      activity: CodexWireActivity(phase: "runningCommand", active: true, summary: "swift test", stepCurrent: 2, stepTotal: 3,
                                  filesChanged: 2, added: 9, removed: 2, startedAt: started),
      steps: [CodexWireActivity(phase: "reading", active: true, summary: "Paging.swift"),
              CodexWireActivity(phase: "editing", active: true, summary: "2 files"),
              CodexWireActivity(phase: "runningCommand", active: true, summary: "swift test")],
      turnStartedAt: started, workTitle: part == 4 ? nil : "Running the test suite", working: true)
  }

  /// A drawn stand-in for a transcript image.
  static func picture() -> Data? {
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 600, height: 400))
    return renderer.pngData { context in
      UIColor(red: 0.95, green: 0.96, blue: 0.97, alpha: 1).setFill()
      context.fill(CGRect(x: 0, y: 0, width: 600, height: 400))
      for row in 0..<8 {
        (row % 2 == 0 ? UIColor.systemTeal : UIColor.systemIndigo).withAlphaComponent(0.7).setFill()
        context.fill(CGRect(x: 40, y: 40 + row * 40, width: 520 - row * 40, height: 26))
      }
      ("page 1 / 200 rows" as NSString).draw(at: CGPoint(x: 48, y: 360), withAttributes: [
        .font: UIFont.monospacedSystemFont(ofSize: 18, weight: .semibold), .foregroundColor: UIColor.black])
    }
  }
}

struct CodexPaperFixtureScreen: View {
  let part: Int
  init(part: Int) {
    self.part = part
    CCMediaLoader.shared.fetch = { _, _ in CodexPaperFixture.picture() }
    CodexFileLoader.shared.read = { path in
      .init(title: (path as NSString).lastPathComponent,
            text: "import Foundation\n/// Pages hold at most this many rows.\nlet limit = 200\n", family: "text")
    }
  }
  var body: some View {
    VStack(spacing: 0) {
      Text("Codex · fixture \(part)").font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary).padding(8)
      CodexSessionPaper(messages: CodexPaperFixture.lines(part: part), live: CodexPaperFixture.live(part: part), loaded: true,
                        canReadOlder: false, reading: false, readOlder: {}, deliveryAction: { _, _ in })
    }.background(Color(uiColor: CodexTUITheme.bg))
  }
}
#endif
