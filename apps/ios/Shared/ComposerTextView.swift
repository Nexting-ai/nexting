import UIKit

final class ComposerTextView: UITextView {


    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        configureEditingAppearance()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        configureEditingAppearance()
    }

    private func configureEditingAppearance() {
        // The composer is a light surface. Keep the caret and selection visible
        // regardless of the surrounding page's tint or conversation text size.
        tintColor = .systemBlue
        adjustsFontForContentSizeCategory = false
    }

    private var canSelectAllDraftText: Bool {
        isEditable && isSelectable && textStorage.length > 0 && selectedRange.length < textStorage.length
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        if isEditable, !isFirstResponder {
            becomeFirstResponder()
        }
        super.touchesEnded(touches, with: event)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(UIResponderStandardEditActions.selectAll(_:)) {
            return canSelectAllDraftText
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func buildMenu(with builder: UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard canSelectAllDraftText else { return }

        let selectAll = UIAction(title: selectAllTitle) { [weak self] _ in
            self?.selectEntireDraft()
        }
        let menu = UIMenu(
            identifier: UIMenu.Identifier("com.nexting.composer.select-all"),
            options: .displayInline,
            children: [selectAll])
        builder.insertSibling(menu, beforeMenu: .standardEdit)
    }

    private var selectAllTitle: String {
        let preferredLanguage = Locale.preferredLanguages.first?.lowercased() ?? ""
        return preferredLanguage.hasPrefix("zh") ? "全选" : "Select All"
    }

    private func selectEntireDraft() {
        becomeFirstResponder()
        selectAll(nil)
    }
}
