#if DEBUG
import SwiftUI
import UIKit

/// Debug-only synthetic ACP agent conversation for checking the paper in the
/// Simulator: `-acpPaperFixture <engine>` (kimi, opencode, hermes, openclaw,
/// dsh, pi, antigravity) at launch, optionally `-acpPaperFixturePart 2` for the
/// second half, or `3` for a tool waiting on the phone's approval with its
/// approval sheet open. Nothing connects to a computer.
enum AcpPaperFixture {
  static var engine: String? {
    let value = UserDefaults.standard.string(forKey: "acpPaperFixture") ?? ""
    return AcpBlockProjection.engines.contains(value) ? value : nil
  }
  static var part: Int { max(1, UserDefaults.standard.integer(forKey: "acpPaperFixturePart")) }

  private static func json(_ value: Any) -> String {
    String(decoding: (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data(), as: UTF8.self)
  }

  /// Every record kind the paper draws, in conversation order.
  static func records() -> [AcpWireBlock] {
    var out: [AcpWireBlock] = []
    func add(_ kind: String, _ build: (inout AcpWireBlock) -> Void = { _ in }) {
      var block = AcpWireBlock(seq: out.count, kind: kind)
      build(&block)
      out.append(block)
    }
    // Part 1: context, prompt, thinking, a markdown answer, tools in every state.
    add("user") { $0.text = "<system-reminder>\nThe workspace is a Swift package.\n</system-reminder>" }
    add("user") { $0.text = "分页上限太小了，改成 200，并补一个测试。" }
    add("thought") { $0.text = "The limit lives in Sources/Paging/Paging.swift. I should read it, then edit and run the tests." }
    add("tool") { $0.toolCallId = "read_1"; $0.title = "Read Paging.swift"; $0.toolKind = "read"; $0.status = "completed"
      $0.input = json(["path": "Sources/Paging/Paging.swift"])
      $0.content = [AcpWireContent(type: "text", text: "import Foundation\nlet limit = 10\n")] }
    add("tool") { $0.toolCallId = "edit_1"; $0.title = "Edit Paging.swift"; $0.toolKind = "edit"; $0.status = "completed"
      $0.input = json(["path": "Sources/Paging/Paging.swift", "old": "10", "new": "200"])
      $0.content = [AcpWireContent(type: "diff", path: "Sources/Paging/Paging.swift", oldText: "let limit = 10", newText: "let limit = 200")] }
    add("tool") { $0.toolCallId = "test_1"; $0.title = "swift test --filter PagingTests"; $0.toolKind = "execute"; $0.status = "failed"
      $0.input = json(["command": "swift test --filter PagingTests"])
      $0.output = json(["exitCode": 1, "stderr": "PagingTests.swift:14: error: XCTAssertEqual failed: (\"10\") is not equal to (\"200\")"]) }
    add("tool") { $0.toolCallId = "rm_1"; $0.title = "Delete build cache"; $0.toolKind = "delete"; $0.status = "failed"; $0.permission = "denied"
      $0.input = json(["path": ".build"]) }
    add("plan") { $0.entries = [AcpWirePlanEntry(content: "Raise the page limit", status: "completed", priority: "high"),
                                AcpWirePlanEntry(content: "Fix the stale test", status: "in_progress", priority: "medium"),
                                AcpWirePlanEntry(content: "Run the suite", status: "pending", priority: "low")] }
    add("assistant") { $0.text = """
      ## 已修改

      把 `Sources/Paging/Paging.swift` 里的上限改成了 **200**：

      ```swift
      let limit = 200
      ```

      | 文件 | 改动 |
      | --- | --- |
      | Paging.swift | 上限改为 200 |
      | PagingTests.swift | 待更新 |

      测试还有一处断言用的是旧值，下一步修它。
      """ }
    // Part 2: pictures, activity, a running call and the person's own bubbles.
    add("image") { $0.role = "user"; $0.mimeType = "image/png"; $0.data = picture()?.base64EncodedString() }
    add("user") { $0.text = "截图里这个分页条也要跟着改吗？" }
    add("thought") { $0.text = "The screenshot shows the page bar. It reads the same constant." }
    add("image") { $0.role = "assistant"; $0.mimeType = "image/png"; $0.omitted = "too_large" }
    add("activity") { $0.update = "agent_status_update" }
    add("tool") { $0.toolCallId = "term_1"; $0.title = "swift test"; $0.toolKind = "execute"; $0.status = "in_progress"
      $0.input = json(["command": "swift test"])
      $0.content = [AcpWireContent(type: "terminal", terminalId: "term-7")] }
    add("assistant") { $0.text = "分页条读的是同一个常量，不用单独改。测试正在运行。" }
    return out
  }

  /// Part 3: the request the agent is waiting on, as the session layer offers it.
  static let approval = SessionApproval(id: "fixture-approval", title: "rm -rf .build",
    detail: "{\n  \"command\" : \"rm -rf .build\",\n  \"files\" : [\n    \"/Users/me/paging/.build\"\n  ]\n}",
    fields: [SessionApprovalField(kind: "command", label: "命令", value: "rm -rf .build"),
             SessionApprovalField(kind: "file", label: "文件", value: ".build", detail: "/Users/me/paging/.build")],
    buttons: ["仅允许这一次", "拒绝", "始终允许"], pending: false, enabled: true, hint: "")

  /// Antigravity's own record shapes (CLI 1.6.6), with synthetic content: a read
  /// and an edit share one title, and a command's text sits in `CommandLine`.
  static func antigravityRecords() -> [AcpWireBlock] {
    let path = "/Users/me/paging/Sources/Paging.swift"
    var out: [AcpWireBlock] = []
    func add(_ kind: String, _ build: (inout AcpWireBlock) -> Void) {
      var block = AcpWireBlock(seq: out.count, kind: kind); build(&block); out.append(block)
    }
    func tool(_ title: String, _ kind: String, _ status: String, _ input: [String: Any], _ build: (inout AcpWireBlock) -> Void = { _ in }) {
      add("tool") { $0.toolCallId = "call_\(out.count)"; $0.title = title; $0.toolKind = kind; $0.status = status; $0.input = json(input); build(&$0) }
    }
    add("user") { $0.text = "分页上限太小了，改成 200，再跑一下测试。" }
    tool("File Paging.swift", "read", "completed", ["Path": path]) { $0.content = [AcpWireContent(type: "text", text: "Showing lines 1-3 of 3\nimport Foundation\n\nlet limit = 10")] }
    tool("File Paging.swift", "edit", "completed", ["Path": path, "Target": "let limit = 10", "Replacement": "let limit = 200"]) {
      $0.output = "{}"
      $0.content = [AcpWireContent(type: "diff", path: path, oldText: "import Foundation\n\nlet limit = 10\n", newText: "import Foundation\n\nlet limit = 200\n")] }
    tool("swift test --filter PagingTests", "execute", "failed", ["CommandLine": "swift test --filter PagingTests", "WaitMsBeforeAsync": 5000]) {
      $0.content = [AcpWireContent(type: "text", text: "Command exited with code 1.\n\nCommand output:\nPagingTests.swift:14: error: XCTAssertEqual failed")] }
    add("assistant") { $0.text = "已把 `limit` 从 `10` 改成 `200`。有一处测试还在用旧值，我接着改。\n\n```swift\nlet limit = 200\n```" }
    add("user") { $0.text = "好，改完再跑一遍。" }
    tool("File PagingTests.swift", "edit", "pending", ["Path": "/Users/me/paging/Tests/PagingTests.swift"]) { $0.permission = "pending" }
    tool("rm -rf .build", "execute", "failed", ["CommandLine": "rm -rf .build"]) { $0.permission = "denied"; $0.permissionReason = "rejected" }
    tool("swift test --filter PagingTests --parallel --enable-code-coverage --configuration release", "execute", "in_progress", ["CommandLine": "swift test --filter PagingTests --parallel --enable-code-coverage --configuration release"])
    return out
  }

  static func lines(part: Int, engine: String? = nil) -> [SessionLine] {
    if engine == "antigravity", part == 1 {
      return antigravityRecords().map { SessionLine(id: "acp:\($0.seq)", role: $0.kind, text: $0.text ?? "", acp: $0) }
    }
    let all = records()
    if part == 3 {
      var waiting = AcpWireBlock(seq: 4, kind: "tool", toolCallId: "rm_2", title: "rm -rf .build", toolKind: "execute", status: "pending")
      waiting.input = json(["command": "rm -rf .build"]); waiting.permission = "pending"
      var declined = AcpWireBlock(seq: 3, kind: "tool", toolCallId: "rm_1", title: "Delete build cache", toolKind: "delete", status: "failed")
      declined.input = json(["path": ".build"]); declined.permission = "denied"; declined.permissionReason = "ended"
      return (Array(all[1..<3]) + [declined, waiting]).map { SessionLine(id: "acp:\($0.seq)", role: $0.kind, text: $0.text ?? "", acp: $0) }
    }
    let slice = part == 2 ? Array(all[9...]) : Array(all[..<9])
    var lines = slice.map { SessionLine(id: "acp:\($0.seq)", role: $0.kind, text: $0.text ?? "", acp: $0) }
    if part == 2 {
      let now = Date().timeIntervalSince1970 * 1000
      lines.append(SessionLine(id: "grok-live:1", role: "error", text: "电脑上的 Agent 已结束本轮，但没有返回回复。请在电脑端查看模型连接。"))
      lines.append(SessionLine(id: "req-1", role: "user", text: "这条正在发送", delivery: "sending", at: now))
      lines.append(SessionLine(id: "req-2", role: "user", text: "这条等电脑连上后自动发", delivery: "waiting", at: now))
      lines.append(SessionLine(id: "req-3", role: "user", text: "这条电脑没有接收", delivery: "refused", at: now, reason: "电脑未接受这条消息"))
    }
    return lines
  }

  /// A drawn stand-in for a screenshot.
  static func picture() -> Data? {
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 480, height: 300))
    return renderer.pngData { context in
      UIColor(red: 0.95, green: 0.96, blue: 0.97, alpha: 1).setFill()
      context.fill(CGRect(x: 0, y: 0, width: 480, height: 300))
      for index in 0..<5 {
        (index == 1 ? UIColor.systemIndigo : UIColor.systemGray3).setFill()
        context.fill(CGRect(x: 40 + index * 84, y: 120, width: 64, height: 44))
      }
      ("1  2  3  …  200" as NSString).draw(at: CGPoint(x: 48, y: 220), withAttributes: [
        .font: UIFont.monospacedSystemFont(ofSize: 20, weight: .semibold), .foregroundColor: UIColor.black])
    }
  }
}

struct AcpPaperFixtureScreen: View {
  let engine: String
  init(engine: String) {
    self.engine = engine
    CodexFileLoader.shared.read = { path in
      .init(title: (path as NSString).lastPathComponent, text: "import Foundation\nlet limit = 200\n", family: "text")
    }
  }
  var body: some View {
    VStack(spacing: 0) {
      Text("\(AcpBlockProjection.engineTitle(engine)) · fixture \(AcpPaperFixture.part)")
        .font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary).padding(8)
      AcpSessionPaper(engine: engine, messages: AcpPaperFixture.lines(part: AcpPaperFixture.part, engine: engine), loaded: true,
                      deliveryAction: { _, _ in })
    }.background(Color(uiColor: NextingTheme.uiPaper))
      .sheet(isPresented: .constant(AcpPaperFixture.part == 3)) {
        SessionApprovalSheet(card: AcpPaperFixture.approval, respond: { _ in }, close: {}).presentationDetents([.medium])
      }
  }
}
#endif
