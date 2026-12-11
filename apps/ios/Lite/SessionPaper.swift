import SwiftUI
import UIKit

typealias CursorSessionProjection = SessionRow

enum L10n {
  static func ui(_ key: String) -> String { isZh ? historyZh(key) ?? key : Bundle.main.localizedString(forKey: key, value: key, table: "SessionUI") }
  /// History read failures come from the protocol layer shared with the
  /// English Web client (apps/web/src/history.ts `historyFailureMessage`).
  static func historyZh(_ text: String) -> String? {
    let head = "Could not load history (", tail = "). Your displayed messages are kept. Try Refresh again."
    guard text.hasPrefix(head), text.hasSuffix(tail), text.count > head.count + tail.count else { return nil }
    let code = String(text.dropFirst(head.count).dropLast(tail.count))
    if code == "acp_session_busy" { return "这个会话正在电脑上运行，结束后可刷新查看最新内容。已显示的内容会保留。" }
    return "没能读取历史（\(code)）。已显示的内容会保留，请稍后刷新。"
  }
  static var isZh: Bool { Locale.preferredLanguages.first?.hasPrefix("zh") == true }
  /// The open conversation's run/Stop line. The session protocol (shared with
  /// the English Web client) words it in English; Chinese shows it in Chinese.
  static func activity(_ text: String) -> String { isZh ? activityZh(text) : text }
  static func activityZh(_ text: String) -> String {
    let earlier = "Earlier Stop remains unconfirmed; check this conversation on your computer."
    if text.hasSuffix(earlier) {
      let head = String(text.dropLast(earlier.count)).trimmingCharacters(in: .whitespaces)
      return (head.isEmpty ? "" : activityZh(head) + " ") + "之前的停止仍未确认，请在电脑上查看这条会话。"
    }
    if text.hasPrefix("Stop refused: ") { return "停止被拒绝：" + text.dropFirst("Stop refused: ".count) }
    return activityPhrases[text] ?? text
  }
  private static let activityPhrases: [String: String] = [
    "Working…": "工作中…",
    "Finished": "已完成",
    "Finished normally": "已正常结束",
    "Stopped": "已停止",
    "Waiting for your response": "等待你的回复",
    "The agent ended with an error": "Agent 出错结束",
    "Codex stopped with an error": "Codex 出错停止",
    "Sending Stop…": "正在发送停止…",
    "Stop requested; waiting for the agent to confirm.": "已请求停止，等待 Agent 确认。",
    "Stop requested; waiting for Codex to confirm.": "已请求停止，等待 Codex 确认。",
    "Stop requested; result not confirmed. Refresh or check this conversation on your computer.": "已请求停止，结果未确认。请刷新，或在电脑上查看这条会话。",
    "Stop was not accepted. Check this conversation on your computer.": "停止未被接受。请在电脑上查看这条会话。",
    "Stop not confirmed. Refresh the conversation.": "停止未确认。请刷新会话。",
    "Waiting for current Codex observation…": "正在读取 Codex 当前状态…",
    "Stop tracking reached its limit. Check this conversation on your computer.": "停止记录已达上限。请在电脑上查看这条会话。",
    "Stop tracking reached its limit; any previous Stop remains unconfirmed. Check this conversation on your computer.": "停止记录已达上限，之前的停止仍未确认。请在电脑上查看这条会话。",
    "Codex control history reached its limit. Check this conversation on your computer.": "Codex 控制记录已达上限。请在电脑上查看这条会话。",
  ]
  enum Codex {
    static var recentSessions: String { L10n.isZh ? "最近会话" : "Recent sessions" }
    static var viewAll: String { L10n.isZh ? "查看全部" : "View all" }
    static var newSession: String { L10n.isZh ? "新建会话" : "New session" }
  }
  enum ConnectionMode { static var title: String { L10n.isZh ? "连接模式" : "Connection Mode" } }
  enum Connection { static var retry: String { L10n.isZh ? "重试" : "Retry" } }
  enum Cursor {
    static let pinned = L10n.ui("置顶"), archived = L10n.ui("已归档"), legacyBackground = L10n.ui("以前的后台任务"), workspaceFolder = L10n.ui("工作区")
  }
}
enum NextingTheme {
  static let labelFont = Font.system(size: 10, weight: .medium)
  static let composerToolIconSize: CGFloat = 18
  static let composerMicIconSize = composerToolIconSize * 16 / 22
  static let spacingLG: CGFloat = 16, spacingSM: CGFloat = 8, radiusMD: CGFloat = 12
  static let spacingXL: CGFloat = 24, spacingMD: CGFloat = 12, radiusSM: CGFloat = 8
  static func bodyFont(_ size: CGFloat) -> Font { .system(size: size) }
  static func captionFont(_ size: CGFloat) -> Font { .system(size: size) }
  static func headlineFont(_ size: CGFloat) -> Font { .system(size: size, weight: .medium) }
  static func monoFont(_ size: CGFloat) -> Font { .system(size: size, design: .monospaced) }
}
extension Image {
  private static let navigationSymbols: [String: String] = [
    "arrow.up.arrow.down": "Lucide-arrow-up-down",
    "checkmark.circle.fill": "Lucide-circle-check",
    "chevron.down": "Lucide-chevron-down",
    "chevron.right": "Lucide-chevron-right",
    "clock": "Lucide-clock",
    "desktopcomputer": "Lucide-monitor",
    "eye": "Lucide-eye",
    "eye.slash": "Lucide-eye-off",
    "folder": "Lucide-folder",
    "magnifyingglass": "Lucide-search",
    "minus.circle": "Lucide-circle-minus",
    "plus.circle": "Lucide-circle-plus",
    "plus.circle.fill": "Lucide-circle-plus",
    "square.and.pencil": "Lucide-square-pen",
    "xmark": "Lucide-x",
  ]
  init(lucide name: String) {
    if let asset = Self.navigationSymbols[name] { self.init(asset) }
    else { self.init(systemName: name) }
  }
}
extension Color {
  init(hex: String) {
    let value = UInt32(hex, radix: 16) ?? 0
    self.init(red: Double(value >> 16 & 255) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255)
  }
}
extension SessionRow {
  func detailLabel(engine: String, connected: Bool) -> String? {
    if engine == "cursor" {
      return isContinuation ? L10n.ui("Cursor CLI · 续聊") : isLegacyACP ? L10n.ui("以前的后台任务") : nil
    }
    guard connected else { return nil }
    if engine == "grok" {
      switch GrokSessionPickerPolicy.taskStatus(self) {
      case .awaitingApproval: return L10n.ui("等待批准")
      case .needsInput: return L10n.ui("等待输入")
      case .working: return L10n.ui("工作中")
      case .completed: return L10n.ui("有新回复")
      case .live: return L10n.ui("已在电脑打开")
      case .idle: return nil
      }
    }
    if engine == "codex" {
      switch CodexSidebarTaskStatus.resolve(status: status, activeFlags: activeFlags, hasUnreadTurn: hasUnreadTurn == true) {
      case .awaitingApproval: return L10n.ui("等待批准")
      case .needsInput: return L10n.ui("等待输入")
      case .working: return L10n.ui("工作中")
      case .completed: return L10n.ui("有新回复")
      case nil: return nil
      }
    }
    return nil
  }
}

