import UIKit

enum CodexTUITheme {
    static let bg = NextingTheme.uiPaper
    static let rowBg = NextingTheme.adaptiveUIColor(0xF4F4F4, 0x26292E)
    static let fg = NextingTheme.adaptiveUIColor(0x1F2329, 0xE8E9EC)
    static let dim = NextingTheme.adaptiveUIColor(0x777B82, 0xA8AEB8)
    static let faint = NextingTheme.adaptiveUIColor(0xA0A3A8, 0x969DA9)
    static let separator = NextingTheme.adaptiveUIColor(0xDDDFE3, 0x393D45)
    static let cardBorder = NextingTheme.adaptiveUIColor(0xE7E7E9, 0x393D45)
    static let accent = NextingTheme.adaptiveUIColor(0x005F87, 0x8BC9E0)
    static let green = NextingTheme.adaptiveUIColor(0x137B35, 0x99CAAA)
    static let red = NextingTheme.adaptiveUIColor(0xC01B1B, 0xFFAAA2)
    static let yellow = NextingTheme.adaptiveUIColor(0x9A6A00, 0xE2BC75)

    /// UNSCALED mono for markdown base drafts only — the draft is scaled once
    /// by `ChatPaperTypography.applying` on the way out. Leaf (on-paper) fonts
    /// must use `ChatPaperTypography.mono` instead; using this one there
    /// skips the 标准/大/超大 level, using it in a draft double-scales.
    static func draftMono(_ size: CGFloat, _ weight: UIFont.Weight = .regular) -> UIFont {
        .monospacedSystemFont(ofSize: size, weight: weight)
    }
}

private let codexBodySize: CGFloat = 12.5
private let codexAssistantBodySize: CGFloat = 14.5
private let codexAssistantCodeSize: CGFloat = 14.0

private func configureCodexTextView(_ tv: UITextView, selectable: Bool = true) {
    tv.isScrollEnabled = false
    tv.isEditable = false
    tv.isSelectable = selectable
    tv.backgroundColor = .clear
    tv.textContainerInset = .zero
    tv.textContainer.lineFragmentPadding = 0
    tv.dataDetectorTypes = []
    tv.translatesAutoresizingMaskIntoConstraints = false
    (tv as? CodexTranscriptTextView)?.installTranscriptGesturesIfNeeded()
}

final class CodexSpinnerLabel: UILabel {
    static let dotPulse = ["•", "◦"]

    var glyphs: [String] = CodexSpinnerLabel.dotPulse {
        didSet { text = glyphs.first }
    }
    var onSecondTick: (() -> Void)?

    private var displayLink: CADisplayLink?
    private var frameIndex = 0
    private var lastTick: CFTimeInterval = 0
    private var lastSecondTick: CFTimeInterval = 0

    var isAnimating = false {
        didSet {
            guard isAnimating != oldValue else { return }
            if isAnimating { start() } else { stop() }
        }
    }

    private func start() {
        guard displayLink == nil, window != nil else { return }
        lastTick = CACurrentMediaTime()
        lastSecondTick = lastTick
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stop() {
        displayLink?.invalidate()
        displayLink = nil
        frameIndex = 0
        text = glyphs.first
    }

    @objc private func tick() {
        let now = CACurrentMediaTime()
        if now - lastTick >= 0.09 {
            lastTick = now
            frameIndex &+= 1
            text = glyphs[frameIndex % glyphs.count]
        }
        if now - lastSecondTick >= 1.0 {
            lastSecondTick = now
            onSecondTick?()
        }
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        if newWindow == nil {
            displayLink?.invalidate()
            displayLink = nil
        } else if isAnimating, displayLink == nil {
            start()
        }
    }
}

/// Official Codex light: the line stays fully visible; a thin white halo
/// sweeps left→right quickly, then rests. Used for Confirming / live work.
final class CodexShimmerLabel: UILabel {
    private let highlightLabel = UILabel()
    private let sweep = CAGradientLayer()
    private var shimmering = false
    private var sweepWidth: CGFloat = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        highlightLabel.numberOfLines = 0
        highlightLabel.isUserInteractionEnabled = false
        addSubview(highlightLabel)
        sweep.colors = [
            UIColor.white.withAlphaComponent(0).cgColor,
            UIColor.white.withAlphaComponent(0.92).cgColor,
            UIColor.white.withAlphaComponent(0).cgColor,
        ]
        sweep.startPoint = CGPoint(x: 0, y: 0.5)
        sweep.endPoint = CGPoint(x: 1, y: 0.5)
        sweep.locations = [0, 0.5, 1]
        highlightLabel.layer.mask = sweep
        highlightLabel.isHidden = true
    }

    required init?(coder: NSCoder) { fatalError() }

    override var attributedText: NSAttributedString? {
        didSet { syncHighlight() }
    }

    override var numberOfLines: Int {
        didSet { highlightLabel.numberOfLines = numberOfLines }
    }

    var isShimmering: Bool {
        get { shimmering }
        set {
            guard shimmering != newValue else { return }
            shimmering = newValue
            highlightLabel.isHidden = !newValue
            if newValue { start() } else { stop() }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        highlightLabel.frame = bounds
        let band = max(bounds.width * 0.72, 96)
        sweep.frame = CGRect(x: -band, y: 0, width: band, height: bounds.height)
        if shimmering, sweep.animation(forKey: "codex-shimmer") == nil || sweepWidth != bounds.width {
            start()
        }
    }

    private func syncHighlight() {
        guard let source = attributedText else {
            highlightLabel.attributedText = nil
            return
        }
        let copy = NSMutableAttributedString(attributedString: source)
        let full = NSRange(location: 0, length: copy.length)
        copy.addAttribute(.foregroundColor, value: UIColor.white, range: full)
        highlightLabel.attributedText = copy
    }

    private func start() {
        guard window != nil, bounds.width > 0 else { return }
        highlightLabel.isHidden = false
        sweepWidth = bounds.width
        sweep.removeAnimation(forKey: "codex-shimmer")
        let travel = bounds.width + sweep.bounds.width
        let sweepAnim = CABasicAnimation(keyPath: "transform.translation.x")
        sweepAnim.fromValue = 0
        sweepAnim.toValue = travel
        sweepAnim.duration = 1.15
        sweepAnim.timingFunction = CAMediaTimingFunction(name: .easeIn)
        let group = CAAnimationGroup()
        group.animations = [sweepAnim]
        group.duration = 1.8
        group.repeatCount = .infinity
        sweep.add(group, forKey: "codex-shimmer")
    }

    private func stop() {
        sweep.removeAnimation(forKey: "codex-shimmer")
        highlightLabel.isHidden = true
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        if newWindow == nil { stop() }
        else if shimmering { start() }
    }
}

/// One persistent work region. Its lifetime is the observed turn, never a
/// transcript cell, changing summary, scroll position or compose draft.
final class CodexPersistentWorkView: UIView {
    private let label = CodexShimmerLabel()
    private var status = CodexTurnWorkStatus(visible: false, animating: false, title: "")
    private var appActive = UIApplication.shared.applicationState == .active

    override init(frame: CGRect) {
        super.init(frame: frame)
        isHidden = true
        label.numberOfLines = 2
        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: NextingTheme.spacingLG),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -NextingTheme.spacingLG),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 8),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -8),
        ])
        for name in [UIApplication.didBecomeActiveNotification, UIApplication.willResignActiveNotification,
                     UIAccessibility.reduceMotionStatusDidChangeNotification, ChatTextScalePolicy.didChangeNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(environmentChanged(_:)), name: name, object: nil)
        }
    }

    required init?(coder: NSCoder) { super.init(coder: coder) }
    deinit { NotificationCenter.default.removeObserver(self) }

    func configure(_ next: CodexTurnWorkStatus) {
        guard next != status else { return }
        status = next
        isHidden = !next.visible
        refreshAppearance()
    }

    @objc private func environmentChanged(_ note: Notification) {
        if note.name == UIApplication.willResignActiveNotification { appActive = false }
        if note.name == UIApplication.didBecomeActiveNotification { appActive = true }
        refreshAppearance()
    }

    private func refreshAppearance() {
        let text = NSMutableAttributedString()
        if status.animating {
            text.append(NSAttributedString(string: "•••  ", attributes: [
                .font: UIFont.systemFont(ofSize: 10, weight: .medium),
                .foregroundColor: UIColor { traits in traits.userInterfaceStyle == .dark
                    ? UIColor(red: 166/255, green: 200/255, blue: 190/255, alpha: 1) : .secondaryLabel },
            ]))
        }
        text.append(NSAttributedString(string: status.title, attributes: [
            .font: ChatPaperTypography.system(13), .foregroundColor: CodexTUITheme.dim,
        ]))
        if label.attributedText != text { label.attributedText = text }
        label.isShimmering = status.visible && status.animating && window != nil
            && appActive && !UIAccessibility.isReduceMotionEnabled
        accessibilityLabel = status.title
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        refreshAppearance()
    }
}

enum CodexMarkdownNSRenderer {
    /// The Codex-styled result was re-derived on every cell configure AND every
    /// offscreen size pass — the full `enumerateAttributes` remap ran twice per
    /// frame for the streaming block. Cache the finished attributed string
    /// (keyed by text + streaming flag) so committed blocks render once and a
    /// growing one only re-derives when its text actually changes. Main-thread
    /// only (cell configure), so no lock — mirror that if ever moved off-main.
    private static let cache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.countLimit = 300
        c.totalCostLimit = 12 * 1024 * 1024
        return c
    }()

    static func render(_ markdown: String, isStreaming: Bool) -> NSAttributedString {
        let key = "\(isStreaming ? "1" : "0")\u{1}\(markdown)" as NSString
        if let hit = cache.object(forKey: key) { return ChatPaperTypography.applying(hit) }

        let source = PaperMarkdownRenderer.codex.render(markdown, isStreaming: isStreaming)
        let out = NSMutableAttributedString(attributedString: source)
        let full = NSRange(location: 0, length: out.length)

        out.enumerateAttributes(in: full) { attrs, range, _ in
            var replacement: [NSAttributedString.Key: Any] = [:]
            let isLink = attrs[.link] != nil
            let isCode = attrs[.backgroundColor] != nil

            if let font = attrs[.font] as? UIFont {
                replacement[.font] = mappedFont(from: font, isCode: isCode)
            } else {
                replacement[.font] = UIFont.systemFont(ofSize: codexAssistantBodySize, weight: .regular)
            }

            replacement[.foregroundColor] = isLink ? CodexTUITheme.accent : CodexTUITheme.fg
            if isLink {
                replacement[.underlineStyle] = NSUnderlineStyle.single.rawValue
            }
            if isCode {
                replacement[.backgroundColor] = CodexTUITheme.rowBg
            }
            replacement[.paragraphStyle] = paragraphStyle(from: attrs[.paragraphStyle] as? NSParagraphStyle)
            out.addAttributes(replacement, range: range)
        }

        if isStreaming {
            out.append(NSAttributedString(string: " ▌", attributes: [
                .font: UIFont.systemFont(ofSize: codexAssistantBodySize, weight: .regular),
                .foregroundColor: CodexTUITheme.dim,
            ]))
        }

        let frozen = NSAttributedString(attributedString: out)
        cache.setObject(frozen, forKey: key)
        return ChatPaperTypography.applying(frozen)
    }

    static func purgeCachedRenders() {
        cache.removeAllObjects()
    }

    private static func mappedFont(from font: UIFont, isCode: Bool) -> UIFont {
        if isCode {
            return CodexTUITheme.draftMono(codexAssistantCodeSize, .regular)
        }

        let traits = font.fontDescriptor.symbolicTraits
        let weight: UIFont.Weight = traits.contains(.traitBold) ? .semibold : .regular
        let base = UIFont.systemFont(ofSize: codexAssistantBodySize, weight: weight)
        guard traits.contains(.traitItalic),
              let desc = base.fontDescriptor.withSymbolicTraits(.traitItalic) else {
            return base
        }
        return UIFont(descriptor: desc, size: codexAssistantBodySize)
    }

    private static func paragraphStyle(from source: NSParagraphStyle?) -> NSParagraphStyle {
        let para = (source?.mutableCopy() as? NSMutableParagraphStyle) ?? NSMutableParagraphStyle()
        para.lineSpacing = max(para.lineSpacing, 3)
        para.paragraphSpacing = max(para.paragraphSpacing, 7)
        return para
    }
}

private final class CodexTranscriptTextView: UITextView, UIEditMenuInteractionDelegate, TranscriptOwnsCopyMenu {
    private var didInstallGestures = false
    private var editMenuInteraction: UIEditMenuInteraction?
    /// Full text materialized ONCE per long-press (an assistant reply can be
    /// MB-scale) — the menu delegate and both actions read this snapshot.
    private var pendingMenuPayload = ""

    override var canBecomeFirstResponder: Bool { false }

    func installTranscriptGesturesIfNeeded() {
        guard !didInstallGestures else { return }
        didInstallGestures = true

        let tap = UITapGestureRecognizer(target: self, action: #selector(handleTranscriptTap(_:)))
        tap.cancelsTouchesInView = false
        addGestureRecognizer(tap)

        let longPress = UILongPressGestureRecognizer(target: self, action: #selector(handleTranscriptLongPress(_:)))
        addGestureRecognizer(longPress)

        let menu = UIEditMenuInteraction(delegate: self)
        addInteraction(menu)
        editMenuInteraction = menu
    }

    func localhostAccessibilityElements(in container: UIView) -> [UIAccessibilityElement]? {
        guard let text = attributedText else { return nil }
        let fullRange = NSRange(location: 0, length: text.length)
        var hasLocalhostLink = false
        text.enumerateAttribute(.link, in: fullRange) { value, _, stop in
            guard let url = value as? URL, CodexLinkPolicy.isLoopbackLink(url) else { return }
            hasLocalhostLink = true
            stop.pointee = true
        }
        guard hasLocalhostLink else { return nil }

        let string = text.string as NSString
        var elements: [UIAccessibilityElement] = []
        text.enumerateAttribute(.link, in: fullRange) { value, range, _ in
            let label = string.substring(with: range)
            guard label.contains(where: { !$0.isWhitespace }) else { return }
            let element = UIAccessibilityElement(accessibilityContainer: container)
            element.accessibilityLabel = label
            element.accessibilityFrameBlock = { [weak self] in
                self?.accessibilityFrame(for: range) ?? .zero
            }
            if let url = value as? URL {
                element.accessibilityTraits = .link
                element.accessibilityActivateBlock = { [weak self] in
                    guard let self, self.window != nil, self.attributedText == text else { return false }
                    self.activateLink(url)
                    return true
                }
            } else {
                element.accessibilityTraits = .staticText
            }
            elements.append(element)
        }
        return elements
    }

    private func accessibilityFrame(for range: NSRange) -> CGRect {
        guard NSMaxRange(range) <= attributedText.length else { return .zero }
        layoutManager.ensureLayout(for: textContainer)
        let glyphs = layoutManager.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        let rect = layoutManager.boundingRect(forGlyphRange: glyphs, in: textContainer)
            .offsetBy(dx: textContainerInset.left, dy: textContainerInset.top)
        return UIAccessibility.convertToScreenCoordinates(rect, in: self)
    }

    @objc private func handleTranscriptTap(_ gesture: UITapGestureRecognizer) {
        guard gesture.state == .ended else { return }
        let point = gesture.location(in: self)
        guard let url = linkURL(at: point) else { return }
        activateLink(url)
    }

    private func activateLink(_ url: URL) {
        if let code = PaperMarkdownRenderer.codex.codeBlockContent(for: url) {
            copy(code)
            return
        }

        openOrCopy(url)
    }

    @objc private func handleTranscriptLongPress(_ gesture: UILongPressGestureRecognizer) {
        guard gesture.state == .began else { return }
        let payload = TranscriptCopyInteraction.sourceText(from: self) ?? attributedText?.string ?? text ?? ""
        guard payload.contains(where: { !$0.isWhitespace }) else { return }
        pendingMenuPayload = payload
        // 复制 / 引用 menu at the press point. Both actions are custom (the view
        // never becomes first responder, so system-suggested items don't apply).
        editMenuInteraction?.presentEditMenu(with: UIEditMenuConfiguration(
            identifier: nil,
            sourcePoint: gesture.location(in: self)))
    }

    func editMenuInteraction(
        _ interaction: UIEditMenuInteraction,
        menuFor configuration: UIEditMenuConfiguration,
        suggestedActions: [UIMenuElement]
    ) -> UIMenu? {
        let payload = pendingMenuPayload
        guard !payload.isEmpty else { return nil }
        let copyAction = UIAction(title: L10n.Codex.copyAction) { [weak self] _ in
            self?.copy(payload)
        }
        let quote = sequence(first: superview, next: { $0?.superview })
            .compactMap { $0 as? (UIView & TranscriptQuoteReceiving) }.first?.onQuoteText
        let quoteAction = UIAction(title: L10n.Codex.quoteAction) { _ in quote?(payload) }
        var actions: [UIMenuElement] = [copyAction, quoteAction]
        if let owner = sequence(first: superview, next: { $0?.superview })
            .compactMap({ $0 as? (UIView & TranscriptTextReading) }).first,
           let read = owner.onReadTranscriptText {
            let fullText = owner.transcriptSourceText ?? payload
            actions.append(UIAction(title: L10n.Chat.selectText) { _ in read(fullText) })
        }
        return UIMenu(children: actions)
    }

    private func linkURL(at point: CGPoint) -> URL? {
        guard attributedText.length > 0 else { return nil }
        layoutManager.ensureLayout(for: textContainer)

        var textPoint = point
        textPoint.x -= textContainerInset.left
        textPoint.y -= textContainerInset.top

        let glyphIndex = layoutManager.glyphIndex(
            for: textPoint,
            in: textContainer,
            fractionOfDistanceThroughGlyph: nil
        )
        guard glyphIndex < layoutManager.numberOfGlyphs else { return nil }
        let glyphRect = layoutManager.boundingRect(
            forGlyphRange: NSRange(location: glyphIndex, length: 1),
            in: textContainer
        )
        guard glyphRect.insetBy(dx: -8, dy: -8).contains(textPoint) else { return nil }

        let charIndex = layoutManager.characterIndexForGlyph(at: glyphIndex)
        guard charIndex < attributedText.length else { return nil }
        return attributedText.attribute(.link, at: charIndex, effectiveRange: nil) as? URL
    }

    private func openOrCopy(_ url: URL) {
        // A link to the computer's own loopback address or a file on the
        // computer means nothing on the phone: it is copied, never opened.
        if url.isFileURL || CodexLinkPolicy.isLoopbackLink(url) {
            copy(url.isFileURL ? url.path : url.absoluteString)
            return
        }
        if let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https" {
            UIApplication.shared.open(url, options: [:]) { [weak self] ok in
                guard !ok else { return }
                self?.copy(url.isFileURL ? url.path : url.absoluteString)
            }
            return
        }

        copy(url.path.isEmpty ? url.absoluteString : url.path)
    }

    private func copy(_ value: String) {
        UIPasteboard.general.string = value
        flashCopied()
    }

    private func flashCopied() {
        let original = backgroundColor
        backgroundColor = NextingTheme.uiTextPrimary.withAlphaComponent(0.06)
        UIView.animate(withDuration: 0.25) {
            self.backgroundColor = original
        }
    }
}

private final class CodexFileReferenceCardView: UIControl {
    private let iconBox = UIView()
    private let iconView = UIImageView()
    private let titleLabel = UILabel()
    private let subtitleLabel = UILabel()
    private let openButton = UIButton(type: .system)
    private var reference: CodexFileReferenceDisplay?
    private var onOpen: ((CodexFileReferenceDisplay) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        backgroundColor = NextingTheme.uiSurface
        layer.cornerRadius = 14
        layer.borderWidth = 1
        nextingBorderColor(CodexTUITheme.cardBorder)
        translatesAutoresizingMaskIntoConstraints = false
        addTarget(self, action: #selector(openTapped), for: .touchUpInside)

        iconBox.translatesAutoresizingMaskIntoConstraints = false
        iconBox.backgroundColor = CodexTUITheme.rowBg
        iconBox.layer.cornerRadius = 10
        iconBox.isUserInteractionEnabled = false
        addSubview(iconBox)

        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.image = UIImage(lucide: "doc.text")
        iconView.tintColor = CodexTUITheme.dim
        iconView.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 20, weight: .medium)
        iconView.contentMode = .scaleAspectFit
        iconBox.addSubview(iconView)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = ChatPaperTypography.system(16.5, weight: .semibold)
        titleLabel.textColor = CodexTUITheme.fg
        titleLabel.numberOfLines = 1
        titleLabel.lineBreakMode = .byTruncatingMiddle
        titleLabel.isUserInteractionEnabled = false
        addSubview(titleLabel)

        subtitleLabel.translatesAutoresizingMaskIntoConstraints = false
        subtitleLabel.font = ChatPaperTypography.system(14, weight: .regular)
        subtitleLabel.textColor = CodexTUITheme.dim
        subtitleLabel.numberOfLines = 1
        subtitleLabel.isUserInteractionEnabled = false
        addSubview(subtitleLabel)

        var config = UIButton.Configuration.plain()
        config.contentInsets = ChatPaperTypography.insets(top: 7, leading: 12, bottom: 7, trailing: 10)
        config.image = UIImage(lucide: "chevron.right")
        config.imagePlacement = .trailing
        config.imagePadding = 6
        config.baseForegroundColor = CodexTUITheme.fg
        openButton.configuration = config
        openButton.titleLabel?.font = ChatPaperTypography.system(15, weight: .semibold)
        openButton.backgroundColor = NextingTheme.uiSurface
        openButton.layer.cornerRadius = 10
        openButton.layer.borderWidth = 1
        openButton.nextingBorderColor(CodexTUITheme.cardBorder)
        openButton.translatesAutoresizingMaskIntoConstraints = false
        openButton.addTarget(self, action: #selector(openTapped), for: .touchUpInside)
        addSubview(openButton)

        NSLayoutConstraint.activate([
            heightAnchor.constraint(greaterThanOrEqualToConstant: 72),

            iconBox.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            iconBox.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconBox.widthAnchor.constraint(equalToConstant: 48),
            iconBox.heightAnchor.constraint(equalToConstant: 48),

            iconView.centerXAnchor.constraint(equalTo: iconBox.centerXAnchor),
            iconView.centerYAnchor.constraint(equalTo: iconBox.centerYAnchor),

            openButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
            openButton.centerYAnchor.constraint(equalTo: centerYAnchor),
            openButton.heightAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(38)),
            openButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 88),

            titleLabel.leadingAnchor.constraint(equalTo: iconBox.trailingAnchor, constant: 14),
            titleLabel.topAnchor.constraint(equalTo: topAnchor, constant: 16),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: openButton.leadingAnchor, constant: -12),

            subtitleLabel.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            subtitleLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 3),
            subtitleLabel.trailingAnchor.constraint(lessThanOrEqualTo: openButton.leadingAnchor, constant: -12),
            subtitleLabel.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor, constant: -14),
        ])
    }

    func configure(_ reference: CodexFileReferenceDisplay, onOpen: ((CodexFileReferenceDisplay) -> Void)?) {
        self.reference = reference
        self.onOpen = onOpen
        titleLabel.text = reference.title
        subtitleLabel.text = reference.subtitle
        var config = openButton.configuration ?? .plain()
        config.title = reference.openTitle
        openButton.configuration = config
    }

    @objc private func openTapped() {
        guard let reference else { return }
        if let onOpen {
            onOpen(reference)
            return
        }

        copyTarget(reference.target)
    }

    private func copyTarget(_ value: String) {
        UIPasteboard.general.string = value
        let original = backgroundColor
        backgroundColor = CodexTUITheme.rowBg
        UIView.animate(withDuration: 0.25) {
            self.backgroundColor = original
        }
    }
}

