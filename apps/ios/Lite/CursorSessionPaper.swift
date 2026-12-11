import SwiftUI
import UIKit

/// Cursor conversations use the production Cursor paper (apps/ios/CursorDisplay).
/// It is independent from the Claude Code and Codex papers; other engines
/// keep `SessionPaper`.
struct CursorSessionPaper: UIViewControllerRepresentable {
  let messages: [SessionLine]
  let live: CursorWireLive?
  let loaded: Bool
  let canReadOlder: Bool
  let reading: Bool
  let readOlder: () -> Void
  let deliveryAction: (String, String) -> Void
  /// Reads the working tree's changes again (`cursorReview` in session.js).
  let refreshReview: () -> Void
  func makeUIViewController(context: Context) -> CursorPaperController { CursorPaperController() }
  func updateUIViewController(_ vc: CursorPaperController, context: Context) {
    vc.readOlder = readOlder
    vc.deliveryAction = deliveryAction
    vc.refreshReview = refreshReview
    vc.apply(messages: messages, live: live, loaded: loaded, canReadOlder: canReadOlder, reading: reading)
  }
}

final class CursorPaperController: UIViewController {
  private let paper = CursorSessionPaperView()
  private var lastInput: (lines: [CursorPaperLine], live: CursorWireLive?, loaded: Bool, older: Bool)?
  /// A render that arrived while the person was dragging (production defers it).
  private var pending = false
  private var review: CursorReview?
  private var reviewHost: UIHostingController<CursorReviewView>?
  var readOlder: (() -> Void)?
  var deliveryAction: ((String, String) -> Void)?
  var refreshReview: (() -> Void)?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = NextingTheme.uiPaper
    paper.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(paper)
    NSLayoutConstraint.activate([
      paper.topAnchor.constraint(equalTo: view.topAnchor),
      paper.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      paper.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      paper.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
    paper.onNeedOlder = { [weak self] in self?.readOlder?() }
    paper.onCopy = { UIPasteboard.general.string = $0 }
    paper.onReadFull = { [weak self] text in self?.readFull(text) }
    paper.onRetryFailedUser = { [weak self] id in self?.delivery("retry", id) }
    paper.onDiscardFailedUser = { [weak self] id in self?.delivery("discard", id) }
    paper.onImageTap = { [weak self] media in self?.openImage(media) }
    paper.onOpenChanges = { [weak self] in self?.openReview() }
    paper.onUserScrollEnded = { [weak self] in
      guard let self, self.pending else { return }
      self.pending = false
      self.render()
    }
  }

  private func delivery(_ action: String, _ rowId: String) {
    guard rowId.hasPrefix(CursorBlockProjection.localPrefix) else { return }
    deliveryAction?(action, String(rowId.dropFirst(CursorBlockProjection.localPrefix.count)))
  }

  func apply(messages: [SessionLine], live: CursorWireLive?, loaded: Bool, canReadOlder: Bool, reading: Bool) {
    loadViewIfNeeded()
    let lines = messages.map { line in
      CursorPaperLine(id: line.id, role: line.role, text: line.text, block: line.cursor,
                      delivery: Self.delivery(line.delivery),
                      sentAt: line.at.map { Date(timeIntervalSince1970: $0 / 1000) }, reason: line.reason)
    }
    let older = canReadOlder && !reading
    if let last = lastInput, last.lines == lines, last.live == live, last.loaded == loaded, last.older == older { return }
    lastInput = (lines, live, loaded, older)
    review = CursorBlockProjection.review(live)
    if let reviewHost { reviewHost.rootView = reviewView() }
    paper.hasOlder = canReadOlder
    if paper.isUserScrolling { pending = true; return }
    render()
  }

  private func render() {
    guard let input = lastInput else { return }
    let blocks = CursorBlockProjection.blocks(lines: input.lines)
    let rows = CursorTranscriptPresentation.rows(from: blocks, isZh: L10n.isZh)
    let footer = CursorPaperFooter(todos: CursorBlockProjection.todos(input.live),
                                   tasks: CursorBlockProjection.tasks(input.live),
                                   artifacts: CursorBlockProjection.artifacts(input.live))
    paper.setUserTurns(blocks.filter(CursorTranscriptPresentation.isDisplayable))
    paper.setLoading(!input.loaded)
    paper.setHistoryStatus(input.loaded && rows.isEmpty ? AgentTranscriptStatus(style: .info, text: L10n.Cursor.paperEmpty) : nil,
                           hasContent: paper.hasVisibleHistory)
    // As in production, the changes chip appears once a review has edits. A
    // review the computer could not read opens the sheet that says why.
    let changes = input.live?.reviewable == true ? review.flatMap {
      $0.unavailable ? L10n.Cursor.review : $0.additions > 0 ? L10n.Cursor.changesCount($0.additions) : nil
    } : nil
    paper.reload(rows: rows, forceFollow: false,
                 lastAssistantId: rows.last(where: { $0.kind == .assistant })?.id,
                 changesLabel: changes,
                 hasFooter: !footer.isEmpty, footerToken: footer.token, footer: AnyView(footer))
    paper.finishPendingLocate()
    #if DEBUG
    openFixtureSheet()
    #endif
  }

  private static func delivery(_ value: String?) -> CursorPaperLine.Delivery {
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

  private func reviewView() -> CursorReviewView {
    CursorReviewView(review: review, onRefresh: { [weak self] in self?.refreshReview?() })
  }

  /// The read-only review sheet. Its content follows the newest review the
  /// computer returned; opening it reads the working tree again.
  private func openReview() {
    guard presentedViewController == nil else { return }
    let host = UIHostingController(rootView: reviewView())
    host.modalPresentationStyle = .pageSheet
    if let sheet = host.sheetPresentationController {
      sheet.detents = [.medium(), .large()]
      sheet.selectedDetentIdentifier = .large
      sheet.prefersGrabberVisible = true
    }
    reviewHost = host
    present(host, animated: true)
    refreshReview?()
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    if presentedViewController == nil { reviewHost = nil }
  }

  /// A reply the paper stopped tiling: the full text in a selectable reader.
  private func readFull(_ text: String) {
    guard presentedViewController == nil else { return }
    let reader = UIViewController()
    let textView = UITextView()
    textView.isEditable = false
    textView.attributedText = CursorMarkdownPaint.attributed(text, isStreaming: false)
    textView.backgroundColor = NextingTheme.uiPaper
    textView.textContainerInset = UIEdgeInsets(top: 16, left: 14, bottom: 24, right: 14)
    reader.view = textView
    let nav = UINavigationController(rootViewController: reader)
    nav.modalPresentationStyle = .pageSheet
    nav.sheetPresentationController?.detents = [.large()]
    nav.sheetPresentationController?.prefersGrabberVisible = true
    present(nav, animated: true)
  }

  /// Opens a thumbnail's image, read through the session protocol.
  private func openImage(_ media: CursorTranscriptPresentation.CursorPaintedMedia) {
    guard media.isReadable else { return }
    Task { @MainActor [weak self] in
      let reference = media.transcriptMedia
      let key = reference.thumbMediaId ?? reference.thumbUrl ?? reference.mediaId ?? reference.url ?? ""
      let cacheId = media.encrypted == true ? "\(key)-e2e-v1" : key
      guard !key.isEmpty,
            let path = await CCMediaLoader.shared.localPathOrDownload(
              mediaId: cacheId, url: reference.thumbUrl ?? reference.url, media: reference),
            let image = UIImage(contentsOfFile: path), let self, self.presentedViewController == nil else { return }
      self.present(CCImageViewer(image: image), animated: true)
    }
  }

  #if DEBUG
  /// Fixture only (`-cursorFixtureOpen review`): opens the review sheet so the
  /// Simulator can show it.
  private var fixtureOpened = false
  private func openFixtureSheet() {
    guard !fixtureOpened, UserDefaults.standard.string(forKey: "cursorFixtureOpen") == "review", review != nil else { return }
    fixtureOpened = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in self?.openReview() }
  }
  #endif
}