// The standalone target supplies Apple's Markdown parser to the production
// engine stylers without importing the full app's math and highlighting SDKs.
enum MarkdownNSRenderer {
  static func render(_ markdown: String, isStreaming: Bool) -> NSAttributedString {
    let out = NSMutableAttributedString()
    var fence: Character?
    for (index, raw) in markdown.components(separatedBy: "\n").enumerated() {
      let trimmed = raw.trimmingCharacters(in: .whitespaces)
      if (trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~")), fence == nil || fence == trimmed.first {
        fence = fence == nil ? trimmed.first : nil
        continue
      }
      if index > 0 && out.length > 0 { out.append(NSAttributedString(string: "\n")) }
      if fence != nil {
        out.append(NSAttributedString(string: raw, attributes: [.font: UIFont.monospacedSystemFont(ofSize: 13, weight: .regular),
          .backgroundColor: NextingTheme.uiSurfaceHover]))
        continue
      }
      let hashes = trimmed.prefix { $0 == "#" }.count
      let heading = (1...6).contains(hashes) && trimmed.dropFirst(hashes).first == " "
      let line = heading ? String(trimmed.dropFirst(hashes + 1)) : raw
      let parsed = (try? AttributedString(markdown: line, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(line)
      for run in parsed.runs {
        let intent = run.inlinePresentationIntent ?? []
        let size: CGFloat = heading ? 19 : 15
        var font = UIFont.systemFont(ofSize: size, weight: heading || intent.contains(.stronglyEmphasized) ? .semibold : .regular)
        if intent.contains(.emphasized), let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
          font = UIFont(descriptor: descriptor, size: size)
        }
        var attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor.label]
        if intent.contains(.code) {
          attrs[.font] = UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)
          attrs[.backgroundColor] = NextingTheme.uiSurfaceHover
        }
        if let link = run.link { attrs[.link] = link }
        out.append(NSAttributedString(string: String(parsed[run.range].characters), attributes: attrs))
      }
    }
    return out
  }
}

