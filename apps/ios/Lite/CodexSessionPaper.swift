import SwiftUI
import UIKit

/// Codex conversations use the production Codex paper (apps/ios/CodexDisplay).
/// It is independent from the Claude Code paper; other engines keep
/// `SessionPaper`.
struct CodexSessionPaper: UIViewControllerRepresentable {
  let messages: [SessionLine]
  let live: CodexWireLive?
  let loaded: Bool
  let canReadOlder: Bool
  let reading: Bool
  let readOlder: () -> Void
  let deliveryAction: (String, String) -> Void
  func makeUIViewController(context: Context) -> CodexPaperController { CodexPaperController() }
  func updateUIViewController(_ vc: CodexPaperController, context: Context) {
    vc.readOlder = readOlder
    vc.deliveryAction = deliveryAction
    vc.apply(messages: messages, live: live, loaded: loaded, canReadOlder: canReadOlder, reading: reading)
  }
}

final class CodexPaperController: UIViewController {
  private let paper = CodexTranscriptCollectionView()
  /// The running turn's line above the composer, as in production.
  private let work = CodexPersistentWorkView()
  private var lastInput: (lines: [CodexPaperLine], live: CodexWireLive?, loaded: Bool, older: Bool)?
  private var latest: CodexBlockProjection.Paper?
  var readOlder: (() -> Void)?
  var deliveryAction: ((String, String) -> Void)?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = CodexTUITheme.bg
    paper.translatesAutoresizingMaskIntoConstraints = false
    let stack = UIStackView(arrangedSubviews: [paper, work])
    stack.axis = .vertical
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: view.topAnchor),
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      stack.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
    paper.spinnerVerbs = ["Working"]
    paper.onNeedOlder = { [weak self] in self?.readOlder?() }
    paper.onRetry = { [weak self] id in self?.delivery("retry", id) }
    paper.onDiscardFailedUser = { [weak self] id in self?.delivery("discard", id) }
    paper.onImageTap = { [weak self] media in self?.openImage(media) }
    paper.onFilePreview = { [weak self] reference in self?.openFile(reference) }
    paper.onFileChangeAction = { [weak self] action in
      // Review only: undo/reapply would change files on the computer.
      if case .review(let blockId) = action { self?.review(blockId) }
    }
  }

  private func delivery(_ action: String, _ blockId: String) {
    guard blockId.hasPrefix(CodexBlockProjection.localPrefix) else { return }
    deliveryAction?(action, String(blockId.dropFirst(CodexBlockProjection.localPrefix.count)))
  }

  func apply(messages: [SessionLine], live: CodexWireLive?, loaded: Bool, canReadOlder: Bool, reading: Bool) {
    loadViewIfNeeded()
    let lines = messages.map { line -> CodexPaperLine in
      CodexPaperLine(id: line.id, role: line.role, text: line.text, block: line.codex,
                     delivery: Self.delivery(line.delivery),
                     sentAt: line.at.map { Date(timeIntervalSince1970: $0 / 1000) }, reason: line.reason)
    }
    let older = canReadOlder && !reading
    if let last = lastInput, last.lines == lines, last.live == live, last.loaded == loaded, last.older == older { return }
    lastInput = (lines, live, loaded, older)
    let projected = CodexBlockProjection.paper(lines: lines, live: live)
    latest = projected
    paper.hasOlder = canReadOlder
    paper.historyStatus = projected.blocks.isEmpty
      ? AgentTranscriptStatus(style: loaded ? .info : .loading,
                              text: loaded ? L10n.ui("这条会话暂无消息") : L10n.ui("正在读取会话记录…"))
      : nil
    paper.workingStartedAt = projected.workingSince
    paper.workingTokens = projected.workingTokens
    paper.workingActivityState = projected.activity
    paper.workingSteps = projected.steps
    paper.reload(blocks: projected.blocks, isWorking: projected.isWorking, prompt: nil)
    work.configure(projected.workStatus)
    #if DEBUG
    openFixtureSheet()
    #endif
  }

  #if DEBUG
  /// Fixture only (`-codexFixtureOpen review|file`): opens the review or file
  /// sheet of the first file change so the Simulator can show it.
  private var fixtureOpened = false
  private func openFixtureSheet() {
    guard !fixtureOpened, let mode = UserDefaults.standard.string(forKey: "codexFixtureOpen"), mode == "review" || mode == "file",
          let block = latest?.blocks.first(where: { $0.kind == .fileChange }),
          let change = block.fileChanges?.first else { return }
    fixtureOpened = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
      if mode == "review" { self?.review(block.id) }
      else { self?.openFile(.init(title: (change.path as NSString).lastPathComponent, subtitle: "", target: change.path, openTitle: "")) }
    }
  }
  #endif

  private static func delivery(_ value: String?) -> CodexPaperLine.Delivery {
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

  private func review(_ blockId: String) {
    guard presentedViewController == nil,
          let block = latest?.blocks.first(where: { $0.id == blockId }),
          !(block.fileChanges ?? []).isEmpty else { return }
    let review = CodexDiffReviewViewController(block: block)
    let nav = UINavigationController(rootViewController: review)
    nav.modalPresentationStyle = .pageSheet
    if let sheet = nav.sheetPresentationController {
      sheet.detents = [.medium(), .large()]
      sheet.selectedDetentIdentifier = .large
      sheet.prefersGrabberVisible = true
    }
    review.onOpenFile = { [weak self, weak nav] reference in
      nav?.dismiss(animated: true) { self?.openFile(reference) }
    }
    present(nav, animated: true)
  }

  /// Reads the file from the computer through the session; never a local URL.
  private func openFile(_ reference: CodexFileReferenceDisplay) {
    guard presentedViewController == nil, let read = CodexFileLoader.shared.read else { return }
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
