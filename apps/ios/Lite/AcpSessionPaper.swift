import SwiftUI
import UIKit

/// ACP agent conversations (Kimi Code, OpenCode, Hermes, OpenClaw, DeepSeek
/// Harness, Pi, Antigravity) use the production ACP agent paper
/// (apps/ios/AcpDisplay): a table of `AgentTranscriptMessageCell` rows built from
/// the computer's records. Each engine keeps its production reduction and
/// name. Other engines keep their own paper.
struct AcpSessionPaper: UIViewControllerRepresentable {
  let engine: String
  let messages: [SessionLine]
  let loaded: Bool
  let deliveryAction: (String, String) -> Void
  func makeUIViewController(context: Context) -> AcpPaperController { AcpPaperController() }
  func updateUIViewController(_ vc: AcpPaperController, context: Context) {
    vc.deliveryAction = deliveryAction
    vc.apply(engine: engine, messages: messages, loaded: loaded)
  }
}

final class AcpPaperController: UIViewController, UITableViewDataSource, UITableViewDelegate {
  private let table = UITableView(frame: .zero, style: .plain)
  private let latest = UIButton(type: .system)
  private let status = UILabel()
  private var engine = ""
  private var lines: [AcpPaperLine] = []
  private var loaded = false
  private var rows: [ManagedAgentTranscriptItem] = []
  private var prepared: [String: AgentTranscriptPreparedRow] = [:]
  private var heights: [String: CGFloat] = [:]
  private var expansion = AgentTranscriptExpansion()
  private var paperWidth: CGFloat = 0
  private var followsLatest = true
  private var applyingPaper = false
  var deliveryAction: ((String, String) -> Void)?

