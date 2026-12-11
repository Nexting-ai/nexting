#if DEBUG
import SwiftUI
import UIKit

/// Debug-only synthetic Grok Build conversation for checking the paper in the
/// Simulator: `-grokPaperFixture <part>` (1…5) at launch. Nothing connects to
/// a computer; the image is drawn here.
enum GrokPaperFixture {
  static var part: Int? {
    let value = UserDefaults.standard.integer(forKey: "grokPaperFixture")
    return value > 0 ? value : nil
  }

  static let epoch = "fixture-epoch"

  /// Every record kind the Grok paper draws, in source order.
  static func records() -> [SessionLine] {
    var out: [SessionLine] = []
    var offset = 0
    func add(_ kind: String, _ text: String, media: [GrokTranscriptMedia]? = nil, issue: GrokWireBlock.Issue? = nil) {
      let id = "\(epoch):\(offset):0"
      let role = ["user": "user", "thought": "thought", "text": "assistant", "tool_call": "tool", "plan": "plan"][kind] ?? "error"
      let block = GrokWireBlock(v: 1, kind: kind, id: id, epoch: epoch, offset: offset, sub: 0, slot: out.count,
                                issue: issue, media: media)
      out.append(SessionLine(id: id, role: role, text: text, grok: block))
      offset += 100
    }
    // Part 1: prompt, thinking (folded at three lines), read/search tools,
    // an edit with its diff, and a command with long output.
    add("user", "分页为什么只显示 10 行？改成 200 行，并跑一下测试。")
    add("thought", """
      The user wants the page limit raised from 10 to 200. I should find where the limit is defined, \
      check whether tests assert the old value, then update both and run the suite to confirm nothing \
      else depends on the old size. Paging lives in Sources/Paging.
      """)
    add("tool_call", "Search limit in Sources\nSources/Paging/Paging.swift:2: let limit = 10\nSources/Paging/Row.swift:14: // limit applies per page")
    add("tool_call", "Read Paging.swift\n1 import Foundation\n2 let limit = 10\n3 func page(_ rows: [Row]) -> [Row] { rows }")
    add("tool_call", "Edit Sources/Paging/Paging.swift\n import Foundation\n-let limit = 10\n+/// Pages hold at most this many rows.\n+let limit = 200\n…\n-func page(_ rows: [Row]) -> [Row] { rows }\n+func page(_ rows: [Row]) -> [Row] { Array(rows.prefix(limit)) }")
    add("tool_call", "$ swift test\nBuilding for debugging...\nCompiling Paging Paging.swift\nCompiling PagingTests PagingTests.swift\nTest Suite 'All tests' started\nTest Case 'PagingTests.testLimit' passed (0.002 seconds)\nTest Case 'PagingTests.testEmpty' passed (0.001 seconds)\nExecuted 12 tests, with 0 failures (0 unexpected) in 0.031 seconds")
    // Part 2: a Markdown answer with code, a table and a link; a plan.
    add("text", """
      ## 原因

      `page(_:)` 直接返回全部行，调用方再用 `limit = 10` 截断。已改为在分页函数里截断：

      ```swift
      let limit = 200
      func page(_ rows: [Row]) -> [Row] { Array(rows.prefix(limit)) }
      ```

      | 文件 | 改动 |
      | --- | --- |
      | Paging.swift | 上限改为 200，分页时截断 |
      | PagingTests.swift | 新增边界测试 |

      - 12 个测试全部通过
      - 本地预览：[http://localhost:3000/rows](http://localhost:3000/rows)
      """)
    add("plan", "completed: Find the limit\ncompleted: Update Paging.swift\nin_progress: Run the test suite\npending: Update the changelog")
    // Part 3: images (ready, still resolving, unavailable), an error and an
    // unreadable record.
    add("user", "这是现在的截图，看看分页有没有问题。", media: [
      GrokTranscriptMedia(ref: "\(epoch):800:0:0", state: "ready", url: "https://relay.example.invalid/selfhost/media/a/b",
                          mediaId: "fixture-shot", mimeType: "image/png", encrypted: true),
    ])
    add("text", "截图里第一页显示了 200 行，分页正常。第二张图还在电脑上读取，第三张已不在电脑上。", media: [
      GrokTranscriptMedia(ref: "\(epoch):900:0:0", state: "ready", url: "https://relay.example.invalid/selfhost/media/c/d",
                          mediaId: "fixture-chart", mimeType: "image/png", encrypted: true),
      GrokTranscriptMedia(ref: "\(epoch):900:0:1", state: "pending", mimeType: "image/png"),
      GrokTranscriptMedia(ref: "\(epoch):900:0:2", state: "unavailable", reason: "source_missing", retryable: true, mimeType: "image/png"),
    ])
    add("error", "Model request failed: rate limited (429). Retry in a moment.")
    add("unavailable", "", issue: .init(code: "record_unreadable", retryable: true))
    // Part 4/5: a live turn.
    add("user", "再把 changelog 也更新一下。")
    add("thought", "Updating CHANGELOG.md with the new page size.")
    return out
  }