protocol CodexHeightCaching: AnyObject {
    func codexCachedHeight(for id: String) -> CGFloat?
    func codexSetCachedHeight(_ height: CGFloat, for id: String)
}

class CodexBaseCell: UICollectionViewCell {
    var cacheId: String?

    override init(frame: CGRect) {
        // Install the paper-scale hook before any subclass setupUI reads the
        // file-change policy constants (see CodexTranscriptPresentationPolicy).
        super.init(frame: frame)
        contentView.transform = CGAffineTransform(scaleX: 1, y: -1)
        backgroundColor = .clear
        contentView.backgroundColor = .clear
    }
    required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        cacheId = nil
        TranscriptCopyInteraction.clear(on: contentView)
    }

    private func collectionWidth(_ layoutAttributes: UICollectionViewLayoutAttributes) -> CGFloat {
        if let cv = superview as? UICollectionView,
           let layout = cv.collectionViewLayout as? UICollectionViewFlowLayout {
            return cv.bounds.width - layout.sectionInset.left - layout.sectionInset.right
        }
        return layoutAttributes.frame.width
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let attrs = super.preferredLayoutAttributesFitting(layoutAttributes)
        let width = collectionWidth(layoutAttributes)
        let host = sequence(first: superview, next: { $0?.superview })
            .compactMap { $0 as? CodexHeightCaching }.first
        if let host, let id = cacheId {
            if let cached = host.codexCachedHeight(for: id) {
                attrs.frame.size = CGSize(width: width, height: cached)
                return attrs
            }
            let height = measuredHeight(width)
            host.codexSetCachedHeight(height, for: id)
            attrs.frame.size = CGSize(width: width, height: height)
            return attrs
        }
        attrs.frame.size = CGSize(width: width, height: measuredHeight(width))
        return attrs
    }

    private func measuredHeight(_ width: CGFloat) -> CGFloat {
        contentView.systemLayoutSizeFitting(
            CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required,
            verticalFittingPriority: .fittingSizeLevel
        ).height
    }
}

final class CodexUserCell: CodexBaseCell {
    static let reuseId = "CodexUserCell"

    private let bubbleView = UIView()
    /// Async answers: each quoted question (one dim line) above its answer,
    /// as Codex Desktop renders them. Empty for ordinary messages.
    private let quoteStack = UIStackView()
    private let quotedReceipt = OutgoingMessageReceiptView()
    private let textView = TranscriptCopyTextView()
    private let messageReceipt = OutgoingMessageReceiptView()
    private var textZeroHeight: NSLayoutConstraint!
    private let expandButton = UIButton(type: .system)
    private let sendingSpinner: UIActivityIndicatorView = {
        let spinner = UIActivityIndicatorView(style: .medium)
        spinner.color = .secondaryLabel
        spinner.hidesWhenStopped = true
        spinner.translatesAutoresizingMaskIntoConstraints = false
        return spinner
    }()
    private let discardButton = UIButton(type: .system)
    private let deliveryStatusView = UIView()
    private let deliveryStack = UIStackView()
    private let deliveryHeaderStack = UIStackView()
    private let deliveryIcon = UIImageView()
    private let deliverySpinner = UIActivityIndicatorView(style: .medium)
    private let deliveryTitleLabel = UILabel()
    private let deliveryBodyLabel = UILabel()
    private let deliveryActionsStack = UIStackView()
    private let retryButton = UIButton(type: .system)
    private let checkDeliveryButton = UIButton(type: .system)
    private let deliveryDetailsButton = UIButton(type: .system)
    private let deliveryDetailsLabel = UILabel()
    private var deliveryZeroHeight: NSLayoutConstraint!
    private var deliveryStackTop: NSLayoutConstraint!
    private var deliveryStackBottom: NSLayoutConstraint!
    private var deliveryTopSpacing: NSLayoutConstraint!
    private var expandZeroHeight: NSLayoutConstraint!
    private var onRetry: (() -> Void)?
    private var onDiscard: (() -> Void)?
    private var onToggle: (() -> Void)?
    private var onCheckDelivery: (() -> Void)?
    private var onToggleDeliveryDetails: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        contentView.backgroundColor = .clear

        bubbleView.translatesAutoresizingMaskIntoConstraints = false
        bubbleView.backgroundColor = CodexTUITheme.rowBg
        bubbleView.layer.cornerRadius = 20
        bubbleView.layer.masksToBounds = true
        contentView.addSubview(bubbleView)
        sendingSpinner.accessibilityLabel = L10n.Codex.deliveryAccessibilityConfirming
        contentView.addSubview(sendingSpinner)

        quoteStack.axis = .vertical
        quoteStack.alignment = .fill
        quoteStack.translatesAutoresizingMaskIntoConstraints = false
        bubbleView.addSubview(quoteStack)

        configureCodexTextView(textView, selectable: false)
        textView.font = ChatPaperTypography.system(16.5, weight: .semibold)
        textView.textColor = CodexTUITheme.fg
        bubbleView.addSubview(textView)

        configureExpandButton(expandButton)
        expandButton.isHidden = true
        expandButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        bubbleView.addSubview(expandButton)

        let tap = UITapGestureRecognizer(target: self, action: #selector(retryTapped))
        tap.delegate = self
        bubbleView.addGestureRecognizer(tap)

        deliveryStatusView.translatesAutoresizingMaskIntoConstraints = false
        // Delivery belongs to the bubble, as a quiet footnote on the paper.
        deliveryStatusView.backgroundColor = .clear
        contentView.addSubview(deliveryStatusView)

        deliveryStack.axis = .vertical
        deliveryStack.alignment = .fill
        deliveryStack.spacing = 2
        deliveryStack.translatesAutoresizingMaskIntoConstraints = false
        deliveryStatusView.addSubview(deliveryStack)

        deliveryHeaderStack.axis = .horizontal
        deliveryHeaderStack.alignment = .center
        deliveryHeaderStack.spacing = 7
        deliveryIcon.contentMode = .scaleAspectFit
        deliveryIcon.translatesAutoresizingMaskIntoConstraints = false
        deliverySpinner.hidesWhenStopped = true
        deliveryTitleLabel.font = ChatPaperTypography.system(13, weight: .semibold)
        deliveryTitleLabel.numberOfLines = 0
        deliveryHeaderStack.addArrangedSubview(deliveryIcon)
        deliveryHeaderStack.addArrangedSubview(deliverySpinner)
        deliveryHeaderStack.addArrangedSubview(deliveryTitleLabel)
        deliveryStack.addArrangedSubview(deliveryHeaderStack)

        deliveryBodyLabel.font = ChatPaperTypography.system(12.5, weight: .regular)
        deliveryBodyLabel.numberOfLines = 0
        deliveryStack.addArrangedSubview(deliveryBodyLabel)

        deliveryActionsStack.axis = .horizontal
        deliveryActionsStack.alignment = .center
        deliveryActionsStack.spacing = 8
        deliveryActionsStack.distribution = .fill
        configureDeliveryButton(retryButton)
        configureDeliveryButton(checkDeliveryButton)
        configureDeliveryButton(deliveryDetailsButton)
        retryButton.addTarget(
            self,
            action: #selector(retryTapped),
            for: .touchUpInside
        )
        checkDeliveryButton.addTarget(
            self,
            action: #selector(checkDeliveryTapped),
            for: .touchUpInside
        )
        deliveryDetailsButton.addTarget(
            self,
            action: #selector(toggleDeliveryDetailsTapped),
            for: .touchUpInside
        )
        deliveryActionsStack.addArrangedSubview(retryButton)
        deliveryActionsStack.addArrangedSubview(checkDeliveryButton)
        deliveryActionsStack.addArrangedSubview(deliveryDetailsButton)
        deliveryActionsStack.addArrangedSubview(discardButton)
        let actionSpacer = UIView()
        actionSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        deliveryActionsStack.addArrangedSubview(actionSpacer)
        deliveryStack.addArrangedSubview(deliveryActionsStack)

        deliveryDetailsLabel.font = ChatPaperTypography.system(12, weight: .regular)
        deliveryDetailsLabel.textColor = CodexTUITheme.dim
        deliveryDetailsLabel.numberOfLines = 0
        deliveryStack.addArrangedSubview(deliveryDetailsLabel)

        configureDeliveryButton(discardButton)
        discardButton.tintColor = CodexTUITheme.dim
        discardButton.isHidden = true
        discardButton.setTitle(L10n.Codex.deliveryDelete, for: .normal)
        discardButton.accessibilityLabel = L10n.Codex.deliveryDelete
        discardButton.addTarget(self, action: #selector(discardTapped), for: .touchUpInside)

        expandZeroHeight = expandButton.heightAnchor.constraint(equalToConstant: 0)
        expandZeroHeight.isActive = true
        textZeroHeight = textView.heightAnchor.constraint(equalToConstant: 0)
        deliveryZeroHeight = deliveryStatusView.heightAnchor.constraint(equalToConstant: 0)
        deliveryZeroHeight.isActive = true
        deliveryStackTop = deliveryStack.topAnchor.constraint(
            equalTo: deliveryStatusView.topAnchor,
            constant: 2
        )
        deliveryStackBottom = deliveryStack.bottomAnchor.constraint(
            equalTo: deliveryStatusView.bottomAnchor,
            constant: -2
        )
        deliveryTopSpacing = deliveryStatusView.topAnchor.constraint(
            equalTo: bubbleView.bottomAnchor,
            constant: 0
        )
        deliveryTopSpacing.isActive = true

        NSLayoutConstraint.activate([
            sendingSpinner.trailingAnchor.constraint(equalTo: bubbleView.leadingAnchor, constant: -6),
            sendingSpinner.centerYAnchor.constraint(equalTo: bubbleView.centerYAnchor),

            bubbleView.topAnchor.constraint(equalTo: contentView.topAnchor),
            bubbleView.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 44),
            bubbleView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            bubbleView.widthAnchor.constraint(lessThanOrEqualTo: contentView.widthAnchor, multiplier: 0.86),

            quoteStack.topAnchor.constraint(equalTo: bubbleView.topAnchor, constant: 13),
            quoteStack.leadingAnchor.constraint(equalTo: bubbleView.leadingAnchor, constant: 16),
            quoteStack.trailingAnchor.constraint(equalTo: bubbleView.trailingAnchor, constant: -16),

            textView.topAnchor.constraint(equalTo: quoteStack.bottomAnchor),
            textView.leadingAnchor.constraint(equalTo: bubbleView.leadingAnchor, constant: 16),
            textView.trailingAnchor.constraint(equalTo: bubbleView.trailingAnchor, constant: -16),

            expandButton.topAnchor.constraint(equalTo: textView.bottomAnchor, constant: 2),
            expandButton.leadingAnchor.constraint(equalTo: textView.leadingAnchor),
            expandButton.trailingAnchor.constraint(lessThanOrEqualTo: bubbleView.trailingAnchor, constant: -16),
            expandButton.bottomAnchor.constraint(equalTo: bubbleView.bottomAnchor, constant: -13),

            deliveryStatusView.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 44),
            deliveryStatusView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            deliveryStatusView.widthAnchor.constraint(equalTo: contentView.widthAnchor, multiplier: 0.86),
            deliveryStatusView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            deliveryStack.leadingAnchor.constraint(equalTo: deliveryStatusView.leadingAnchor, constant: 12),
            deliveryStack.trailingAnchor.constraint(equalTo: deliveryStatusView.trailingAnchor, constant: -12),

            deliveryIcon.widthAnchor.constraint(equalToConstant: 16),
            deliveryIcon.heightAnchor.constraint(equalToConstant: 16),
        ])
    }

    private func configureDeliveryButton(_ button: UIButton) {
        var config = UIButton.Configuration.plain()
        config.contentInsets = NSDirectionalEdgeInsets(
            top: 8,
            leading: 6,
            bottom: 8,
            trailing: 6
        )
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var result = attributes
            result.font = ChatPaperTypography.system(12.5, weight: .medium)
            return result
        }
        button.configuration = config
        button.setContentHuggingPriority(.required, for: .horizontal)
        button.setContentCompressionResistancePriority(.required, for: .horizontal)
        button.contentHorizontalAlignment = .leading
        button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    }

    func configure(
        _ block: CodexBlock,
        expanded: Bool,
        deliveryDetailsExpanded: Bool,
        onToggle: (() -> Void)?,
        onRetry: (() -> Void)? = nil,
        onDiscard: (() -> Void)? = nil,
        onCheckDelivery: (() -> Void)? = nil,
        onToggleDeliveryDetails: (() -> Void)? = nil
    ) {
        self.onRetry = onRetry
        self.onDiscard = onDiscard
        self.onToggle = onToggle
        self.onCheckDelivery = onCheckDelivery
        self.onToggleDeliveryDetails = onToggleDeliveryDetails
        textView.font = ChatPaperTypography.system(16.5, weight: .semibold)

        let answerColor = block.failed ? CodexTUITheme.dim : CodexTUITheme.fg
        let receipt = OutgoingMessageReceipt(
            sentAt: block.sentAt, confirmed: block.handoffConfirmed || block.deliveryStatus?.state == .delivered)
        let quoted = configureQuotes(block.questionReplies ?? [], answerColor: answerColor, receipt: receipt)
        textZeroHeight.isActive = quoted
        textView.isHidden = quoted

        let collapsedPreview = CodexTUIFormatting.inputPreview(block.text, expanded: false)
        let preview = expanded
            ? CodexTUIFormatting.inputPreview(block.text, expanded: true)
            : collapsedPreview
        textView.text = preview.text
        textView.textColor = answerColor
        messageReceipt.update(quoted ? nil : receipt, in: textView)

        if !quoted && (expanded || collapsedPreview.isTruncated) {
            setExpandButton(
                expandButton,
                title: !expanded
                    ? (L10n.isZh ? "展开更多" : "show more")
                    : (L10n.isZh ? "收起" : "collapse"),
                systemImage: !expanded ? "plus.circle" : "minus.circle"
            )
            expandButton.isHidden = false
            expandZeroHeight.isActive = false
        } else {
            expandButton.isHidden = true
            setExpandButton(expandButton, title: nil, systemImage: nil)
            expandZeroHeight.isActive = true
        }

        configureDeliveryStatus(
            block,
            detailsExpanded: deliveryDetailsExpanded,
            canCheckDelivery: onCheckDelivery != nil
        )
        discardButton.isHidden = onDiscard == nil
    }

    /// Returns true when the bubble paints question/answer pairs instead of
    /// the plain answer text.
    private func configureQuotes(
        _ replies: [CodexQuestionReply],
        answerColor: UIColor,
        receipt: OutgoingMessageReceipt
    ) -> Bool {
        quotedReceipt.removeFromSuperview()
        quoteStack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        for (index, reply) in replies.enumerated() {
            let question = UILabel()
            question.font = ChatPaperTypography.system(14, weight: .regular)
            question.textColor = CodexTUITheme.dim
            question.numberOfLines = 1
            question.lineBreakMode = .byTruncatingTail
            question.text = reply.question
            question.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            let answer = UILabel()
            answer.font = ChatPaperTypography.system(16.5, weight: .semibold)
            answer.textColor = answerColor
            answer.numberOfLines = 0
            answer.text = reply.answer
            quoteStack.addArrangedSubview(question)
            quoteStack.setCustomSpacing(3, after: question)
            quoteStack.addArrangedSubview(answer)
            if index == replies.count - 1 { quotedReceipt.update(receipt, in: answer) }
            if index < replies.count - 1 { quoteStack.setCustomSpacing(10, after: answer) }
        }
        return !replies.isEmpty
    }

    private func configureDeliveryStatus(
        _ block: CodexBlock,
        detailsExpanded _: Bool,
        canCheckDelivery _: Bool
    ) {
        deliverySpinner.stopAnimating()
        deliveryIcon.isHidden = false
        deliveryBodyLabel.isHidden = true
        deliveryActionsStack.isHidden = true
        retryButton.isHidden = true
        discardButton.isHidden = true
        retryButton.accessibilityHint = nil
        checkDeliveryButton.isHidden = true
        deliveryDetailsButton.isHidden = true
        deliveryDetailsLabel.isHidden = true
        deliveryDetailsLabel.text = nil
        deliveryTitleLabel.accessibilityLabel = nil
        discardButton.setTitle(L10n.Codex.deliveryDelete, for: .normal)
        discardButton.accessibilityLabel = L10n.Codex.deliveryDelete

        let status = block.deliveryStatus
        if status?.showsSpinner == true {
            sendingSpinner.startAnimating()
        } else {
            sendingSpinner.stopAnimating()
        }
        let shouldShow = block.attachmentUploadPending || block.failureText != nil || (status?.showsStatusCard == true)
        deliveryStatusView.isHidden = !shouldShow
        if shouldShow {
            deliveryZeroHeight.isActive = false
            deliveryStackTop.isActive = true
            deliveryStackBottom.isActive = true
        } else {
            deliveryStackTop.isActive = false
            deliveryStackBottom.isActive = false
            deliveryZeroHeight.isActive = true
        }
        deliveryTopSpacing.constant = shouldShow ? 6 : 0
        guard shouldShow else { return }

        deliveryStatusView.backgroundColor = .clear
        deliveryStatusView.layer.borderWidth = 0
        deliveryTitleLabel.textColor = CodexTUITheme.dim
        deliveryBodyLabel.textColor = CodexTUITheme.dim
        retryButton.tintColor = CodexTUITheme.dim
        checkDeliveryButton.tintColor = CodexTUITheme.dim
        deliveryDetailsButton.tintColor = CodexTUITheme.dim

        if let failureText = block.failureText {
            deliveryIcon.image = UIImage(lucide: "exclamationmark.circle")
            deliveryIcon.tintColor = CodexTUITheme.dim
            deliveryTitleLabel.text = failureText
            deliveryTitleLabel.textColor = CodexTUITheme.dim
            deliveryTitleLabel.accessibilityLabel = failureText
            deliveryActionsStack.isHidden = onDiscard == nil
            discardButton.isHidden = onDiscard == nil
            return
        }

        if block.attachmentUploadPending {
            deliveryIcon.image = UIImage(lucide: "arrow.up.circle")
            deliveryIcon.tintColor = CodexTUITheme.dim
            deliveryTitleLabel.text = L10n.isZh ? "正在上传附件" : "Uploading attachments"
            deliveryActionsStack.isHidden = onDiscard == nil
            discardButton.isHidden = onDiscard == nil
            discardButton.setTitle(L10n.isZh ? "取消" : "Cancel", for: .normal)
            discardButton.accessibilityLabel = L10n.isZh ? "取消上传" : "Cancel upload"
            return
        }

        if block.attachmentDeliveryUncertain && status?.state != .confirming {
            deliveryIcon.image = UIImage(lucide: "clock")
            deliveryIcon.tintColor = CodexTUITheme.dim
            deliveryTitleLabel.text = L10n.isZh ? "发送结果待确认" : "Delivery not confirmed"
            deliveryTitleLabel.accessibilityLabel = deliveryTitleLabel.text
            deliveryBodyLabel.text = L10n.isZh
                ? "可能已经发送。内容已保留，不会重复发送。"
                : "It may already have been sent. Your content is kept and won't be sent again."
            deliveryBodyLabel.isHidden = false
            deliveryActionsStack.isHidden = onCheckDelivery == nil
            checkDeliveryButton.isHidden = onCheckDelivery == nil
            checkDeliveryButton.setTitle(L10n.isZh ? "核对发送结果" : "Check delivery", for: .normal)
            checkDeliveryButton.accessibilityLabel = checkDeliveryButton.title(for: .normal)
            return
        }

        switch status?.state {
        case .confirming:
            return
        case .waitingForConnection:
            // The phone is offline. Calm, not red — it goes out by
            // itself once connected; Delete only while it provably never left.
            deliveryIcon.image = UIImage(lucide: "wifi.slash")
            deliveryIcon.tintColor = CodexTUITheme.dim
            deliveryTitleLabel.text = L10n.Codex.deliveryWaitingForConnection
            deliveryTitleLabel.accessibilityLabel = L10n.Codex.deliveryWaitingForConnection
            deliveryActionsStack.isHidden = onDiscard == nil
            retryButton.isHidden = true
            discardButton.isHidden = onDiscard == nil
            discardButton.setTitle(L10n.Codex.deliveryDelete, for: .normal)
            discardButton.accessibilityLabel = L10n.Codex.deliveryDelete
        case .unconfirmed, .failedRetryable:
            deliveryIcon.image = UIImage(lucide: "exclamationmark.circle")
            deliveryIcon.tintColor = CodexTUITheme.dim
            deliveryTitleLabel.text = L10n.Codex.deliveryFailedRetryable
            deliveryTitleLabel.textColor = CodexTUITheme.dim
            deliveryTitleLabel.accessibilityLabel = L10n.Codex.deliveryAccessibilityFailed
            if status?.state == .failedRetryable,
               let detail = block.failureDetail ?? L10n.Codex.sendFailureReason(status?.failureReason) {
                deliveryBodyLabel.text = detail
                deliveryBodyLabel.isHidden = false
            }
            deliveryActionsStack.isHidden = onRetry == nil && onDiscard == nil
            retryButton.isHidden = onRetry == nil
            retryButton.setTitle(L10n.Codex.deliveryRetry, for: .normal)
            retryButton.accessibilityLabel = L10n.Codex.deliveryRetry
            retryButton.accessibilityHint = L10n.Codex.deliveryAccessibilityFailed
            discardButton.isHidden = onDiscard == nil
            discardButton.setTitle(L10n.Codex.deliveryDelete, for: .normal)
            discardButton.accessibilityLabel = L10n.Codex.deliveryDelete
        case .delivered, .none:
            deliveryStatusView.isHidden = true
            deliveryZeroHeight.isActive = true
        }
    }

    @objc private func retryTapped() { onRetry?() }
    @objc private func discardTapped() { onDiscard?() }
    @objc private func toggleTapped() { onToggle?() }
    @objc private func checkDeliveryTapped() { onCheckDelivery?() }
    @objc private func toggleDeliveryDetailsTapped() { onToggleDeliveryDetails?() }

    override func prepareForReuse() {
        super.prepareForReuse()
        onRetry = nil
        onDiscard = nil
        onToggle = nil
        onCheckDelivery = nil
        onToggleDeliveryDetails = nil
        deliverySpinner.stopAnimating()
        sendingSpinner.stopAnimating()
        deliveryStatusView.isHidden = true
        deliveryZeroHeight.isActive = true
        deliveryTopSpacing.constant = 0
        retryButton.isHidden = true
        discardButton.isHidden = true
        expandButton.isHidden = true
        setExpandButton(expandButton, title: nil, systemImage: nil)
        expandZeroHeight.isActive = true
    }
}

