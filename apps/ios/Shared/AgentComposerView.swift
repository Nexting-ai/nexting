import UIKit

final class AgentComposerView: UIView {
    let plusButton = UIButton(type: .system)
    let keyboardButton = UIButton(type: .system)
    let textView = ComposerTextView()
    let placeholderLabel = UILabel()
    let holdToTalkButton = UIButton(type: .system)
    let sendButton = UIButton(type: .system)
    let micButton = UIButton(type: .system)

    var layoutWidthDidChange: (() -> Void)?
    private var lastTextLayoutWidth: CGFloat = 0

    private(set) var textHeightConstraint: NSLayoutConstraint!
    private(set) var barHeightConstraint: NSLayoutConstraint!
    private(set) var micToSendConstraint: NSLayoutConstraint!
    private(set) var micToEdgeConstraint: NSLayoutConstraint!

    init(minTextHeight: CGFloat = 44) {
        super.init(frame: .zero)
        backgroundColor = .clear
        build(minTextHeight: minTextHeight)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func build(minTextHeight: CGFloat) {
        translatesAutoresizingMaskIntoConstraints = false
        ComposerCapsuleGlass.install(in: self)
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)

        let toolConfiguration = UIImage.SymbolConfiguration(
            pointSize: NextingTheme.composerToolIconSize, weight: .medium)

        plusButton.translatesAutoresizingMaskIntoConstraints = false
        plusButton.setImage(
            UIImage(lucide: "plus", withConfiguration: toolConfiguration),
            for: .normal)
        plusButton.tintColor = ComposerCapsuleGlass.toolInk
        plusButton.backgroundColor = .clear

        keyboardButton.translatesAutoresizingMaskIntoConstraints = false
        keyboardButton.setImage(
            UIImage(lucide: "keyboard", withConfiguration: toolConfiguration),
            for: .normal)
        keyboardButton.tintColor = NextingTheme.uiTextSecondary
        keyboardButton.backgroundColor = .clear
        keyboardButton.isHidden = true

        textView.translatesAutoresizingMaskIntoConstraints = false
        textView.font = UIFont.systemFont(ofSize: 15, weight: .regular)
        textView.textColor = NextingTheme.uiTextPrimary
        textView.backgroundColor = .clear
        textView.layer.cornerRadius = 0
        textView.textContainerInset = UIEdgeInsets(top: 9, left: 8, bottom: 9, right: 8)
        textView.isScrollEnabled = false
        textView.showsVerticalScrollIndicator = true
        textView.setContentHuggingPriority(.required, for: .vertical)
        textView.setContentCompressionResistancePriority(.required, for: .vertical)
        textView.returnKeyType = .default

        placeholderLabel.translatesAutoresizingMaskIntoConstraints = false
        placeholderLabel.font = UIFont.systemFont(ofSize: 15, weight: .regular)
        placeholderLabel.textColor = ComposerCapsuleGlass.placeholder
        textView.addSubview(placeholderLabel)

        holdToTalkButton.translatesAutoresizingMaskIntoConstraints = false
        holdToTalkButton.setTitleColor(NextingTheme.uiTextSecondary, for: .normal)
        holdToTalkButton.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        holdToTalkButton.backgroundColor = .clear
        holdToTalkButton.layer.cornerRadius = NextingTheme.radiusMD
        holdToTalkButton.isHidden = true

        sendButton.translatesAutoresizingMaskIntoConstraints = false
        sendButton.setImage(
            UIImage(lucide: "arrow.up.circle.fill", withConfiguration: toolConfiguration),
            for: .normal)
        sendButton.tintColor = NextingTheme.uiTextTertiary
        sendButton.setContentHuggingPriority(.required, for: .horizontal)
        sendButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        micButton.translatesAutoresizingMaskIntoConstraints = false
        let micConfiguration = UIImage.SymbolConfiguration(
            pointSize: NextingTheme.composerMicIconSize, weight: .medium)
        micButton.setImage(
            UIImage(lucide: "mic.fill", withConfiguration: micConfiguration),
            for: .normal)
        micButton.tintColor = ComposerCapsuleGlass.microphone
        micButton.backgroundColor = .clear
        micButton.setContentHuggingPriority(.required, for: .horizontal)
        micButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        addSubview(plusButton)
        addSubview(keyboardButton)
        addSubview(textView)
        addSubview(holdToTalkButton)
        addSubview(sendButton)
        addSubview(micButton)

        textHeightConstraint = textView.heightAnchor.constraint(equalToConstant: minTextHeight)
        barHeightConstraint = heightAnchor.constraint(
            equalToConstant: minTextHeight + NextingTheme.spacingSM * 2)

        NSLayoutConstraint.activate([

            barHeightConstraint,
            plusButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: NextingTheme.spacingLG),
            plusButton.centerYAnchor.constraint(equalTo: textView.centerYAnchor),
            plusButton.widthAnchor.constraint(equalToConstant: 34),
            plusButton.heightAnchor.constraint(equalToConstant: 34),

            keyboardButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: NextingTheme.spacingLG),
            keyboardButton.centerYAnchor.constraint(equalTo: holdToTalkButton.centerYAnchor),
            keyboardButton.widthAnchor.constraint(equalToConstant: 34),
            keyboardButton.heightAnchor.constraint(equalToConstant: 34),

            textHeightConstraint,
            textView.topAnchor.constraint(equalTo: topAnchor, constant: NextingTheme.spacingSM),
            textView.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -NextingTheme.spacingSM),
            textView.leadingAnchor.constraint(equalTo: plusButton.trailingAnchor, constant: 6),

            sendButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -NextingTheme.spacingLG),
            sendButton.centerYAnchor.constraint(equalTo: textView.centerYAnchor),
            sendButton.widthAnchor.constraint(equalToConstant: 34),
            sendButton.heightAnchor.constraint(equalToConstant: 34),

            textView.trailingAnchor.constraint(equalTo: micButton.leadingAnchor, constant: -NextingTheme.spacingSM),
            micButton.centerYAnchor.constraint(equalTo: textView.centerYAnchor),
            micButton.widthAnchor.constraint(equalToConstant: 34),
            micButton.heightAnchor.constraint(equalToConstant: 34),

            holdToTalkButton.leadingAnchor.constraint(equalTo: keyboardButton.trailingAnchor, constant: 6),
            holdToTalkButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -NextingTheme.spacingLG),
            holdToTalkButton.topAnchor.constraint(equalTo: topAnchor, constant: NextingTheme.spacingSM),
            holdToTalkButton.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -NextingTheme.spacingSM),

            placeholderLabel.leadingAnchor.constraint(equalTo: textView.leadingAnchor, constant: 12),
            placeholderLabel.topAnchor.constraint(
                equalTo: textView.topAnchor,
                constant: 9),
            placeholderLabel.trailingAnchor.constraint(
                lessThanOrEqualTo: textView.trailingAnchor,
                constant: -8),
        ])

        micToSendConstraint = micButton.trailingAnchor.constraint(
            equalTo: sendButton.leadingAnchor,
            constant: -NextingTheme.spacingSM)
        micToEdgeConstraint = micButton.trailingAnchor.constraint(
            equalTo: trailingAnchor,
            constant: -NextingTheme.spacingLG)
        micToSendConstraint.isActive = true
    }

    override var intrinsicContentSize: CGSize {
        CGSize(
            width: UIView.noIntrinsicMetric,
            height: barHeightConstraint?.constant ?? 60)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = textView.bounds.width
        guard width > 0, abs(width - lastTextLayoutWidth) > 0.5 else { return }
        lastTextLayoutWidth = width
        layoutWidthDidChange?()
    }
}