  static let partEnds = [6, 8, 12, 14, 14]

  static func lines(part: Int) -> [SessionLine] {
    let all = records()
    let end = partEnds[min(max(part, 1), partEnds.count) - 1]
    var lines = Array(all[0..<end])
    let now = Date().timeIntervalSince1970 * 1000
    if part == 3 {
      // The person's own messages still on their way.
      lines.append(SessionLine(id: "local-1", role: "user", text: "这条正在发送", delivery: "sending", at: now - 2000))
      lines.append(SessionLine(id: "local-2", role: "user", text: "这条等网络恢复后自动发", delivery: "waiting", at: now))
      lines.append(SessionLine(id: "local-3", role: "user", text: "这条电脑没有接收", delivery: "refused", at: now, reason: "电脑未接受这条消息"))
      lines.append(SessionLine(id: "local-4", role: "user", text: "这条已发出但电脑还没确认", delivery: "unknown", at: now))
    }
    if part == 5 {
      // A live answer still streaming.
      lines.append(SessionLine(id: "\(epoch):1500:0", role: "assistant", text: "已在 CHANGELOG.md 顶部加入：\n\n- 分页上限从 10 改为 200",
                               grok: GrokWireBlock(v: 1, kind: "text", id: "\(epoch):1500:0", epoch: epoch, offset: 1500, sub: 0)))
    }
    return lines
  }

  static func live(part: Int) -> GrokWireLive? {
    guard part >= 4 else { return nil }
    let started = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-12))
    return part == 4
      ? GrokWireLive(active: true, label: "Thinking", phase: "streaming_reasoning", startedAt: started)
      : GrokWireLive(active: true, label: "Responding", phase: "streaming_text", startedAt: started)
  }

  /// A drawn stand-in for a transcript image.
  static func picture() -> Data? {
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 600, height: 400))
    return renderer.pngData { context in
      UIColor(red: 0.95, green: 0.96, blue: 0.97, alpha: 1).setFill()
      context.fill(CGRect(x: 0, y: 0, width: 600, height: 400))
      for row in 0..<8 {
        (row % 2 == 0 ? UIColor.systemPink : UIColor.systemPurple).withAlphaComponent(0.6).setFill()
        context.fill(CGRect(x: 40, y: 40 + row * 40, width: 520 - row * 40, height: 26))
      }
      ("page 1 / 200 rows" as NSString).draw(at: CGPoint(x: 48, y: 360), withAttributes: [
        .font: UIFont.monospacedSystemFont(ofSize: 18, weight: .semibold), .foregroundColor: UIColor.black])
    }
  }
}

struct GrokPaperFixtureScreen: View {
  let part: Int
  init(part: Int) {
    self.part = part
    CCMediaLoader.shared.fetch = { _, _ in GrokPaperFixture.picture() }
  }
  var body: some View {
    VStack(spacing: 0) {
      Text("Grok Build · fixture \(part)").font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary).padding(8)
      GrokSessionPaper(session: "fixture", messages: GrokPaperFixture.lines(part: part), live: GrokPaperFixture.live(part: part),
                       loaded: true, canReadOlder: false, reading: false, readOlder: {}, deliveryAction: { _, _ in },
                       retryImage: { _ in })
    }.background(Color(uiColor: GrokTUITheme.uiBgBase))
  }
}
#endif