extension CodexUserCell: UIGestureRecognizerDelegate {
    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldReceive touch: UITouch
    ) -> Bool {
        !(touch.view is UIControl)
    }
}

final class CodexQueuedUserCell: CodexBaseCell {
    static let reuseId = "CodexQueuedUserCell"

    private let bubbleView = UIView()
    private let headerStack = UIStackView()
    private let statusLabel = UILabel()
    private let steerButton = UIButton(type: .system)
    private let deleteButton = UIButton(type: .system)
    private let moreButton = UIButton(type: .system)
    private let textView = TranscriptCopyTextView()
    private let messageReceipt = OutgoingMessageReceiptView()
    private var itemId: String?
    private var onSteer: ((String) -> Void)?
    private var onDelete: ((String) -> Void)?
    private var onEdit: ((String) -> Void)?
    private var onClose: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        contentView.backgroundColor = .clear

        bubbleView.translatesAutoresizingMaskIntoConstraints = false
        bubbleView.backgroundColor = CodexTUITheme.rowBg.withAlphaComponent(0.72)
        bubbleView.layer.cornerRadius = 16
        bubbleView.layer.borderWidth = 1
        bubbleView.nextingBorderColor(CodexTUITheme.cardBorder)
        bubbleView.layer.masksToBounds = true
        contentView.addSubview(bubbleView)

        headerStack.translatesAutoresizingMaskIntoConstraints = false
        headerStack.axis = .horizontal
        headerStack.alignment = .center
        headerStack.spacing = 8
        bubbleView.addSubview(headerStack)

        statusLabel.font = ChatPaperTypography.mono(11.5, weight: .medium)
        statusLabel.textColor = CodexTUITheme.dim
        statusLabel.numberOfLines = 1
        statusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        headerStack.addArrangedSubview(statusLabel)

        let spacer = UIView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        headerStack.addArrangedSubview(spacer)

        configureActionButton(
            steerButton,
            title: L10n.Codex.steerQueued,
            imageName: "arrow.turn.down.right")
        steerButton.addTarget(self, action: #selector(steerTapped), for: .touchUpInside)
        headerStack.addArrangedSubview(steerButton)

        configureIconButton(deleteButton, imageName: "trash")
        deleteButton.addTarget(self, action: #selector(deleteTapped), for: .touchUpInside)
        headerStack.addArrangedSubview(deleteButton)

        configureIconButton(moreButton, imageName: "ellipsis")
        moreButton.showsMenuAsPrimaryAction = true
        headerStack.addArrangedSubview(moreButton)

        configureCodexTextView(textView, selectable: false)
        textView.textColor = CodexTUITheme.fg
        bubbleView.addSubview(textView)

        NSLayoutConstraint.activate([
            bubbleView.topAnchor.constraint(equalTo: contentView.topAnchor),
            bubbleView.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 30),
            bubbleView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            bubbleView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            bubbleView.widthAnchor.constraint(lessThanOrEqualTo: contentView.widthAnchor, multiplier: 0.92),

            headerStack.topAnchor.constraint(equalTo: bubbleView.topAnchor, constant: 10),
            headerStack.leadingAnchor.constraint(equalTo: bubbleView.leadingAnchor, constant: 14),
            headerStack.trailingAnchor.constraint(equalTo: bubbleView.trailingAnchor, constant: -10),
            headerStack.heightAnchor.constraint(greaterThanOrEqualToConstant: ChatPaperTypography.spacing(30)),

            steerButton.heightAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(30)),
            deleteButton.widthAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(30)),
            deleteButton.heightAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(30)),
            moreButton.widthAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(30)),
            moreButton.heightAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(30)),

            textView.topAnchor.constraint(equalTo: headerStack.bottomAnchor, constant: 4),
            textView.leadingAnchor.constraint(equalTo: bubbleView.leadingAnchor, constant: 16),
            textView.trailingAnchor.constraint(equalTo: bubbleView.trailingAnchor, constant: -16),
            textView.bottomAnchor.constraint(equalTo: bubbleView.bottomAnchor, constant: -13),
        ])
    }

    private func configureActionButton(_ button: UIButton, title: String, imageName: String) {
        var config = UIButton.Configuration.plain()
        config.title = title
        config.image = UIImage(lucide: imageName)
        config.imagePadding = 4
        config.contentInsets = NSDirectionalEdgeInsets(top: 5, leading: 8, bottom: 5, trailing: 8)
        config.baseForegroundColor = CodexTUITheme.dim
        button.configuration = config
        button.titleLabel?.font = ChatPaperTypography.mono(12, weight: .semibold)
        button.setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    private func configureIconButton(_ button: UIButton, imageName: String) {
        var config = UIButton.Configuration.plain()
        config.image = UIImage(lucide: imageName)
        config.contentInsets = NSDirectionalEdgeInsets(top: 5, leading: 5, bottom: 5, trailing: 5)
        config.baseForegroundColor = CodexTUITheme.dim
        button.configuration = config
    }

    func configure(
        _ block: CodexBlock,
        onSteer: @escaping (String) -> Void,
        onDelete: @escaping (String) -> Void,
        onEdit: @escaping (String) -> Void,
        onClose: @escaping () -> Void
    ) {
        itemId = block.queueItemId
        self.onSteer = onSteer
        self.onDelete = onDelete
        self.onEdit = onEdit
        self.onClose = onClose
        // Re-apply the current paper scale every configure (a scale change keeps
        // reused cells alive — the init-time font alone would go stale).
        textView.font = ChatPaperTypography.system(16, weight: .semibold)
        textView.text = CodexTUIFormatting.inputPreview(
            block.text,
            expanded: false
        ).text
        messageReceipt.update(OutgoingMessageReceipt(
            sentAt: OutgoingMessageReceipt.sourceDate(block.queuedCreatedAt), confirmed: false), in: textView)
        let queueTitle = block.displayTitle ?? L10n.Codex.queued
        statusLabel.text = block.queuedPosition.map { "\(queueTitle) \($0 + 1)" } ?? queueTitle
        steerButton.configuration?.title = block.queueCanResume ? L10n.Codex.resumeQueued : L10n.Codex.steerQueued
        steerButton.isEnabled = block.canSteerQueuedItem
        steerButton.alpha = block.canSteerQueuedItem ? 1 : 0.45
        moreButton.menu = UIMenu(children: [
            UIAction(
                title: L10n.Codex.editMessage,
                image: UIImage(lucide: "pencil")
            ) { [weak self] _ in self?.editTapped() },
            UIAction(
                title: L10n.Codex.closeQueue,
                image: UIImage(lucide: "text.line.first.and.arrowtriangle.forward")
            ) { [weak self] _ in self?.onClose?() },
        ])
    }

    @objc private func steerTapped() {
        guard let itemId else { return }
        onSteer?(itemId)
    }

    @objc private func deleteTapped() {
        guard let itemId else { return }
        onDelete?(itemId)
    }

    private func editTapped() {
        guard let itemId else { return }
        onEdit?(itemId)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        itemId = nil
        onSteer = nil
        onDelete = nil
        onEdit = nil
        onClose = nil
        moreButton.menu = nil
    }
}

final class CodexImageCell: CodexBaseCell {
    static let reuseId = "CodexImageCell"

    private let imageView = UIImageView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let titleLabel = UILabel()
    /// Not-yet-available image: a thumbnail-height status card instead of an
    /// empty picture-sized frame.
    private let compactCard = UIView()
    private let compactIcon = UIImageView()
    private let compactSpinner = UIActivityIndicatorView(style: .medium)
    private let compactStatus = UILabel()
    private let compactDetail = UILabel()
    private var loadTask: Task<Void, Never>?
    private var loadedKey: String?
    private var configuredBlock: CodexBlock?
    private var retryNeeded = false
    /// Real image bytes (this variant or a cached sibling) are on screen.
    private var showingPicture = false
    private var expired = false
    var onRetry: (() -> Void)?
    /// The row's footprint changed between status card and fitted picture;
    /// the paper re-measures this row and keeps the reading position.
    var onFrameChange: (() -> Void)?
    private var attachmentSize: [NSLayoutConstraint] = []
    private var generatedWidth: [NSLayoutConstraint] = []
    private var generatedHeight: NSLayoutConstraint?
    private var appliedRatio: CGFloat?
    private var pictureConstraints: [NSLayoutConstraint] = []
    private var compactConstraints: [NSLayoutConstraint] = []
    private var frameMode: AgentImageThumbPolicy.Frame?
    private var attachmentLayout: AgentImageAttachmentLayout!

    /// True only for the offscreen instance used to measure height in
    /// `sizeForItemAt`. Height follows `frame(for:)` — a launch-scoped decode
    /// ledger plus the local media cache — never the network: a sizing template
    /// must not fire the download.
    var isSizingTemplate = false

