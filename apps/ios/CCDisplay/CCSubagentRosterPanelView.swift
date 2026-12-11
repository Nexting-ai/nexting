import UIKit

private enum CCRosterStyle {
    static let border = NextingTheme.adaptiveUIColor(0xE0E0E0, 0x393D45)
    static let secondary = NextingTheme.adaptiveUIColor(0x7A7A7A, 0xA8AEB8)
    static var rowHeight: CGFloat { ChatPaperTypography.spacing(28) }

    static func outline(_ view: UIView) {
        view.backgroundColor = CCTermUI.bg
        view.layer.cornerRadius = 8
        view.layer.borderWidth = 0.5
        view.nextingBorderColor(border)
        view.clipsToBounds = true
    }
}

/// One thin row in the composer. The overlay repeats this row at the exact
/// same anchor inside a single outline, so expanding never moves the paper.
final class CCSubagentRosterPanelView: UIView {
    var onToggle: (() -> Void)?
    fileprivate let rail = CCRosterSummaryControl()

    override init(frame: CGRect) {
        super.init(frame: frame)
        CCRosterStyle.outline(rail)
        rail.translatesAutoresizingMaskIntoConstraints = false
        rail.addTarget(self, action: #selector(tapped), for: .touchUpInside)
        addSubview(rail)
        NSLayoutConstraint.activate([
            rail.topAnchor.constraint(equalTo: topAnchor),
            rail.leadingAnchor.constraint(equalTo: leadingAnchor, constant: NextingTheme.spacingLG),
            rail.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -NextingTheme.spacingLG),
            rail.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -6),
            rail.heightAnchor.constraint(equalToConstant: CCRosterStyle.rowHeight),
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    @objc private func tapped() { onToggle?() }

    func configure(agents: [CCSubagentRosterAgent], expanded: Bool) {
        rail.configure(agents: agents, expanded: expanded)
    }
}

/// One activity ring, a count that keeps its width, and a truncating task name.
/// No detail-row icons: terminal status remains explicit in each row's meta.
private final class CCRosterSummaryControl: UIControl {
    private let ring = CAShapeLayer()
    private let indicator = UIView()
    private let countLabel = UILabel()
    private let taskLabel = UILabel()
    private let chevron = UIImageView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        for child in [indicator, countLabel, taskLabel, chevron] {
            child.translatesAutoresizingMaskIntoConstraints = false
            child.isUserInteractionEnabled = false
            addSubview(child)
        }
        ring.path = UIBezierPath(arcCenter: CGPoint(x: 5, y: 5), radius: 4,
                                 startAngle: -.pi / 2, endAngle: .pi, clockwise: true).cgPath
        ring.fillColor = UIColor.clear.cgColor
        ring.strokeColor = CCTermUI.tan.cgColor
        ring.lineWidth = 1.2
        ring.lineCap = .round
        indicator.layer.addSublayer(ring)
        countLabel.font = ChatPaperTypography.system(11)
        countLabel.textColor = CCTermUI.fg
        countLabel.setContentHuggingPriority(.required, for: .horizontal)
        countLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        taskLabel.font = ChatPaperTypography.system(11)
        taskLabel.textColor = CCRosterStyle.secondary
        taskLabel.lineBreakMode = .byTruncatingTail
        taskLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        chevron.tintColor = CCRosterStyle.secondary
        chevron.contentMode = .scaleAspectFit
        NSLayoutConstraint.activate([
            indicator.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            indicator.centerYAnchor.constraint(equalTo: centerYAnchor),
            indicator.widthAnchor.constraint(equalToConstant: 10),
            indicator.heightAnchor.constraint(equalToConstant: 10),
            countLabel.leadingAnchor.constraint(equalTo: indicator.trailingAnchor, constant: 6),
            countLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
            taskLabel.leadingAnchor.constraint(equalTo: countLabel.trailingAnchor, constant: 6),
            taskLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
            taskLabel.trailingAnchor.constraint(equalTo: chevron.leadingAnchor, constant: -8),
            chevron.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            chevron.centerYAnchor.constraint(equalTo: centerYAnchor),
            chevron.widthAnchor.constraint(equalToConstant: 10),
            chevron.heightAnchor.constraint(equalToConstant: 10),
        ])
        isAccessibilityElement = true
        accessibilityTraits = .button
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isHighlighted: Bool {
        didSet { alpha = isHighlighted ? 0.6 : 1 }
    }

    func configure(agents: [CCSubagentRosterAgent], expanded: Bool) {
        let count = L10n.CC.subagentRosterSummary(
            running: CCSubagentRosterPolicy.runningCount(agents), activity: nil)
        let task = CCSubagentRosterPolicy.latestActivity(agents)
        countLabel.text = count
        taskLabel.text = task.map { "·  \($0)" }
        chevron.image = UIImage(lucide: expanded ? "chevron.down" : "chevron.up",
            withConfiguration: UIImage.SymbolConfiguration(pointSize: 10, weight: .medium))
        accessibilityLabel = [count, task].compactMap { $0 }.joined(separator: ", ")
        accessibilityValue = expanded ? L10n.Home.collapse : L10n.Home.expand
    }
}

/// Floating expanded roster. Installed over the whole page: a clear backdrop
/// catches outside taps. One outlined surface encloses details and the fixed
/// bottom rail, capped at ~55% of the screen with internally scrolling details.
final class CCSubagentRosterOverlayView: UIView {
    var onDismiss: (() -> Void)?

    private let backdrop = UIControl()
    private let card = UIView()
    private let clip = UIView()
    private let scrollView = UIScrollView()
    private let rowsStack = UIStackView()
    private let footer = CCRosterSummaryControl()
    private let separator = UIView()
    private var cardBottom: NSLayoutConstraint?
    private var cardLeading: NSLayoutConstraint?
    private var cardTrailing: NSLayoutConstraint?
    private var cardMaxHeight: NSLayoutConstraint?
    private var renderedIds: [String] = []
    private var rowViews: [String: RowView] = [:]
    private var agents: [CCSubagentRosterAgent] = []
    private var ticker: Timer?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        accessibilityViewIsModal = true
        backdrop.translatesAutoresizingMaskIntoConstraints = false
        backdrop.addTarget(self, action: #selector(dismissTapped), for: .touchUpInside)
        addSubview(backdrop)

        card.translatesAutoresizingMaskIntoConstraints = false
        addSubview(card)

        clip.translatesAutoresizingMaskIntoConstraints = false
        CCRosterStyle.outline(clip)
        card.addSubview(clip)

        footer.translatesAutoresizingMaskIntoConstraints = false
        footer.addTarget(self, action: #selector(dismissTapped), for: .touchUpInside)
        clip.addSubview(footer)
        separator.translatesAutoresizingMaskIntoConstraints = false
        separator.backgroundColor = NextingTheme.uiDivider
        clip.addSubview(separator)

        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.alwaysBounceVertical = false
        clip.addSubview(scrollView)
        rowsStack.axis = .vertical
        rowsStack.spacing = 8
        rowsStack.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(rowsStack)

        let hug = scrollView.heightAnchor.constraint(equalTo: rowsStack.heightAnchor, constant: 20)
        // Once capped, scroll the full rows instead of compressing their text.
        hug.priority = .defaultLow
        NSLayoutConstraint.activate([
            backdrop.topAnchor.constraint(equalTo: topAnchor),
            backdrop.bottomAnchor.constraint(equalTo: bottomAnchor),
            backdrop.leadingAnchor.constraint(equalTo: leadingAnchor),
            backdrop.trailingAnchor.constraint(equalTo: trailingAnchor),
            clip.topAnchor.constraint(equalTo: card.topAnchor),
            clip.bottomAnchor.constraint(equalTo: card.bottomAnchor),
            clip.leadingAnchor.constraint(equalTo: card.leadingAnchor),
            clip.trailingAnchor.constraint(equalTo: card.trailingAnchor),
            scrollView.topAnchor.constraint(equalTo: clip.topAnchor),
            scrollView.bottomAnchor.constraint(equalTo: footer.topAnchor),
            footer.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
            footer.trailingAnchor.constraint(equalTo: clip.trailingAnchor),
            footer.bottomAnchor.constraint(equalTo: clip.bottomAnchor),
            footer.heightAnchor.constraint(equalToConstant: CCRosterStyle.rowHeight),
            separator.leadingAnchor.constraint(equalTo: clip.leadingAnchor, constant: 12),
            separator.trailingAnchor.constraint(equalTo: clip.trailingAnchor, constant: -12),
            separator.bottomAnchor.constraint(equalTo: footer.topAnchor),
            separator.heightAnchor.constraint(equalToConstant: 0.5),
            scrollView.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: clip.trailingAnchor),
            rowsStack.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor, constant: 10),
            rowsStack.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor, constant: -10),
            rowsStack.leadingAnchor.constraint(equalTo: scrollView.frameLayoutGuide.leadingAnchor, constant: 12),
            rowsStack.trailingAnchor.constraint(equalTo: scrollView.frameLayoutGuide.trailingAnchor, constant: -12),
            card.topAnchor.constraint(greaterThanOrEqualTo: safeAreaLayoutGuide.topAnchor, constant: 8),
            hug,
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    deinit { ticker?.invalidate() }

    @objc private func dismissTapped() { onDismiss?() }

    /// Cover the collapsed rail exactly; only the details extend upward.
    func attach(above panel: CCSubagentRosterPanelView, in host: UIView) {
        if superview !== host {
            removeFromSuperview()
            translatesAutoresizingMaskIntoConstraints = false
            host.addSubview(self)
            NSLayoutConstraint.activate([
                topAnchor.constraint(equalTo: host.topAnchor),
                bottomAnchor.constraint(equalTo: host.bottomAnchor),
                leadingAnchor.constraint(equalTo: host.leadingAnchor),
                trailingAnchor.constraint(equalTo: host.trailingAnchor),
            ])
        }
        NSLayoutConstraint.deactivate([cardBottom, cardLeading, cardTrailing, cardMaxHeight].compactMap { $0 })
        let anchor = panel.rail
        cardBottom = card.bottomAnchor.constraint(equalTo: anchor.bottomAnchor)
        cardLeading = card.leadingAnchor.constraint(equalTo: anchor.leadingAnchor)
        cardTrailing = card.trailingAnchor.constraint(equalTo: anchor.trailingAnchor)
        cardMaxHeight = card.heightAnchor.constraint(lessThanOrEqualTo: host.heightAnchor, multiplier: 0.55)
        NSLayoutConstraint.activate([cardBottom, cardLeading, cardTrailing, cardMaxHeight].compactMap { $0 })
    }

    func configure(agents: [CCSubagentRosterAgent]) {
        self.agents = agents
        footer.configure(agents: agents, expanded: true)
        let ids = agents.map(\.id)
        if ids != renderedIds {
            renderedIds = ids
            rowsStack.arrangedSubviews.forEach { $0.removeFromSuperview() }
            var next: [String: RowView] = [:]
            for agent in agents {
                let row = rowViews[agent.id] ?? RowView()
                next[agent.id] = row
                rowsStack.addArrangedSubview(row)
            }
            rowViews = next
        }
        let now = Date()
        for agent in agents { rowViews[agent.id]?.configure(agent, now: now) }
        updateTicker()
    }

    /// The elapsed clock ticks locally only while visible and something runs.
    private func updateTicker() {
        let needsTick = window != nil && agents.contains { $0.isRunning }
        if needsTick, ticker == nil {
            let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
            RunLoop.main.add(timer, forMode: .common)
            ticker = timer
        } else if !needsTick {
            ticker?.invalidate()
            ticker = nil
        }
    }

    private func tick() {
        let now = Date()
        for agent in agents where agent.isRunning { rowViews[agent.id]?.updateMeta(agent, now: now) }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        updateTicker()
    }

    private final class RowView: UIView {
        private let typeLabel = UILabel()
        private let title = UILabel()
        private let meta = UILabel()
        private let activity = UILabel()

        override init(frame: CGRect) {
            super.init(frame: frame)
            for label in [typeLabel, title, meta, activity] {
                label.translatesAutoresizingMaskIntoConstraints = false
                addSubview(label)
            }
            typeLabel.font = ChatPaperTypography.system(11)
            typeLabel.textColor = CCRosterStyle.secondary
            title.font = ChatPaperTypography.system(12)
            title.textColor = CCTermUI.fg
            title.numberOfLines = 0
            title.lineBreakMode = .byWordWrapping
            title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            meta.font = ChatPaperTypography.mono(10)
            meta.textColor = CCRosterStyle.secondary
            meta.textAlignment = .right
            meta.setContentHuggingPriority(.required, for: .horizontal)
            meta.setContentCompressionResistancePriority(.required, for: .horizontal)
            activity.font = ChatPaperTypography.mono(11)
            activity.textColor = CCRosterStyle.secondary
            activity.numberOfLines = 0
            activity.lineBreakMode = .byWordWrapping
            NSLayoutConstraint.activate([
                title.topAnchor.constraint(equalTo: topAnchor),
                title.leadingAnchor.constraint(equalTo: leadingAnchor),
                meta.leadingAnchor.constraint(greaterThanOrEqualTo: title.trailingAnchor, constant: 8),
                meta.trailingAnchor.constraint(equalTo: trailingAnchor),
                meta.firstBaselineAnchor.constraint(equalTo: title.firstBaselineAnchor),
                typeLabel.topAnchor.constraint(equalTo: title.bottomAnchor, constant: 2),
                typeLabel.leadingAnchor.constraint(equalTo: leadingAnchor),
                typeLabel.trailingAnchor.constraint(equalTo: trailingAnchor),
                activity.topAnchor.constraint(equalTo: typeLabel.bottomAnchor, constant: 2),
                activity.leadingAnchor.constraint(equalTo: title.leadingAnchor),
                activity.trailingAnchor.constraint(equalTo: trailingAnchor),
                activity.bottomAnchor.constraint(equalTo: bottomAnchor),
            ])
        }
        required init?(coder: NSCoder) { fatalError() }

        func configure(_ agent: CCSubagentRosterAgent, now: Date) {
            title.text = agent.description?.isEmpty == false ? agent.description
                : (agent.agentType?.isEmpty == false ? agent.agentType : L10n.CC.subagentUntitled)
            typeLabel.text = agent.description?.isEmpty == false ? agent.agentType : nil
            activity.text = agent.activity
            activity.isHidden = (agent.activity ?? "").isEmpty
            updateMeta(agent, now: now)
            isAccessibilityElement = true
            accessibilityLabel = [title.text, L10n.CC.subagentStatus(agent.status), meta.text, agent.activity]
                .compactMap { $0?.isEmpty == false ? $0 : nil }
                .joined(separator: ", ")
        }

        func updateMeta(_ agent: CCSubagentRosterAgent, now: Date) {
            let base = CCSubagentRosterPolicy.meta(agent, now: now)
            let text = agent.isRunning
                ? base
                : [L10n.CC.subagentStatus(agent.status), base].filter { !$0.isEmpty }.joined(separator: " · ")
            if meta.text != text { meta.text = text }
        }
    }
}