extension UIImage {
  convenience init?(lucide name: String, withConfiguration configuration: UIImage.Configuration) {
    self.init(systemName: name, withConfiguration: configuration)
  }
}

struct EngineChip: View {
  let name: String
  let engine: String
  let connected: Bool
  let switchable: Bool
  /// Connection status color; defaults to green when connected.
  var dot: Color? = nil
  var body: some View {
    let icons = ["cc": "AgentClaudeMark", "codex": "AgentOpenAIMark", "cursor": "AgentCursorMark", "grok": "AgentGrokMark", "kimi": "logo-kimi", "opencode": "AgentOpenCodeMark", "dsh": "logo-deepseek", "pi": "AgentPiMark", "antigravity": "AgentAntigravityMark", "hermes": "logo-hermes", "openclaw": "logo-openclaw"]
    HStack(spacing: 0) {
      Image(icons[engine] ?? "").renderingMode(engine == "cc" ? .original : .template)
        .resizable().scaledToFit().foregroundStyle(NextingTheme.textPrimary)
        .frame(width: ConnectionModePillMetrics.iconSide, height: ConnectionModePillMetrics.iconSide)
        .padding(.trailing, ConnectionModePillMetrics.iconGap)
      Text(name).font(.system(size: ConnectionModePillMetrics.titleFontSize))
        .padding(.trailing, ConnectionModePillMetrics.titleToDot)
      Circle().fill(dot ?? (connected ? Color.green : .gray))
        .frame(width: ConnectionModePillMetrics.dotSide, height: ConnectionModePillMetrics.dotSide)
        .padding(.trailing, ConnectionModePillMetrics.dotToChevron)
      if switchable {
        Image(systemName: "chevron.down").resizable().scaledToFit()
          .frame(width: ConnectionModePillMetrics.chevronWidth, height: ConnectionModePillMetrics.chevronHeight)
      }
    }.padding(.leading, ConnectionModePillMetrics.leadingInset).padding(.trailing, ConnectionModePillMetrics.trailingInset)
      .frame(height: ConnectionModePillMetrics.height).background(NextingTheme.surfaceLight, in: RoundedRectangle(cornerRadius: 10))
      .overlay { RoundedRectangle(cornerRadius: 10).stroke(.black.opacity(0.06), lineWidth: 0.5) }
      .shadow(color: .black.opacity(0.07), radius: 8, y: 3)
  }
}