    /// Tap → open the full-resolution image in a zoomable full-screen viewer.
    /// The inline cell fits the whole picture; the viewer is uncropped.
    private var media: CCTranscriptMedia?
    var onTap: ((CCTranscriptMedia) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        imageView.translatesAutoresizingMaskIntoConstraints = false
        imageView.contentMode = .scaleAspectFit
        imageView.clipsToBounds = true
        imageView.backgroundColor = CodexTUITheme.rowBg
        imageView.layer.cornerRadius = 10
        imageView.layer.borderWidth = 1
        imageView.nextingBorderColor(CodexTUITheme.cardBorder)
        imageView.isUserInteractionEnabled = true
        imageView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(handleTap)))
        contentView.addSubview(imageView)

        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.hidesWhenStopped = true
        spinner.color = CodexTUITheme.dim
        imageView.addSubview(spinner)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = ChatPaperTypography.system(13, weight: .medium)
        titleLabel.textColor = CodexTUITheme.dim
        titleLabel.numberOfLines = 1
        contentView.addSubview(titleLabel)

        compactCard.translatesAutoresizingMaskIntoConstraints = false
        compactCard.backgroundColor = CodexTUITheme.rowBg
        compactCard.layer.cornerRadius = 10
        compactCard.layer.borderWidth = 1
        compactCard.nextingBorderColor(CodexTUITheme.cardBorder)
        compactCard.isAccessibilityElement = true
        compactCard.accessibilityTraits = .button
        compactCard.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(handleTap)))
        contentView.addSubview(compactCard)

        compactIcon.translatesAutoresizingMaskIntoConstraints = false
        compactIcon.contentMode = .center
        compactIcon.backgroundColor = CodexTUITheme.bg
        compactIcon.layer.cornerRadius = 8
        compactIcon.tintColor = CodexTUITheme.dim
        compactIcon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 17, weight: .regular)
        compactCard.addSubview(compactIcon)

        compactSpinner.translatesAutoresizingMaskIntoConstraints = false
        compactSpinner.hidesWhenStopped = true
        compactSpinner.color = CodexTUITheme.dim
        compactIcon.addSubview(compactSpinner)

        // One line each: the card height never depends on which status is shown.
        compactStatus.translatesAutoresizingMaskIntoConstraints = false
        compactStatus.font = ChatPaperTypography.system(13, weight: .medium)
        compactStatus.textColor = CodexTUITheme.fg
        compactStatus.numberOfLines = 1
        compactDetail.translatesAutoresizingMaskIntoConstraints = false
        compactDetail.font = ChatPaperTypography.system(12)
        compactDetail.textColor = CodexTUITheme.dim
        compactDetail.numberOfLines = 1
        compactDetail.lineBreakMode = .byTruncatingMiddle
        let texts = UIStackView(arrangedSubviews: [compactStatus, compactDetail])
        texts.translatesAutoresizingMaskIntoConstraints = false
        texts.axis = .vertical
        texts.spacing = 2
        compactCard.addSubview(texts)

        let attachmentWidth = imageView.widthAnchor.constraint(equalToConstant: 260)
        attachmentWidth.priority = .defaultHigh
        attachmentSize = [
            attachmentWidth,
            imageView.widthAnchor.constraint(lessThanOrEqualToConstant: 260),
            imageView.heightAnchor.constraint(equalTo: imageView.widthAnchor, multiplier: 174.0 / 260.0),
        ]
        // Codex-generated output reads as a result, not an attachment chip:
        // full column width (capped), height from the image's own aspect ratio.
        let fill = imageView.widthAnchor.constraint(equalTo: contentView.widthAnchor)
        fill.priority = .defaultHigh
        generatedWidth = [
            imageView.widthAnchor.constraint(lessThanOrEqualTo: contentView.widthAnchor),
            imageView.widthAnchor.constraint(lessThanOrEqualToConstant: 360),
            fill,
        ]
        let compactMinWidth = compactCard.widthAnchor.constraint(
            greaterThanOrEqualToConstant: CGFloat(AgentImageThumbPolicy.compactMinWidth))
        compactMinWidth.priority = .defaultHigh
        NSLayoutConstraint.activate(attachmentSize + [
            imageView.topAnchor.constraint(equalTo: contentView.topAnchor),
            spinner.centerXAnchor.constraint(equalTo: imageView.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: imageView.centerYAnchor),

            titleLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            compactCard.topAnchor.constraint(equalTo: contentView.topAnchor),
            compactMinWidth,
            compactCard.widthAnchor.constraint(lessThanOrEqualToConstant: CGFloat(AgentImageThumbPolicy.compactMaxWidth)),
            compactCard.heightAnchor.constraint(greaterThanOrEqualToConstant: CGFloat(AgentImageThumbPolicy.compactMinHeight)),
            compactIcon.leadingAnchor.constraint(equalTo: compactCard.leadingAnchor, constant: 12),
            compactIcon.centerYAnchor.constraint(equalTo: compactCard.centerYAnchor),
            compactIcon.widthAnchor.constraint(equalToConstant: 40),
            compactIcon.heightAnchor.constraint(equalToConstant: 40),
            compactSpinner.centerXAnchor.constraint(equalTo: compactIcon.centerXAnchor),
            compactSpinner.centerYAnchor.constraint(equalTo: compactIcon.centerYAnchor),
            texts.leadingAnchor.constraint(equalTo: compactIcon.trailingAnchor, constant: 10),
            texts.trailingAnchor.constraint(equalTo: compactCard.trailingAnchor, constant: -14),
            texts.centerYAnchor.constraint(equalTo: compactCard.centerYAnchor),
            texts.topAnchor.constraint(greaterThanOrEqualTo: compactCard.topAnchor, constant: 10),
            texts.bottomAnchor.constraint(lessThanOrEqualTo: compactCard.bottomAnchor, constant: -10),
        ])
        pictureConstraints = [
            titleLabel.topAnchor.constraint(equalTo: imageView.bottomAnchor, constant: 6),
        ]
        compactConstraints = [
            titleLabel.topAnchor.constraint(equalTo: compactCard.bottomAnchor, constant: 6),
        ]
        attachmentLayout = AgentImageAttachmentLayout(
            container: contentView, picture: imageView,
            previews: [imageView, compactCard], caption: titleLabel)
        applyFrame(.picture)
    }

    private static func inlineMediaId(_ media: CCTranscriptMedia) -> String? {
        media.thumbUrl != nil
            ? (media.thumbMediaId ?? media.thumbUrl)
            : (media.thumbnailUrl != nil
                ? (media.thumbnailMediaId ?? media.thumbnailUrl)
                : (media.mediaId ?? media.url))
    }

    /// Every variant this image can be drawn from on the phone (inline first).
    private static func candidateCacheIds(_ media: CCTranscriptMedia, generated: Bool) -> [String] {
        let displayFirst = generated && !(media.url ?? "").isEmpty
        let inline = displayFirst ? (media.mediaId ?? media.url) : inlineMediaId(media)
        return AgentImageThumbPolicy.cacheIds(
            variants: [inline, media.thumbMediaId ?? media.thumbUrl, media.thumbnailMediaId ?? media.thumbnailUrl,
                       media.mediaId ?? media.url],
            encrypted: media.encrypted == true)
    }

    /// The single footprint rule shared by sizing templates and visible cells.
    static func frame(for block: CodexBlock) -> AgentImageThumbPolicy.Frame {
        if let pending = block.pendingImage {
            // The phone's own bytes: a picture once they decoded here.
            return AgentImageThumbPolicy.frame(pictureAvailable: AgentImagePictureLedger.shared.hasPicture(
                [pendingCacheId(pending)]) { _ in false })
        }
        guard let media = block.media else { return .compact }
        let ids = candidateCacheIds(media, generated: block.isGeneratedImage)
        return AgentImageThumbPolicy.frame(pictureAvailable: AgentImagePictureLedger.shared.hasPicture(ids) {
            CCMediaLoader.shared.localPath(for: $0) != nil
        })
    }

    private func applyFrame(_ mode: AgentImageThumbPolicy.Frame) {
        guard frameMode != mode else { return }
        frameMode = mode
        let picture = mode == .picture
        imageView.isHidden = !picture
        compactCard.isHidden = picture
        NSLayoutConstraint.deactivate(picture ? compactConstraints : pictureConstraints)
        NSLayoutConstraint.activate(picture ? pictureConstraints : compactConstraints)
    }

    /// No URL yet means the computer is still uploading — loading,
    /// not "tap to retry". Only exhausted bounded recovery (`mediaUnavailable`)
    /// or a finished download without a picture is a failure.
    nonisolated static func presentedPhase(
        _ phase: AgentImageThumbPolicy.Phase,
        mediaUnavailable: Bool
    ) -> AgentImageThumbPolicy.Phase {
        switch phase {
        case .placeholder: return mediaUnavailable ? .failed : .loading
        case .loading, .ready, .failed, .expired: return phase
        }
    }

    private static func pendingCacheId(_ image: CodexPendingImage) -> String {
        "codex-pending-\(image.id)"
    }

    /// Decoded inline pictures, so reuse and reconfiguration paint at once
    /// without decoding on the main thread.
    private static let decodedImages: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 64
        return cache
    }()

    nonisolated private static func decodeInline(_ source: @escaping @Sendable () -> UIImage?) async -> UIImage? {
        await Task.detached(priority: .userInitiated) { source() }.value
    }

    private func applyPhase(_ requested: AgentImageThumbPolicy.Phase, image: UIImage?) {
        // Sizing templates never decide waiting vs failed; the title is
        // phase-independent, so the measured row equals the painted row.
        let phase = Self.presentedPhase(
            requested, mediaUnavailable: configuredBlock?.mediaUnavailable == true)
        retryNeeded = AgentImageThumbPolicy.retryable(phase)
        expired = phase == .expired
        let picture = frameMode == .picture
        let status: String?
        switch phase {
        case .placeholder:
            status = L10n.Chat.imagePending
            spinner.stopAnimating()
            compactSpinner.stopAnimating()
            if !showingPicture {
                imageView.image = UIImage(lucide: "photo")
                imageView.tintColor = CodexTUITheme.dim
            }
            compactIcon.image = UIImage(lucide: "photo")
        case .loading:
            status = L10n.Chat.imageLoading
            if picture { spinner.startAnimating() } else { compactSpinner.startAnimating() }
            if imageView.image == nil {
                imageView.image = UIImage(lucide: "photo")
                imageView.tintColor = CodexTUITheme.dim
            }
            compactIcon.image = nil
        case .ready:
            status = nil
            spinner.stopAnimating()
            compactSpinner.stopAnimating()
            if let image {
                imageView.image = image
                imageView.tintColor = nil
                showingPicture = true
            }
        case .failed:
            status = L10n.Chat.imageLoadFailed
            spinner.stopAnimating()
            compactSpinner.stopAnimating()
            imageView.image = UIImage(lucide: "photo.badge.exclamationmark")
            imageView.tintColor = CodexTUITheme.dim
            showingPicture = false
            compactIcon.image = UIImage(lucide: "photo.badge.exclamationmark")
        case .expired:
            // Deleted after retention: compact card, status text only (the
            // title never changes with phase), neutral and not tappable.
            status = L10n.Media.imageExpired
            spinner.stopAnimating()
            compactSpinner.stopAnimating()
            imageView.image = UIImage(lucide: "photo")
            imageView.tintColor = CodexTUITheme.dim
            showingPicture = false
            compactIcon.image = UIImage(lucide: "photo")
        }
        compactStatus.text = status
        compactCard.accessibilityLabel = [status, compactDetail.text].compactMap { $0 }.joined(separator: ", ")
        // Phase never changes the title, so a measured row equals its painted row.
        // The status lives in the card or on the picture; the moved turn footer stays below.
        let generated = configuredBlock?.isGeneratedImage == true
        titleLabel.text = generated
            ? generatedFooter
            : (picture ? (media?.filename ?? configuredBlock?.text) : nil)
    }

    /// The moved "Processed Ns" turn footer; generated files have no useful name.
    private var generatedFooter: String? {
        guard let block = configuredBlock, !block.isTurnInProgress else { return nil }
        let parts = [CodexTUIFormatting.processedStatusText(block.statsLine), block.goalAchievedText].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func applyLayout(_ block: CodexBlock) {
        let w = Double(block.media?.width ?? 0), h = Double(block.media?.height ?? 0)
        let ratio: CGFloat? = block.isGeneratedImage
            ? CGFloat(w > 0 && h > 0 ? min(max(h / w, 0.5), 1.5) : 1)
            : nil
        // nil = attachment layout, which setupUI activates; reuse with an unchanged mode keeps constraints.
        guard ratio != appliedRatio else { return }
        appliedRatio = ratio
        generatedHeight?.isActive = false
        generatedHeight = nil
        guard let ratio else {
            NSLayoutConstraint.deactivate(generatedWidth)
            NSLayoutConstraint.activate(attachmentSize)
            imageView.contentMode = .scaleAspectFit
            return
        }
        NSLayoutConstraint.deactivate(attachmentSize)
        NSLayoutConstraint.activate(generatedWidth)
        generatedHeight = imageView.heightAnchor.constraint(equalTo: imageView.widthAnchor, multiplier: ratio)
        generatedHeight?.isActive = true
        // The bounded gallery frame must still show the complete image,
        // including panoramas and tall results outside its aspect-ratio cap.
        imageView.contentMode = .scaleAspectFit
    }

    func configure(_ block: CodexBlock) {
        loadTask?.cancel()
        configuredBlock = block
        self.media = block.media
        attachmentLayout.apply(isUserImage: block.isUserImage)
        applyLayout(block)
        applyFrame(Self.frame(for: block))
        // Attachments name their file inside the status card; generated files have no useful name.
        let detail = block.isGeneratedImage ? nil : (block.media?.filename ?? block.text)
        compactDetail.text = (detail ?? "").isEmpty ? nil : detail
        compactDetail.isHidden = compactDetail.text == nil
        guard let media = block.media else {
            loadedKey = nil
            applyPhase(.placeholder, image: nil)
            return
        }
        // Offscreen sizing template: `frame(for:)` gives the correct height
        // without the bytes — don't fire a network download just to measure.
        if isSizingTemplate {
            applyPhase(.placeholder, image: nil)
            return
        }
        if let pending = block.pendingImage {
            loadPending(pending)
            return
        }
        // Inline cells download the small bridge-compressed thumbnail. The
        // larger display image is fetched only from the full-screen tap path.
        // A full-width generated image would look soft from the thumbnail.
        if block.isGeneratedImage, let display = media.url, !display.isEmpty {
            load(media: media, url: display, mediaId: media.mediaId ?? display)
            return
        }
        let inlineUrl = media.thumbUrl ?? media.thumbnailUrl ?? media.url
        load(media: media, url: inlineUrl, mediaId: Self.inlineMediaId(media) ?? block.id)
    }

    /// Bytes decoded or proved undecodable: grow to the picture, or fall back to
    /// the status card, through the paper's own re-measure (never mid-layout).
    private func recordDecode(_ decoded: Bool, cacheId: String) {
        if decoded {
            AgentImagePictureLedger.shared.recordDecoded(cacheId)
        } else {
            AgentImagePictureLedger.shared.recordUndecodable(cacheId)
        }
        guard let block = configuredBlock, Self.frame(for: block) != frameMode else { return }
        let notify = onFrameChange
        DispatchQueue.main.async { notify?() }
    }

    /// Another variant of this image already on the phone (e.g. the preview
    /// thumb while the display file downloads) keeps the picture visible.
    private func cachedAlternate(_ media: CCTranscriptMedia, excluding cacheId: String) -> UIImage? {
        let generated = configuredBlock?.isGeneratedImage == true
        for id in Self.candidateCacheIds(media, generated: generated) where id != cacheId {
            if let path = CCMediaLoader.shared.localPath(for: id),
               let image = AgentFileImageDecoder.image(
                    at: URL(fileURLWithPath: path),
                    maxPixelSize: AgentImageThumbPolicy.maxInlinePixelSize) {
                return image
            }
        }
        return nil
    }

    private func load(media: CCTranscriptMedia, url inlineUrl: String?, mediaId: String) {
        if loadedKey != mediaId {
            loadedKey = mediaId
            imageView.image = nil
            showingPicture = false
        }
        let hasURL = !(inlineUrl ?? "").isEmpty || UUID(uuidString: mediaId) != nil
        let cacheId = media.encrypted == true ? "\(mediaId)-e2e-v1" : mediaId
        if let decoded = Self.decodedImages.object(forKey: cacheId as NSString),
           CCMediaLoader.shared.localPath(for: cacheId) != nil {
            applyPhase(.ready, image: decoded)
            return
        }
        if let cached = CCMediaLoader.shared.localPath(for: cacheId) {
            // Decode the cached file off the main thread; the frame
            // already counts it as a picture, so only the bytes arrive later.
            applyPhase(.loading, image: nil)
            loadTask = Task { @MainActor [weak self] in
                let url = URL(fileURLWithPath: cached)
                let image = await Self.decodeInline {
                    AgentFileImageDecoder.image(at: url, maxPixelSize: AgentImageThumbPolicy.maxInlinePixelSize)
                }
                guard let self, !Task.isCancelled, self.loadedKey == mediaId else { return }
                if let image {
                    Self.decodedImages.setObject(image, forKey: cacheId as NSString)
                    self.applyPhase(.ready, image: image)
                    self.recordDecode(true, cacheId: cacheId)
                    return
                }
                // A corrupt/truncated local file must not permanently mask a healthy remote copy.
                CCMediaLoader.shared.deleteFile(mediaId: cacheId)
                self.loadRemote(media: media, url: inlineUrl, mediaId: mediaId, hasURL: hasURL, cacheId: cacheId)
            }
            return
        }
        loadRemote(media: media, url: inlineUrl, mediaId: mediaId, hasURL: hasURL, cacheId: cacheId)
    }

    /// The phone's own copy of a picture in a message still being sent.
    private func loadPending(_ pending: CodexPendingImage) {
        let cacheId = Self.pendingCacheId(pending)
        if loadedKey != cacheId {
            loadedKey = cacheId
            imageView.image = nil
            showingPicture = false
        }
        if let decoded = Self.decodedImages.object(forKey: cacheId as NSString) {
            applyPhase(.ready, image: decoded)
            recordDecode(true, cacheId: cacheId)
            return
        }
        applyPhase(.loading, image: nil)
        let data = pending.data
        loadTask = Task { @MainActor [weak self] in
            let image = await Self.decodeInline {
                AgentFileImageDecoder.image(from: data, maxPixelSize: AgentImageThumbPolicy.maxInlinePixelSize)
            }
            guard let self, !Task.isCancelled, self.loadedKey == cacheId else { return }
            guard let image else {
                // The phone's own copy cannot be previewed; retrying the same
                // local decode cannot help, so this is not tappable. The send
                // itself is unaffected.
                self.applyPhase(.failed, image: nil)
                self.retryNeeded = false
                self.compactStatus.text = L10n.Codex.pendingImagePreviewUnavailable
                self.recordDecode(false, cacheId: cacheId)
                return
            }
            Self.decodedImages.setObject(image, forKey: cacheId as NSString)
            self.applyPhase(.ready, image: image)
            self.recordDecode(true, cacheId: cacheId)
        }
    }

    private func loadRemote(
        media: CCTranscriptMedia,
        url inlineUrl: String?,
        mediaId: String,
        hasURL: Bool,
        cacheId: String
    ) {
        if frameMode == .picture, !showingPicture, let alternate = cachedAlternate(media, excluding: cacheId) {
            imageView.image = alternate
            imageView.tintColor = nil
            showingPicture = true
        }
        // A proven-deleted object is never refetched on reuse or scroll.
        // A readable sibling variant on screen wins over the expired verdict.
        let knownExpired = hasURL && !showingPicture
            && CCMediaLoader.shared.isExpired(mediaId: mediaId, url: inlineUrl, expiresAt: media.expiresAt)
        applyPhase(
            AgentImageThumbPolicy.phase(
                hasRenderableURL: hasURL,
                downloadFinished: false,
                decoded: false,
                expired: knownExpired),
            image: nil)
        guard hasURL, !knownExpired else {
            // The cached bytes this frame was sized for are gone: no address yet,
            // or the object is proven deleted. Either way the frame is compact.
            if frameMode == .picture, !showingPicture { recordDecode(false, cacheId: cacheId) }
            return
        }
        loadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            // Bytes come from the paired computer's own server, opened with
            // the session key (CCMediaLoader → SessionTransport.readImage).
            let path = await CCMediaLoader.shared.localPathOrDownload(
                mediaId: mediaId, url: inlineUrl, media: media)
            guard !Task.isCancelled else { return }
            var image: UIImage?
            if let path {
                let url = URL(fileURLWithPath: path)
                image = await Self.decodeInline {
                    AgentFileImageDecoder.image(at: url, maxPixelSize: AgentImageThumbPolicy.maxInlinePixelSize)
                }
            }
            guard !Task.isCancelled, self.loadedKey == mediaId else { return }
            if let image { Self.decodedImages.setObject(image, forKey: cacheId as NSString) }
            if image == nil, self.showingPicture, self.frameMode == .picture {
                // Keep the readable sibling variant rather than replacing it with an error.
                self.applyPhase(.ready, image: nil)
                return
            }
            self.applyPhase(
                AgentImageThumbPolicy.phase(
                    hasRenderableURL: true,
                    downloadFinished: true,
                    decoded: image != nil,
                    expired: path == nil
                        && CCMediaLoader.shared.isExpired(mediaId: mediaId, url: inlineUrl, expiresAt: media.expiresAt)),
                image: image)
            self.recordDecode(image != nil, cacheId: cacheId)
        }
    }

    @objc private func handleTap() {
        if expired { return }
        if retryNeeded {
            if let media {
                AgentImagePictureLedger.shared.forget(
                    Self.candidateCacheIds(media, generated: configuredBlock?.isGeneratedImage == true))
            }
            onRetry?()
            guard var block = configuredBlock else { return }
            // The model now owns a fresh bounded read; paint loading until its
            // next publication instead of the stale failed state.
            block.mediaUnavailable = false
            configure(block)
            return
        }
        // A pending outbox copy has no remote original to open yet.
        guard let media, frameMode == .picture, configuredBlock?.pendingImage == nil else { return }
        onTap?(media)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        loadTask?.cancel()
        loadTask = nil
        loadedKey = nil
        configuredBlock = nil
        onRetry = nil
        onFrameChange = nil
        retryNeeded = false
        showingPicture = false
        expired = false
        spinner.stopAnimating()
        compactSpinner.stopAnimating()
        imageView.image = nil
        imageView.tintColor = nil
        compactIcon.image = nil
        compactStatus.text = nil
        compactDetail.text = nil
        titleLabel.text = nil
        media = nil
        onTap = nil
    }
}

/// Fenced ```text``` / ``` / ~~~ blocks: a real card, not attributed chips
/// inside the prose UITextView. Long lines scroll sideways so ASCII
/// alignment (第一段 under the first hop) stays intact.
private final class CodexCodeFenceView: UIView {
    private let header = UIView()
    private let iconView = UIImageView()
    private let titleLabel = UILabel()
    private let expandButton = UIButton(type: .system)
    private let copyButton = UIButton(type: .system)
    private let scrollView = UIScrollView()
    private let bodyLabel = UILabel()
    private var bodyWidth: NSLayoutConstraint!
    private var bodyHeight: NSLayoutConstraint!
    private var code = ""
    private var titleText = ""

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        backgroundColor = CodexTUITheme.rowBg
        layer.cornerRadius = 14
        layer.borderWidth = 1
        nextingBorderColor(CodexTUITheme.cardBorder)
        clipsToBounds = true
        translatesAutoresizingMaskIntoConstraints = false

        header.translatesAutoresizingMaskIntoConstraints = false
        addSubview(header)

        let symbol = UIImage.SymbolConfiguration(pointSize: 12, weight: .medium)
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.image = UIImage(lucide: "chevron.left.forwardslash.chevron.right", withConfiguration: symbol)
        iconView.tintColor = CodexTUITheme.dim
        iconView.contentMode = .scaleAspectFit
        header.addSubview(iconView)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = .systemFont(ofSize: 13, weight: .semibold)
        titleLabel.textColor = CodexTUITheme.dim
        header.addSubview(titleLabel)

        expandButton.translatesAutoresizingMaskIntoConstraints = false
        expandButton.setImage(
            UIImage(lucide: "arrow.up.left.and.arrow.down.right", withConfiguration: symbol),
            for: .normal
        )
        expandButton.tintColor = CodexTUITheme.dim
        expandButton.accessibilityLabel = L10n.Codex.expandFence
        expandButton.addTarget(self, action: #selector(expandTapped), for: .touchUpInside)
        header.addSubview(expandButton)

        copyButton.translatesAutoresizingMaskIntoConstraints = false
        copyButton.setImage(
            UIImage(lucide: "doc.on.doc", withConfiguration: symbol),
            for: .normal
        )
        copyButton.tintColor = CodexTUITheme.dim
        copyButton.accessibilityLabel = L10n.Codex.copyAction
        copyButton.addTarget(self, action: #selector(copyTapped), for: .touchUpInside)
        header.addSubview(copyButton)

        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.alwaysBounceHorizontal = true
        scrollView.showsHorizontalScrollIndicator = true
        scrollView.showsVerticalScrollIndicator = false
        scrollView.bounces = true
        addSubview(scrollView)

        bodyLabel.translatesAutoresizingMaskIntoConstraints = false
        bodyLabel.numberOfLines = 0
        bodyLabel.lineBreakMode = .byClipping
        bodyLabel.font = ChatPaperTypography.mono(13.5)
        bodyLabel.textColor = CodexTUITheme.fg
        bodyLabel.setContentHuggingPriority(.required, for: .horizontal)
        bodyLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        scrollView.addSubview(bodyLabel)

        bodyWidth = bodyLabel.widthAnchor.constraint(equalToConstant: 1)
        bodyHeight = bodyLabel.heightAnchor.constraint(equalToConstant: 1)

        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: topAnchor),
            header.leadingAnchor.constraint(equalTo: leadingAnchor),
            header.trailingAnchor.constraint(equalTo: trailingAnchor),
            header.heightAnchor.constraint(equalToConstant: 36),

            iconView.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 12),
            iconView.centerYAnchor.constraint(equalTo: header.centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: 14),
            iconView.heightAnchor.constraint(equalToConstant: 14),

            titleLabel.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 6),
            titleLabel.centerYAnchor.constraint(equalTo: header.centerYAnchor),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: expandButton.leadingAnchor, constant: -8),

            copyButton.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -8),
            copyButton.centerYAnchor.constraint(equalTo: header.centerYAnchor),
            copyButton.widthAnchor.constraint(equalToConstant: 32),
            copyButton.heightAnchor.constraint(equalToConstant: 32),

            expandButton.trailingAnchor.constraint(equalTo: copyButton.leadingAnchor, constant: -2),
            expandButton.centerYAnchor.constraint(equalTo: header.centerYAnchor),
            expandButton.widthAnchor.constraint(equalToConstant: 32),
            expandButton.heightAnchor.constraint(equalToConstant: 32),

            scrollView.topAnchor.constraint(equalTo: header.bottomAnchor),
            scrollView.leadingAnchor.constraint(equalTo: leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: bottomAnchor),
            // This scroller is horizontal only. Content constraints alone do
            // not give its viewport a height during explicit cell measurement.
            scrollView.heightAnchor.constraint(equalTo: bodyLabel.heightAnchor, constant: 20),

            bodyLabel.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor, constant: 8),
            bodyLabel.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor, constant: 12),
            bodyLabel.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor, constant: -12),
            bodyLabel.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor, constant: -12),
            bodyWidth,
            bodyHeight,
        ])
    }

    func configure(language: String?, code: String) {
        self.code = CodexTUIFormatting.fenceBody(code)
        titleText = CodexTUIFormatting.fenceTitle(language: language)
        titleLabel.text = titleText

        let preview = CodexTUIFormatting.fenceCardPreview(self.code)
        let font = ChatPaperTypography.mono(13.5)
        let para = NSMutableParagraphStyle()
        para.lineBreakMode = .byClipping
        para.lineSpacing = 3
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .paragraphStyle: para,
            .foregroundColor: CodexTUITheme.fg,
        ]
        bodyLabel.attributedText = NSAttributedString(string: preview, attributes: attrs)

        let bounds = (preview as NSString).boundingRect(
            with: CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: attrs,
            context: nil
        )
        let lineHeight = font.lineHeight + 3
        let visible = min(
            CodexTUIFormatting.fenceLineCount(preview),
            CodexTUIFormatting.fenceCardMaxVisibleLines
        )
        bodyWidth.constant = max(ceil(bounds.width) + 2, 1)
        bodyHeight.constant = max(ceil(CGFloat(visible) * lineHeight), ceil(font.lineHeight))
    }

    @objc private func copyTapped() {
        UIPasteboard.general.string = code
        let original = copyButton.tintColor
        copyButton.tintColor = CodexTUITheme.accent
        UIView.animate(withDuration: 0.25, delay: 0.45, options: .curveEaseOut) {
            self.copyButton.tintColor = original
        }
    }

    @objc private func expandTapped() {
        if let owner = sequence(first: superview, next: { $0?.superview })
            .compactMap({ $0 as? (UIView & TranscriptTextReading) }).first {
            owner.onReadTranscriptText?(code)
            return
        }
        guard let host = nearestViewController() else { return }
        let preview = CodexPlainTextPreviewController(title: titleText, body: code)
        let nav = UINavigationController(rootViewController: preview)
        nav.modalPresentationStyle = .pageSheet
        if let sheet = nav.sheetPresentationController {
            sheet.detents = [.large()]
            sheet.prefersGrabberVisible = true
        }
        host.present(nav, animated: true)
    }

    private func nearestViewController() -> UIViewController? {
        var responder: UIResponder? = self
        while let current = responder {
            if let vc = current as? UIViewController { return vc }
            responder = current.next
        }
        return nil
    }
}

/// The full reader virtualizes bounded text pieces instead of measuring one
/// potentially enormous label. Copy always uses the complete original source.
final class CodexPlainTextPreviewController: UITableViewController {
    private let titleText: String
    private let body: String
    private let pages: [String]

    init(title: String, body: String) {
        self.titleText = title
        self.body = body
        pages = CodexPaperTextPages.split(body)
        super.init(style: .plain)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = titleText
        tableView.backgroundColor = CodexTUITheme.rowBg
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = 300
        tableView.rowHeight = UITableView.automaticDimension
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            title: L10n.Codex.doneFence, style: .plain, target: self, action: #selector(close))
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            image: UIImage(lucide: "doc.on.doc"), style: .plain, target: self, action: #selector(copyAll))
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { pages.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "text-page")
            ?? UITableViewCell(style: .default, reuseIdentifier: "text-page")
        cell.selectionStyle = .none
        cell.backgroundColor = .clear
        let text: UITextView
        if let existing = cell.contentView.viewWithTag(7) as? UITextView {
            text = existing
        } else {
            text = UITextView()
            text.tag = 7
            text.isEditable = false
            text.isScrollEnabled = false
            text.backgroundColor = .clear
            text.translatesAutoresizingMaskIntoConstraints = false
            cell.contentView.addSubview(text)
            NSLayoutConstraint.activate([
                text.topAnchor.constraint(equalTo: cell.contentView.topAnchor),
                text.bottomAnchor.constraint(equalTo: cell.contentView.bottomAnchor),
                text.leadingAnchor.constraint(equalTo: cell.contentView.leadingAnchor, constant: 16),
                text.trailingAnchor.constraint(equalTo: cell.contentView.trailingAnchor, constant: -16),
            ])
        }
        text.font = ChatPaperTypography.mono(14)
        text.textColor = CodexTUITheme.fg
        text.text = pages[indexPath.row]
        return cell
    }

    @objc private func close() { dismiss(animated: true) }
    @objc private func copyAll() { UIPasteboard.general.string = body }
}

final class CodexAssistantCell: CodexBaseCell {
    static let reuseId = "CodexAssistantCell"

    private let stack = UIStackView()
    private let statusLabel = UILabel()
    private let separator = UIView()
    private let bodyStack = UIStackView()
    private let fileStack = UIStackView()
    private struct BodyKey: Equatable {
        let text: String
        let streaming: Bool
        let width: CGFloat
        let scale: ChatTextScalePolicy.Level
        let isZh: Bool
    }
    private var renderedBodyKey: BodyKey?
    private var renderedSegments: [CodexMarkdownSegment] = []
    private var renderedSegmentStreaming: [Bool] = []
    private var renderedWidth: CGFloat = 0
    private var renderedIsZh: Bool?
    private var renderedScale: ChatTextScalePolicy.Level?
    private var renderedFiles: [CodexFileReferenceDisplay] = []
    private var renderedFilesScale: ChatTextScalePolicy.Level?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        stack.axis = .vertical
        stack.spacing = 0
        stack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(stack)

