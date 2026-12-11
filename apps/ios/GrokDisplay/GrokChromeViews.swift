import UIKit

// Production Grok Build working line (the `GrokAboveComposeBar` working row
// and `GrokBrailleSpinnerView` in the Nexting app). The
// official TUI pins `⠋ Responding... 12s` under the scrollback; on the phone
// it sits above the composer. The production session card, permission box
// and model chip belong to the production page, not to this paper.

/// What the working line shows: the official status label and when the
/// turn started (the elapsed clock counts from it).
struct GrokWorkingStatus: Equatable {
    var visible: Bool
    var label: String
    var since: Date?

    static let hidden = GrokWorkingStatus(visible: false, label: "", since: nil)
}

final class GrokWorkingStatusView: UIView {
    private let row = UIStackView()
    private let spinner = GrokBrailleSpinnerView()
    private let label = UILabel()
    private var status = GrokWorkingStatus.hidden
    private var tick: Timer?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isHidden = true
        backgroundColor = GrokTUITheme.uiBgBase
        row.axis = .horizontal
        row.alignment = .firstBaseline
        row.spacing = 8
        label.font = ChatPaperTypography.mono(13)
        label.textColor = GrokTUITheme.uiMuted
        label.numberOfLines = 1
        row.addArrangedSubview(spinner)
        row.addArrangedSubview(label)
        row.addArrangedSubview(UIView())
        row.isLayoutMarginsRelativeArrangement = true
        row.layoutMargins = UIEdgeInsets(
            top: ChatPaperTypography.spacing(6),
            left: ChatPaperTypography.spacing(12) + NextingTheme.spacingLG,
            bottom: ChatPaperTypography.spacing(6),
            right: ChatPaperTypography.spacing(12) + NextingTheme.spacingLG)
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: topAnchor),
            row.leadingAnchor.constraint(equalTo: leadingAnchor),
            row.trailingAnchor.constraint(equalTo: trailingAnchor),
            row.bottomAnchor.constraint(equalTo: bottomAnchor),
            heightAnchor.constraint(greaterThanOrEqualToConstant: CGFloat(GrokWorkingStatusPlacement.lineHeight)),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:)") }

    deinit { tick?.invalidate() }

    func configure(_ next: GrokWorkingStatus) {
        guard next != status else { return }
        status = next
        isHidden = !next.visible
        if next.visible {
            spinner.start()
            startTick()
        } else {
            spinner.stop()
            tick?.invalidate()
            tick = nil
        }
        paint()
    }

    private func paint() {
        guard status.visible else { return }
        let elapsed = status.since.map { Date().timeIntervalSince($0) } ?? 0
        let words = GrokTuiStatusPolicy.displayLabel(status.label, zh: L10n.isZh)
        label.text = "\(words)... \(GrokTuiStatusPolicy.elapsedLabel(elapsed))"
        accessibilityLabel = words
    }

    private func startTick() {
        guard tick == nil else { return }
        let timer = Timer(timeInterval: GrokTuiStatusPolicy.statusTickSeconds, repeats: true) { [weak self] _ in
            self?.paint()
        }
        RunLoop.main.add(timer, forMode: .common)
        tick = timer
    }
}

final class GrokBrailleSpinnerView: UILabel {
    private static let frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
    private var timer: Timer?
    private var index = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        font = .monospacedSystemFont(ofSize: 12, weight: .medium)
        textColor = NextingTheme.uiTextSecondary
        textAlignment = .center
        text = Self.frames[0]
        accessibilityLabel = L10n.Grok.working
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 14),
            heightAnchor.constraint(equalToConstant: 14),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func start() {
        guard timer == nil else { return }
        let timer = Timer(timeInterval: 0.08, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.index = (self.index + 1) % Self.frames.count
            self.text = Self.frames[self.index]
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    deinit { timer?.invalidate() }
}

/// Production `GrokStatusCanvas`: the paper's place before it has rows —
/// reading the session, or an empty session.
final class GrokStatusCanvas: UIView {
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let titleLabel = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = GrokTUITheme.uiBgBase
        isUserInteractionEnabled = false
        spinner.hidesWhenStopped = true
        titleLabel.font = ChatPaperTypography.system(14)
        titleLabel.textColor = NextingTheme.uiTextSecondary
        titleLabel.textAlignment = .center
        titleLabel.numberOfLines = 0
        let col = UIStackView(arrangedSubviews: [spinner, titleLabel])
        col.axis = .vertical
        col.alignment = .center
        col.spacing = 10
        col.translatesAutoresizingMaskIntoConstraints = false
        addSubview(col)
        NSLayoutConstraint.activate([
            col.centerYAnchor.constraint(equalTo: centerYAnchor),
            col.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 32),
            col.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -32),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:)") }

    /// `nil`: the paper has rows; the canvas hides.
    func configure(loading: Bool?) {
        guard let loading else { isHidden = true; spinner.stopAnimating(); return }
        isHidden = false
        if loading { spinner.startAnimating() } else { spinner.stopAnimating() }
        titleLabel.text = loading
            ? (L10n.isZh ? "正在读取会话…" : "Reading this session…")
            : (L10n.isZh ? "这段会话还没有消息" : "This session doesn't have any messages yet")
    }
}