// SwiftUI sizes the host by frame. Constrain the UIKit composer to that actual
// width so Auto Layout cannot position its editor and actions at intrinsic width.
final class SessionComposerHost: UIView {
  let composer = AgentComposerView()
  override init(frame: CGRect) {
    super.init(frame: frame)
    addSubview(composer)
    NSLayoutConstraint.activate([
      composer.leadingAnchor.constraint(equalTo: leadingAnchor),
      composer.trailingAnchor.constraint(equalTo: trailingAnchor),
      composer.topAnchor.constraint(equalTo: topAnchor)
    ])
  }
  required init?(coder: NSCoder) { nil }
}

struct SessionComposer: UIViewRepresentable {
  @Binding var text: String
  let sendEnabled: Bool
  let send: () -> Void
  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeUIView(context: Context) -> SessionComposerHost {
    let host = SessionComposerHost()
    let view = host.composer
    view.textView.delegate = context.coordinator
    view.textView.accessibilityIdentifier = "session-draft"
    view.textView.accessibilityLabel = L10n.ui("发消息")
    view.placeholderLabel.text = L10n.ui("发消息")
    view.sendButton.accessibilityLabel = L10n.ui("发送")
    view.sendButton.addTarget(context.coordinator, action: #selector(Coordinator.submit), for: .touchUpInside)
    view.plusButton.isHidden = true
    view.micButton.isHidden = true
    // The standalone text composer has neither attachments nor a microphone.
    // Reclaim those controls' space without changing the production capsule.
    for constraint in view.constraints where constraint.firstItem === view.textView &&
      (constraint.firstAttribute == .leading || constraint.firstAttribute == .trailing) {
      constraint.isActive = false
    }
    NSLayoutConstraint.activate([
      view.textView.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 8),
      view.textView.trailingAnchor.constraint(equalTo: view.sendButton.leadingAnchor, constant: -6)])
    return host
  }
  func updateUIView(_ host: SessionComposerHost, context: Context) {
    let view = host.composer
    context.coordinator.parent = self
    if view.textView.text != text && view.textView.markedTextRange == nil { view.textView.text = text }
    view.placeholderLabel.isHidden = !view.textView.text.isEmpty
    view.sendButton.isEnabled = sendEnabled
    view.sendButton.tintColor = sendEnabled ? NextingTheme.uiAccent : .tertiaryLabel
  }
  func sizeThatFits(_ proposal: ProposedViewSize, uiView host: SessionComposerHost, context: Context) -> CGSize? {
    let uiView = host.composer
    guard let width = proposal.width, width > 0 else { return nil }
    let field = uiView.textView
    let fitting = field.sizeThatFits(CGSize(width: max(1, width - 64), height: .greatestFiniteMagnitude)).height
    let maxHeight = AgentComposerGrowthPolicy.maxTextHeight(lineHeight: field.font?.lineHeight ?? 18)
    let measured = AgentComposerGrowthPolicy.clamp(fittingHeight: fitting, minHeight: 44, maxHeight: maxHeight)
    field.isScrollEnabled = measured.shouldScroll
    uiView.textHeightConstraint.constant = measured.height
    uiView.barHeightConstraint.constant = AgentComposerGrowthPolicy.barHeight(textHeight: measured.height)
    return CGSize(width: width, height: uiView.barHeightConstraint.constant)
  }
  final class Coordinator: NSObject, UITextViewDelegate {
    var parent: SessionComposer
    init(_ parent: SessionComposer) { self.parent = parent }
    @objc func submit() { if parent.sendEnabled { parent.send() } }
    func textViewDidChange(_ textView: UITextView) { parent.text = textView.text }
  }
}