        statusLabel.font = ChatPaperTypography.system(13)
        statusLabel.textColor = CodexTUITheme.dim
        statusLabel.numberOfLines = 0

        separator.backgroundColor = CodexTUITheme.separator
        separator.translatesAutoresizingMaskIntoConstraints = false

        bodyStack.axis = .vertical
        bodyStack.spacing = 10
        bodyStack.translatesAutoresizingMaskIntoConstraints = false
        stack.addArrangedSubview(bodyStack)

        fileStack.axis = .vertical
        fileStack.spacing = 8
        fileStack.translatesAutoresizingMaskIntoConstraints = false
        fileStack.isHidden = true
        stack.addArrangedSubview(fileStack)
        stack.addArrangedSubview(separator)
        stack.addArrangedSubview(statusLabel)

        stack.setCustomSpacing(ChatPaperTypography.spacing(16), after: statusLabel)
        stack.setCustomSpacing(ChatPaperTypography.spacing(10), after: separator)
        stack.setCustomSpacing(ChatPaperTypography.spacing(12), after: bodyStack)

        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: contentView.topAnchor),
            stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            separator.heightAnchor.constraint(equalToConstant: 1),
        ])
    }

    func configure(
        _ block: CodexBlock,
        excludingFileTargets: [String] = [],
        tableWidth: CGFloat = 320,
        segments: [CodexMarkdownSegment]? = nil,
        onFilePreview: ((CodexFileReferenceDisplay) -> Void)?
    ) {
        let text = CodexTUIFormatting.transcriptLayoutText(block.text)
        let bodyKey = BodyKey(text: text.text, streaming: block.isStreaming,
                              width: tableWidth, scale: ChatTextScalePolicy.currentLevel(),
                              isZh: L10n.isZh)
        if renderedBodyKey != bodyKey || segments.map({ renderedSegments != $0 }) == true {
            rebuildBody(
                segments ?? CodexTableSegmentCache.segments(text.text),
                isStreaming: block.isStreaming,
                width: tableWidth
            )
            renderedBodyKey = bodyKey
        }
        configureFileReferences(
            CodexTUIFormatting.fileReferences(in: text.text, excludingTargets: excludingFileTargets),
            onFilePreview: onFilePreview
        )
        statusLabel.font = ChatPaperTypography.system(13)
        stack.setCustomSpacing(ChatPaperTypography.spacing(10), after: separator)
        stack.setCustomSpacing(ChatPaperTypography.spacing(12), after: bodyStack)
        let settled = !(block.isStreaming || block.isTurnInProgress)
        let processed = settled ? CodexTUIFormatting.processedStatusText(block.statsLine) : nil
        // Codex thread goal footnote rides the same final-answer footer row.
        let goal = settled ? block.goalAchievedText : nil
        let parts = [processed, goal].compactMap { $0 }
        let status = parts.isEmpty ? nil : parts.joined(separator: " · ")
        statusLabel.text = status
        statusLabel.isHidden = status == nil
        separator.isHidden = status == nil
    }

    private func rebuildBody(_ segments: [CodexMarkdownSegment], isStreaming: Bool, width: CGFloat) {
        let parts = segments.isEmpty ? [CodexMarkdownSegment.prose("")] : segments
        let scale = ChatTextScalePolicy.currentLevel()
        let geometryChanged = renderedScale != scale || renderedWidth != width || renderedIsZh != L10n.isZh
        while bodyStack.arrangedSubviews.count > parts.count {
            let view = bodyStack.arrangedSubviews.last!
            bodyStack.removeArrangedSubview(view); view.removeFromSuperview()
        }
        for (index, segment) in parts.enumerated() {
            let streaming = index == parts.count - 1 && isStreaming
            if !geometryChanged, index < renderedSegments.count,
               renderedSegments[index] == segment,
               renderedSegmentStreaming[index] == streaming { continue }
            let existing = bodyStack.arrangedSubviews.indices.contains(index)
                ? bodyStack.arrangedSubviews[index] : nil
            let next: UIView
            switch segment {
            case .prose(let raw):
                let tv = (existing as? CodexTranscriptTextView) ?? CodexTranscriptTextView()
                configureCodexTextView(tv, selectable: false)
                tv.font = ChatPaperTypography.system(codexAssistantBodySize, weight: .regular)
                tv.textColor = CodexTUITheme.fg
                tv.linkTextAttributes = [
                    .foregroundColor: CodexTUITheme.accent,
                    .underlineStyle: NSUnderlineStyle.single.rawValue,
                ]
                let rendered = CodexMarkdownNSRenderer.render(
                    CodexFilePresentation.normalizedTranscript(raw), isStreaming: streaming)
                // Keep the active text container. Unchanged pieces above it
                // skipped this branch and retain their attributed text.
                if tv.attributedText != rendered { tv.attributedText = rendered }
                next = tv
            case .table(let document):
                let table = (existing as? CodexTableView) ?? CodexTableView()
                table.configure(document, width: width, isStreaming: streaming)
                next = table
            case .fence(let language, let code):
                let card = (existing as? CodexCodeFenceView) ?? CodexCodeFenceView()
                card.configure(language: language, code: code)
                next = card
            }
            if existing !== next {
                if let existing { bodyStack.removeArrangedSubview(existing); existing.removeFromSuperview() }
                bodyStack.insertArrangedSubview(next, at: index)
            }
        }
        updateBodyAccessibility()
        renderedIsZh = L10n.isZh
        renderedSegments = parts
        renderedSegmentStreaming = parts.indices.map { $0 == parts.count - 1 && isStreaming }
        renderedScale = scale
        renderedWidth = width
        statusLabel.font = ChatPaperTypography.system(13)
    }

    private func updateBodyAccessibility() {
        // A UITextView's built-in accessible URL can open Safari. Expose the
        // localhost-containing prose through the same action as a direct tap.
        var hasLocalhostLink = false
        var elements: [Any] = []
        for view in bodyStack.arrangedSubviews {
            if let textView = view as? CodexTranscriptTextView {
                let textElements = textView.localhostAccessibilityElements(in: bodyStack)
                textView.accessibilityElementsHidden = textElements != nil
                if let textElements {
                    hasLocalhostLink = true
                    elements.append(contentsOf: textElements)
                    continue
                }
            }
            elements.append(view)
        }
        bodyStack.accessibilityElements = hasLocalhostLink ? elements : nil
    }

    private func configureFileReferences(_ references: [CodexFileReferenceDisplay], onFilePreview: ((CodexFileReferenceDisplay) -> Void)?) {
        let scale = ChatTextScalePolicy.currentLevel()
        guard references != renderedFiles || scale != renderedFilesScale else { return }
        renderedFiles = references
        renderedFilesScale = scale
        fileStack.arrangedSubviews.forEach { view in
            fileStack.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        fileStack.isHidden = references.isEmpty
        for reference in references {
            let card = CodexFileReferenceCardView()
            card.configure(reference, onOpen: onFilePreview)
            fileStack.addArrangedSubview(card)
        }
    }
}

final class CodexThinkingCell: CodexBaseCell {
    static let reuseId = "CodexThinkingCell"

    private let bulletLabel = CodexSpinnerLabel()
    private let textView = TranscriptCopyTextView()
    private let expandButton = UIButton(type: .system)
    private var onToggle: (() -> Void)?
    private var textBottomConstraint: NSLayoutConstraint!
    private var buttonTopConstraint: NSLayoutConstraint!
    private var buttonBottomConstraint: NSLayoutConstraint!

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        bulletLabel.glyphs = CodexSpinnerLabel.dotPulse
        bulletLabel.font = ChatPaperTypography.mono(13, weight: .bold)
        bulletLabel.textColor = CodexTUITheme.dim
        bulletLabel.translatesAutoresizingMaskIntoConstraints = false
        bulletLabel.setContentHuggingPriority(.required, for: .horizontal)
        contentView.addSubview(bulletLabel)

        configureCodexTextView(textView)
        textView.font = ChatPaperTypography.monoItalic(codexBodySize)
        textView.textColor = CodexTUITheme.dim
        contentView.addSubview(textView)

        configureExpandButton(expandButton)
        expandButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        contentView.addSubview(expandButton)

        NSLayoutConstraint.activate([
            bulletLabel.topAnchor.constraint(equalTo: contentView.topAnchor),
            bulletLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),

            textView.topAnchor.constraint(equalTo: contentView.topAnchor),
            textView.leadingAnchor.constraint(equalTo: bulletLabel.trailingAnchor, constant: 8),
            textView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),

            expandButton.leadingAnchor.constraint(equalTo: textView.leadingAnchor),
            expandButton.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor),
        ])
        textBottomConstraint = textView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor)
        buttonTopConstraint = expandButton.topAnchor.constraint(equalTo: textView.bottomAnchor, constant: 4)
        buttonBottomConstraint = expandButton.bottomAnchor.constraint(equalTo: contentView.bottomAnchor)
    }

    func configure(_ block: CodexBlock, expanded: Bool, onToggle: (() -> Void)?) {
        self.onToggle = onToggle
        bulletLabel.isAnimating = block.isStreaming
        let body = block.text.isEmpty
            ? (block.isStreaming ? (L10n.isZh ? "正在思考" : "Thinking") : (L10n.isZh ? "思考" : "Reasoning"))
            : block.text
        let preview = block.isStreaming || expanded
            ? CodexTUIFormatting.expandedOutputLines(body)
            : CodexTUIFormatting.collapsedOutputLines(body, maxRows: CodexTUIFormatting.statusDetailsMaxLines)
        textView.text = preview.lines.joined(separator: "\n")

        if preview.isTruncated || expanded {
            if expanded {
                setExpandButton(expandButton, title: "collapse", systemImage: "chevron.up")
            } else {
                setExpandButton(
                    expandButton,
                    title: preview.omittedLines.map { "+\($0) lines" } ?? (L10n.isZh ? "显示更多" : "show more"),
                    systemImage: "plus.circle")
            }
            expandButton.isHidden = false
            textBottomConstraint.isActive = false
            buttonTopConstraint.isActive = true
            buttonBottomConstraint.isActive = true
        } else {
            expandButton.isHidden = true
            setExpandButton(expandButton, title: nil, systemImage: nil)
            buttonTopConstraint.isActive = false
            buttonBottomConstraint.isActive = false
            textBottomConstraint.isActive = true
        }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        bulletLabel.isAnimating = false
        onToggle = nil
    }

    @objc private func toggleTapped() { onToggle?() }
}

/// Official Codex planning/confirming line: light thin copy + live white sweep.
final class CodexReasoningSummaryCell: CodexBaseCell {
    static let reuseId = "CodexReasoningSummaryCell"

    private let bulletLabel = UILabel()
    private let textLabel = CodexShimmerLabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        bulletLabel.text = "•"
        bulletLabel.font = ChatPaperTypography.system(15, weight: .light)
        bulletLabel.textColor = CodexTUITheme.faint
        bulletLabel.translatesAutoresizingMaskIntoConstraints = false
        bulletLabel.setContentHuggingPriority(.required, for: .horizontal)
        contentView.addSubview(bulletLabel)

        textLabel.numberOfLines = 0
        textLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(textLabel)

        NSLayoutConstraint.activate([
            bulletLabel.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 1),
            bulletLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            textLabel.topAnchor.constraint(equalTo: contentView.topAnchor),
            textLabel.leadingAnchor.constraint(equalTo: bulletLabel.trailingAnchor, constant: 6),
            textLabel.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            textLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
    }

    func configure(_ block: CodexBlock) {
        textLabel.attributedText = CodexTUIFormatting.officialReasoningSummaryText(block.text)
        textLabel.isShimmering = block.isStreaming
        bulletLabel.alpha = block.isStreaming ? 0.85 : 1
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        textLabel.isShimmering = false
    }
}

final class CodexToolUseCell: CodexBaseCell {
    static let reuseId = "CodexToolUseCell"

    private let stack = UIStackView()
    private let toolRow = UIStackView()
    private let iconView = UIImageView()
    private let titleLabel = UILabel()
    private let disclosureLabel = UILabel()
    private let cardView = UIView()
    private let cardIconBox = UIView()
    private let cardIconView = UIImageView()
    private let cardTitleLabel = UILabel()
    private let cardSubtitleLabel = UILabel()
    private let openButton = UIButton(type: .system)
    // Read-only detail panel, revealed below the compact card when 打开 is tapped.
    private let detailsContainer = UIView()
    private let detailsStack = UIStackView()
    private var onToggle: (() -> Void)?
    private var iconWidth: NSLayoutConstraint!
    private var iconHeight: NSLayoutConstraint!

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func openTapped() { onToggle?() }

    private func setupUI() {
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(stack)

        toolRow.axis = .horizontal
        toolRow.alignment = .center
        toolRow.spacing = ChatPaperTypography.spacing(6)
        toolRow.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(openTapped)))
        stack.addArrangedSubview(toolRow)

        iconView.image = UIImage(lucide: "terminal")
        iconView.tintColor = CodexTUITheme.faint
        iconView.contentMode = .scaleAspectFit
        iconView.setContentHuggingPriority(.required, for: .horizontal)
        toolRow.addArrangedSubview(iconView)

        titleLabel.font = ChatPaperTypography.system(13, weight: .medium)
        titleLabel.textColor = CodexTUITheme.faint
        titleLabel.numberOfLines = 1
        titleLabel.lineBreakMode = .byTruncatingTail
        toolRow.addArrangedSubview(titleLabel)
        disclosureLabel.textColor = CodexTUITheme.faint
        disclosureLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        disclosureLabel.setContentHuggingPriority(.required, for: .horizontal)
        toolRow.addArrangedSubview(disclosureLabel)

        cardView.translatesAutoresizingMaskIntoConstraints = false
        cardView.backgroundColor = NextingTheme.uiSurface
        cardView.layer.cornerRadius = 10
        cardView.layer.borderWidth = 1
        cardView.nextingBorderColor(CodexTUITheme.cardBorder)
        cardView.layer.shadowColor = UIColor.black.cgColor
        cardView.layer.shadowOpacity = 0.07
        cardView.layer.shadowRadius = 6
        cardView.layer.shadowOffset = CGSize(width: 0, height: 2)
        cardView.isHidden = true
        stack.addArrangedSubview(cardView)

        cardIconBox.translatesAutoresizingMaskIntoConstraints = false
        cardIconBox.backgroundColor = CodexTUITheme.rowBg
        cardIconBox.layer.cornerRadius = 10
        cardView.addSubview(cardIconBox)

        cardIconView.translatesAutoresizingMaskIntoConstraints = false
        cardIconView.tintColor = CodexTUITheme.dim
        cardIconView.contentMode = .scaleAspectFit
        cardIconBox.addSubview(cardIconView)

        cardTitleLabel.translatesAutoresizingMaskIntoConstraints = false
        cardTitleLabel.font = ChatPaperTypography.system(16, weight: .semibold)
        cardTitleLabel.textColor = CodexTUITheme.fg
        cardTitleLabel.numberOfLines = 2
        cardView.addSubview(cardTitleLabel)

        cardSubtitleLabel.translatesAutoresizingMaskIntoConstraints = false
        cardSubtitleLabel.font = ChatPaperTypography.system(15, weight: .regular)
        cardSubtitleLabel.textColor = CodexTUITheme.dim
        cardSubtitleLabel.numberOfLines = 1
        cardView.addSubview(cardSubtitleLabel)

        var config = UIButton.Configuration.plain()
        config.contentInsets = ChatPaperTypography.insets(top: 8, leading: 14, bottom: 8, trailing: 14)
        config.baseForegroundColor = CodexTUITheme.fg
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = ChatPaperTypography.system(15, weight: .semibold)
            return outgoing
        }
        openButton.configuration = config
        openButton.backgroundColor = NextingTheme.uiSurface
        openButton.layer.cornerRadius = 10
        openButton.layer.borderWidth = 1
        openButton.nextingBorderColor(CodexTUITheme.cardBorder)
        openButton.translatesAutoresizingMaskIntoConstraints = false
        openButton.addTarget(self, action: #selector(openTapped), for: .touchUpInside)
        cardView.addSubview(openButton)

        // Read-only detail panel (hidden until 打开). Lives in the outer vertical
        // stack below the compact card, so the card's own layout is untouched and
        // the height still flows through the shared reuseId()+configure() sizing.
        detailsContainer.translatesAutoresizingMaskIntoConstraints = false
        detailsContainer.backgroundColor = CodexTUITheme.rowBg
        detailsContainer.layer.cornerRadius = 10
        detailsContainer.isHidden = true
        stack.addArrangedSubview(detailsContainer)

        detailsStack.axis = .vertical
        detailsStack.spacing = 6
        detailsStack.translatesAutoresizingMaskIntoConstraints = false
        detailsContainer.addSubview(detailsStack)
        NSLayoutConstraint.activate([
            detailsStack.topAnchor.constraint(equalTo: detailsContainer.topAnchor, constant: 8),
            detailsStack.leadingAnchor.constraint(equalTo: detailsContainer.leadingAnchor, constant: 16),
            detailsStack.trailingAnchor.constraint(equalTo: detailsContainer.trailingAnchor, constant: -16),
            detailsStack.bottomAnchor.constraint(equalTo: detailsContainer.bottomAnchor, constant: -8),
        ])

        iconWidth = iconView.widthAnchor.constraint(equalToConstant: 14)
        iconHeight = iconView.heightAnchor.constraint(equalToConstant: 14)
        NSLayoutConstraint.activate([iconWidth, iconHeight])
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: contentView.topAnchor),
            stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 4),
            stack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            cardView.heightAnchor.constraint(greaterThanOrEqualToConstant: 82),

            cardIconBox.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 20),
            cardIconBox.centerYAnchor.constraint(equalTo: cardView.centerYAnchor),
            cardIconBox.widthAnchor.constraint(equalToConstant: 46),
            cardIconBox.heightAnchor.constraint(equalToConstant: 46),

            cardIconView.centerXAnchor.constraint(equalTo: cardIconBox.centerXAnchor),
            cardIconView.centerYAnchor.constraint(equalTo: cardIconBox.centerYAnchor),
            cardIconView.widthAnchor.constraint(equalToConstant: 25),
            cardIconView.heightAnchor.constraint(equalToConstant: 25),

            openButton.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -18),
            openButton.centerYAnchor.constraint(equalTo: cardView.centerYAnchor),
            openButton.heightAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(38)),
            openButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 58),

            cardTitleLabel.leadingAnchor.constraint(equalTo: cardIconBox.trailingAnchor, constant: 14),
            cardTitleLabel.trailingAnchor.constraint(lessThanOrEqualTo: openButton.leadingAnchor, constant: -14),
            cardTitleLabel.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 18),

            cardSubtitleLabel.leadingAnchor.constraint(equalTo: cardTitleLabel.leadingAnchor),
            cardSubtitleLabel.trailingAnchor.constraint(lessThanOrEqualTo: openButton.leadingAnchor, constant: -14),
            cardSubtitleLabel.topAnchor.constraint(equalTo: cardTitleLabel.bottomAnchor, constant: 4),
            cardSubtitleLabel.bottomAnchor.constraint(lessThanOrEqualTo: cardView.bottomAnchor, constant: -16),
        ])
    }

    func configure(_ block: CodexBlock, expanded: Bool = false, onToggle: (() -> Void)? = nil) {
        // Sizing templates and visible cells can survive a conversation-size
        // change. Refresh fonts on configure, not only at allocation time.
        titleLabel.font = ChatPaperTypography.system(13, weight: .medium)
        cardTitleLabel.font = ChatPaperTypography.system(16, weight: .semibold)
        cardSubtitleLabel.font = ChatPaperTypography.system(15, weight: .regular)
        toolRow.spacing = ChatPaperTypography.spacing(6)
        stack.spacing = ChatPaperTypography.spacing(6)
        iconWidth.constant = ChatPaperTypography.spacing(14)
        iconHeight.constant = ChatPaperTypography.spacing(14)
        disclosureLabel.font = ChatPaperTypography.system(9)
        disclosureLabel.isHidden = true
        let presentation = block.preparedToolPresentation ?? CodexPreparedToolPresentation.make(block)
        // Long titles remain available on expansion; a row with no detail
        // action must never silently truncate its only readable content.
        titleLabel.numberOfLines = expanded || presentation.details == nil ? 0 : 1
        titleLabel.text = block.displayTitle ?? presentation.title

        iconView.image = UIImage(lucide: block.toolName == "codex_activity" ? "square.stack" : "terminal")
        if let rows = presentation.details {
            cardView.isHidden = true
            self.onToggle = onToggle
            disclosureLabel.text = expanded ? "▾" : "▸"
            disclosureLabel.isHidden = false
            renderDetails(rows, expanded: expanded)
        } else if let card = presentation.automation {
            cardTitleLabel.text = card.title
            cardSubtitleLabel.text = card.scheduleText
            cardIconView.image = UIImage(lucide: card.systemImageName)
            // Only offer 打开/展开 when there's actually detail to reveal; otherwise
            // hide the button (never show an inert control — that was the bug).
            let hasDetails = !card.details.isEmpty
            self.onToggle = hasDetails ? onToggle : nil
            openButton.isHidden = !hasDetails
            openButton.isUserInteractionEnabled = hasDetails
            if hasDetails {
                var config = openButton.configuration ?? .plain()
                config.title = expanded ? (L10n.isZh ? "收起" : "Hide") : card.openTitle
                openButton.configuration = config
            }
            renderDetails(card.details, expanded: expanded && hasDetails)
            cardView.isHidden = false
        } else {
            self.onToggle = nil
            cardView.isHidden = true
            cardTitleLabel.text = nil
            cardSubtitleLabel.text = nil
            cardIconView.image = nil
            renderDetails([], expanded: false)
        }
    }

    private func renderDetails(_ rows: [CodexAutomationDetailRow], expanded: Bool) {
        detailsStack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        guard expanded, !rows.isEmpty else {
            detailsContainer.isHidden = true
            return
        }
        for row in rows { detailsStack.addArrangedSubview(Self.makeDetailRow(row)) }
        detailsContainer.isHidden = false
    }

    private static func makeDetailRow(_ row: CodexAutomationDetailRow) -> UIView {
        let keyLabel = UILabel()
        keyLabel.text = row.label
        keyLabel.font = ChatPaperTypography.system(13, weight: .semibold)
        keyLabel.textColor = CodexTUITheme.dim
        keyLabel.numberOfLines = 0
        keyLabel.setContentHuggingPriority(.required, for: .horizontal)
        keyLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        keyLabel.widthAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(96)).isActive = true

        let valueLabel = UILabel()
        valueLabel.text = row.value
        valueLabel.font = ChatPaperTypography.system(13, weight: .regular)
        valueLabel.textColor = CodexTUITheme.fg
        valueLabel.numberOfLines = 0

        let h = UIStackView(arrangedSubviews: [keyLabel, valueLabel])
        h.axis = .horizontal
        h.alignment = .top
        h.spacing = 12
        return h
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        onToggle = nil
        openButton.isHidden = false
        cardView.isHidden = true
        cardTitleLabel.text = nil
        cardSubtitleLabel.text = nil
        cardIconView.image = nil
        detailsStack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        detailsContainer.isHidden = true
    }
}

