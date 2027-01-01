import UIKit

/// Antigravity's terminal colors, darkened on light paper so text stays legible.
enum AntigravityTheme {
    static let blue = NextingTheme.adaptiveUIColor(0x245DBC, 0x79ABFF)
    static let verb = NextingTheme.adaptiveUIColor(0x8A6100, 0xE2BC75)
    static let done = NextingTheme.adaptiveUIColor(0x3F7F3E, 0x99CAAA)
    static let failed = CCTermUI.red
    static let codeSize: CGFloat = 13
}

/// The person's message as the terminal prints it: a rule, then "> message" in
/// bold blue. Receipts, folding and full-text selection match the other papers.
final class AntigravityUserCell: CCBaseCell {
    private let rule = UIView()
    private let prompt = UILabel()
    private let textView = CCTranscriptTextView()
    private let receipt = OutgoingMessageReceiptView()
    private let fold = UIButton(type: .system)
    private var foldHeight: NSLayoutConstraint!
    private var onToggle: (() -> Void)?
    private static let previewLines = 12
    private static let previewChars = 800

    override init(frame: CGRect) {
        super.init(frame: frame)
        rule.backgroundColor = CCTermUI.hairline
        prompt.text = ">"
        prompt.textColor = AntigravityTheme.blue
        prompt.isAccessibilityElement = false
        prompt.setContentHuggingPriority(.required, for: .horizontal)
        prompt.setContentCompressionResistancePriority(.required, for: .horizontal)
        configureTextView(textView)
        textView.textColor = AntigravityTheme.blue
        textView.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        textView.clipsToBounds = true
        fold.contentHorizontalAlignment = .leading
        fold.setTitleColor(CCTermUI.dim, for: .normal)
        fold.setContentCompressionResistancePriority(.required, for: .vertical)
        fold.addTarget(self, action: #selector(toggle), for: .touchUpInside)
        for view in [rule, prompt, textView, fold] {
            view.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(view)
        }
        foldHeight = fold.heightAnchor.constraint(equalToConstant: 0)
        NSLayoutConstraint.activate([
            rule.topAnchor.constraint(equalTo: contentView.topAnchor),
            rule.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            rule.heightAnchor.constraint(equalToConstant: 1),
            prompt.topAnchor.constraint(equalTo: rule.bottomAnchor, constant: 10),
            prompt.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            textView.topAnchor.constraint(equalTo: prompt.topAnchor),
            textView.leadingAnchor.constraint(equalTo: prompt.trailingAnchor, constant: 8),
            textView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            fold.topAnchor.constraint(equalTo: textView.bottomAnchor),
            fold.leadingAnchor.constraint(equalTo: textView.leadingAnchor),
            fold.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            fold.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            foldHeight,
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(text: String, sentAt: Date?, delivered: Bool, expanded: Bool, onToggle: (() -> Void)?) {
        self.onToggle = onToggle
        // Applied on every pass: a reused cell must follow the reading size.
        prompt.font = ChatPaperTypography.mono(AntigravityTheme.codeSize, weight: .bold)
        textView.font = ChatPaperTypography.mono(AntigravityTheme.codeSize, weight: .bold)
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        let long = lines.count > Self.previewLines || text.count > Self.previewChars
        textView.text = long && !expanded
            ? String(lines.prefix(Self.previewLines).joined(separator: "\n").prefix(Self.previewChars)) + "…"
            : (text.isEmpty ? " " : text)
        textView.textColor = AntigravityTheme.blue
        receipt.update(OutgoingMessageReceipt(sentAt: sentAt, confirmed: delivered), in: textView)
        fold.isHidden = !long
        foldHeight.constant = long ? 32 : 0
        fold.titleLabel?.font = ChatPaperTypography.mono(11)
        fold.setTitle(!long ? nil : expanded ? (L10n.isZh ? "▾ 收起" : "▾ collapse") : (L10n.isZh ? "▸ 展开全部" : "▸ show all"), for: .normal)
    }

    @objc private func toggle() { onToggle?() }
    override func prepareForReuse() { super.prepareForReuse(); onToggle = nil }
}

/// One tool step as a terminal line: a status dot, the verb, then what it
/// touched. The whole line opens the exact input.
final class AntigravityToolCell: CCBaseCell {
    private let dot = UIView()
    private let spinner = CCSpinnerLabel()
    private let label = UILabel()
    private let button = UIButton(type: .system)
    /// Centers the dot on the first line, also when the step wraps.
    private var dotCenter: NSLayoutConstraint!
    private var onToggle: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        dot.layer.cornerRadius = 3.5
        spinner.textColor = AntigravityTheme.verb
        spinner.isAccessibilityElement = false
        label.isAccessibilityElement = false
        // A one-line row is taller than its text. Keep the label at text height so
        // the dot's offset from its top still lands on the first line.
        label.setContentHuggingPriority(.required, for: .vertical)
        button.addTarget(self, action: #selector(toggle), for: .touchUpInside)
        for view in [dot, spinner, label, button] {
            view.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(view)
        }
        dotCenter = dot.centerYAnchor.constraint(equalTo: label.topAnchor)
        NSLayoutConstraint.activate([
            dot.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            dotCenter,
            dot.widthAnchor.constraint(equalToConstant: 7),
            dot.heightAnchor.constraint(equalToConstant: 7),
            spinner.leadingAnchor.constraint(equalTo: dot.leadingAnchor),
            spinner.centerYAnchor.constraint(equalTo: dot.centerYAnchor),
            label.topAnchor.constraint(greaterThanOrEqualTo: contentView.topAnchor, constant: 3),
            label.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            label.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            label.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            label.bottomAnchor.constraint(lessThanOrEqualTo: contentView.bottomAnchor, constant: -3),
            button.topAnchor.constraint(equalTo: contentView.topAnchor),
            button.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            button.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            button.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    /// `title` is `AntigravityToolPresentation.Line.text`; `status` is the wire
    /// status or, when a permission decided it, the note shown under the line.
    func configure(title: String, input: String, status: String, expanded: Bool, onToggle: (() -> Void)?) {
        self.onToggle = onToggle
        let running = status == "in_progress" || status == "running"
        dot.backgroundColor = status == "completed" ? AntigravityTheme.done : status == "failed" ? AntigravityTheme.failed : CCTermUI.dim
        dot.isHidden = running
        spinner.font = ChatPaperTypography.mono(11, weight: .bold)
        spinner.isHidden = !running
        spinner.isAnimating = running

        let size = AntigravityTheme.codeSize
        dotCenter.constant = ceil(ChatPaperTypography.mono(size, weight: .bold).lineHeight / 2)
        let body = NSMutableAttributedString()
        let verbEnd = title.firstIndex(of: " ") ?? title.endIndex
        body.append(NSAttributedString(string: String(title[..<verbEnd]), attributes: [
            .font: ChatPaperTypography.mono(size, weight: .bold), .foregroundColor: AntigravityTheme.verb]))
        let rest = title[verbEnd...], argument = rest.firstIndex(of: "(") ?? rest.endIndex
        body.append(NSAttributedString(string: String(rest[..<argument]), attributes: [
            .font: ChatPaperTypography.mono(size), .foregroundColor: CCTermUI.fgBright]))
        let tail = String(rest[argument...])
        body.append(NSAttributedString(string: expanded ? tail : tail.replacingOccurrences(of: "\n", with: " "), attributes: [
            .font: ChatPaperTypography.mono(size), .foregroundColor: CCTermUI.fg]))
        if expanded, !input.isEmpty {
            body.append(NSAttributedString(string: "\n" + input, attributes: [
                .font: ChatPaperTypography.mono(12), .foregroundColor: CCTermUI.fg]))
        }
        label.attributedText = body
        label.numberOfLines = expanded ? 0 : 2
        label.lineBreakMode = expanded ? .byWordWrapping : .byTruncatingTail

        button.isUserInteractionEnabled = !input.isEmpty
        button.accessibilityLabel = title
        button.accessibilityValue = running ? (L10n.isZh ? "执行中" : "Running")
            : status == "completed" ? (L10n.isZh ? "已完成" : "Completed")
            : status == "failed" ? (L10n.isZh ? "执行失败" : "Failed") : status
        button.accessibilityHint = input.isEmpty ? nil : expanded
            ? (L10n.isZh ? "收起输入" : "Hides the input") : (L10n.isZh ? "查看完整输入" : "Shows the full input")
    }

    @objc private func toggle() { onToggle?() }
    override func prepareForReuse() { super.prepareForReuse(); spinner.isAnimating = false; onToggle = nil }
}