struct SessionPaper: UIViewControllerRepresentable {
  @AppStorage(ChatTextScalePolicy.storageKey) private var textSize = "standard"
  let engine: String
  let messages: [SessionLine]
  let loaded: Bool
  let bookmark: SessionCache.Bookmark?
  let remember: (SessionCache.Bookmark?) -> Void
  let canReadOlder: Bool
  let reading: Bool
  let readOlder: () -> Void
  let deliveryAction: (String, String) -> Void
  func makeUIViewController(context: Context) -> SessionPaperController { SessionPaperController() }
  func updateUIViewController(_ vc: SessionPaperController, context: Context) {
    vc.configureEarlier(available: canReadOlder, reading: reading, action: readOlder)
    vc.remember = remember
    vc.deliveryAction = deliveryAction
    vc.apply(engine: engine, messages: messages, loaded: loaded, textSize: textSize)
    vc.restore(bookmark)
  }
}

final class SessionPaperController: UITableViewController {
  private var rows = [SessionLine]()
  private var sourceRows = [SessionLine]()
  private var paged = [String: (line: SessionLine, pages: [SessionLine])]()
  private var textSize = "standard"
  private var engine = ""
  private var expanded = Set<String>()
  var remember: ((SessionCache.Bookmark?) -> Void)?
  /// ("retry" | "discard", message id) for a bubble the computer did not take.
  var deliveryAction: ((String, String) -> Void)?
  private var didRestore = false
  private let latestButton = UIButton(type: .system)
  private var follow = true { didSet { latestButton.isHidden = follow } }
  private var pendingScroll = false
  private let placeholder = UILabel()
  override func viewDidLoad() {
    super.viewDidLoad()
    tableView.separatorStyle = .none
    tableView.allowsSelection = false
    tableView.keyboardDismissMode = .interactive
    tableView.rowHeight = UITableView.automaticDimension
    tableView.estimatedRowHeight = 64
    tableView.contentInset = UIEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)
    tableView.register(UITableViewCell.self, forCellReuseIdentifier: "line")
    placeholder.textAlignment = .center
    placeholder.font = .systemFont(ofSize: 13)
    placeholder.textColor = .secondaryLabel
    tableView.backgroundView = placeholder
    latestButton.configuration = .filled()
    latestButton.configuration?.image = UIImage(systemName: "arrow.down")
    latestButton.configuration?.baseBackgroundColor = NextingTheme.uiSurface
    latestButton.configuration?.baseForegroundColor = NextingTheme.uiTextPrimary
    latestButton.configuration?.cornerStyle = .capsule
    latestButton.accessibilityLabel = L10n.isZh ? "回到最新消息" : "Jump to latest message"
    latestButton.isHidden = true
    latestButton.translatesAutoresizingMaskIntoConstraints = false
    tableView.addSubview(latestButton)
    NSLayoutConstraint.activate([
      latestButton.centerXAnchor.constraint(equalTo: tableView.frameLayoutGuide.centerXAnchor),
      latestButton.bottomAnchor.constraint(equalTo: tableView.frameLayoutGuide.bottomAnchor, constant: -10),
      latestButton.widthAnchor.constraint(equalToConstant: 44), latestButton.heightAnchor.constraint(equalToConstant: 44)])
    latestButton.addAction(UIAction { [weak self] _ in
      guard let self else { return }
      self.follow = true; self.pendingScroll = true
      self.remember?(nil); self.tableView.setNeedsLayout()
    }, for: .touchUpInside)
  }
  private var readEarlier: (() -> Void)?
  func configureEarlier(available: Bool, reading: Bool, action: @escaping () -> Void) {
    loadViewIfNeeded()
    readEarlier = available && !reading ? action : nil
    if available && refreshControl == nil {
      let control = UIRefreshControl()
      control.accessibilityLabel = L10n.ui("读取更早的消息")
      control.addTarget(self, action: #selector(pullEarlier), for: .valueChanged)
      refreshControl = control
    }
    if !reading { refreshControl?.endRefreshing() }
    if !available { refreshControl = nil }
  }
  @objc private func pullEarlier() {
    guard let readEarlier else { refreshControl?.endRefreshing(); return }
    follow = false
    readEarlier()
  }
  func restore(_ mark: SessionCache.Bookmark?) {
    guard !didRestore, !rows.isEmpty else { return }
    guard let mark else { didRestore = true; return }
    guard let i = rows.firstIndex(where: { $0.id == mark.id && $0.page == mark.page }) else { return }
    didRestore = true; follow = false; pendingScroll = false
    let path = IndexPath(row: i, section: 0)
    tableView.scrollToRow(at: path, at: .top, animated: false)
    tableView.layoutIfNeeded()
    tableView.contentOffset.y = tableView.rectForRow(at: path).minY - CGFloat(mark.offset)
  }
  private func savePosition() {
    guard !follow, let path = tableView.indexPathsForVisibleRows?.min(), rows.indices.contains(path.row) else { remember?(nil); return }
    let line = rows[path.row]
    remember?(.init(id: line.id, page: line.page, offset: tableView.rectForRow(at: path).minY - tableView.contentOffset.y))
  }
  override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate { savePosition() }
  }
  override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { savePosition() }
  override func scrollViewWillBeginDragging(_ scrollView: UIScrollView) { didRestore = true; follow = false; pendingScroll = false }
  override func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard scrollView.isDragging || scrollView.isDecelerating else { return }
    follow = scrollView.contentSize.height - scrollView.bounds.maxY < 42
  }
  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    if pendingScroll && follow && !rows.isEmpty && tableView.bounds.height > 0 {
      pendingScroll = false
      tableView.scrollToRow(at: IndexPath(row: rows.count - 1, section: 0), at: .bottom, animated: false)
    }
  }
  func apply(engine: String, messages: [SessionLine], loaded: Bool, textSize: String) {
    loadViewIfNeeded()
    placeholder.text = messages.isEmpty ? (loaded ? L10n.ui("这条会话暂无消息") : L10n.ui("正在读取会话记录…")) : nil
    let reflow = self.textSize != textSize
    self.textSize = textSize
    guard reflow || self.engine != engine || sourceRows != messages else { return }
    let old = rows
    let first = tableView.indexPathsForVisibleRows?.min()
    let anchor = first.flatMap { path -> (SessionLine, CGFloat)? in
      guard !follow, old.indices.contains(path.row) else { return nil }
      return (old[path.row], tableView.rectForRow(at: path).minY - tableView.contentOffset.y)
    }
    let sameEngine = self.engine == engine
    self.engine = engine
    sourceRows = messages
    var next = [String: (line: SessionLine, pages: [SessionLine])]()
    rows = messages.flatMap { line -> [SessionLine] in
      guard ["user", "user_text", "assistant", "assistant_text"].contains(line.role) else { return [line] }
      if sameEngine, let entry = paged[line.id], entry.line == line {
        next[line.id] = entry
        return entry.pages
      }
      let parts = engine == "grok" ? GrokPaperPagePolicy.split(line.text) : CodexPaperTextPages.split(line.text)
      let pages = parts.enumerated().map { index, part in
        SessionLine(id: line.id, role: line.role, text: part, delivery: index == parts.count - 1 ? line.delivery : nil, page: index,
                    at: index == parts.count - 1 ? line.at : nil, final: index == parts.count - 1,
                    reason: index == parts.count - 1 ? line.reason : nil)
      }
      next[line.id] = (line, pages)
      return pages
    }
    paged = next
    tableView.backgroundColor = engine == "grok" ? GrokTUITheme.uiBgBase : NextingTheme.uiPaper
    if !reflow && sameEngine && old.count == rows.count && zip(old, rows).allSatisfy({ $0.id == $1.id }) {
      let changed = (tableView.indexPathsForVisibleRows ?? []).filter { old[$0.row] != rows[$0.row] }
      if !changed.isEmpty { UIView.performWithoutAnimation { tableView.reloadRows(at: changed, with: .none) } }
    } else if !reflow && sameEngine && rows.count > old.count && rows.prefix(old.count).elementsEqual(old) {
      UIView.performWithoutAnimation {
        tableView.insertRows(at: (old.count..<rows.count).map { IndexPath(row: $0, section: 0) }, with: .none)
      }
    } else {
      tableView.reloadData()
      if sameEngine, let (line, offset) = anchor,
         let i = rows.firstIndex(where: { $0.id == line.id && $0.page == line.page }) {
        let path = IndexPath(row: i, section: 0)
        tableView.scrollToRow(at: path, at: .top, animated: false)
        tableView.layoutIfNeeded()
        tableView.contentOffset.y = tableView.rectForRow(at: path).minY - offset
      }
    }
    pendingScroll = follow
    view.setNeedsLayout()
  }
  override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }
  override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
    let row = rows[path.row]
    let cell = tableView.dequeueReusableCell(withIdentifier: "line", for: path)
    cell.backgroundColor = .clear
    cell.contentConfiguration = UIHostingConfiguration {
      SessionInk(line: row, engine: engine, expanded: expanded.contains(row.id),
                 deliveryAction: { [weak self] action, id in self?.deliveryAction?(action, id) }) { [weak self] in
        guard let self, let index = self.rows.firstIndex(where: { $0.id == row.id }) else { return }
        if self.expanded.contains(row.id) { self.expanded.remove(row.id) } else { self.expanded.insert(row.id) }
        self.tableView.reloadRows(at: [IndexPath(row: index, section: 0)], with: .none)
      }
    }.margins(.all, 0)
    return cell
  }
}