final class CodexFileChangeCell: CodexBaseCell {
    static let reuseId = "CodexFileChangeCell"

    private let cardView = UIView()
    private let headerView = UIView()
    private let iconBox = UIView()
    private let iconView = UIImageView()
    private let titleLabel = UILabel()
    private let summaryLabel = UILabel()
    private let actionStack = UIStackView()
    private let undoButton = UIButton(type: .system)
    private let reviewButton = UIButton(type: .system)
    private let separator = UIView()
    private let filesStack = UIStackView()
    private let showMoreButton = UIButton(type: .system)
    private var filesStackHeight: NSLayoutConstraint!
    private var showMoreZeroHeight: NSLayoutConstraint!
    private var showMoreVisibleHeight: NSLayoutConstraint!
    private var previewReferences: [CodexFileReferenceDisplay] = []
    private var onFilePreview: ((CodexFileReferenceDisplay) -> Void)?
    private var onToggle: (() -> Void)?
    private var blockId: String?
    private var mutationAction: CodexFilePatchAction?
    private var onAction: ((CodexFileChangeCardAction) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        cardView.translatesAutoresizingMaskIntoConstraints = false
        cardView.backgroundColor = NextingTheme.uiSurface
        cardView.layer.cornerRadius = 14
        cardView.layer.borderWidth = 1
        cardView.nextingBorderColor(CodexTUITheme.cardBorder)
        cardView.clipsToBounds = true
        contentView.addSubview(cardView)

        headerView.translatesAutoresizingMaskIntoConstraints = false
        cardView.addSubview(headerView)

        iconBox.translatesAutoresizingMaskIntoConstraints = false
        iconBox.backgroundColor = CodexTUITheme.rowBg
        iconBox.layer.cornerRadius = 12
        headerView.addSubview(iconBox)

        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.image = UIImage(lucide: "doc.badge.plus")
        iconView.tintColor = CodexTUITheme.dim
        iconView.contentMode = .scaleAspectFit
        iconView.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 21, weight: .medium)
        iconBox.addSubview(iconView)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = ChatPaperTypography.system(18, weight: .semibold)
        titleLabel.textColor = CodexTUITheme.fg
        titleLabel.numberOfLines = 1
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        headerView.addSubview(titleLabel)

        summaryLabel.translatesAutoresizingMaskIntoConstraints = false
        summaryLabel.font = ChatPaperTypography.system(15, weight: .medium)
        summaryLabel.numberOfLines = 1
        headerView.addSubview(summaryLabel)

        actionStack.translatesAutoresizingMaskIntoConstraints = false
        actionStack.axis = .horizontal
        actionStack.alignment = .center
        actionStack.spacing = 8
        headerView.addSubview(actionStack)

        configureActionButton(
            undoButton,
            title: L10n.isZh ? "撤销" : "Undo",
            imageName: "arrow.uturn.backward"
        )
        undoButton.addTarget(self, action: #selector(undoTapped), for: .touchUpInside)
        actionStack.addArrangedSubview(undoButton)

        configureActionButton(
            reviewButton,
            title: L10n.isZh ? "审核" : "Review",
            imageName: "checklist"
        )
        reviewButton.addTarget(self, action: #selector(reviewTapped), for: .touchUpInside)
        actionStack.addArrangedSubview(reviewButton)

        separator.translatesAutoresizingMaskIntoConstraints = false
        separator.backgroundColor = CodexTUITheme.cardBorder
        cardView.addSubview(separator)

        filesStack.axis = .vertical
        filesStack.alignment = .fill
        filesStack.spacing = 0
        filesStack.translatesAutoresizingMaskIntoConstraints = false
        cardView.addSubview(filesStack)
        filesStackHeight = filesStack.heightAnchor.constraint(equalToConstant: 0)

        configureShowMoreButton()
        showMoreButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        cardView.addSubview(showMoreButton)
        showMoreZeroHeight = showMoreButton.heightAnchor.constraint(equalToConstant: 0)
        showMoreVisibleHeight = showMoreButton.heightAnchor.constraint(
            equalToConstant: CodexTranscriptPresentationPolicy.fileChangeDisclosureHeight
        )

        NSLayoutConstraint.activate([
            cardView.topAnchor.constraint(equalTo: contentView.topAnchor),
            cardView.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            cardView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            cardView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            headerView.topAnchor.constraint(equalTo: cardView.topAnchor),
            headerView.leadingAnchor.constraint(equalTo: cardView.leadingAnchor),
            headerView.trailingAnchor.constraint(equalTo: cardView.trailingAnchor),
            headerView.heightAnchor.constraint(
                equalToConstant: CodexTranscriptPresentationPolicy.fileChangeHeaderHeight
            ),

            iconBox.leadingAnchor.constraint(equalTo: headerView.leadingAnchor, constant: 16),
            iconBox.topAnchor.constraint(equalTo: headerView.topAnchor, constant: 18),
            iconBox.widthAnchor.constraint(equalToConstant: 48),
            iconBox.heightAnchor.constraint(equalToConstant: 48),

            iconView.centerXAnchor.constraint(equalTo: iconBox.centerXAnchor),
            iconView.centerYAnchor.constraint(equalTo: iconBox.centerYAnchor),

            actionStack.trailingAnchor.constraint(equalTo: headerView.trailingAnchor, constant: -14),
            actionStack.topAnchor.constraint(equalTo: headerView.topAnchor, constant: 20),

            undoButton.heightAnchor.constraint(equalToConstant: 34),
            reviewButton.heightAnchor.constraint(equalToConstant: 34),

            titleLabel.leadingAnchor.constraint(equalTo: iconBox.trailingAnchor, constant: 14),
            titleLabel.topAnchor.constraint(equalTo: headerView.topAnchor, constant: 20),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: actionStack.leadingAnchor, constant: -10),

            summaryLabel.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            summaryLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 5),
            summaryLabel.trailingAnchor.constraint(lessThanOrEqualTo: actionStack.leadingAnchor, constant: -10),
            summaryLabel.bottomAnchor.constraint(lessThanOrEqualTo: headerView.bottomAnchor, constant: -18),

            separator.topAnchor.constraint(equalTo: headerView.bottomAnchor),
            separator.leadingAnchor.constraint(equalTo: cardView.leadingAnchor),
            separator.trailingAnchor.constraint(equalTo: cardView.trailingAnchor),
            separator.heightAnchor.constraint(equalToConstant: 1),

            filesStack.topAnchor.constraint(equalTo: separator.bottomAnchor, constant: 10),
            filesStack.leadingAnchor.constraint(equalTo: cardView.leadingAnchor),
            filesStack.trailingAnchor.constraint(equalTo: cardView.trailingAnchor),
            filesStackHeight,

            showMoreButton.topAnchor.constraint(equalTo: filesStack.bottomAnchor, constant: 6),
            showMoreButton.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 16),
            showMoreButton.trailingAnchor.constraint(lessThanOrEqualTo: cardView.trailingAnchor, constant: -16),
            showMoreButton.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: -13),
        ])
    }

    private func configureActionButton(_ button: UIButton, title: String, imageName: String) {
        var config = UIButton.Configuration.plain()
        config.title = title
        config.image = UIImage(lucide: imageName)
        config.imagePadding = 5
        config.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 8, bottom: 6, trailing: 8)
        config.baseForegroundColor = CodexTUITheme.fg
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = ChatPaperTypography.system(14, weight: .semibold)
            return outgoing
        }
        button.configuration = config
        button.backgroundColor = NextingTheme.uiSurface
        button.layer.cornerRadius = 10
        button.layer.borderWidth = 1
        button.nextingBorderColor(CodexTUITheme.cardBorder)
        button.setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    private func configureShowMoreButton() {
        showMoreButton.translatesAutoresizingMaskIntoConstraints = false
        var config = UIButton.Configuration.plain()
        config.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0)
        config.imagePadding = 5
        config.baseForegroundColor = CodexTUITheme.fg
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = ChatPaperTypography.system(16, weight: .semibold)
            return outgoing
        }
        showMoreButton.configuration = config
        showMoreButton.contentHorizontalAlignment = .leading
    }

    func configure(
        _ block: CodexBlock,
        expanded: Bool,
        onToggle: (() -> Void)?,
        onAction: ((CodexFileChangeCardAction) -> Void)?,
        onFilePreview: ((CodexFileReferenceDisplay) -> Void)?
    ) {
        blockId = block.id
        self.onFilePreview = onFilePreview
        self.onToggle = onToggle
        self.onAction = onAction
        guard let display = CodexTUIFormatting.fileChangeDisplay(for: block, expanded: expanded) else {
            titleLabel.text = nil
            summaryLabel.attributedText = nil
            previewReferences = []
            clearFileRows()
            showMoreButton.isHidden = true
            showMoreVisibleHeight.isActive = false
            showMoreZeroHeight.isActive = true
            contentView.isUserInteractionEnabled = false
            mutationAction = nil
            undoButton.isHidden = true
            undoButton.isEnabled = false
            reviewButton.isHidden = true
            reviewButton.isEnabled = false
            stopPulse()
            return
        }
        previewReferences = display.files.map(\.reference)
        contentView.isUserInteractionEnabled = true
        titleLabel.text = display.verb
        summaryLabel.attributedText = attributedSummary(display)
        configureFileRows(display.files)
        configureShowMore(hiddenFileCount: display.hiddenFileCount, expanded: expanded)
        configureActions(block: block, fileCount: block.fileChanges?.count ?? 0)
        if display.isRunning {
            startPulse()
        } else {
            stopPulse()
        }
    }

    private func configureActions(block: CodexBlock, fileCount: Int) {
        reviewButton.isHidden = false
        reviewButton.isEnabled = fileCount > 0
        reviewButton.accessibilityLabel = L10n.Codex.reviewChanges(fileCount)

        var configuration = undoButton.configuration ?? .plain()
        configuration.showsActivityIndicator = false
        mutationAction = nil
        switch block.fileChangeActionState {
        case .available(let action), .failed(let action, _):
            guard !block.isRunning else {
                undoButton.isHidden = true
                undoButton.configuration = configuration
                return
            }
            mutationAction = action
            undoButton.isHidden = false
            undoButton.isEnabled = true
            configuration.title = action == .undo
                ? L10n.Codex.undoChange
                : L10n.Codex.reapplyChange
            configuration.image = UIImage(lucide: action == .undo
                    ? "arrow.uturn.backward"
                    : "arrow.uturn.forward"
            )
            undoButton.accessibilityLabel = action == .undo
                ? L10n.Codex.undoChanges(fileCount)
                : L10n.Codex.reapplyChanges(fileCount)
        case .applying(let action, _):
            reviewButton.isEnabled = false
            undoButton.isHidden = false
            undoButton.isEnabled = false
            configuration.title = action == .undo
                ? L10n.Codex.undoingChange
                : L10n.Codex.reapplyingChange
            configuration.image = nil
            configuration.showsActivityIndicator = true
        case .unavailable:
            // Safe fallback for old bridges and non-git patches: Review remains
            // useful, but a misleading command-shaped Undo is never shown.
            undoButton.isHidden = true
            undoButton.isEnabled = false
        }
        undoButton.configuration = configuration
    }

    @objc private func fileRowTapped(_ gesture: UITapGestureRecognizer) {
        guard let index = gesture.view?.tag,
              previewReferences.indices.contains(index) else { return }
        onFilePreview?(previewReferences[index])
    }

    private func configureFileRows(_ files: [CodexFileChangeFileDisplay]) {
        clearFileRows()
        guard !files.isEmpty else {
            filesStack.isHidden = true
            return
        }
        filesStack.isHidden = false
        for (index, file) in files.enumerated() {
            let fileRow = UIView()
            fileRow.tag = index
            fileRow.isUserInteractionEnabled = true
            fileRow.translatesAutoresizingMaskIntoConstraints = false

            let label = UILabel()
            label.translatesAutoresizingMaskIntoConstraints = false
            label.text = file.title
            label.font = ChatPaperTypography.system(16, weight: .medium)
            label.textColor = CodexTUITheme.fg
            label.numberOfLines = 1
            label.lineBreakMode = .byTruncatingMiddle
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            fileRow.addSubview(label)

            let stats = UILabel()
            stats.translatesAutoresizingMaskIntoConstraints = false
            stats.attributedText = attributedCounts(added: file.addedText, removed: file.removedText, fontSize: 16)
            stats.setContentCompressionResistancePriority(.required, for: .horizontal)
            fileRow.addSubview(stats)

            NSLayoutConstraint.activate([
                fileRow.heightAnchor.constraint(greaterThanOrEqualToConstant: 36),

                label.topAnchor.constraint(equalTo: fileRow.topAnchor, constant: 5),
                label.leadingAnchor.constraint(equalTo: fileRow.leadingAnchor, constant: 16),
                label.bottomAnchor.constraint(equalTo: fileRow.bottomAnchor, constant: -5),
                label.trailingAnchor.constraint(lessThanOrEqualTo: stats.leadingAnchor, constant: -12),

                stats.centerYAnchor.constraint(equalTo: label.centerYAnchor),
                stats.trailingAnchor.constraint(equalTo: fileRow.trailingAnchor, constant: -16),
            ])

            fileRow.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(fileRowTapped(_:))))
            filesStack.addArrangedSubview(fileRow)
        }
        filesStackHeight.constant = CodexTranscriptPresentationPolicy.fileChangeFilesHeight(
            visibleFileCount: files.count
        )
    }

    private func configureShowMore(hiddenFileCount: Int, expanded: Bool) {
        let shouldShow = hiddenFileCount > 0 || expanded
        showMoreButton.isHidden = !shouldShow
        showMoreZeroHeight.isActive = false
        showMoreVisibleHeight.isActive = false
        if shouldShow {
            showMoreVisibleHeight.isActive = true
        } else {
            showMoreZeroHeight.isActive = true
        }
        guard shouldShow else {
            var config = showMoreButton.configuration ?? .plain()
            config.title = nil
            config.image = nil
            showMoreButton.configuration = config
            return
        }

        let title: String
        if expanded {
            if hiddenFileCount > 0 {
                title = L10n.isZh ? "收起 · 还有 \(hiddenFileCount) 个文件未显示" : "Collapse · \(hiddenFileCount) files still hidden"
            } else {
                title = L10n.isZh ? "收起" : "Collapse"
            }
        } else {
            title = L10n.isZh ? "再显示 \(hiddenFileCount) 个文件" : "Show \(hiddenFileCount) more files"
        }
        var config = showMoreButton.configuration ?? .plain()
        config.title = title
        config.image = UIImage(lucide: expanded ? "chevron.up" : "chevron.down")
        config.imagePlacement = .trailing
        showMoreButton.configuration = config
    }

    private func clearFileRows() {
        for view in filesStack.arrangedSubviews {
            filesStack.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        filesStackHeight.constant = 0
    }

    private func attributedSummary(_ display: CodexFileChangeDisplay) -> NSAttributedString {
        let out = NSMutableAttributedString()
        if let path = display.pathText {
            out.append(NSAttributedString(string: path, attributes: [
                .font: ChatPaperTypography.system(15, weight: .medium),
                .foregroundColor: CodexTUITheme.dim,
            ]))
            if display.addedText != nil || display.removedText != nil {
                out.append(NSAttributedString(string: "  ", attributes: [
                    .font: ChatPaperTypography.system(15, weight: .medium),
                    .foregroundColor: CodexTUITheme.dim,
                ]))
            }
        }
        out.append(attributedCounts(added: display.addedText, removed: display.removedText, fontSize: 15))
        return out
    }

    private func attributedCounts(added: String?, removed: String?, fontSize: CGFloat) -> NSAttributedString {
        let out = NSMutableAttributedString()
        if let added {
            out.append(NSAttributedString(string: added, attributes: [
                .font: ChatPaperTypography.system(fontSize, weight: .medium),
                .foregroundColor: UIColor.systemGreen,
            ]))
        }
        if let removed {
            if out.length > 0 {
                out.append(NSAttributedString(string: " ", attributes: [
                    .font: ChatPaperTypography.system(fontSize, weight: .medium),
                    .foregroundColor: CodexTUITheme.dim,
                ]))
            }
            out.append(NSAttributedString(string: removed, attributes: [
                .font: ChatPaperTypography.system(fontSize, weight: .medium),
                .foregroundColor: UIColor.systemRed,
            ]))
        }
        if out.length == 0 {
            out.append(NSAttributedString(string: "+0 -0", attributes: [
                .font: ChatPaperTypography.system(fontSize, weight: .medium),
                .foregroundColor: CodexTUITheme.dim,
            ]))
        }
        return out
    }

    private func startPulse() {
        guard iconBox.layer.animation(forKey: "codex-file-change-pulse") == nil else { return }
        iconBox.alpha = 1
        let animation = CABasicAnimation(keyPath: "opacity")
        animation.fromValue = 0.42
        animation.toValue = 1.0
        animation.duration = 0.58
        animation.autoreverses = true
        animation.repeatCount = .infinity
        animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        iconBox.layer.add(animation, forKey: "codex-file-change-pulse")
    }

    private func stopPulse() {
        iconBox.layer.removeAnimation(forKey: "codex-file-change-pulse")
        iconBox.alpha = 1
    }

    @objc private func toggleTapped() { onToggle?() }
    @objc private func undoTapped() {
        guard let blockId, let mutationAction else { return }
        onAction?(.mutate(blockId: blockId, action: mutationAction))
    }
    @objc private func reviewTapped() {
        guard let blockId else { return }
        onAction?(.review(blockId: blockId))
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        titleLabel.text = nil
        summaryLabel.attributedText = nil
        previewReferences = []
        blockId = nil
        mutationAction = nil
        onFilePreview = nil
        onToggle = nil
        onAction = nil
        clearFileRows()
        filesStack.isHidden = true
        showMoreButton.isHidden = true
        showMoreVisibleHeight.isActive = false
        showMoreZeroHeight.isActive = true
        stopPulse()
    }
}

final class CodexToolResultCell: CodexBaseCell {
    static let reuseId = "CodexToolResultCell"

    private let gutterLabel = UILabel()
    // TextKit 1 is selected up front: switching layout engines after measuring
    // discards the container geometry used to place the inline caption.
    private let outputView = TranscriptCopyTextView(usingTextLayoutManager: false)
    private let expandButton = UIButton(type: .system)
    private var onToggle: (() -> Void)?
    private var outputHeight: NSLayoutConstraint!
    private var disclosureWidth: NSLayoutConstraint!
    private var disclosureBottom: NSLayoutConstraint!
    private var foldedMetrics: (font: UIFont, height: CGFloat)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        gutterLabel.text = "└"
        gutterLabel.font = ChatPaperTypography.mono(codexBodySize)
        gutterLabel.textColor = CodexTUITheme.dim
        gutterLabel.translatesAutoresizingMaskIntoConstraints = false
        gutterLabel.setContentHuggingPriority(.required, for: .horizontal)
        gutterLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        contentView.addSubview(gutterLabel)

        configureCodexTextView(outputView)
        outputView.font = ChatPaperTypography.mono(codexBodySize)
        outputView.textColor = CodexTUITheme.dim
        contentView.addSubview(outputView)

        configureToolOutputDisclosure(expandButton)
        expandButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        contentView.addSubview(expandButton)

        NSLayoutConstraint.activate([
            gutterLabel.topAnchor.constraint(equalTo: contentView.topAnchor),
            gutterLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 12),

            outputView.topAnchor.constraint(equalTo: contentView.topAnchor),
            outputView.leadingAnchor.constraint(equalTo: gutterLabel.trailingAnchor, constant: 8),
            outputView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),

