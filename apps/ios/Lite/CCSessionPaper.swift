import SwiftUI
import UIKit

/// Claude Code conversations use the production Claude Code paper
/// (apps/ios/CCDisplay). Other engines keep `SessionPaper`.
struct CCSessionPaper: UIViewControllerRepresentable {
  let messages: [SessionLine]
  let live: CCWireLive?
  let loaded: Bool
  let canReadOlder: Bool
  let reading: Bool
  let readOlder: () -> Void
  let deliveryAction: (String, String) -> Void
  func makeUIViewController(context: Context) -> CCPaperController { CCPaperController() }
  func updateUIViewController(_ vc: CCPaperController, context: Context) {
    vc.readOlder = readOlder
    vc.deliveryAction = deliveryAction
    vc.apply(messages: messages, live: live, loaded: loaded, canReadOlder: canReadOlder, reading: reading)
  }
}

final class CCPaperController: UIViewController {
  private let paper = CCTranscriptCollectionView()
  private let panels = UIStackView()
  private let taskPanel = CCTaskListPanelView()
  private let rosterPanel = CCSubagentRosterPanelView()
  private let rosterOverlay = CCSubagentRosterOverlayView()
  private var taskPanelCollapsed = true
  private var rosterExpanded = false
  private var lastInput: (lines: [CCPaperLine], live: CCWireLive?, loaded: Bool, older: Bool)?
  private var latest: CCBlockProjection.Paper?
  var readOlder: (() -> Void)?
  var deliveryAction: ((String, String) -> Void)?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = NextingTheme.uiPaper
    paper.translatesAutoresizingMaskIntoConstraints = false
    panels.axis = .vertical
    panels.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(paper)
    view.addSubview(panels)
    NSLayoutConstraint.activate([
      paper.topAnchor.constraint(equalTo: view.topAnchor),
      paper.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      paper.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      paper.bottomAnchor.constraint(equalTo: panels.topAnchor),
      panels.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      panels.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      panels.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
    rosterPanel.isHidden = true
    taskPanel.isHidden = true
    panels.addArrangedSubview(rosterPanel)
    panels.addArrangedSubview(taskPanel)
    rosterPanel.onToggle = { [weak self] in
      guard let self else { return }
      self.rosterExpanded.toggle()
      self.applyPanels()
    }
    rosterOverlay.onDismiss = { [weak self] in
      self?.rosterExpanded = false
      self?.applyPanels()
    }
    taskPanel.onToggleCollapse = { [weak self] in
      guard let self else { return }
      self.taskPanelCollapsed.toggle()
      self.applyPanels()
    }
    paper.onNeedOlder = { [weak self] in self?.readOlder?() }
    paper.onRetry = { [weak self] id in self?.delivery("retry", id) }
    paper.onDiscardFailedUser = { [weak self] id in self?.delivery("discard", id) }
    paper.onImageTap = { [weak self] media in self?.openImage(media) }
    paper.onRetryRead = { [weak self] in self?.readOlder?() }
  }

  private func delivery(_ action: String, _ blockId: String) {
    guard blockId.hasPrefix(CCBlockProjection.localPrefix) else { return }
    deliveryAction?(action, String(blockId.dropFirst(CCBlockProjection.localPrefix.count)))
  }

  func apply(messages: [SessionLine], live: CCWireLive?, loaded: Bool, canReadOlder: Bool, reading: Bool) {
    loadViewIfNeeded()
    let lines = messages.map { line -> CCPaperLine in
      CCPaperLine(id: line.id, role: line.role, text: line.text, block: line.block,
                  delivery: Self.delivery(line.delivery),
                  sentAt: line.at.map { Date(timeIntervalSince1970: $0 / 1000) }, reason: line.reason)
    }
    let older = canReadOlder && !reading
    if let last = lastInput, last.lines == lines, last.live == live, last.loaded == loaded, last.older == older { return }
    lastInput = (lines, live, loaded, older)
    let projected = CCBlockProjection.paper(lines: lines, live: live)
    latest = projected
    paper.hasOlder = canReadOlder
    paper.historyStatus = projected.blocks.isEmpty
      ? AgentTranscriptStatus(style: loaded ? .info : .loading,
                              text: loaded ? L10n.ui("这条会话暂无消息") : L10n.ui("正在读取会话记录…"))
      : nil
    paper.workingStartedAt = projected.workingSince
    paper.workingTokens = projected.workingTokens
    paper.workingActivity = projected.activity
    paper.officialTuiVerb = live?.verb
    paper.officialTuiTip = live?.tip
    paper.reload(blocks: projected.blocks, isWorking: projected.isWorking, prompt: nil)
    applyPanels()
  }

  private func applyPanels() {
    let list = latest?.todoList
    let showTasks = CCTaskListPanelPolicy.shouldShow(list)
    if showTasks, let list { taskPanel.configure(with: list, collapsed: taskPanelCollapsed) }
    taskPanel.isHidden = !showTasks
    let agents = lastInput?.live?.agents ?? []
    let showRoster = CCSubagentRosterPolicy.shouldShow(agents)
    let open = showRoster && rosterExpanded
    if showRoster { rosterPanel.configure(agents: agents, expanded: open) }
    if open {
      rosterOverlay.attach(above: rosterPanel, in: view)
      rosterOverlay.configure(agents: agents)
    } else if rosterOverlay.superview != nil {
      rosterOverlay.removeFromSuperview()
    }
    rosterPanel.isHidden = !showRoster
  }

  private static func delivery(_ value: String?) -> CCPaperLine.Delivery {
    switch value {
    case "waiting": return .waiting
    case "sending": return .sending
    case "received", "completed": return .received
    case "unknown": return .unknown
    case "refused": return .refused
    case "failed": return .failed
    default: return .none
    }
  }

  private func openImage(_ media: CCTranscriptMedia) {
    Task { @MainActor [weak self] in
      let key = media.thumbMediaId ?? media.thumbUrl ?? media.mediaId ?? media.url ?? ""
      let cacheId = media.encrypted == true ? "\(key)-e2e-v1" : key
      guard !key.isEmpty,
            let path = await CCMediaLoader.shared.localPathOrDownload(
              mediaId: cacheId, url: media.thumbUrl ?? media.url, media: media),
            let image = UIImage(contentsOfFile: path), let self else { return }
      self.present(CCImageViewer(image: image), animated: true)
    }
  }
}

/// Full-screen, zoomable picture of a transcript image.
final class CCImageViewer: UIViewController, UIScrollViewDelegate {
  private let image: UIImage
  private let scroll = UIScrollView()
  private let picture = UIImageView()
  init(image: UIImage) {
    self.image = image
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .fullScreen
  }
  required init?(coder: NSCoder) { nil }
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    scroll.frame = view.bounds
    scroll.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    scroll.minimumZoomScale = 1
    scroll.maximumZoomScale = 6
    scroll.delegate = self
    picture.image = image
    picture.contentMode = .scaleAspectFit
    picture.frame = scroll.bounds
    picture.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    scroll.addSubview(picture)
    view.addSubview(scroll)
    let close = UIButton(type: .close)
    close.overrideUserInterfaceStyle = .dark
    close.translatesAutoresizingMaskIntoConstraints = false
    close.addAction(UIAction { [weak self] _ in self?.dismiss(animated: true) }, for: .touchUpInside)
    view.addSubview(close)
    NSLayoutConstraint.activate([
      close.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
      close.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),
    ])
  }
  func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }
}