private struct SessionInk: View {
  let line: SessionLine
  let engine: String
  let expanded: Bool
  let deliveryAction: (String, String) -> Void
  let toggle: () -> Void
  private var isUser: Bool { ["user", "user_text"].contains(line.role) }
  /// Only the last page of a user message carries its receipt.
  private var lastPage: Bool { line.page == nil || line.final == true }
  private var failed: Bool { ["refused", "unknown", "failed", "waiting"].contains(line.delivery ?? "") }
  private var failure: String {
    switch line.delivery {
    case "waiting": return L10n.ui("等待连接 · 连上电脑后自动发送")
    case "refused": return L10n.ui("未送达 · 电脑没有接收")
    case "failed": return L10n.ui("未送达") + (line.reason.map { " · " + L10n.ui($0) } ?? "")
    default: return L10n.ui("未送达 · 电脑没有确认收到")
    }
  }
  private var thought: Bool { ["thought", "thinking", "reasoning_summary"].contains(line.role) }
  private var tool: Bool { ["tool", "tool_use", "tool_result", "execute"].contains(line.role) }
  var body: some View {
    VStack(alignment: .trailing, spacing: 2) {
      if isUser && engine == "grok" {
        HStack(alignment: .top, spacing: 8) {
          Text((line.page ?? 0) == 0 ? GrokTUIChrome.promptPrefix : " ").font(.system(size: 14, weight: .semibold, design: .monospaced)).foregroundStyle(GrokTUITheme.accentUser)
          Text(line.text).font(.system(size: ChatPaperTypography.pointSize(15))).textSelection(.enabled)
          Spacer(minLength: 0)
        }.padding(12).background(GrokTUITheme.bgHighlight)
          .overlay(alignment: .leading) { Rectangle().fill(GrokTUITheme.accentUser).frame(width: 3) }
        if lastPage { SendReceipt(line: line) }
      } else if isUser {
        HStack {
          Spacer(minLength: 40)
          ViewThatFits(in: .horizontal) {
            HStack(alignment: .lastTextBaseline, spacing: 8) {
              Text(line.text).textSelection(.enabled).font(Font(NextingUserBubbleStyle.font))
              if lastPage { SendReceipt(line: line) }
            }
            VStack(alignment: .trailing, spacing: 4) {
              Text(line.text).textSelection(.enabled).font(Font(NextingUserBubbleStyle.font))
                .frame(maxWidth: .infinity, alignment: .leading)
              if lastPage { SendReceipt(line: line) }
            }
          }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Color(uiColor: NextingUserBubbleStyle.fill), in: UnevenRoundedRectangle(topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 6, topTrailingRadius: 20))
        }
      } else if thought || tool {
        VStack(alignment: .leading, spacing: 5) {
          Button(action: toggle) {
            HStack {
              Image(systemName: expanded ? "chevron.down" : "chevron.right")
              Text(thought ? (engine == "grok" ? GrokTUIChrome.thinkingHeader : L10n.ui("思考")) : L10n.ui("工具"))
            }.font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary)
          }.buttonStyle(.plain)
          if expanded { Text(line.text).textSelection(.enabled).font(.system(size: 13, design: .monospaced)) }
          else if engine == "grok" && thought {
            Text(GrokTUIMarkdown.thinkingPreview(line.text).shown).font(.caption).foregroundStyle(.secondary)
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
      } else {
        PaperMarkdown(text: line.text, engine: engine)
      }
      if isUser && failed {
        HStack(spacing: 12) {
          Text(failure).font(.caption2).foregroundStyle(.secondary)
          if line.delivery != "waiting" {
            Button(L10n.ui("重试")) { deliveryAction("retry", line.id) }
              .font(.caption.weight(.semibold)).foregroundStyle(NextingTheme.accent)
          }
          Button(L10n.ui("删除")) { deliveryAction("discard", line.id) }
            .font(.caption).foregroundStyle(.secondary)
        }.buttonStyle(.plain)
      }
    }.padding(.horizontal, 16).padding(.top, isUser ? NextingUserBubbleStyle.topGap : 6).padding(.bottom, 6)
  }
}