            expandButton.leadingAnchor.constraint(greaterThanOrEqualTo: outputView.leadingAnchor),
            expandButton.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            outputView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
        outputHeight = outputView.heightAnchor.constraint(equalToConstant: 0)
        disclosureWidth = expandButton.widthAnchor.constraint(equalToConstant: 0)
        disclosureBottom = expandButton.bottomAnchor.constraint(equalTo: outputView.bottomAnchor)
        NSLayoutConstraint.activate([outputHeight, disclosureWidth, disclosureBottom])
    }

    func configure(_ block: CodexBlock, expanded: Bool, width: CGFloat, onToggle: (() -> Void)?) {
        self.onToggle = onToggle
        let font = ChatPaperTypography.mono(codexBodySize)
        outputView.font = font
        gutterLabel.font = font
        outputView.textContainer.exclusionPaths = []
        let text = block.text.isEmpty ? "(no output)" : block.text
        let preview = expanded
            ? CodexTUIFormatting.expandedOutputLines(text)
            : CodexTUIFormatting.collapsedOutputLines(
                text,
                maxRows: CodexTUIFormatting.toolCallMaxRows,
                expandHint: "show output")
        outputView.textColor = block.isError ? CodexTUITheme.red : CodexTUITheme.dim

        // A logical output line may wrap into several phone rows. Bound the
        // actual TextKit layout, using the same width for sizing and display.
        let gutterWidth = gutterLabel.intrinsicContentSize.width
        let outputSize = CGSize(width: max(1, width - 12 - gutterWidth - 8), height: .greatestFiniteMagnitude)
        outputView.textContainer.maximumNumberOfLines = 0
        outputView.textContainer.lineBreakMode = .byWordWrapping
        if foldedMetrics?.font != font {
            // TextKit rounds each line differently from UIFont.lineHeight.
            // Measure the reserved lines with the actual text engine once per
            // font, before installing the preview (never during layout/display).
            outputView.text = Array(repeating: "M", count: CodexTUIFormatting.toolCallMaxRows).joined(separator: "\n")
            foldedMetrics = (font, ceil(outputView.sizeThatFits(
                CGSize(width: max(outputSize.width, font.pointSize * 2), height: .greatestFiniteMagnitude)).height))
        }
        outputView.text = preview.lines.joined(separator: "\n")
        let fullHeight = outputView.sizeThatFits(outputSize).height
        outputView.textContainer.maximumNumberOfLines = expanded ? 0 : CodexTUIFormatting.toolCallMaxRows
        outputView.textContainer.lineBreakMode = expanded ? .byWordWrapping : .byTruncatingTail
        let wrapsPastPreview = !expanded && fullHeight > outputView.sizeThatFits(outputSize).height + 0.5

        if !block.text.isEmpty || preview.isTruncated || wrapsPastPreview || expanded {
            if expanded {
                setExpandButton(expandButton, title: L10n.isZh ? "收起" : "Collapse", systemImage: "chevron.up")
            } else {
                setExpandButton(
                    expandButton,
                    title: preview.omittedLines.map { L10n.isZh ? "展开 · \($0) 行" : "Expand · \($0) lines" }
                        ?? (L10n.isZh ? "展开" : "Expand"),
                    systemImage: "chevron.down")
            }
            expandButton.isHidden = false
            // Only the final preview line yields space. Keep the same TextKit
            // geometry for sizing and display; never reflow during scrolling.
            let availableWidth = outputSize.width
            var captionWidth = ceil(expandButton.sizeThatFits(CGSize(width: availableWidth, height: .greatestFiniteMagnitude)).width) + 1
            if captionWidth > availableWidth * 0.6 {
                setExpandButton(expandButton,
                    title: expanded ? (L10n.isZh ? "收起" : "Collapse") : (L10n.isZh ? "展开" : "Expand"),
                    systemImage: expanded ? "chevron.up" : "chevron.down")
                captionWidth = ceil(expandButton.sizeThatFits(CGSize(width: availableWidth, height: .greatestFiniteMagnitude)).width) + 1
            }
            disclosureWidth.constant = min(captionWidth, availableWidth * 0.7)
            outputView.textContainer.size = outputSize
            let layout = outputView.layoutManager
            layout.ensureLayout(for: outputView.textContainer)
            let glyphs = layout.glyphRange(for: outputView.textContainer)
            if glyphs.length > 0 {
                let lastLine = layout.lineFragmentRect(forGlyphAt: NSMaxRange(glyphs) - 1, effectiveRange: nil)
                // Expanded output may wrap onto another line; keep that suffix
                // narrow too, so no source text is hidden under the caption.
                outputView.textContainer.exclusionPaths = [UIBezierPath(rect: CGRect(
                    x: max(0, availableWidth - disclosureWidth.constant - 4),
                    y: lastLine.minY, width: disclosureWidth.constant + 4, height: 100_000))]
            }
        } else {
            expandButton.isHidden = true
            setExpandButton(expandButton, title: nil, systemImage: nil)
            disclosureWidth.constant = 0
        }
        let textHeight = ceil(outputView.sizeThatFits(outputSize).height)
        // A line limit caps the final result but still grows from one row to
        // multiple lines as a cached/live result fills in. Reserve one line
        // from its first configuration, including reused sizing/display cells.
        outputHeight.constant = expanded ? textHeight : (foldedMetrics?.height ?? textHeight)
        // TextKit rounding can leave a small reserved difference. The disclosure
        // still follows the last rendered line and the exclusion path there.
        disclosureBottom.constant = -max(0, outputHeight.constant - textHeight)
    }

    @objc private func toggleTapped() { onToggle?() }
}

final class CodexWorkingCell: CodexBaseCell {
    static let reuseId = "CodexWorkingCell"

    /// Completed steps rendered above the live spinner line (last N only).
    /// Internal on purpose: the model caps its step history and the collection
    /// view derives the height-relevant row count from this same number.
    static let maxVisibleSteps = 4

    private static let stepCheckAttributes: [NSAttributedString.Key: Any] = [
        .font: ChatPaperTypography.mono(12, weight: .semibold),
        .foregroundColor: CodexTUITheme.green,
    ]
    private static let stepTextAttributes: [NSAttributedString.Key: Any] = [
        .font: ChatPaperTypography.mono(12),
        .foregroundColor: CodexTUITheme.dim,
    ]

    private let rootStack = UIStackView()
    private let stepsStack = UIStackView()
    private var stepLabels: [UILabel] = []
    private let commandBox = UIStackView()
    private let commandIcon = UIImageView()
    private let commandTitle = UILabel()
    private let commandChevron = UIImageView()
    private let commandMeta = UILabel()
    private let spinnerRow = UIStackView()
    private let bulletLabel = CodexSpinnerLabel()
    private let iconView = UIImageView()
    private let textLabel = CodexShimmerLabel()
    private var verbs: [String] = ["Working", "Thinking"]
    private var tokens: Int?
    private var startedAt: Date?
    private var activityState: CodexActivityState?
    private var lastTokensChange: Date?
    private var renderedSteps: [CodexActivityState] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        rootStack.axis = .vertical
        rootStack.alignment = .fill
        rootStack.spacing = 7
        rootStack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(rootStack)

        stepsStack.axis = .vertical
        stepsStack.alignment = .fill
        stepsStack.spacing = 5
        stepsStack.isHidden = true
        rootStack.addArrangedSubview(stepsStack)
        // Persistent row labels — configure() runs many times/sec during a
        // streaming turn, so rows update in place instead of being rebuilt.
        for _ in 0..<Self.maxVisibleSteps {
            let label = UILabel()
            label.lineBreakMode = .byTruncatingMiddle
            label.isHidden = true
            stepLabels.append(label)
            stepsStack.addArrangedSubview(label)
        }

        commandBox.axis = .vertical
        commandBox.alignment = .fill
        commandBox.spacing = 4
        commandBox.isHidden = true
        commandBox.isLayoutMarginsRelativeArrangement = true
        commandBox.layoutMargins = UIEdgeInsets(top: 10, left: 12, bottom: 10, right: 12)
        commandBox.backgroundColor = CodexTUITheme.rowBg
        commandBox.layer.cornerRadius = 12
        commandBox.layer.borderWidth = 1
        commandBox.nextingBorderColor(CodexTUITheme.cardBorder)
        rootStack.addArrangedSubview(commandBox)

        let commandTitleRow = UIStackView()
        commandTitleRow.axis = .horizontal
        commandTitleRow.alignment = .center
        commandTitleRow.spacing = 8
        commandBox.addArrangedSubview(commandTitleRow)

        commandIcon.image = UIImage(lucide: "folder")
        commandIcon.tintColor = CodexTUITheme.dim
        commandIcon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(
            pointSize: 14, weight: .medium)
        commandIcon.setContentHuggingPriority(.required, for: .horizontal)
        commandTitleRow.addArrangedSubview(commandIcon)

        commandTitle.font = ChatPaperTypography.system(15, weight: .medium)
        commandTitle.textColor = CodexTUITheme.fg
        commandTitle.numberOfLines = 3
        commandTitle.lineBreakMode = .byTruncatingTail
        commandTitle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        commandTitleRow.addArrangedSubview(commandTitle)

        commandChevron.image = UIImage(lucide: "chevron.down")
        commandChevron.tintColor = CodexTUITheme.dim
        commandChevron.preferredSymbolConfiguration = UIImage.SymbolConfiguration(
            pointSize: 11, weight: .semibold)
        commandChevron.setContentHuggingPriority(.required, for: .horizontal)
        commandTitleRow.addArrangedSubview(commandChevron)

        commandMeta.font = ChatPaperTypography.system(13, weight: .regular)
        commandMeta.textColor = CodexTUITheme.dim
        commandMeta.numberOfLines = 1
        commandBox.addArrangedSubview(commandMeta)

        spinnerRow.axis = .horizontal
        spinnerRow.alignment = .center
        spinnerRow.spacing = 8
        rootStack.addArrangedSubview(spinnerRow)

        bulletLabel.glyphs = CodexSpinnerLabel.dotPulse
        bulletLabel.font = ChatPaperTypography.mono(13, weight: .bold)
        bulletLabel.textColor = CodexTUITheme.accent
        bulletLabel.setContentHuggingPriority(.required, for: .horizontal)
        bulletLabel.onSecondTick = { [weak self] in self?.refreshText() }
        spinnerRow.addArrangedSubview(bulletLabel)

        iconView.contentMode = .scaleAspectFit
        iconView.tintColor = CodexTUITheme.accent
        iconView.preferredSymbolConfiguration = UIImage.SymbolConfiguration(
            pointSize: 13, weight: .semibold)
        iconView.setContentHuggingPriority(.required, for: .horizontal)
        iconView.isHidden = true
        spinnerRow.addArrangedSubview(iconView)

        textLabel.font = ChatPaperTypography.mono(12.5)
        spinnerRow.addArrangedSubview(textLabel)

        NSLayoutConstraint.activate([
            rootStack.topAnchor.constraint(equalTo: contentView.topAnchor),
            rootStack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            rootStack.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor),
            rootStack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
    }

    func configure(
        verbs: [String],
        tokens: Int?,
        startedAt: Date?,
        activityState: CodexActivityState?,
        steps: [CodexActivityState]
    ) {
        if !verbs.isEmpty { self.verbs = verbs }
        if let tokens, tokens != self.tokens { lastTokensChange = Date() }
        self.tokens = tokens
        self.startedAt = startedAt
        self.activityState = activityState
        renderSteps(steps)
        refreshText()
        let official = activityState?.isActive == true
        let commandCard = official && showsOfficialCommandBox(activityState)
        commandBox.isHidden = !commandCard
        spinnerRow.isHidden = commandCard
        bulletLabel.isHidden = official
        iconView.isHidden = !official || commandCard
        bulletLabel.isAnimating = !official && !commandCard
        textLabel.isShimmering = official && !commandCard
        if commandCard, let activityState {
            commandTitle.text =
                CodexTUIFormatting.officialActionSummaryText(
                    activityState.actionSummary,
                    sourceLocale: activityState.sourceLocale)
                ?? CodexTUIFormatting.activityStatusText(activityState, elapsedSeconds: 0)
            commandIcon.image = UIImage(lucide: "folder")
            let meta = CodexTUIFormatting.officialCommandMeta(
                stepCurrent: activityState.stepCurrent,
                stepTotal: activityState.stepTotal,
                filesChanged: activityState.filesChanged,
                added: activityState.added,
                removed: activityState.removed,
                sourceLocale: activityState.sourceLocale)
            commandMeta.text = meta
            commandMeta.isHidden = meta == nil
        }
        if official, !commandCard, let phase = activityState?.phase {
            iconView.image = UIImage(lucide: CodexTUIFormatting.activitySymbolName(phase))
            if iconView.layer.animation(forKey: "codex-icon-pulse") == nil {
                let pulse = CABasicAnimation(keyPath: "opacity")
                pulse.fromValue = 0.45
                pulse.toValue = 1
                pulse.duration = 0.9
                pulse.autoreverses = true
                pulse.repeatCount = .infinity
                iconView.layer.add(pulse, forKey: "codex-icon-pulse")
            }
        } else {
            iconView.layer.removeAnimation(forKey: "codex-icon-pulse")
        }
    }

    private func showsOfficialCommandBox(_ state: CodexActivityState?) -> Bool {
        guard let state else { return false }
        return state.showsOfficialLiveBox
    }

    /// Finished steps (all but the live one, which the spinner line shows) as
    /// dimmed "✓ …" rows — the progressing-task-list feel of the Codex TUI.
    private func renderSteps(_ steps: [CodexActivityState]) {
        guard steps != renderedSteps else { return }
        renderedSteps = steps
        let completed = Array(steps.dropLast().suffix(Self.maxVisibleSteps))
        for (i, label) in stepLabels.enumerated() {
            guard i < completed.count else {
                label.isHidden = true
                continue
            }
            let attr = NSMutableAttributedString(string: "✓ ", attributes: Self.stepCheckAttributes)
            attr.append(NSAttributedString(
                string: CodexTUIFormatting.activityStepLabel(completed[i]),
                attributes: Self.stepTextAttributes))
            label.attributedText = attr
            label.isHidden = false
        }
        stepsStack.isHidden = completed.isEmpty
    }

    private func refreshText() {
        let clock = activityState?.startedAt ?? startedAt
        let secs = clock.map { max(0, Int(Date().timeIntervalSince($0))) } ?? 0
        let explicit = CodexTUIFormatting.activityStatusText(activityState, elapsedSeconds: secs)
        let verb = explicit ?? verbs[(secs / 20) % max(1, verbs.count)]
        var parts = explicit == nil ? [CodexTUIFormatting.elapsedCompact(secs)] : []
        if let tokens {
            let streaming = lastTokensChange.map { Date().timeIntervalSince($0) < 3 } ?? false
            parts.append("\(streaming ? "↓" : "↑") \(CodexTUIFormatting.tokenText(tokens))")
        }
        let attr = NSMutableAttributedString(string: verb, attributes: [
            .font: ChatPaperTypography.mono(12.5, weight: .semibold),
            .foregroundColor: CodexTUITheme.fg,
        ])
        if !parts.isEmpty {
            attr.append(NSAttributedString(string: " (\(parts.joined(separator: " • ")))", attributes: [
                .font: ChatPaperTypography.mono(12.5),
                .foregroundColor: CodexTUITheme.dim,
            ]))
        }
        textLabel.attributedText = attr
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        bulletLabel.isAnimating = false
        textLabel.isShimmering = false
        iconView.isHidden = true
        commandBox.isHidden = true
        spinnerRow.isHidden = false
        tokens = nil
        startedAt = nil
        activityState = nil
        lastTokensChange = nil
    }
}

// MARK: - Voice-pending (transcribing) ghost cell

/// Local placeholder shown while a held-to-talk voice message is being transcribed.
/// It mirrors CC's voice-pending cell, but uses Codex theme/copy so the two engine
/// surfaces stay independent.
/// Local-only placeholder shown while a held-to-talk voice message is being
/// transcribed (STT in flight). Codex-native: a right-aligned dimmed bubble that
/// mirrors `CodexUserCell`'s geometry (so it settles in place when STT
/// completes), with a mic glyph + Codex dot-pulse spinner + "转文字中". NOT a
/// `.user` text bubble, and excluded from the working/active derivation so it
/// never paints the agent working row. Uses ONLY Codex primitives
/// (`CodexSpinnerLabel`, `CodexTUITheme`) — never a Claude/CC element.
final class CodexVoicePendingCell: CodexBaseCell {
    static let reuseId = "CodexVoicePendingCell"

    private let bubble = UIView()
    private let micView = UIImageView()
    private let spinner = CodexSpinnerLabel()
    private let textLabel = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        // Same rounded bubble + right alignment as CodexUserCell, dimmed so it
        // reads as a placeholder the message will settle into.
        bubble.translatesAutoresizingMaskIntoConstraints = false
        bubble.backgroundColor = CodexTUITheme.rowBg.withAlphaComponent(0.6)
        bubble.layer.cornerRadius = 20
        bubble.layer.masksToBounds = true
        contentView.addSubview(bubble)

        micView.image = UIImage(lucide: "mic.fill")?
            .withConfiguration(UIImage.SymbolConfiguration(pointSize: 12, weight: .medium))
        micView.tintColor = CodexTUITheme.dim
        micView.contentMode = .scaleAspectFit
        micView.translatesAutoresizingMaskIntoConstraints = false
        micView.setContentHuggingPriority(.required, for: .horizontal)
        bubble.addSubview(micView)

        spinner.glyphs = CodexSpinnerLabel.dotPulse
        spinner.font = ChatPaperTypography.system(16, weight: .semibold)
        spinner.textColor = CodexTUITheme.dim
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.setContentHuggingPriority(.required, for: .horizontal)
        bubble.addSubview(spinner)

        textLabel.text = L10n.Codex.voicePendingLabel
        textLabel.font = ChatPaperTypography.system(16.5, weight: .medium)
        textLabel.textColor = CodexTUITheme.dim
        textLabel.translatesAutoresizingMaskIntoConstraints = false
        bubble.addSubview(textLabel)

        NSLayoutConstraint.activate([
            bubble.topAnchor.constraint(equalTo: contentView.topAnchor),
            bubble.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            bubble.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            bubble.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 44),
            bubble.widthAnchor.constraint(lessThanOrEqualTo: contentView.widthAnchor, multiplier: 0.86),

            micView.leadingAnchor.constraint(equalTo: bubble.leadingAnchor, constant: 16),
            micView.centerYAnchor.constraint(equalTo: bubble.centerYAnchor),
            micView.widthAnchor.constraint(equalToConstant: 15),

            spinner.leadingAnchor.constraint(equalTo: micView.trailingAnchor, constant: 8),
            spinner.centerYAnchor.constraint(equalTo: bubble.centerYAnchor),

            textLabel.leadingAnchor.constraint(equalTo: spinner.trailingAnchor, constant: 6),
            textLabel.trailingAnchor.constraint(equalTo: bubble.trailingAnchor, constant: -16),
            textLabel.topAnchor.constraint(equalTo: bubble.topAnchor, constant: 13),
            textLabel.bottomAnchor.constraint(equalTo: bubble.bottomAnchor, constant: -13),
        ])
    }

    func configure() {
        textLabel.text = L10n.Codex.voicePendingLabel
        spinner.isAnimating = true
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        spinner.isAnimating = false
    }
}

final class CodexTranscriptStatusCell: CodexBaseCell {
    static let reuseId = "CodexTranscriptStatusCell"

    var onTap: (() -> Void)?

    private let container = UIView()
    private let bulletLabel = CodexSpinnerLabel()
    private let textLabel = UILabel()
    private let tap = UITapGestureRecognizer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        container.translatesAutoresizingMaskIntoConstraints = false
        container.backgroundColor = CodexTUITheme.rowBg
        container.layer.cornerRadius = 6
        contentView.addSubview(container)

        bulletLabel.translatesAutoresizingMaskIntoConstraints = false
        bulletLabel.font = ChatPaperTypography.mono(12, weight: .bold)
        bulletLabel.textColor = CodexTUITheme.dim
        bulletLabel.glyphs = CodexSpinnerLabel.dotPulse
        bulletLabel.setContentHuggingPriority(.required, for: .horizontal)
        container.addSubview(bulletLabel)

        textLabel.translatesAutoresizingMaskIntoConstraints = false
        textLabel.font = ChatPaperTypography.mono(11.5)
        textLabel.textColor = CodexTUITheme.dim
        textLabel.numberOfLines = 0
        container.addSubview(textLabel)
        tap.addTarget(self, action: #selector(statusTapped))
        container.addGestureRecognizer(tap)
        container.isUserInteractionEnabled = true

        NSLayoutConstraint.activate([
            container.topAnchor.constraint(equalTo: contentView.topAnchor),
            container.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 26),
            container.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -26),
            container.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            container.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            bulletLabel.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 10),
            bulletLabel.topAnchor.constraint(equalTo: container.topAnchor, constant: 7),
            bulletLabel.widthAnchor.constraint(equalToConstant: 16),

            textLabel.leadingAnchor.constraint(equalTo: bulletLabel.trailingAnchor, constant: 7),
            textLabel.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -10),
            textLabel.topAnchor.constraint(equalTo: container.topAnchor, constant: 7),
            textLabel.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -7),
        ])
    }

    @objc private func statusTapped() { onTap?() }

    func configure(_ status: AgentTranscriptStatus) {
        textLabel.text = status.text
        switch status.style {
        case .loading:
            bulletLabel.glyphs = CodexSpinnerLabel.dotPulse
            bulletLabel.textColor = CodexTUITheme.accent
            bulletLabel.isAnimating = true
        case .info:
            bulletLabel.isAnimating = false
            bulletLabel.text = "i"
            bulletLabel.textColor = CodexTUITheme.dim
        case .error:
            bulletLabel.isAnimating = false
            bulletLabel.text = "!"
            bulletLabel.textColor = CodexTUITheme.yellow
        }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        onTap = nil
        bulletLabel.isAnimating = false
        textLabel.text = nil
    }
}

final class CodexPromptCell: CodexBaseCell {
    static let reuseId = "CodexPromptCell"

    private let container = UIView()
    private let titleLabel = UILabel()
    private let detailLabel = UILabel()
    private let optionsStack = UIStackView()
    private var onSelect: ((CodexPromptOption) -> Void)?
    private var options: [CodexPromptOption] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        container.translatesAutoresizingMaskIntoConstraints = false
        container.backgroundColor = CodexTUITheme.rowBg
        container.layer.borderWidth = 1
        container.nextingBorderColor(CodexTUITheme.accent.withAlphaComponent(0.35))
        container.layer.cornerRadius = 6
        contentView.addSubview(container)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = ChatPaperTypography.mono(13, weight: .semibold)
        titleLabel.textColor = CodexTUITheme.fg
        titleLabel.numberOfLines = 0
        container.addSubview(titleLabel)