  private var engineTitle: String { AcpBlockProjection.engineTitle(engine) }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = NextingTheme.uiPaper
    table.dataSource = self; table.delegate = self; table.separatorStyle = .none
    table.estimatedRowHeight = 0; table.keyboardDismissMode = .interactive
    table.backgroundColor = .clear
    table.register(AgentTranscriptMessageCell.self, forCellReuseIdentifier: "acp")
    table.accessibilityIdentifier = "acp-paper"
    status.font = ChatPaperTypography.system(13)
    status.textColor = .secondaryLabel
    status.textAlignment = .center
    status.numberOfLines = 0
    latest.setImage(UIImage(systemName: "chevron.down"), for: .normal)
    latest.accessibilityLabel = L10n.isZh ? "回到最新" : "Latest"
    latest.backgroundColor = .secondarySystemBackground; latest.layer.cornerRadius = 19
    latest.addTarget(self, action: #selector(jumpToLatest), for: .touchUpInside)
    latest.isHidden = true
    for item in [table, status, latest] { item.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(item) }
    NSLayoutConstraint.activate([
      table.topAnchor.constraint(equalTo: view.topAnchor), table.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      table.trailingAnchor.constraint(equalTo: view.trailingAnchor), table.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      status.centerYAnchor.constraint(equalTo: view.centerYAnchor), status.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 32),
      status.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -32),
      latest.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -14), latest.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -14),
      latest.widthAnchor.constraint(equalToConstant: 38), latest.heightAnchor.constraint(equalToConstant: 38),
    ])
  }

  func apply(engine: String, messages: [SessionLine], loaded: Bool) {
    loadViewIfNeeded()
    let next = messages.map { line in
      AcpPaperLine(id: line.id, role: line.role, text: line.text, block: line.acp, delivery: line.delivery,
                   sentAt: line.at.map { Date(timeIntervalSince1970: $0 / 1000) }, reason: line.reason)
    }
    guard engine != self.engine || next != lines || loaded != self.loaded else { return }
    if engine != self.engine { prepared = [:]; followsLatest = true; expansion.bind(scope: engine) }
    self.engine = engine; lines = next; self.loaded = loaded
    paint()
  }

  private func paint() {
    let next = AcpBlockProjection.rows(lines: lines, engine: engine)
    status.isHidden = !next.isEmpty
    status.text = loaded ? L10n.ui("这条会话暂无消息") : L10n.ui("正在读取会话记录…")
    let width = max(80, table.bounds.width > 0 ? table.bounds.width : view.bounds.width)
    var nextPrepared: [String: AgentTranscriptPreparedRow] = [:]
    for item in next {
      let expanded = expansion.isExpanded(item)
      if let cached = prepared[item.id], cached.item == item, cached.expanded == expanded, paperWidth == width { nextPrepared[item.id] = cached }
      else { nextPrepared[item.id] = AgentTranscriptMessageCell.prepare(item, width: width, expanded: expanded, engineTitle: engineTitle) }
    }
    let atTail = rows.isEmpty || followsLatest && !table.isDragging && !table.isDecelerating
    let anchor = table.indexPathsForVisibleRows?.first.flatMap { index -> (String, CGFloat)? in
      guard rows.indices.contains(index.row) else { return nil }
      return (rows[index.row].id, table.rectForRow(at: index).minY - table.contentOffset.y)
    }
    rows = next; prepared = nextPrepared; paperWidth = width
    heights = nextPrepared.mapValues(\.height)
    expansion.retain(ids: Set(next.map(\.id)))
    applyingPaper = true
    table.reloadData(); table.layoutIfNeeded()
    if atTail, !rows.isEmpty { table.scrollToAgentPaperEnd(animated: false) }
    else if let anchor, let index = rows.firstIndex(where: { $0.id == anchor.0 }) {
      table.contentOffset.y = table.rectForRow(at: IndexPath(row: index, section: 0)).minY - anchor.1
    }
    applyingPaper = false
    scrollViewDidScroll(table)
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    if table.bounds.width > 0, abs(table.bounds.width - paperWidth) > 0.5 { prepared = [:]; paint() }
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard !applyingPaper else { return }
    latest.isHidden = rows.isEmpty || scrollView.contentOffset.y + scrollView.bounds.height - scrollView.contentInset.bottom >= scrollView.contentSize.height - 80
  }
  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) { followsLatest = false }
  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate { followsLatest = latest.isHidden }
  }
  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { followsLatest = latest.isHidden }
  @objc private func jumpToLatest() {
    guard !rows.isEmpty else { return }
    followsLatest = true
    table.scrollToAgentPaperEnd(animated: true)
  }

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }
  func tableView(_ tableView: UITableView, heightForRowAt indexPath: IndexPath) -> CGFloat { heights[rows[indexPath.row].id] ?? 44 }
  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let cell = tableView.dequeueReusableCell(withIdentifier: "acp", for: indexPath) as! AgentTranscriptMessageCell
    let row = rows[indexPath.row]
    if let value = prepared[row.id] {
      cell.configure(value, onToggle: { [weak self] in
        guard let self else { return }
        self.expansion.toggle(value.item); self.paint()
      }, onSelectText: { [weak self] text in
        guard let self, self.presentedViewController == nil else { return }
        ManagedAgentTranscriptCell.presentTextReader(text: text, from: self)
      }, onFilePreview: { [weak self] reference in self?.openFile(reference) })
    }
    return cell
  }

  /// A bubble the computer did not take: retry or delete it.
  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    let row = rows[indexPath.row]
    guard row.id.hasPrefix(AcpBlockProjection.localPrefix),
          let line = lines.first(where: { AcpBlockProjection.localPrefix + $0.id == row.id }),
          ["refused", "failed", "unknown"].contains(line.delivery ?? ""), presentedViewController == nil else { return }
    let sheet = UIAlertController(title: nil, message: line.reason, preferredStyle: .actionSheet)
    sheet.addAction(UIAlertAction(title: L10n.ui("重试"), style: .default) { [weak self] _ in self?.deliveryAction?("retry", line.id) })
    sheet.addAction(UIAlertAction(title: L10n.ui("删除"), style: .destructive) { [weak self] _ in self?.deliveryAction?("discard", line.id) })
    sheet.addAction(UIAlertAction(title: L10n.ui("取消"), style: .cancel))
    sheet.popoverPresentationController?.sourceView = tableView.cellForRow(at: indexPath)
    present(sheet, animated: true)
  }

  /// Reads the file from the computer through the session; never a local URL.
  private func openFile(_ reference: CodexFileReferenceDisplay) {
    guard presentedViewController == nil, let read = CodexFileLoader.shared.read else {
      UIPasteboard.general.string = reference.target
      return
    }
    let target = reference.target
    Task { @MainActor [weak self] in
      let result = await read(target)
      guard let self, self.presentedViewController == nil else { return }
      if let text = result.text {
        let body = result.truncated ? text + "\n\n" + L10n.ui("（只显示了文件开头）") : text
        let preview = result.family == "html"
          ? CodexSafeHTMLPreviewController(source: text) as UIViewController
          : CodexPlainTextPreviewController(title: result.title, body: body)
        preview.title = result.title
        let nav = UINavigationController(rootViewController: preview)
        nav.modalPresentationStyle = .pageSheet
        nav.sheetPresentationController?.detents = [.large()]
        nav.sheetPresentationController?.prefersGrabberVisible = true
        self.present(nav, animated: true)
      } else {
        let message = result.error == "unsupported"
          ? L10n.ui("这个文件不是文本，请在电脑上查看。")
          : L10n.ui("暂时无法读取这个文件，请确认电脑在线后重试。")
        let alert = UIAlertController(title: result.title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: L10n.ui("好"), style: .default))
        self.present(alert, animated: true)
      }
    }
  }
}