/// Bottom-right of a user bubble: local send time, then the receipt. A check
/// means the computer's native target has the message; queueing, transport
/// and timeouts never light it.
private struct SendReceipt: View {
  let line: SessionLine
  private static let clock: DateFormatter = { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f }()
  var body: some View {
    HStack(spacing: 4) {
      if let at = line.at { Text(Self.clock.string(from: Date(timeIntervalSince1970: at / 1000))) }
      switch line.delivery {
      case "sending": Text(L10n.ui("发送中"))
      case "waiting": Image(systemName: "clock").font(.caption2).accessibilityLabel(L10n.ui("等待连接"))
      case "received", "completed", nil:
        // No local state means a native history message: the computer has it.
        Image(systemName: "checkmark").font(.caption2.bold()).foregroundStyle(Color(uiColor: CodexTUITheme.green))
          .accessibilityLabel(L10n.ui("电脑已接收"))
      default: EmptyView()
      }
    }.font(.caption2).foregroundStyle(.secondary).fixedSize()
  }
}

private struct PaperMarkdown: UIViewRepresentable {
  let text: String
  let engine: String
  func makeUIView(context: Context) -> UITextView {
    let view = UITextView()
    view.isEditable = false
    view.isScrollEnabled = false
    view.backgroundColor = .clear
    view.textContainerInset = .zero
    view.textContainer.lineFragmentPadding = 0
    view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    return view
  }
  func updateUIView(_ view: UITextView, context: Context) {}
  func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
    guard let width = proposal.width, width > 0 else { return nil }
    let ink: NSAttributedString
    switch engine {
    case "grok": ink = GrokMarkdown.render(text, isStreaming: false, columns: GrokMarkdown.tableColumns(for: width))
    case "codex": ink = CodexMarkdownNSRenderer.render(text, isStreaming: false)
    case "cursor": ink = CursorMarkdownPaint.attributed(text, isStreaming: false)
    default: ink = ChatPaperTypography.applying(MarkdownNSRenderer.render(text, isStreaming: false))
    }
    if uiView.attributedText != ink { uiView.attributedText = ink }
    return CGSize(width: width, height: ceil(uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
  }
}