        detailLabel.translatesAutoresizingMaskIntoConstraints = false
        detailLabel.font = ChatPaperTypography.mono(12)
        detailLabel.textColor = CodexTUITheme.dim
        detailLabel.numberOfLines = 0
        container.addSubview(detailLabel)

        optionsStack.translatesAutoresizingMaskIntoConstraints = false
        optionsStack.axis = .vertical
        optionsStack.spacing = 8
        container.addSubview(optionsStack)

        NSLayoutConstraint.activate([
            container.topAnchor.constraint(equalTo: contentView.topAnchor),
            container.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            container.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            container.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            titleLabel.topAnchor.constraint(equalTo: container.topAnchor, constant: 12),
            titleLabel.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 12),
            titleLabel.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -12),

            detailLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 6),
            detailLabel.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            detailLabel.trailingAnchor.constraint(equalTo: titleLabel.trailingAnchor),

            optionsStack.topAnchor.constraint(equalTo: detailLabel.bottomAnchor, constant: 10),
            optionsStack.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            optionsStack.trailingAnchor.constraint(equalTo: titleLabel.trailingAnchor),
            optionsStack.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -12),
        ])
    }

    func configure(_ prompt: CodexPrompt, onSelect: @escaping (CodexPromptOption) -> Void) {
        titleLabel.text = prompt.title
        detailLabel.text = prompt.detail ?? ""
        detailLabel.isHidden = (prompt.detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.onSelect = onSelect
        self.options = prompt.options
        optionsStack.arrangedSubviews.forEach {
            optionsStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        for option in prompt.options {
            let button = UIButton(type: .system)
            var config = UIButton.Configuration.plain()
            config.title = option.label
            config.image = UIImage(lucide: option.selected ? "checkmark.circle.fill" : "circle")
            config.imagePadding = 8
            config.contentInsets = ChatPaperTypography.insets(top: 9, leading: 10, bottom: 9, trailing: 10)
            button.configuration = config
            button.tintColor = option.label.lowercased().contains("deny") || option.label.contains("拒绝")
                ? CodexTUITheme.red
                : CodexTUITheme.accent
            button.contentHorizontalAlignment = .leading
            button.titleLabel?.font = ChatPaperTypography.mono(12.5)
            button.backgroundColor = CodexTUITheme.bg
            button.layer.cornerRadius = 6
            button.tag = option.id
            button.addTarget(self, action: #selector(optionTapped(_:)), for: .touchUpInside)
            optionsStack.addArrangedSubview(button)
        }
    }

    @objc private func optionTapped(_ sender: UIButton) {
        guard let option = options.first(where: { $0.id == sender.tag }) else { return }
        onSelect?(option)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        onSelect = nil
        options = []
    }
}

// MARK: - Inline Codex approval

final class CodexApprovalCell: CodexBaseCell {
    static let reuseId = "CodexApprovalCell"
    private let stack = UIStackView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        let card = UIView()
        card.translatesAutoresizingMaskIntoConstraints = false
        card.backgroundColor = NextingTheme.uiSurface
        card.layer.cornerCurve = .continuous
        card.layer.cornerRadius = CodexPaperMetrics.radiusLG
        card.layer.borderWidth = 0.75
        card.nextingBorderColor(NextingTheme.uiDivider)
        contentView.addSubview(card)
        stack.axis = .vertical
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(stack)
        NSLayoutConstraint.activate([
            card.leadingAnchor.constraint(equalTo: contentView.leadingAnchor), card.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            card.topAnchor.constraint(equalTo: contentView.topAnchor), card.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 16), stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -16),
            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 16), stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -14)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    private func label(_ text: String, font: UIFont, color: UIColor) -> UILabel {
        let label = UILabel()
        label.text = text
        label.font = font
        label.textColor = color
        label.numberOfLines = 0
        return label
    }

    func configure(_ summary: CodexApprovalSummary, options: [CodexPromptOption],
                   details: @escaping () -> Void, decide: @escaping (CodexPromptOption) -> Void) {
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        let heading = label(summary.heading, font: ChatPaperTypography.system(17, weight: .semibold), color: NextingTheme.uiTextPrimary)
        heading.accessibilityTraits.insert(.header)
        stack.addArrangedSubview(heading)
        if let reason = summary.reason {
            stack.addArrangedSubview(label(reason, font: ChatPaperTypography.system(14), color: NextingTheme.uiTextSecondary))
        }
        if summary.fields.isEmpty {
            let message = L10n.isZh ? "这条请求未列出具体范围。" : "This request does not specify a scope."
            stack.addArrangedSubview(label(message, font: ChatPaperTypography.system(14), color: NextingTheme.uiTextSecondary))
        }
        for field in summary.fields {
            let group = UIStackView()
            group.axis = .vertical
            group.spacing = 3
            group.addArrangedSubview(label(field.label, font: ChatPaperTypography.system(12), color: NextingTheme.uiTextSecondary))
            let value = label(field.value, font: ChatPaperTypography.mono(13), color: NextingTheme.uiTextPrimary)
            value.numberOfLines = 4
            group.addArrangedSubview(value)
            stack.addArrangedSubview(group)
        }

        let inspect = UIButton(type: .system)
        inspect.setTitle(L10n.isZh ? "查看完整请求" : "View full request", for: .normal)
        inspect.setTitleColor(NextingTheme.uiTextSecondary, for: .normal)
        inspect.titleLabel?.font = ChatPaperTypography.system(13, weight: .medium)
        inspect.contentHorizontalAlignment = .leading
        inspect.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        inspect.addAction(UIAction { _ in details() }, for: .touchUpInside)
        if !summary.rawDetails.isEmpty { stack.addArrangedSubview(inspect) }

        // Broader and future choices retain the original payload, separate from the one-time decision.
        func oneTime(_ option: CodexPromptOption) -> Bool {
            option.response?["decision"] as? String == "accept" || option.response?["scope"] as? String == "turn" || option.response?["allow"] as? Bool == true
        }
        let immediate = options.filter { oneTime($0) || $0.denies }
        let row = UIStackView()
        row.spacing = 8
        row.axis = ChatPaperTypography.pointSize(16) > 19 || traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? .vertical : .horizontal
        row.distribution = .fillEqually
        func button(_ option: CodexPromptOption) -> UIButton {
            let button = UIButton(type: .system)
            var config = UIButton.Configuration.filled()
            config.title = option.label
            if option.response == nil && option.selected {
                config.image = UIImage(lucide: "circle.inset.filled")
                config.imagePadding = 6
            }
            config.cornerStyle = .capsule
            config.baseForegroundColor = oneTime(option) ? NextingTheme.uiOnContrastFill : NextingTheme.uiTextPrimary
            config.baseBackgroundColor = oneTime(option) ? NextingTheme.uiContrastFill : NextingTheme.uiSurfaceHover
            config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
                var attributes = incoming
                attributes.font = ChatPaperTypography.system(14, weight: .semibold)
                return attributes
            }
            button.configuration = config
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            button.addAction(UIAction { _ in decide(option) }, for: .touchUpInside)
            return button
        }
        for option in immediate.filter({ $0.denies }) + immediate.filter({ !$0.denies }) {
            row.addArrangedSubview(button(option))
        }
        if !immediate.isEmpty { stack.addArrangedSubview(row) }
        for option in options where !option.denies && !oneTime(option) {
            stack.addArrangedSubview(button(option))
        }
    }
}

// MARK: - Codex answerable AskUserQuestion cell

/// Codex-owned answerable AskUserQuestion card (Codex bridge `ask_user` MCP tool).
/// Engine-isolated from `CCAskQuestionCell` per the CC/Codex boundary rule; mirrors
/// its behavior with Codex theming, posts to `/codex/ask-user/answer`.
final class CodexAskQuestionCell: CodexBaseCell {
    static let reuseId = "CodexAskQuestionCell"

    private let card = UIView()
    private let stack = UIStackView()

    private final class AskAnswerState {
        var selected: Set<Int> = []
        var otherText = ""
    }
    private static let otherIndex = -1

    private var askRequest: CodexAskRequest?
    private var askStates: [AskAnswerState] = []
    private var askSubmitted: Bool { askRequest?.draftState?.submitting == true }
    private var editingAllowed: Bool {
        !askSubmitted && askRequest?.draftState?.unconfirmed != true && askRequest?.draftState?.available != false
    }
    private var dismissalAllowed: Bool {
        CodexQuestionPolicy.canDismiss(
            isMessageAsync: askRequest?.isMessageAsync == true,
            submitting: askSubmitted,
            unconfirmed: askRequest?.draftState?.unconfirmed == true,
            available: askRequest?.draftState?.available != false)
    }
    private var renderedPresentation: String?
    private func presentation(_ ask: CodexAskRequest) -> String {
        "\(ask.draftState?.submitting ?? false)|\(ask.draftState?.unconfirmed ?? false)|\(ask.draftState?.available ?? true)|\(ask.draftState?.error ?? "")"
    }
    private func persistDraft() {
        guard let ask = askRequest, let draft = ask.draftState else { return }
        for (index, question) in ask.questions.enumerated() where index < askStates.count {
            draft.answers[question.responseKey] = CodexQuestionAnswerDraft(
                selected: askStates[index].selected, otherText: askStates[index].otherText)
        }
    }
    private var onAskSubmit: (([String: Any]) -> Void)?
    private var onAskDismiss: (() -> Void)?
    private var onHeightChanged: (() -> Void)?

    private func askTag(_ q: Int, _ opt: Int) -> Int { q * 10_000 + (opt + 1_000) }
    private func askDecodeTag(_ tag: Int) -> (q: Int, opt: Int) { (tag / 10_000, tag % 10_000 - 1_000) }

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        card.translatesAutoresizingMaskIntoConstraints = false
        card.backgroundColor = CodexTUITheme.rowBg
        card.layer.cornerRadius = 6
        card.layer.borderWidth = 1
        card.nextingBorderColor(CodexTUITheme.accent.withAlphaComponent(0.35))
        contentView.addSubview(card)

        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.spacing = 10
        stack.alignment = .fill
        card.addSubview(stack)

        NSLayoutConstraint.activate([
            card.topAnchor.constraint(equalTo: contentView.topAnchor),
            card.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            card.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            card.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 12),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -12),
        ])
    }

    func configureAnswerable(
        _ ask: CodexAskRequest,
        onSubmit: @escaping ([String: Any]) -> Void,
        onDismiss: @escaping () -> Void,
        onHeightChanged: @escaping () -> Void
    ) {
        self.onAskSubmit = onSubmit
        self.onAskDismiss = onDismiss
        self.onHeightChanged = onHeightChanged
        let sameRequest = askRequest?.id == ask.id
        let nextPresentation = presentation(ask)
        if sameRequest && renderedPresentation == nextPresentation { return }
        askRequest = ask
        if !sameRequest {
            askStates = ask.questions.map { question in
                let state = AskAnswerState()
                if let saved = ask.draftState?.answers[question.responseKey] {
                    state.selected = saved.selected
                    state.otherText = saved.otherText
                } else if question.options.isEmpty { state.selected.insert(Self.otherIndex) }
                return state
            }
        }
        renderedPresentation = nextPresentation
        rebuild()
    }

    private func rebuild() {
        guard let ask = askRequest else { return }
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }

        stack.addArrangedSubview(
            makeLabel(L10n.Codex.askAnswerableTitle, font: ChatPaperTypography.mono(12.5, weight: .semibold), color: CodexTUITheme.accent)
        )

        for (qi, q) in ask.questions.enumerated() {
            let section = UIStackView()
            section.axis = .vertical
            section.spacing = 6
            section.alignment = .fill

            if let header = q.header, !header.isEmpty {
                var headerText = header
                if q.multiSelect { headerText += "  ·  \(L10n.Codex.selectMultiple)" }
                section.addArrangedSubview(
                    makeLabel(headerText, font: ChatPaperTypography.mono(11, weight: .semibold), color: CodexTUITheme.dim)
                )
            }
            section.addArrangedSubview(
                makeLabel(q.question, font: ChatPaperTypography.mono(13), color: CodexTUITheme.fg)
            )

            let state = askStates[qi]
            for (oi, opt) in q.options.enumerated() {
                section.addArrangedSubview(
                    makeOptionButton(
                        title: opt.label, description: opt.description,
                        selected: state.selected.contains(oi), tag: askTag(qi, oi)))
            }
            let showsOther = q.allowsOther || q.options.isEmpty
            let otherSelected = state.selected.contains(Self.otherIndex)
            if showsOther && !q.options.isEmpty {
                section.addArrangedSubview(
                    makeOptionButton(
                        title: L10n.Codex.askOther, description: nil,
                        selected: otherSelected, tag: askTag(qi, Self.otherIndex)))
            }
            if showsOther && otherSelected {
                section.addArrangedSubview(makeOtherField(qi: qi, text: state.otherText))
            }
            stack.addArrangedSubview(section)
        }

        if let error = ask.draftState?.error, !error.isEmpty {
            stack.addArrangedSubview(makeLabel(error, font: ChatPaperTypography.mono(11), color: CodexTUITheme.dim))
        }

        let buttonRow = UIStackView()
        buttonRow.axis = .horizontal
        buttonRow.spacing = 8
        buttonRow.alignment = .fill

        let submit = UIButton(type: .system)
        var sc = UIButton.Configuration.filled()
        sc.title = askSubmitted ? L10n.Codex.askSending : L10n.Codex.askSend
        sc.baseBackgroundColor = CodexTUITheme.accent
        sc.baseForegroundColor = CodexTUITheme.bg
        sc.contentInsets = ChatPaperTypography.insets(top: 9, leading: 14, bottom: 9, trailing: 14)
        submit.configuration = sc
        submit.titleLabel?.font = ChatPaperTypography.mono(12.5, weight: .semibold)
        submit.layer.cornerRadius = 6
        submit.clipsToBounds = true
        submit.isEnabled = editingAllowed && allQuestionsAnswered()
        submit.alpha = submit.isEnabled ? 1 : 0.45
        submit.addTarget(self, action: #selector(submitTapped), for: .touchUpInside)
        submit.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let dismiss = UIButton(type: .system)
        var dc = UIButton.Configuration.plain()
        dc.title = ask.isMessageAsync ? L10n.Codex.askSkip : L10n.Codex.askDismiss
        dc.baseForegroundColor = CodexTUITheme.dim
        dc.contentInsets = ChatPaperTypography.insets(top: 9, leading: 12, bottom: 9, trailing: 12)
        dismiss.configuration = dc
        dismiss.isEnabled = dismissalAllowed
        dismiss.titleLabel?.font = ChatPaperTypography.mono(12.5)
        dismiss.addTarget(self, action: #selector(dismissTapped), for: .touchUpInside)
        dismiss.setContentHuggingPriority(.required, for: .horizontal)

        buttonRow.addArrangedSubview(submit)
        buttonRow.addArrangedSubview(dismiss)
        stack.addArrangedSubview(buttonRow)
    }

    private func allQuestionsAnswered() -> Bool {
        guard let ask = askRequest else { return false }
        for (qi, _) in ask.questions.enumerated() {
            let state = askStates[qi]
            if state.selected.isEmpty { return false }
            if state.selected.contains(Self.otherIndex),
               state.otherText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return false
            }
        }
        return true
    }

    private func makeOptionButton(title: String, description: String?, selected: Bool, tag: Int) -> UIView {
        let button = UIButton(type: .system)
        var config = UIButton.Configuration.plain()
        config.image = UIImage(lucide: selected ? "checkmark.circle.fill" : "circle")
        config.imagePadding = 8
        config.contentInsets = ChatPaperTypography.insets(top: 9, leading: 10, bottom: 9, trailing: 10)
        var titleAttr = AttributedString(title)
        titleAttr.font = ChatPaperTypography.mono(12.5)
        if let description, !description.isEmpty {
            var sub = AttributedString("\n" + description)
            sub.font = ChatPaperTypography.mono(11)
            sub.foregroundColor = CodexTUITheme.dim
            titleAttr.append(sub)
        }
        config.attributedTitle = titleAttr
        config.titleAlignment = .leading
        button.configuration = config
        button.tintColor = selected ? CodexTUITheme.accent : CodexTUITheme.fg
        button.contentHorizontalAlignment = .leading
        button.layer.cornerRadius = 6
        button.layer.borderWidth = 0.5
        button.nextingBorderColor((selected ? CodexTUITheme.accent : CodexTUITheme.cardBorder))
        button.backgroundColor = CodexTUITheme.bg
        button.tag = tag
        button.isEnabled = editingAllowed
        button.addTarget(self, action: #selector(optionTapped(_:)), for: .touchUpInside)
        return button
    }

    private func makeOtherField(qi: Int, text: String) -> UIView {
        let field = UITextField()
        field.translatesAutoresizingMaskIntoConstraints = false
        field.font = ChatPaperTypography.mono(12.5)
        field.textColor = CodexTUITheme.fg
        field.text = text
        field.isEnabled = editingAllowed
        field.placeholder = L10n.Codex.askOtherPlaceholder
        field.borderStyle = .roundedRect
        field.backgroundColor = CodexTUITheme.bg
        field.autocorrectionType = .no
        field.isSecureTextEntry = askRequest?.questions[qi].isSecret == true
        if let kind = askRequest?.questions[qi].valueKind,
           kind == .number || kind == .integer {
            field.keyboardType = .decimalPad
        }
        field.returnKeyType = .done
        field.tag = qi
        field.delegate = self
        field.addTarget(self, action: #selector(otherChanged(_:)), for: .editingChanged)
        field.heightAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(36)).isActive = true
        return field
    }

    @objc private func optionTapped(_ sender: UIButton) {
        guard editingAllowed, let ask = askRequest else { return }
        let (qi, oi) = askDecodeTag(sender.tag)
        guard qi >= 0, qi < askStates.count, qi < ask.questions.count else { return }
        let state = askStates[qi]
        let multi = ask.questions[qi].multiSelect
        if state.selected.contains(oi) {
            state.selected.remove(oi)
        } else {
            if !multi { state.selected.removeAll() }
            state.selected.insert(oi)
        }
        persistDraft()
        rebuild()
        onHeightChanged?()
    }

    @objc private func otherChanged(_ sender: UITextField) {
        let qi = sender.tag
        guard qi >= 0, qi < askStates.count else { return }
        askStates[qi].otherText = sender.text ?? ""
        persistDraft()
        guard let buttonRow = stack.arrangedSubviews.last as? UIStackView,
              let submit = buttonRow.arrangedSubviews.first as? UIButton else { return }
        let enabled = !askSubmitted && askRequest?.draftState?.available != false && allQuestionsAnswered()
        submit.isEnabled = enabled
        submit.alpha = enabled ? 1 : 0.45
    }

    @objc private func submitTapped() {
        guard !askSubmitted, let ask = askRequest, ask.draftState?.available != false, allQuestionsAnswered() else { return }
        endEditing(true)
        var answers: [String: Any] = [:]
        for (qi, q) in ask.questions.enumerated() {
            let state = askStates[qi]
            let labels: [String] = state.selected.sorted().compactMap { idx in
                if idx == Self.otherIndex {
                    let t = state.otherText.trimmingCharacters(in: .whitespacesAndNewlines)
                    return t.isEmpty ? nil : t
                }
                guard idx >= 0, idx < q.options.count else { return nil }
                return q.options[idx].label
            }
            guard !labels.isEmpty else { continue }
            answers[q.responseKey] = q.multiSelect ? labels : labels[0]
        }
        persistDraft()
        ask.draftState?.submitting = true
        rebuild()
        onHeightChanged?()
        onAskSubmit?(answers)
    }

    @objc private func dismissTapped() {
        guard dismissalAllowed else { return }
        endEditing(true)
        persistDraft()
        askRequest?.draftState?.submitting = true
        rebuild()
        onAskDismiss?()
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        askRequest = nil
        askStates = []
        renderedPresentation = nil
        onAskSubmit = nil
        onAskDismiss = nil
        onHeightChanged = nil
    }

    private func makeLabel(_ text: String, font: UIFont, color: UIColor) -> UIView {
        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.numberOfLines = 0
        label.font = font
        label.textColor = color
        label.text = text
        return label
    }
}

extension CodexAskQuestionCell: UITextFieldDelegate {
    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        return true
    }
}

/// Tool output keeps its three-line preview; disclosure is a quiet trailing caption.
/// Other transcript disclosures (user messages and thinking) keep their own style.
private func configureToolOutputDisclosure(_ button: UIButton) {
    button.translatesAutoresizingMaskIntoConstraints = false
    var config = UIButton.Configuration.plain()
    config.baseForegroundColor = CodexTUITheme.accent
    config.titleLineBreakMode = .byClipping
    config.imagePlacement = .trailing
    config.imagePadding = 4
    config.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 9, weight: .medium)
    config.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 4, bottom: 0, trailing: 0)
    config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
        var outgoing = incoming
        outgoing.font = ChatPaperTypography.system(11, weight: .medium)
        return outgoing
    }
    button.configuration = config
}

private func configureExpandButton(_ button: UIButton) {
    button.translatesAutoresizingMaskIntoConstraints = false
    button.contentHorizontalAlignment = .leading
    button.tintColor = CodexTUITheme.accent
    button.layer.cornerRadius = 6
    button.clipsToBounds = true

    var config = UIButton.Configuration.plain()
    config.baseForegroundColor = CodexTUITheme.accent
    config.imagePadding = 6
    config.contentInsets = NSDirectionalEdgeInsets(top: 5, leading: 8, bottom: 5, trailing: 10)
    config.background.backgroundColor = CodexTUITheme.accent.withAlphaComponent(0.08)
    config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
        var outgoing = incoming
        outgoing.font = ChatPaperTypography.mono(11, weight: .semibold)
        return outgoing
    }
    button.configuration = config
}

private func setExpandButton(_ button: UIButton, title: String?, systemImage: String?) {
    var config = button.configuration ?? .plain()
    config.title = title
    config.image = systemImage.flatMap { UIImage(lucide: $0) }
    button.configuration = config
}
