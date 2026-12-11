import UIKit

/// TUI-parity floating task-list panel for the CC chat page: one row per
/// TodoWrite item (▶ in_progress with activeForm / ✓ completed / ☐ pending)
/// plus a summary line (`+N 待办 · M 已完成`). Lives in the compose stack
/// directly above the composer (transientBanner pattern) — derived state,
/// NOT a transcript cell. Tap toggles collapse; collapsed
/// shows the summary row only.
final class CCTaskListPanelView: UIView {
    /// Tap toggles collapsed; the controller owns + persists the flag on the
    /// model (per-session memory).
    var onToggleCollapse: (() -> Void)?

    private let scrollView = UIScrollView()
    private let rowsStack = UIStackView()
    private let summaryButton = UIButton(type: .system)
    private let summaryLabel = UILabel()
    private let chevronLabel = UILabel()
    /// Row cap: taller lists scroll internally instead of pushing the
    /// composer off-screen. Scales with the paper type level since
    /// the rows it caps are now scaled too.
    private static var maxPanelHeight: CGFloat { ChatPaperTypography.spacing(8 * 26 + 34) }
    private var renderedItems: [CCTodoItem] = []
    /// Content-hugging height for the scroll area — active only while
    /// expanded (see configure). A plain subview's `isHidden` does NOT leave
    /// the layout pass, so this must deactivate in collapsed state or the
    /// "collapsed" panel would keep the rows' height as blank space.
    private var contentHeightConstraint: NSLayoutConstraint!

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        backgroundColor = CCTermUI.bgRaise
        layer.cornerRadius = 10
        clipsToBounds = true

        rowsStack.axis = .vertical
        rowsStack.spacing = 2
        rowsStack.translatesAutoresizingMaskIntoConstraints = false
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(rowsStack)
        addSubview(scrollView)

        summaryButton.translatesAutoresizingMaskIntoConstraints = false
        summaryButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        summaryLabel.font = ChatPaperTypography.mono(11)
        summaryLabel.textColor = CCTermUI.dim
        summaryLabel.translatesAutoresizingMaskIntoConstraints = false
        summaryLabel.isUserInteractionEnabled = false
        chevronLabel.font = ChatPaperTypography.mono(11)
        chevronLabel.textColor = CCTermUI.dim
        chevronLabel.translatesAutoresizingMaskIntoConstraints = false
        chevronLabel.isUserInteractionEnabled = false
        summaryButton.addSubview(summaryLabel)
        summaryButton.addSubview(chevronLabel)
        addSubview(summaryButton)

        NSLayoutConstraint.activate([
            summaryButton.topAnchor.constraint(equalTo: topAnchor, constant: 4),
            summaryButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            summaryButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            summaryButton.heightAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(22)),
            summaryLabel.leadingAnchor.constraint(equalTo: summaryButton.leadingAnchor),
            summaryLabel.centerYAnchor.constraint(equalTo: summaryButton.centerYAnchor),
            chevronLabel.trailingAnchor.constraint(equalTo: summaryButton.trailingAnchor),
            chevronLabel.centerYAnchor.constraint(equalTo: summaryButton.centerYAnchor),

            scrollView.topAnchor.constraint(equalTo: summaryButton.bottomAnchor, constant: 2),
            scrollView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            scrollView.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            scrollView.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -6),
            scrollView.heightAnchor.constraint(lessThanOrEqualToConstant: Self.maxPanelHeight),

            rowsStack.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
            rowsStack.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
            rowsStack.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor),
            rowsStack.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
            rowsStack.widthAnchor.constraint(equalTo: scrollView.frameLayoutGuide.widthAnchor),
        ])

        // The `<=` cap alone left the scroll area's height underdetermined —
        // the solver collapsed it to 0, so expanding showed the summary row
        // with NO task rows (the tap had no visible effect).
        // Hug the content height below the cap; the required cap wins for
        // longer lists and the panel scrolls internally. Starts inactive —
        // the panel defaults to collapsed; configure() owns activation.
        contentHeightConstraint = scrollView.heightAnchor.constraint(equalTo: rowsStack.heightAnchor)
        contentHeightConstraint.priority = .defaultHigh
    }

    @objc private func toggleTapped() { onToggleCollapse?() }

    /// Re-render rows only when content actually changed (no flicker on
    /// unrelated rebuilds).
    func configure(with list: CCTodoList, collapsed: Bool) {
        summaryLabel.text = L10n.CC.taskSummary(
            pending: list.pendingCount,
            inProgress: list.inProgressCount,
            completed: list.completedCount)
        chevronLabel.text = collapsed ? "▸" : "▾"
        scrollView.isHidden = collapsed
        contentHeightConstraint.isActive = !collapsed
        guard list.items != renderedItems else { return }
        renderedItems = list.items
        rowsStack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        for item in list.items { rowsStack.addArrangedSubview(makeRow(item)) }
    }

    private func makeRow(_ item: CCTodoItem) -> UIView {
        let row = UIStackView()
        row.axis = .horizontal
        row.spacing = 6
        row.alignment = .top
        row.heightAnchor.constraint(greaterThanOrEqualToConstant: ChatPaperTypography.spacing(22)).isActive = true

        let icon = UILabel()
        icon.font = ChatPaperTypography.mono(11)
        icon.setContentHuggingPriority(.required, for: .horizontal)

        let details = UIStackView()
        details.axis = .vertical
        details.spacing = 1

        let text = UILabel()
        text.font = ChatPaperTypography.system(12)
        text.numberOfLines = 2
        text.lineBreakMode = .byTruncatingTail

        switch true {
        case item.isInProgress:
            icon.text = "▶"
            icon.textColor = CCTermUI.tan
            text.text = item.activeForm ?? item.content
            text.textColor = CCTermUI.tan
        case item.isCompleted:
            icon.text = "✓"
            icon.textColor = CCTermUI.green
            text.attributedText = NSAttributedString(
                string: item.content,
                attributes: [.strikethroughStyle: NSUnderlineStyle.single.rawValue,
                             .foregroundColor: CCTermUI.dim])
        default:
            icon.text = "☐"
            icon.textColor = CCTermUI.dim
            text.text = item.content
            text.textColor = CCTermUI.dim
        }
        details.addArrangedSubview(text)
        if !item.blockedBy.isEmpty {
            let blockers = UILabel()
            blockers.font = ChatPaperTypography.system(10)
            blockers.textColor = CCTermUI.dim
            blockers.numberOfLines = 0
            blockers.text = L10n.CC.taskBlockedBy(item.blockedBy)
            details.addArrangedSubview(blockers)
        }
        row.addArrangedSubview(icon)
        row.addArrangedSubview(details)
        return row
    }
}
