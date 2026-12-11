import UIKit

protocol TranscriptOwnsCopyMenu: AnyObject {}

/// Presentation-only quote destination; each engine owns its own draft and scope.
protocol TranscriptQuoteReceiving: AnyObject {
    var onQuoteText: ((String) -> Void)? { get set }
}

/// Optional reader destination for reused mature cells; the engine owns retirement.
protocol TranscriptTextReading: AnyObject {
    var onReadTranscriptText: ((String) -> Void)? { get set }
    var transcriptSourceText: String? { get }
}

/// One source-text channel per transcript row. Rendering may fold, paginate,
/// rasterize or clip; copying must never read that display projection.
final class TranscriptCopyInteraction: NSObject, UIInteraction, UIGestureRecognizerDelegate, UIEditMenuInteractionDelegate {
    private(set) weak var view: UIView?
    private(set) var text: String = ""
    private var menuText = ""
    private lazy var hold = UILongPressGestureRecognizer(target: self, action: #selector(longPressed(_:)))
    private lazy var menu = UIEditMenuInteraction(delegate: self)

    static func configure(on view: UIView, text: String) {
        let interaction = view.interactions.compactMap { $0 as? TranscriptCopyInteraction }.first
            ?? TranscriptCopyInteraction()
        interaction.text = text
        if interaction.view == nil { view.addInteraction(interaction) }
    }

    static func sourceText(from view: UIView) -> String? {
        for ancestor in sequence(first: view, next: { $0.superview }) {
            if let owner = ancestor.interactions.compactMap({ $0 as? TranscriptCopyInteraction }).first {
                return owner.text
            }
        }
        return nil
    }

    static func clear(on view: UIView) {
        guard let owner = view.interactions.compactMap({ $0 as? TranscriptCopyInteraction }).first else { return }
        owner.text = ""
        owner.menuText = ""
        owner.menu.dismissMenu()
    }

    func willMove(to view: UIView?) {
        self.view?.removeGestureRecognizer(hold)
        self.view?.removeInteraction(menu)
    }

    func didMove(to view: UIView?) {
        self.view = view
        guard let view else { return }
        hold.delegate = self
        view.addGestureRecognizer(hold)
        view.addInteraction(menu)
    }

    // Native selection and link menus keep ownership of selectable text.
    // Controls (including their labels) retain their own actions.
    func acceptsTouch(on target: UIView) -> Bool {
        guard text.contains(where: { !$0.isWhitespace }) else { return false }
        for ancestor in sequence(first: target, next: { $0.superview }) {
            if ancestor is UIControl { return false }
            if let textView = ancestor as? UITextView,
               textView.isSelectable || textView is TranscriptOwnsCopyMenu {
                return false
            }
            if ancestor === view { break }
        }
        return true
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard let target = touch.view else { return false }
        return acceptsTouch(on: target)
    }

    @objc private func longPressed(_ gesture: UILongPressGestureRecognizer) {
        guard gesture.state == .began, text.contains(where: { !$0.isWhitespace }) else { return }
        menuText = text
        menu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: gesture.location(in: view)))
    }

    static func copyAction(text: String) -> UIAction {
        // Capture the pressed message, so reuse/streaming cannot switch targets
        // while the user is choosing the menu action.
        UIAction(title: L10n.Chat.copyAll, image: UIImage(lucide: "doc.on.doc")) { _ in
            UIPasteboard.general.string = text
        }
    }

    func editMenuInteraction(_ interaction: UIEditMenuInteraction, menuFor configuration: UIEditMenuConfiguration,
                             suggestedActions: [UIMenuElement]) -> UIMenu? {
        guard !menuText.isEmpty else { return nil }
        return UIMenu(children: [Self.copyAction(text: menuText)])
    }
}

/// Selectable paper fragments keep range Copy, and also offer the source row's
/// full text (including other pages and original Markdown) via Copy All.
final class TranscriptCopyTextView: UITextView {
    override func copy(_ sender: Any?) {
        if !OutgoingMessageReceiptView.copySelectedTextIfNeeded(in: self) { super.copy(sender) }
    }

    override func buildMenu(with builder: UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard let text = TranscriptCopyInteraction.sourceText(from: self),
              text.contains(where: { !$0.isWhitespace }) else { return }
        builder.insertSibling(UIMenu(options: .displayInline, children: [
            TranscriptCopyInteraction.copyAction(text: text)
        ]), afterMenu: .standardEdit)
    }
}
