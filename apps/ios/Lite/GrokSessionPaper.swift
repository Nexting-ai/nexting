import SwiftUI
import UIKit

/// Grok Build conversations use the production Grok paper (apps/ios/GrokDisplay).
/// It is independent from the Claude Code and Codex papers; other engines
/// keep `SessionPaper`.
struct GrokSessionPaper: UIViewControllerRepresentable {
  let session: String
  let messages: [SessionLine]
  let live: GrokWireLive?
  let loaded: Bool
  let canReadOlder: Bool
  let reading: Bool
  let readOlder: () -> Void
  let deliveryAction: (String, String) -> Void
  /// Asks the computer again for an image reference.
  let retryImage: (String) -> Void
  func makeUIViewController(context: Context) -> GrokPaperController { GrokPaperController() }
  func updateUIViewController(_ vc: GrokPaperController, context: Context) {
    vc.readOlder = readOlder
    vc.deliveryAction = deliveryAction
    vc.retryImage = retryImage
    vc.apply(session: session, messages: messages, live: live, loaded: loaded, canReadOlder: canReadOlder, reading: reading)
  }
}

final class GrokPaperController: UIViewController {
  private let paper = GrokTranscriptCollectionView()
  private let canvas = GrokStatusCanvas()
  /// The official TUI status line, above the composer as in production.
  private let work = GrokWorkingStatusView()
  private var lastInput: (session: String, lines: [GrokPaperLine], live: GrokWireLive?, loaded: Bool, older: Bool, reading: Bool)?
  var readOlder: (() -> Void)?
  var deliveryAction: ((String, String) -> Void)?
  var retryImage: ((String) -> Void)?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = GrokTUITheme.uiBgBase
    paper.translatesAutoresizingMaskIntoConstraints = false
    canvas.translatesAutoresizingMaskIntoConstraints = false
    let stack = UIStackView(arrangedSubviews: [paper, work])
    stack.axis = .vertical
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    view.addSubview(canvas)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: view.topAnchor),
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      stack.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      canvas.topAnchor.constraint(equalTo: paper.topAnchor),
      canvas.leadingAnchor.constraint(equalTo: paper.leadingAnchor),
      canvas.trailingAnchor.constraint(equalTo: paper.trailingAnchor),
      canvas.bottomAnchor.constraint(equalTo: paper.bottomAnchor),
    ])
    paper.onNeedOlder = { [weak self] in self?.readOlder?() }
    paper.onRetry = { [weak self] id in self?.delivery("retry", id) }
    paper.onDiscard = { [weak self] id in self?.delivery("discard", id) }
    paper.onRetryAttachment = { [weak self] ref in self?.retryImage?(ref) }
    paper.onOpenMedia = { [weak self] media in self?.openImage(media) }
    paper.onLink = { [weak self] url in self?.computerLink(url) }
  }

  private func delivery(_ action: String, _ blockId: String) {
    guard blockId.hasPrefix(GrokBlockProjection.localPrefix) else { return }
    deliveryAction?(action, String(blockId.dropFirst(GrokBlockProjection.localPrefix.count)))
  }

  func apply(session: String, messages: [SessionLine], live: GrokWireLive?, loaded: Bool, canReadOlder: Bool, reading: Bool) {
    loadViewIfNeeded()
    let lines = messages.map { line -> GrokPaperLine in
      GrokPaperLine(id: line.id, role: line.role, text: line.text, block: line.grok,
                    delivery: Self.delivery(line.delivery),
                    sentAt: line.at.map { Date(timeIntervalSince1970: $0 / 1000) }, reason: line.reason)
    }
    if let last = lastInput, last.session == session, last.lines == lines, last.live == live,
       last.loaded == loaded, last.older == canReadOlder, last.reading == reading { return }
    lastInput = (session, lines, live, loaded, canReadOlder, reading)
    let projected = GrokBlockProjection.paper(lines: lines, live: live)
    paper.hasOlder = canReadOlder
    paper.enqueueReload(
      sessionId: session,
      turns: GrokTUIFold.turns(from: projected.blocks),
      isLoadingOlder: canReadOlder && reading,
      sending: projected.streaming,
      streamingId: projected.streamingId)
    canvas.configure(loading: projected.blocks.isEmpty ? !loaded : nil)
    work.configure(projected.working)
  }

  private static func delivery(_ value: String?) -> GrokPaperLine.Delivery {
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

  /// A link to the computer's loopback address or to one of its files only
  /// resolves on the computer: it is copied, never opened on the phone.
  private func computerLink(_ url: URL) {
    UIPasteboard.general.string = url.isFileURL ? url.path : url.absoluteString
    let alert = UIAlertController(title: L10n.ui("已复制"),
                                  message: L10n.ui("这个链接只能在电脑上打开，已复制到剪贴板。"), preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: L10n.ui("好"), style: .default))
    if presentedViewController == nil { present(alert, animated: true) }
  }

  /// The full image from the person's server, opened with the session key.
  private func openImage(_ item: GrokTranscriptMedia) {
    Task { @MainActor [weak self] in
      let media = item.transcriptMedia
      let address = item.fullUrl ?? item.url ?? item.thumbUrl
      let key = item.fullMediaId ?? item.mediaId ?? item.ref ?? address ?? ""
      guard !key.isEmpty, let address,
            let path = await CCMediaLoader.shared.localPathOrDownload(
              mediaId: media.encrypted == true ? "grok-full-\(key)-e2e-v1" : "grok-full-\(key)", url: address, media: media),
            let image = UIImage(contentsOfFile: path), let self, self.presentedViewController == nil else { return }
      self.present(CCImageViewer(image: image), animated: true)
    }
  }
}
