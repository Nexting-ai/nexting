#if DEBUG
import SwiftUI
import UIKit

/// Debug-only synthetic Cursor conversation for checking the paper in the
/// Simulator: `-cursorPaperFixture <part>` (1…4) at launch, optionally
/// `-cursorFixtureOpen review`. Nothing connects to a computer; the image
/// and the generated artifact are drawn here.
enum CursorPaperFixture {
  static var part: Int? {
    let value = UserDefaults.standard.integer(forKey: "cursorPaperFixture")
    return value > 0 ? value : nil
  }

  private static func at(_ s: Int) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: Date().addingTimeInterval(-600 + TimeInterval(s)))
  }

  private static let diff = """
  diff --git a/Sources/Paging.swift b/Sources/Paging.swift
  --- a/Sources/Paging.swift
  +++ b/Sources/Paging.swift
  @@ -1,4 +1,5 @@
   import Foundation
  -let limit = 10
  +/// Pages hold at most this many rows.
  +let limit = 200
   func page(_ rows: [Row]) -> [Row] { Array(rows.prefix(limit)) }
  --- /dev/null
  +++ b/docs/paging.md
  @@ -0,0 +1,2 @@
  +# Paging
  +Pages hold 200 rows.
  """

  /// Every block kind the Cursor paper draws, in transcript order.
  static func blocks(part: Int) -> [CursorWireBlock] {
    var out: [CursorWireBlock] = []
    func add(_ key: String, _ kind: String, _ text: String = "", _ build: (inout CursorWireBlock) -> Void = { _ in }) {
      var block = CursorWireBlock(v: 1, key: key, kind: kind, text: text, seq: out.count + 1)
      build(&block)
      out.append(block)
    }
    func tool(_ key: String, _ name: String, file: String? = nil, command: String? = nil, plus: Int = 0, minus: Int = 0) {
      add(key, "tool") {
        $0.toolName = name; $0.toolFile = file; $0.toolFileKey = file
        $0.toolCommand = command; $0.additions = plus > 0 ? plus : nil; $0.deletions = minus > 0 ? minus : nil
      }
    }
    switch part {
    case 1:
      // Prompt, thinking, exploring and editing tools, a Markdown answer.
      add("d:0:0:text", "user", "分页为什么只显示 10 行？帮我改成 200 行，并说明原因。") { $0.sentAt = at(0) }
      add("d:1:0:thought", "thought", "The limit is a constant in the paging helper. I should read it and its tests first.")
      tool("d:1:1", "Read", file: "Paging.swift")
      tool("d:1:2", "Glob", file: "Sources")
      tool("d:1:3", "Grep", command: "limit")
      tool("d:1:4", "Read", file: "PagingTests.swift")
      add("d:1:5:text", "assistant", "Found it: `limit` is 10. Changing it and adding a note.")
      tool("d:2:0", "StrReplace", file: "Paging.swift", plus: 2, minus: 1)
      tool("d:2:1", "Write", file: "paging.md", plus: 2)
      tool("d:2:2", "Shell", command: "swift test --filter PagingTests")
      tool("d:2:3", "TodoWrite")
      add("d:3:0:text", "assistant", """
      ## 原因

      `page(_:)` 用 `limit = 10` 截断了结果。现在改成：

      ```swift
      let limit = 200
      func page(_ rows: [Row]) -> [Row] { Array(rows.prefix(limit)) }
      ```

      | 文件 | 改动 |
      | --- | --- |
      | Sources/Paging.swift | `limit` 10 → 200 |
      | docs/paging.md | 新增说明 |

      测试全部通过。预览在 http://localhost:3000/paging ，文档见 [Swift](https://www.swift.org)。
      """)
    case 2:
      // Image prompt, a proposed plan, a reply; footer below.
      add("d:0:0:text", "user", "照着这张截图改表格的分页样式") { $0.sentAt = at(0) }
      add("d:0:1:image", "user") {
        $0.media = [CursorWireMedia(url: "https://relay.example.invalid/m/1", thumbUrl: "https://relay.example.invalid/m/1t",
                                    mimeType: "image/png", encrypted: true, e2eSessionId: "fixture", width: 1200, height: 800)]
      }
      add("d:0:2:image", "user") { $0.media = [CursorWireMedia(mimeType: "image/png", width: 800, height: 1200, loading: true)] }
      add("d:0:3:image", "user") { $0.media = [CursorWireMedia(mimeType: "image/png", failed: true)] }
      add("plan:p1", "plan", "1. 读取当前表格组件\n2. 把分页按钮移到表格下方\n3. 页码改成「第 1 / 4 页」")
      add("d:1:0:thought", "thought", "The screenshot puts the pager under the table with a page counter.")
      tool("d:1:1", "Read", file: "Table.tsx")
      tool("d:1:2", "StrReplace", file: "Table.tsx", plus: 14, minus: 6)
      add("d:1:3:text", "assistant", "分页条已移到表格下方，页码显示为 **第 1 / 4 页**。")
    case 3:
      // A finished turn, then the person's messages on their way and a
      // reply still streaming.
      add("d:0:0:text", "user", "跑一下测试") { $0.sentAt = at(0) }
      tool("d:0:1", "Shell", command: "npm test")
      add("d:0:2:text", "assistant", "42 个测试全部通过。")
      add("local:send-1", "user", "再加一个空列表的测试") { $0.intentId = "send-1"; $0.sentAt = at(60) }
      add("event:e1", "thought", "Add a case for an empty list.") { $0.streaming = true }
      tool("call-9", "Write", file: "empty.test.ts", plus: 12)
      add("event:e2", "assistant", "正在添加空列表测试，写好后会运行") { $0.streaming = true }
    default:
      // A long committed reply the paper tiles into pages.
      add("d:0:0:text", "user", "把迁移步骤完整写出来") { $0.sentAt = at(0) }
      let steps = (1...60).map { "\($0). 第 \($0) 步：检查配置、迁移数据并核对结果，确认没有遗漏的记录后再继续下一步。" }
      add("d:0:1:text", "assistant", "## 迁移步骤\n\n" + steps.joined(separator: "\n"))
    }
    return out
  }

  static func lines(part: Int) -> [SessionLine] {
    var lines = blocks(part: part).map { SessionLine(id: "cursor:" + $0.key, role: $0.kind, text: $0.text, cursor: $0) }
    if part == 3 {
      let now = Date().timeIntervalSince1970 * 1000
      lines.append(SessionLine(id: "local-1", role: "user", text: "这条正在发送", delivery: "sending", at: now))
      lines.append(SessionLine(id: "local-2", role: "user", text: "这条等网络恢复后自动发", delivery: "waiting", at: now))
      lines.append(SessionLine(id: "local-3", role: "user", text: "这条电脑没有接收", delivery: "refused", at: now))
      lines.append(SessionLine(id: "local-4", role: "user", text: "这条送达状态未知", delivery: "unknown", at: now))
    }
    return lines
  }

  static func live(part: Int) -> CursorWireLive? {
    switch part {
    case 1:
      return CursorWireLive(review: CursorWireReview(diff: diff, truncated: false, files: ["Sources/Paging.swift", "docs/paging.md"],
                                                     additions: 4, deletions: 1, changed: 2), reviewable: true)
    case 2:
      let artifact = picture().map { $0.base64EncodedString() }
      return CursorWireLive(
        todos: [CursorWireTodo(id: "t1", text: "读取当前表格组件", completed: true),
                CursorWireTodo(id: "t2", text: "移动分页条", completed: true),
                CursorWireTodo(id: "t3", text: "更新页码文案", completed: false)],
        tasks: [CursorWireTask(id: "k1", title: "Indexing workspace", status: "running", detail: "312 / 1 024 files")],
        artifacts: [CursorWireArtifact(id: "a1", title: "分页条预览", mimeType: "image/png", imageData: artifact)],
        reviewable: true)
    default:
      return nil
    }
  }

  /// A drawn stand-in for a transcript image.
  static func picture() -> Data? {
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 600, height: 400))
    return renderer.pngData { context in
      UIColor(red: 0.95, green: 0.96, blue: 0.97, alpha: 1).setFill()
      context.fill(CGRect(x: 0, y: 0, width: 600, height: 400))
      for row in 0..<7 {
        (row % 2 == 0 ? UIColor.systemBlue : UIColor.systemGray).withAlphaComponent(0.6).setFill()
        context.fill(CGRect(x: 40, y: 40 + row * 40, width: 520, height: 26))
      }
      ("第 1 / 4 页" as NSString).draw(at: CGPoint(x: 230, y: 340), withAttributes: [
        .font: UIFont.systemFont(ofSize: 24, weight: .semibold), .foregroundColor: UIColor.black])
    }
  }
}

struct CursorPaperFixtureScreen: View {
  let part: Int
  init(part: Int) {
    self.part = part
    CCMediaLoader.shared.fetch = { _, _ in CursorPaperFixture.picture() }
  }
  var body: some View {
    VStack(spacing: 0) {
      Text("Cursor · fixture \(part)").font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary).padding(8)
      CursorSessionPaper(messages: CursorPaperFixture.lines(part: part), live: CursorPaperFixture.live(part: part), loaded: true,
                         canReadOlder: false, reading: false, readOlder: {}, deliveryAction: { _, _ in }, refreshReview: {})
    }.background(Color(uiColor: NextingTheme.uiPaper))
  }
}
#endif
