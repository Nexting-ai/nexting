#if DEBUG
import SwiftUI
import UIKit

/// Debug-only synthetic Claude Code conversation for checking the paper in
/// the Simulator: `-ccPaperFixture <part>` (1…4) at launch. Nothing connects
/// to a computer; images come from a picture drawn here.
enum CCPaperFixture {
  static var part: Int? {
    let value = UserDefaults.standard.integer(forKey: "ccPaperFixture")
    return value > 0 ? value : nil
  }

  private static func at(_ s: Int) -> String {
    let base = Date().addingTimeInterval(-90)
    return ISO8601DateFormatter().string(from: base.addingTimeInterval(TimeInterval(s)))
  }

  private static func json(_ value: Any) -> String {
    String(decoding: (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data(), as: UTF8.self)
  }

  /// Every record kind the paper draws, in transcript order.
  static func records() -> [CCWireBlock] {
    var out: [CCWireBlock] = []
    func add(_ kind: String, _ build: (inout CCWireBlock) -> Void = { _ in }) {
      var block = CCWireBlock(seq: out.count, kind: kind)
      build(&block)
      out.append(block)
    }
    // Part 1: prompt, thinking, markdown answer with code, table and math.
    add("user_text") { $0.text = "帮我看一下为什么构建失败，然后修好。"; $0.timestamp = at(0) }
    add("thinking") { $0.text = "The build log mentions a missing module. I should read Package.swift first, then run the tests."; $0.timestamp = at(1) }
    add("assistant_text") {
      $0.text = """
      ## 构建失败原因

      `Highlightr` 没有加入目标依赖，所以 **CCMarkdownNSRenderer** 编译不过。修法：

      1. 在 `project.yml` 里声明包
      2. 把包加到 *AgentControlLite* 目标

      ```swift
      import Highlightr
      let h = Highlightr()
      h?.setTheme(to: "atom-one-light")
      ```

      | 文件 | 状态 |
      | --- | --- |
      | project.yml | 已修改 |
      | NOTICE.md | 待补 |

      行内公式 $E = mc^2$，块公式：

      $$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$
      """
      $0.outputTokens = 812; $0.timestamp = at(9)
    }
    // Part 2: tools — running/done/error, file edit, image result, todos.
    add("tool_use") { $0.uuid = "toolu_read"; $0.name = "Read"; $0.inputJson = json(["file_path": "/Users/dev/app/ios/project.yml"]); $0.timestamp = at(10) }
    add("tool_result") { $0.toolUseId = "toolu_read"; $0.text = "name: AgentControlLite\ntargets:\n  AgentControlLite:\n    type: application"; $0.timestamp = at(11) }
    add("tool_use") { $0.uuid = "toolu_edit"; $0.name = "Edit"; $0.timestamp = at(12)
      $0.inputJson = json(["file_path": "/Users/dev/app/ios/project.yml", "old_string": "    sources:\n      - Shared\n      - Lite", "new_string": "    sources:\n      - Shared\n      - CCDisplay\n      - Lite"]) }
    add("tool_result") { $0.toolUseId = "toolu_edit"; $0.text = "The file /Users/dev/app/ios/project.yml has been updated."; $0.timestamp = at(13) }
    add("tool_use") { $0.uuid = "toolu_todo"; $0.name = "TodoWrite"; $0.timestamp = at(14)
      $0.inputJson = json(["todos": [
        ["content": "Add packages to project.yml", "status": "completed", "activeForm": "Adding packages"],
        ["content": "Run the iOS build", "status": "in_progress", "activeForm": "Running the iOS build"],
        ["content": "Record licenses in NOTICE.md", "status": "pending", "activeForm": "Recording licenses"],
      ]]) }
    add("tool_result") { $0.toolUseId = "toolu_todo"; $0.text = "Todos have been modified successfully."; $0.timestamp = at(15) }
    add("tool_use") { $0.uuid = "toolu_bash"; $0.name = "Bash"; $0.timestamp = at(16)
      $0.inputJson = json(["command": "xcodebuild -scheme AgentControlLite build", "description": "Build the app"]) }
    add("tool_result") { $0.toolUseId = "toolu_bash"; $0.isError = true; $0.timestamp = at(30)
      $0.text = "error: no such module 'SwiftMath'\n** BUILD FAILED **" }
    add("tool_use") { $0.uuid = "toolu_shot"; $0.name = "Read"; $0.inputJson = json(["file_path": "/Users/dev/app/screenshot.png"]); $0.timestamp = at(31) }
    add("tool_result") { $0.toolUseId = "toolu_shot"; $0.text = "[image]"; $0.timestamp = at(32) }
    add("image") { $0.toolUseId = "toolu_shot"; $0.timestamp = at(32)
      $0.media = CCTranscriptMedia(mediaId: "fixture-image", url: "https://relay.example.invalid/selfhost/media/fixture", filename: "screenshot.png",
                                   mimeType: "image/png", width: 1200, height: 800, encrypted: true) }
    // Part 3: question asked and answered, an interrupt, stats line.
    add("tool_use") { $0.uuid = "toolu_ask"; $0.name = "AskUserQuestion"; $0.timestamp = at(33)
      $0.inputJson = json(["questions": [["question": "要把数学公式也渲染出来吗？", "header": "Math", "multiSelect": false,
        "options": [["label": "要", "description": "加入 SwiftMath"], ["label": "不要", "description": "公式保持原文"]]]]]) }
    add("tool_result") { $0.toolUseId = "toolu_ask"; $0.timestamp = at(40)
      $0.text = "Your questions have been answered: \"要把数学公式也渲染出来吗？\"=\"要\". You can now continue with these answers in mind." }
    add("assistant_text") { $0.text = "好，已经加上 SwiftMath。重新构建一次。"; $0.outputTokens = 64; $0.timestamp = at(42) }
    add("user_text") { $0.text = "先停一下"; $0.timestamp = at(43) }
    add("system") { $0.subtype = "turn_aborted"; $0.timestamp = at(44) }
    // Part 4: a live turn — subagent, running tool, working row.
    add("user_text") { $0.text = "继续，顺便让子 Agent 查一下许可证。"; $0.timestamp = at(60) }
    add("tool_use") { $0.uuid = "toolu_agent"; $0.name = "Agent"; $0.timestamp = at(61)
      $0.inputJson = json(["description": "Check package licenses", "subagent_type": "general-purpose", "prompt": "Read LICENSE files of Highlightr and SwiftMath."]) }
    add("assistant_text") { $0.text = "子 Agent 在查许可证，我先重新构建。"; $0.outputTokens = 120; $0.timestamp = at(62) }
    add("tool_use") { $0.uuid = "toolu_build2"; $0.name = "Bash"; $0.timestamp = at(63)
      $0.inputJson = json(["command": "xcodebuild -scheme AgentControlLite -sdk iphonesimulator build", "description": "Rebuild"]) }
    return out
  }

  static let partEnds = [3, 13, 19, 23]

  static func lines(part: Int) -> [SessionLine] {
    let all = records()
    let end = partEnds[min(max(part, 1), partEnds.count) - 1]
    var lines = all.prefix(end).map { SessionLine(id: $0.uuid ?? "history:\($0.seq)", role: $0.kind, text: $0.text ?? "", block: $0) }
    if part == 3 {
      // The person's own messages still on their way.
      let now = Date().timeIntervalSince1970 * 1000
      lines.append(SessionLine(id: "local-1", role: "user", text: "这条正在发送", delivery: "sending", at: now))
      lines.append(SessionLine(id: "local-2", role: "user", text: "这条等网络恢复后自动发", delivery: "waiting", at: now))
      lines.append(SessionLine(id: "local-3", role: "user", text: "这条电脑没有接收", delivery: "refused", at: now))
    }
    return lines
  }

  static func live(part: Int) -> CCWireLive? {
    guard part == 4 else { return nil }
    let now = Date().timeIntervalSince1970 * 1000
    return CCWireLive(verb: "Compiling", elapsedSeconds: 37, observedAt: now, outputTokens: 1830,
      agents: [CCSubagentRosterAgent(toolUseId: "toolu_agent", agentId: "a1", agentType: "general-purpose",
        description: "Check package licenses", status: "running", startedAt: at(61), endedAt: nil, durationMs: nil,
        activity: "Read(LICENSE)", tokens: 2400)],
      working: true)
  }

  /// A drawn stand-in for a transcript image.
  static func picture() -> Data? {
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 600, height: 400))
    return renderer.pngData { context in
      UIColor(red: 0.13, green: 0.15, blue: 0.2, alpha: 1).setFill()
      context.fill(CGRect(x: 0, y: 0, width: 600, height: 400))
      UIColor.systemOrange.setFill()
      context.fill(CGRect(x: 40, y: 40, width: 520, height: 60))
      UIColor.systemTeal.setFill()
      for row in 0..<6 { context.fill(CGRect(x: 40, y: 130 + row * 40, width: 120 + row * 60, height: 18)) }
      ("BUILD FAILED" as NSString).draw(at: CGPoint(x: 56, y: 56), withAttributes: [
        .font: UIFont.monospacedSystemFont(ofSize: 28, weight: .bold), .foregroundColor: UIColor.black])
    }
  }
}

struct CCPaperFixtureScreen: View {
  let part: Int
  init(part: Int) {
    self.part = part
    CCMediaLoader.shared.fetch = { _, _ in CCPaperFixture.picture() }
  }
  var body: some View {
    VStack(spacing: 0) {
      Text("Claude Code · fixture \(part)").font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary).padding(8)
      CCSessionPaper(messages: CCPaperFixture.lines(part: part), live: CCPaperFixture.live(part: part), loaded: true,
                     canReadOlder: false, reading: false, readOlder: {}, deliveryAction: { _, _ in })
    }.background(Color(uiColor: NextingTheme.uiPaper))
  }
}
#endif
