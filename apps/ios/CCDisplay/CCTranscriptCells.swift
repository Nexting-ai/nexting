import UIKit

/// Claude Code's conversation palette, shared by SwiftUI and UIKit.
enum CCTermUI {
    static let bg = NextingTheme.adaptiveUIColor(0xFFFFFF, 0x1B1D21)
    static let bgRaise = NextingTheme.adaptiveUIColor(0xF0F0EE, 0x26292E)
    static let fg = NextingTheme.adaptiveUIColor(0x4B4F58, 0xC5C9D0)
    static let fgBright = NextingTheme.adaptiveUIColor(0x24272E, 0xE8E9EC)
    static let dim = NextingTheme.adaptiveUIColor(0x9AA0A6, 0xA8AEB8)
    static let green = NextingTheme.adaptiveUIColor(0x50A14F, 0x99CAAA)
    static let red = NextingTheme.adaptiveUIColor(0xE45649, 0xFFAAA2)
    static let yellow = NextingTheme.adaptiveUIColor(0xB7791F, 0xE2BC75)
    static let blue = NextingTheme.adaptiveUIColor(0x4078F2, 0x9BBCF4)
    static let purple = NextingTheme.adaptiveUIColor(0xA626A4, 0xE2A5E1)
    static let cyan = NextingTheme.adaptiveUIColor(0x0184BC, 0x8BC9E0)
    static let tan = NextingTheme.adaptiveUIColor(0xC9682E, 0xEAB086)
    /// File-inject AI rail (`sdk-cli`). User bubbles keep cyan.
    static let hiddenRail = NextingTheme.uiContrastFill
    /// Hairline for option buttons and similar chrome on the CC paper.
    static let hairline = NextingTheme.adaptiveUIColor(0x000000, 0xFFFFFF, lightAlpha: 0.08, darkAlpha: 0.14)
}

// MARK: - Spinner label (shared frame-cycling animation)

/// A UILabel that cycles through a glyph sequence on a CADisplayLink — the
/// terminal-style spinner shared by the working row (Braille), running tool rows
/// (Braille) and the in-progress thinking row (claude's asterisk pulse).
/// Lifecycle is self-managed: the link only runs while the label is in a window;
/// callers just flip `isAnimating`.
final class CCSpinnerLabel: UILabel {
    static let braille = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
    static let asterisk = ["·", "✢", "✳", "✻", "✽", "✻", "✳", "✢"]

    var glyphs: [String] = CCSpinnerLabel.braille {
        didSet { text = glyphs.first }
    }
    /// Called about once a second while animating (drives elapsed-time labels).
    var onSecondTick: (() -> Void)?

    private var displayLink: CADisplayLink?
    private var frameIndex = 0
    private var lastTick: CFTimeInterval = 0
    private var lastSecondTick: CFTimeInterval = 0

    var isAnimating: Bool = false {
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
        // ~0.09s per frame, matching the terminal cadence.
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
        }
    }

    /// A row is usually configured before it is on screen. `window` is only
    /// set here, so this is where such a spinner can start.
    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil, isAnimating else { return }
        if text?.isEmpty != false { text = glyphs.first }
        start()
    }
}

// MARK: - Height caching protocol

/// The host (a collection view) supplies a per-id height cache so the base cell
/// can skip the expensive `systemLayoutSizeFitting` once measured. Mirrors
/// `ChatCollectionView`'s `bubbleId`/`cachedHeight` pattern.
protocol CCHeightCaching: AnyObject {
    func ccCachedHeight(for id: String) -> CGFloat?
    func ccSetCachedHeight(_ h: CGFloat, for id: String)
}

// MARK: - Base cell (self-sizing, flipped)

/// Self-sizing base cell. The parent collection view is flipped (newest-at-bottom),
/// so `contentView` is flipped back. Mirrors `BaseChatCell`.
class CCBaseCell: UICollectionViewCell {
    /// Identity of the block this cell is CURRENTLY configured with — set by the
    /// host in `cellForItemAt`. The height cache is keyed by THIS, never by
    /// `layoutAttributes.indexPath`: during batch-update animation windows a cell
    /// can be asked for its preferred size under a STALE indexPath, and an
    /// indexPath→id reverse lookup then writes one block's height into another
    /// block's cache entry (a tall assistant reply's 600-1100pt landing on the
    /// tiny user/working row = the giant-invisible-cell blank screen).
    var cacheId: String?

    /// Set by the host in `configure(_:forId:)`: the collection view's full-text
    /// reader channel. `configureTextView` forwards a text view's Select Text
    /// action into it.
    var onSelectText: ((String) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.transform = CGAffineTransform(scaleX: 1, y: -1) // parent CV is flipped
        backgroundColor = .clear
        contentView.backgroundColor = .clear
    }
    required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        cacheId = nil
        TranscriptCopyInteraction.clear(on: contentView)
    }

    /// Configure a prose text view AND wire its full-reader channel — one
    /// operation, because a view configured without the wire silently loses
    /// the Select Text menu item (the `onSelectText != nil` gate withholds
    /// it). Table fragments call `configureTranscriptDefaults()` directly:
    /// they have no whole-message channel and stay Copy-All-only.
    func configureTextView(_ textView: CCTranscriptTextView) {
        textView.configureTranscriptDefaults()
        textView.onSelectText = { [weak self] text in self?.onSelectText?(text) }
    }

    func collectionWidth(_ layoutAttributes: UICollectionViewLayoutAttributes) -> CGFloat {
        if let cv = superview as? UICollectionView,
           let fl = cv.collectionViewLayout as? UICollectionViewFlowLayout {
            return cv.bounds.width - fl.sectionInset.left - fl.sectionInset.right
        }
        return layoutAttributes.frame.width
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let attrs = super.preferredLayoutAttributesFitting(layoutAttributes)
        let width = collectionWidth(layoutAttributes)
        let host = sequence(first: superview, next: { $0?.superview })
            .compactMap { $0 as? CCHeightCaching }.first
        // Cache strictly by the cell's OWN configured id (`cacheId`) — it always
        // matches the content being measured, even when the indexPath is stale.
        if let host, let id = cacheId {
            if let cached = host.ccCachedHeight(for: id) {
                attrs.frame.size = CGSize(width: width, height: cached); return attrs
            }
            let h = measuredHeight(width)
            host.ccSetCachedHeight(h, for: id)
            attrs.frame.size = CGSize(width: width, height: h); return attrs
        }
        attrs.frame.size = CGSize(width: width, height: measuredHeight(width)); return attrs
    }

    private func measuredHeight(_ width: CGFloat) -> CGFloat {
        let fitting = contentView.systemLayoutSizeFitting(
            CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
        return CGFloat(ChatCrashProofPolicy.boundedHeight(Double(max(fitting, 1))))
    }
}

private let ccCodeSize: CGFloat = 12.5   // CCBlockView.codeFont

// MARK: - User cell  ("> message")

/// `> user message` — cyan terminal prompt + message text. Mirrors `userRow`.
/// A failed optimistic bubble grows a red "tap to retry" row below the text.
final class CCUserCell: CCBaseCell {
    static let reuseId = "CCUserCell"

    private let bubble = UIView()
    private let accent = UIView()
    private let promptLabel = UILabel()
    private let sendingSpinner: UIActivityIndicatorView = {
        let spinner = UIActivityIndicatorView(style: .medium)
        spinner.color = CCTermUI.cyan
        spinner.hidesWhenStopped = true
        spinner.transform = CGAffineTransform(scaleX: 0.7, y: 0.7)
        spinner.translatesAutoresizingMaskIntoConstraints = false
        return spinner
    }()
    private let textView = CCTranscriptTextView()
    private let messageReceipt = OutgoingMessageReceiptView()
    private let expandButton = UIButton(type: .system)
    private let failStack = UIStackView()
    private let failLabel = UILabel()
    private let failDetailLabel: UILabel = {
        let label = UILabel()
        label.font = ChatPaperTypography.mono(11)
        label.textColor = CCTermUI.dim
        label.numberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        label.isHidden = true
        return label
    }()
    private let queuedLabel: UILabel = {
        let label = UILabel()
        label.font = ChatPaperTypography.mono(11, weight: .medium)
        label.textColor = CCTermUI.dim
        label.translatesAutoresizingMaskIntoConstraints = false
        label.isHidden = true
        return label
    }()
    private let retryButton = UIButton(type: .system)
    private let discardButton = UIButton(type: .system)
    private var retryZeroHeight: NSLayoutConstraint!
    private var expandZeroHeight: NSLayoutConstraint!
    private var queuedZeroHeight: NSLayoutConstraint!
    private var failDetailZeroHeight: NSLayoutConstraint!
    private var sendingSpinnerWidth: NSLayoutConstraint!
    private var onRetry: (() -> Void)?
    private var onDiscard: (() -> Void)?
    private var onToggle: (() -> Void)?

    // A pasted wall of text (logs, a whole doc) shouldn't bury the rest of the
    // transcript — collapse generously (the human's own words default to fully
    // shown; only genuinely long pastes fold). Tap to expand. Mirrors
    // CCToolResultCell, with looser limits since this IS what the user typed.
    private static let previewLines = 12
    private static let previewChars = 800

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        // The human's own messages get a full-width gray box + cyan left
        // accent so they stand out from AI / tool output at a glance.
        bubble.translatesAutoresizingMaskIntoConstraints = false
        bubble.backgroundColor = CCTermUI.bgRaise
        bubble.layer.cornerRadius = 8
        bubble.layer.borderWidth = 0
        bubble.clipsToBounds = true
        contentView.addSubview(bubble)

        accent.translatesAutoresizingMaskIntoConstraints = false
        accent.backgroundColor = CCTermUI.cyan
        bubble.addSubview(accent)

        promptLabel.text = ">"
        promptLabel.textColor = CCTermUI.cyan
        promptLabel.translatesAutoresizingMaskIntoConstraints = false
        promptLabel.setContentHuggingPriority(.required, for: .horizontal)
        promptLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        bubble.addSubview(promptLabel)
        bubble.addSubview(sendingSpinner)

        configureTextView(textView)
        // User prompts read darker + heavier than AI/tool output so it's obvious
        // which lines the human actually typed (skill/system injections excluded).
        // The font itself is (re-)applied in configure() — see below.
        textView.textColor = CCTermUI.fgBright
        // A row taller than ChatCrashProofPolicy.maxCellHeight is laid out
        // shorter than its content. The text must give way, never the controls
        // under it: at equal priority the solver squashed "▾ 收起" to ~0 pt, so
        // its title still drew but no tap could land and the row stayed open.
        // Fitting (priority 50) still measures the full text first.
        textView.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        textView.clipsToBounds = true
        bubble.addSubview(textView)

        // Disclosure for an over-long message — leading triangle, dim mono, same
        // affordance language as the tool-result expander.
        expandButton.translatesAutoresizingMaskIntoConstraints = false
        expandButton.contentHorizontalAlignment = .leading
        expandButton.titleLabel?.font = ChatPaperTypography.mono(11)
        expandButton.setTitleColor(CCTermUI.cyan, for: .normal)
        expandButton.isHidden = true
        expandButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        expandButton.setContentCompressionResistancePriority(.required, for: .vertical)
        bubble.addSubview(expandButton)

        failStack.axis = .horizontal
        failStack.alignment = .center
        failStack.spacing = 10
        failStack.translatesAutoresizingMaskIntoConstraints = false
        failStack.isHidden = true
        failLabel.font = ChatPaperTypography.mono(11, weight: .medium)
        failLabel.textColor = .systemRed
        retryButton.setTitle(L10n.Codex.deliveryRetry, for: .normal)
        retryButton.titleLabel?.font = ChatPaperTypography.mono(11, weight: .semibold)
        retryButton.tintColor = .systemRed
        retryButton.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)
        discardButton.setTitle(L10n.Codex.deliveryDelete, for: .normal)
        discardButton.titleLabel?.font = ChatPaperTypography.mono(11, weight: .semibold)
        discardButton.tintColor = .systemRed
        discardButton.addTarget(self, action: #selector(discardTapped), for: .touchUpInside)
        failStack.addArrangedSubview(failLabel)
        failStack.addArrangedSubview(retryButton)
        failStack.addArrangedSubview(discardButton)
        bubble.addSubview(queuedLabel)
        bubble.addSubview(failStack)
        bubble.addSubview(failDetailLabel)

        retryZeroHeight = failStack.heightAnchor.constraint(equalToConstant: 0)
        retryZeroHeight.isActive = true
        expandZeroHeight = expandButton.heightAnchor.constraint(equalToConstant: 0)
        expandZeroHeight.isActive = true
        queuedZeroHeight = queuedLabel.heightAnchor.constraint(equalToConstant: 0)
        queuedZeroHeight.isActive = true
        failDetailZeroHeight = failDetailLabel.heightAnchor.constraint(equalToConstant: 0)
        failDetailZeroHeight.isActive = true
        sendingSpinnerWidth = sendingSpinner.widthAnchor.constraint(equalToConstant: 0)
        sendingSpinnerWidth.isActive = true

        NSLayoutConstraint.activate([
            // Framed box, near full width, with a little vertical breathing room.
            bubble.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 3),
            bubble.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -3),
            bubble.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            bubble.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),

            accent.leadingAnchor.constraint(equalTo: bubble.leadingAnchor),
            accent.topAnchor.constraint(equalTo: bubble.topAnchor),
            accent.bottomAnchor.constraint(equalTo: bubble.bottomAnchor),
            accent.widthAnchor.constraint(equalToConstant: 3),

            // > prompt + message text, padded inside the box.
            sendingSpinner.centerYAnchor.constraint(equalTo: promptLabel.centerYAnchor),
            sendingSpinner.leadingAnchor.constraint(equalTo: accent.trailingAnchor, constant: 8),
            sendingSpinner.heightAnchor.constraint(equalToConstant: 14),

            promptLabel.topAnchor.constraint(equalTo: bubble.topAnchor, constant: 9),
            promptLabel.leadingAnchor.constraint(equalTo: sendingSpinner.trailingAnchor, constant: 4),

            textView.topAnchor.constraint(equalTo: bubble.topAnchor, constant: 9),
            textView.leadingAnchor.constraint(equalTo: promptLabel.trailingAnchor, constant: 8),
            textView.trailingAnchor.constraint(equalTo: bubble.trailingAnchor, constant: -12),

            expandButton.topAnchor.constraint(equalTo: textView.bottomAnchor),
            expandButton.leadingAnchor.constraint(equalTo: textView.leadingAnchor),
            expandButton.trailingAnchor.constraint(lessThanOrEqualTo: bubble.trailingAnchor, constant: -12),

            queuedLabel.topAnchor.constraint(equalTo: expandButton.bottomAnchor),
            queuedLabel.leadingAnchor.constraint(equalTo: textView.leadingAnchor),
            queuedLabel.trailingAnchor.constraint(lessThanOrEqualTo: bubble.trailingAnchor, constant: -12),
            failStack.topAnchor.constraint(equalTo: queuedLabel.bottomAnchor),
            failStack.leadingAnchor.constraint(equalTo: textView.leadingAnchor),
            failStack.trailingAnchor.constraint(lessThanOrEqualTo: bubble.trailingAnchor, constant: -12),
            failDetailLabel.topAnchor.constraint(equalTo: failStack.bottomAnchor),
            failDetailLabel.leadingAnchor.constraint(equalTo: textView.leadingAnchor),
            failDetailLabel.trailingAnchor.constraint(lessThanOrEqualTo: bubble.trailingAnchor, constant: -12),
            failDetailLabel.bottomAnchor.constraint(equalTo: bubble.bottomAnchor, constant: -9),
        ])
    }

    func configure(
        _ block: CCBlock,
        expanded: Bool,
        onToggle: (() -> Void)?,
        onRetry: (() -> Void)? = nil,
        onDiscard: (() -> Void)? = nil
    ) {
        self.onRetry = onRetry
        self.onDiscard = onDiscard
        self.onToggle = onToggle

        // setupUI runs once, so a reused cell (and the offscreen sizing cell)
        // would otherwise keep the old 标准/大/超大 level after a scale switch —
        // re-apply the current level's fonts on every configure.
        promptLabel.font = ChatPaperTypography.mono(13, weight: .bold)
        textView.font = ChatPaperTypography.mono(13, weight: .medium)

        let full = block.text.isEmpty ? " " : block.text
        let lines = full.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let oversized = lines.count > Self.previewLines || full.count > Self.previewChars
        let collapsed = !expanded && oversized

        if collapsed {
            var shown = Array(lines.prefix(Self.previewLines))
            // Char cap too, so a single huge unbroken line still shrinks.
            var remaining = Self.previewChars
            var capped: [String] = []
            for line in shown {
                guard remaining > 0 else { break }
                let take = String(line.prefix(remaining))
                remaining -= take.count
                capped.append(take)
            }
            shown = capped
            textView.text = shown.joined(separator: "\n") + "…"
        } else {
            textView.text = full
        }
        bubble.backgroundColor = CCTermUI.bgRaise
        accent.backgroundColor = CCTermUI.cyan
        promptLabel.textColor = CCTermUI.cyan
        textView.textColor = block.failed ? CCTermUI.dim : CCTermUI.fgBright
        messageReceipt.update(OutgoingMessageReceipt(sentAt: block.sentAt, confirmed: block.handoffConfirmed), in: textView)

        if oversized {
            let hidden = lines.count - Self.previewLines
            expandButton.setTitle(collapsed
                ? (hidden > 0
                    ? "▸ \(L10n.isZh ? "展开剩余 \(hidden) 行" : "show \(hidden) more lines")"
                    : (L10n.isZh ? "▸ 展开全部" : "▸ show all"))
                : (L10n.isZh ? "▾ 收起" : "▾ collapse"), for: .normal)
            expandButton.isHidden = false
            expandZeroHeight.isActive = false
        } else {
            expandButton.isHidden = true
            expandButton.setTitle(nil, for: .normal)
            expandZeroHeight.isActive = true
        }

        // One status model for every unsettled send: the
        // headline is why it is not sent, the detail is only the computer's
        // own refusal; a waiting message is calm, never red.
        let status = CCSendStatusPresentation.row(
            failed: block.failed, waiting: block.waiting,
            retryAllowed: block.retryAllowed, failureText: block.failureText,
            failureReason: block.failureReason, failureDetail: block.failureDetail,
            genericRetryable: L10n.Codex.deliveryFailedRetryable,
            awaitingConfirmation: L10n.CC.deliveryAwaitingConfirmation,
            waitingCopy: L10n.CC.waitingForConnection)
        failStack.isHidden = status == nil
        failLabel.text = status?.headline
        let failureColor: UIColor = status?.alert == true ? .systemRed : CCTermUI.dim
        failLabel.textColor = failureColor
        discardButton.tintColor = failureColor
        retryButton.isHidden = onRetry == nil
        discardButton.isHidden = onDiscard == nil
        retryZeroHeight.isActive = status == nil
        let detail = status?.detail
        failDetailLabel.text = detail
        failDetailLabel.isHidden = detail == nil
        failDetailZeroHeight.isActive = detail == nil
        let showQueued = CCSendDeliveryPolicy.showsQueuedCaption(
            queued: block.queued, sending: block.sending, failed: block.failed)
        queuedLabel.text = showQueued ? L10n.CC.queued : nil
        queuedLabel.isHidden = !showQueued
        queuedZeroHeight.isActive = !showQueued
        queuedLabel.accessibilityLabel = showQueued ? L10n.CC.queued : nil
        if CCSendDeliveryPolicy.showsSendingSpinner(sending: block.sending, failed: block.failed) {
            sendingSpinnerWidth.constant = 14
            sendingSpinner.startAnimating()
        } else {
            sendingSpinner.stopAnimating()
            sendingSpinnerWidth.constant = 0
        }
    }

    @objc private func retryTapped() {
        onRetry?()
    }

    @objc private func discardTapped() {
        onDiscard?()
    }

    @objc private func toggleTapped() {
        onToggle?()
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        onRetry = nil
        onDiscard = nil
        onToggle = nil
        failStack.isHidden = true
        retryZeroHeight.isActive = true
        failDetailLabel.isHidden = true
        failDetailLabel.text = nil
        failDetailZeroHeight.isActive = true
        queuedLabel.isHidden = true
        queuedLabel.text = nil
        queuedZeroHeight.isActive = true
        sendingSpinner.stopAnimating()
        expandButton.isHidden = true
        expandButton.setTitle(nil, for: .normal)
        expandZeroHeight.isActive = true
        textView.textColor = CCTermUI.fgBright
        bubble.backgroundColor = CCTermUI.bgRaise
        accent.backgroundColor = CCTermUI.cyan
        promptLabel.textColor = CCTermUI.cyan
    }
}


// MARK: - Image cell

// CCImageCellPresentation:BEGIN
/// UIKit-free presentation rules for one CC paper image:
/// waiting is a loading placeholder (never 「点按重试」), only a finished
/// failure is tappable, and a readable picture is never demoted while a
/// thumbnail upgrades to the display asset or a refresh fails.
enum CCImageCellPresentation {
    enum Caption: Equatable { case loading, failed, expired, name }
    enum Picture: Equatable { case keepCurrent, decoded, placeholderGlyph, failedGlyph }
    struct Shown: Equatable {
        let effectivePhase: AgentImageThumbPolicy.Phase
        let caption: Caption
        let spinner: Bool
        let retryTappable: Bool
        let picture: Picture
    }

    static func resolve(phase: AgentImageThumbPolicy.Phase, holdsReadableImage: Bool) -> Shown {
        if phase == .ready {
            return Shown(effectivePhase: .ready, caption: .name, spinner: false,
                         retryTappable: false, picture: .decoded)
        }
        if holdsReadableImage {
            // Upgrade in flight or failed: the visible picture stays ready.
            return Shown(effectivePhase: .ready, caption: .name, spinner: false,
                         retryTappable: false, picture: .keepCurrent)
        }
        if phase == .failed {
            return Shown(effectivePhase: .failed, caption: .failed, spinner: false,
                         retryTappable: true, picture: .failedGlyph)
        }
        if phase == .expired {
            // Deleted after retention: same frame, neutral, not tappable.
            return Shown(effectivePhase: .expired, caption: .expired, spinner: false,
                         retryTappable: false, picture: .placeholderGlyph)
        }
        return Shown(effectivePhase: phase, caption: .loading, spinner: true,
                     retryTappable: false, picture: .placeholderGlyph)
    }

    /// The inline frame prefers the small thumbnail; its key stays stable while
    /// `url`/`mediaId` upgrade from thumbnail to display asset.
    static func inlineSource(
        thumbUrl: String?, thumbMediaId: String?,
        thumbnailUrl: String?, thumbnailMediaId: String?,
        url: String?, mediaId: String?, blockId: String
    ) -> (url: String?, key: String) {
        if let thumbUrl { return (thumbUrl, thumbMediaId ?? thumbUrl) }
        if let thumbnailUrl { return (thumbnailUrl, thumbnailMediaId ?? thumbnailUrl) }
        return (url, mediaId ?? url ?? blockId)
    }

    /// No readable address and either the bounded recovery is exhausted or
    /// the computer reported the file gone: a real failure, tap retries this
    /// row only. Anything else without an address is still waiting.
    static func sourceFailed(mediaUnavailable: Bool, state: String?, inlineURL: String?) -> Bool {
        guard (inlineURL ?? "").isEmpty else { return false }
        return mediaUnavailable || state == "unavailable" || state == "failed"
    }
}
// CCImageCellPresentation:END

final class CCImageCell: CCBaseCell {
    static let reuseId = "CCImageCell"

    private let imageView = UIImageView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let captionLabel = UILabel()
    private var attachmentLayout: AgentImageAttachmentLayout!
    private var loadTask: Task<Void, Never>?
    private var loadedKey: String?
    private var configuredBlock: CCBlock?
    private var retryNeeded = false
    /// The frame already shows a decoded picture of this row (thumbnail or
    /// display). An upgrade or a failed refresh never demotes it to loading.
    private var holdsReadableImage = false
    private var displayedPhase: AgentImageThumbPolicy.Phase?
    var onRetry: (() -> Void)?

    /// True only for the offscreen instance used to measure height in
    /// `sizeForItemAt`. The image sits in a fixed 240×160 frame so its height never
    /// depends on the loaded bytes — a sizing template must not fire the download.
    var isSizingTemplate = false

    /// Tap → open the full-resolution image in a zoomable full-screen viewer.
    /// The inline cell fits the whole picture in 240×160; the viewer is uncropped.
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
        imageView.backgroundColor = CCTermUI.bgRaise
        imageView.layer.cornerRadius = 8
        imageView.layer.borderWidth = 1
        imageView.nextingBorderColor(CCTermUI.dim.withAlphaComponent(0.25))
        imageView.isUserInteractionEnabled = true
        imageView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(handleTap)))
        contentView.addSubview(imageView)

        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.hidesWhenStopped = true
        spinner.color = CCTermUI.dim
        imageView.addSubview(spinner)

        captionLabel.translatesAutoresizingMaskIntoConstraints = false
        captionLabel.font = ChatPaperTypography.mono(11)
        captionLabel.textColor = CCTermUI.dim
        captionLabel.numberOfLines = 1
        contentView.addSubview(captionLabel)

        let pictureWidth = imageView.widthAnchor.constraint(equalToConstant: 240)
        pictureWidth.priority = .defaultHigh
        NSLayoutConstraint.activate([
            imageView.topAnchor.constraint(equalTo: contentView.topAnchor),
            pictureWidth,
            imageView.widthAnchor.constraint(lessThanOrEqualToConstant: 240),
            imageView.heightAnchor.constraint(equalTo: imageView.widthAnchor, multiplier: 2.0 / 3.0),
            spinner.centerXAnchor.constraint(equalTo: imageView.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: imageView.centerYAnchor),

            captionLabel.topAnchor.constraint(equalTo: imageView.bottomAnchor, constant: 5),
            captionLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
        attachmentLayout = AgentImageAttachmentLayout(
            container: contentView, picture: imageView, previews: [imageView], caption: captionLabel)
    }

    private func applyPhase(_ phase: AgentImageThumbPolicy.Phase, image: UIImage?) {
        let shown = CCImageCellPresentation.resolve(
            phase: phase, holdsReadableImage: holdsReadableImage)
        retryNeeded = shown.retryTappable
        switch shown.caption {
        case .loading: captionLabel.text = L10n.Chat.imageLoading
        case .failed: captionLabel.text = L10n.Chat.imageLoadFailed
        case .expired: captionLabel.text = L10n.Media.imageExpired
        case .name: captionLabel.text = media?.filename ?? configuredBlock?.text
        }
        if shown.spinner { spinner.startAnimating() } else { spinner.stopAnimating() }
        switch shown.picture {
        case .keepCurrent:
            break
        case .decoded:
            imageView.image = image
            imageView.tintColor = nil
            holdsReadableImage = image != nil
        case .placeholderGlyph:
            imageView.image = UIImage(lucide: "photo")
            imageView.tintColor = CCTermUI.dim
        case .failedGlyph:
            imageView.image = UIImage(lucide: "photo.badge.exclamationmark")
            imageView.tintColor = CCTermUI.dim
        }
        displayedPhase = shown.effectivePhase
    }

    func configure(_ block: CCBlock) {
        attachmentLayout.apply(isUserImage: block.isUserImage)
        // A same-row reconfigure (a rebuild that did not change this media)
        // keeps the decoded picture; it never restarts the download or decode.
        let sameRow = configuredBlock?.id == block.id
        configuredBlock = block
        self.media = block.media
        if !sameRow {
            loadTask?.cancel()
            loadTask = nil
            loadedKey = nil
            holdsReadableImage = false
            displayedPhase = nil
            imageView.image = nil
        }
        if let local = block.localImageURL {
            // A pending attachment still on the phone: its own local
            // copy, decoded off main at display size.
            if isSizingTemplate { return }
            let key = "local:" + local.path
            if loadedKey == key, displayedPhase == .ready || displayedPhase == .loading { return }
            loadTask?.cancel()
            loadedKey = key
            applyPhase(.loading, image: nil)
            let maxPixel = AgentImageThumbPolicy.maxInlinePixelSize
            loadTask = Task { @MainActor [weak self] in
                let image = await Self.decodeOffMain(path: local.path, maxPixelSize: maxPixel)
                guard !Task.isCancelled, let self, self.loadedKey == key else { return }
                self.applyPhase(
                    AgentImageThumbPolicy.phase(
                        hasRenderableURL: true, downloadFinished: true, decoded: image != nil),
                    image: image)
            }
            return
        }
        let inlineAddress = block.media.flatMap { $0.thumbUrl ?? $0.thumbnailUrl ?? $0.url }
        if CCImageCellPresentation.sourceFailed(
            mediaUnavailable: block.mediaUnavailable,
            state: block.media?.state, inlineURL: inlineAddress) {
            loadTask?.cancel(); loadTask = nil
            loadedKey = nil
            applyPhase(.failed, image: nil)
            return
        }
        guard let media = block.media else {
            // Metadata still waiting for the computer's upload: a loading
            // placeholder in the same fixed frame, never 「点按重试」.
            loadTask?.cancel(); loadTask = nil
            loadedKey = nil
            applyPhase(.placeholder, image: nil)
            return
        }
        // Offscreen sizing template: the fixed-frame image gives the correct height
        // without the bytes — don't fire a network download just to measure.
        if isSizingTemplate { return }
        let source = CCImageCellPresentation.inlineSource(
            thumbUrl: media.thumbUrl, thumbMediaId: media.thumbMediaId,
            thumbnailUrl: media.thumbnailUrl, thumbnailMediaId: media.thumbnailMediaId,
            url: media.url, mediaId: media.mediaId, blockId: block.id)
        let mediaId = source.key
        if loadedKey == mediaId, displayedPhase == .ready || displayedPhase == .loading {
            return
        }
        loadTask?.cancel()
        loadedKey = mediaId
        let inlineUrl = source.url
        let hasURL = !(inlineUrl ?? "").isEmpty || UUID(uuidString: mediaId) != nil
        let cacheId = media.encrypted == true ? "\(mediaId)-e2e-v1" : mediaId
        // A proven-deleted object is never refetched on reuse or scroll.
        let knownExpired = hasURL
            && CCMediaLoader.shared.isExpired(mediaId: cacheId, url: inlineUrl, expiresAt: media.expiresAt)
        applyPhase(
            AgentImageThumbPolicy.phase(
                hasRenderableURL: hasURL,
                downloadFinished: false,
                decoded: false,
                expired: knownExpired),
            image: nil)
        guard hasURL, !knownExpired else { return }
        let maxPixel = AgentImageThumbPolicy.maxInlinePixelSize
        loadTask = Task { @MainActor [weak self] in
            // Cache lookup, file read and downsampled decode all run off the
            // main thread; the main actor only receives the display-size image.
            var image: UIImage?
            if let cached = CCMediaLoader.shared.localPath(for: cacheId) {
                image = await Self.decodeOffMain(path: cached, maxPixelSize: maxPixel)
                guard !Task.isCancelled else { return }
                // A corrupt/truncated local file must not permanently mask a healthy remote copy.
                if image == nil { CCMediaLoader.shared.deleteFile(mediaId: cacheId) }
            }
            if image == nil {
                let path = await CCMediaLoader.shared.localPathOrDownload(
                    mediaId: cacheId, url: inlineUrl, media: media)
                guard !Task.isCancelled else { return }
                if let path {
                    image = await Self.decodeOffMain(path: path, maxPixelSize: maxPixel)
                    guard !Task.isCancelled else { return }
                }
            }
            guard let self, self.loadedKey == mediaId else { return }
            self.applyPhase(
                AgentImageThumbPolicy.phase(
                    hasRenderableURL: true,
                    downloadFinished: true,
                    decoded: image != nil,
                    expired: image == nil
                        && CCMediaLoader.shared.isExpired(mediaId: cacheId, url: inlineUrl, expiresAt: media.expiresAt)),
                image: image)
        }
    }

    /// File read + ImageIO downsample at display size, never on the main thread.
    nonisolated private static func decodeOffMain(path: String, maxPixelSize: Int) async -> UIImage? {
        await Task.detached(priority: .userInitiated) {
            AgentFileImageDecoder.image(
                at: URL(fileURLWithPath: path), maxPixelSize: maxPixelSize)
        }.value
    }

    @objc private func handleTap() {
        if displayedPhase == .expired { return }
        if retryNeeded {
            onRetry?()
            if let block = configuredBlock { configure(block) }
            return
        }
        guard let media else {
            // Still waiting for the computer: a tap only asks for this row's
            // metadata again. It is not advertised and never shows failure.
            if displayedPhase == .placeholder { onRetry?() }
            return
        }
        onTap?(media)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        loadTask?.cancel()
        loadTask = nil
        loadedKey = nil
        configuredBlock = nil
        onRetry = nil
        retryNeeded = false
        holdsReadableImage = false
        displayedPhase = nil
        spinner.stopAnimating()
        imageView.image = nil
        imageView.tintColor = nil
        captionLabel.text = nil
        media = nil
        onTap = nil
    }
}

// MARK: - Assistant cell (markdown)

// MARK: - UILabel-based table view (word-wrap, no truncation)

/// Renders a markdown table as a grid of UILabels that word-wrap within each
/// column. Matches how a browser renders a narrow-viewport HTML table: grid
/// structure preserved, all content visible, rows grow taller as needed.
final class CCTableView: UIView {
    private var heightConstraint: NSLayoutConstraint?
    private var rows: [[String]] = []
    private var lastAvailableWidth: CGFloat = 0

    private static let hPad: CGFloat  = 6   // horizontal padding per cell side
    private static let vPad: CGFloat  = 4   // vertical padding per cell side
    private static let sepW: CGFloat  = 1   // column separator width
    private static let minColW: CGFloat = 28 // floor so short columns stay readable

    func configure(rows: [[String]], availableWidth: CGFloat) {
        self.rows = rows
        rebuild(availableWidth: availableWidth)
    }

    func updateAvailableWidth(_ availableWidth: CGFloat) {
        guard abs(availableWidth - lastAvailableWidth) > 0.5 else { return }
        rebuild(availableWidth: availableWidth)
    }

    private func rebuild(availableWidth: CGFloat) {
        lastAvailableWidth = availableWidth
        subviews.forEach { $0.removeFromSuperview() }
        heightConstraint?.isActive = false
        heightConstraint = nil

        let colCount = rows.map(\.count).max() ?? 0
        guard colCount > 0, !rows.isEmpty else { return }

        let availableWidth = max(1, availableWidth)
        let chrome = CGFloat(colCount) * CCTableView.hPad * 2
                   + CGFloat(colCount - 1) * CCTableView.sepW
        let contentBudget = max(CGFloat(colCount) * CCTableView.minColW,
                                availableWidth - chrome)

        let normalFont = ChatPaperTypography.mono(CCMarkdownNSRenderer.bodySize)
        let boldFont   = ChatPaperTypography.mono(CCMarkdownNSRenderer.bodySize, weight: .semibold)

        // Content-proportional column widths: a narrow "#" column no longer eats
        // the same third as a long comment column. Wide columns absorb the deficit
        // when the table can't fit on one line; short columns keep a readable floor.
        let colW = columnWidths(contentBudget: contentBudget,
                                normalFont: normalFont, boldFont: boldFont,
                                colCount: colCount)

        var yOffset: CGFloat = 0

        for (r, row) in rows.enumerated() {
            let isHeader  = r == 0
            let cellFont  = isHeader ? boldFont : normalFont
            let textColor = isHeader ? CCMarkdownNSRenderer.dim : CCMarkdownNSRenderer.fgBright

            // Each cell is its own selectable text view, so a single comment cell
            // can be selected/copied independently (matches the prose path).
            let cells: [CCTranscriptTextView] = (0..<colCount).map { j in
                let tv = CCTranscriptTextView()
                tv.configureTranscriptDefaults()
                // CCTableView lays cells out by explicit frame (not Auto Layout),
                // so opt back into autoresizing — `configureTranscriptDefaults`
                // turns it off for the stack-based prose path.
                tv.translatesAutoresizingMaskIntoConstraints = true
                tv.font = cellFont
                tv.textColor = textColor
                tv.text = j < row.count ? row[j] : ""
                return tv
            }
            let contentH = cells.enumerated()
                .map { (j, tv) in ceil(tv.sizeThatFits(CGSize(width: colW[j], height: 9999)).height) }
                .max() ?? 16
            let rowH = contentH + CCTableView.vPad * 2

            var xOffset: CGFloat = 0
            for (j, tv) in cells.enumerated() {
                if j > 0 {
                    let sep = UIView(frame: CGRect(x: xOffset, y: yOffset,
                                                  width: CCTableView.sepW, height: rowH))
                    sep.backgroundColor = CCMarkdownNSRenderer.dim.withAlphaComponent(0.3)
                    addSubview(sep)
                    xOffset += CCTableView.sepW
                }
                tv.frame = CGRect(x: xOffset + CCTableView.hPad,
                                  y: yOffset + CCTableView.vPad,
                                  width: colW[j], height: contentH)
                addSubview(tv)
                xOffset += CCTableView.hPad + colW[j] + CCTableView.hPad
            }
            yOffset += rowH

            if isHeader {
                let rule = UIView(frame: CGRect(x: 0, y: yOffset,
                                               width: xOffset, height: 0.5))
                rule.backgroundColor = CCMarkdownNSRenderer.dim
                addSubview(rule)
                yOffset += 0.5
            }
        }

        translatesAutoresizingMaskIntoConstraints = false
        let h = ceil(yOffset)
        heightConstraint = heightAnchor.constraint(equalToConstant: h)
        heightConstraint?.isActive = true
    }

    /// Allocate `contentBudget` (total text width across all columns) in
    /// proportion to each column's natural single-line content width.
    private func columnWidths(contentBudget: CGFloat, normalFont: UIFont,
                              boldFont: UIFont, colCount: Int) -> [CGFloat] {
        var natural = [CGFloat](repeating: 0, count: colCount)
        for (r, row) in rows.enumerated() {
            let font = r == 0 ? boldFont : normalFont
            for j in 0..<colCount {
                let s = j < row.count ? row[j] : ""
                guard !s.isEmpty else { continue }
                let w = ceil((s as NSString).size(withAttributes: [.font: font]).width)
                natural[j] = max(natural[j], min(w, contentBudget))
            }
        }
        let naturalTotal = natural.reduce(0, +)
        guard naturalTotal > 0 else {
            return [CGFloat](repeating: max(CCTableView.minColW,
                                            floor(contentBudget / CGFloat(colCount))),
                             count: colCount)
        }
        // Fits on one line → hand each column its natural width (short columns
        // stay short instead of being stretched to an even third).
        if naturalTotal <= contentBudget {
            return natural.map { max(CCTableView.minColW, $0) }
        }
        // Too wide → shrink proportionally, flooring each at a readable minimum.
        var widths = natural.map {
            max(CCTableView.minColW, floor(contentBudget * $0 / naturalTotal))
        }
        // Flooring narrow columns can overshoot the budget; reclaim it from
        // columns that still have slack above the minimum.
        let overshoot = widths.reduce(0, +) - contentBudget
        if overshoot > 0 {
            let slackTotal = widths.reduce(0) { $0 + max(0, $1 - CCTableView.minColW) }
            if slackTotal > 0 {
                widths = widths.map { w in
                    let slack = max(0, w - CCTableView.minColW)
                    return floor(w - overshoot * (slack / slackTotal))
                }
            }
        }
        return widths
    }
}

// MARK: - Assistant cell

/// Assistant markdown, terminal-themed, rendered via `CCMarkdownNSRenderer`. Mirrors
/// `assistantRow`. Full-width, leading aligned.
final class CCAssistantCell: CCBaseCell {
    static let reuseId = "CCAssistantCell"

    private let contentStack = UIStackView()
    private let textView = CCTranscriptTextView()
    /// Real per-turn stats from the jsonl ("↓ 1.2k tokens · 19s") — the same
    /// truth the terminal shows, not an invented status.
    private let statsLabel = UILabel()
    private var statsZeroHeight: NSLayoutConstraint!
    private var contentAboveStats: NSLayoutConstraint!
    private var contentToCard: NSLayoutConstraint!
    private var tableViews: [CCTableView] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private let hiddenCard = UIView()

    private func setupUI() {
        hiddenCard.translatesAutoresizingMaskIntoConstraints = false
        hiddenCard.backgroundColor = .clear
        hiddenCard.layer.cornerRadius = 8
        hiddenCard.clipsToBounds = true
        contentView.addSubview(hiddenCard)

        contentStack.axis = .vertical
        contentStack.alignment = .fill
        contentStack.distribution = .fill
        contentStack.spacing = 4
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        hiddenCard.addSubview(contentStack)

        configureTextView(textView)
        contentStack.addArrangedSubview(textView)

        statsLabel.font = ChatPaperTypography.mono(10.5)
        statsLabel.textColor = CCTermUI.dim
        statsLabel.translatesAutoresizingMaskIntoConstraints = false
        statsLabel.isHidden = true
        hiddenCard.addSubview(statsLabel)

        statsZeroHeight = statsLabel.heightAnchor.constraint(equalToConstant: 0)
        statsZeroHeight.isActive = true
        contentAboveStats = contentStack.bottomAnchor.constraint(
            equalTo: statsLabel.topAnchor, constant: -2)
        contentToCard = contentStack.bottomAnchor.constraint(
            equalTo: hiddenCard.bottomAnchor, constant: -8)
        contentAboveStats.isActive = false
        contentToCard.isActive = true

        NSLayoutConstraint.activate([
            hiddenCard.topAnchor.constraint(equalTo: contentView.topAnchor),
            hiddenCard.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            hiddenCard.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            hiddenCard.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            contentStack.topAnchor.constraint(equalTo: hiddenCard.topAnchor, constant: 8),
            contentStack.leadingAnchor.constraint(equalTo: hiddenCard.leadingAnchor, constant: 10),
            contentStack.trailingAnchor.constraint(equalTo: hiddenCard.trailingAnchor, constant: -10),

            statsLabel.leadingAnchor.constraint(equalTo: hiddenCard.leadingAnchor, constant: 10),
            statsLabel.trailingAnchor.constraint(lessThanOrEqualTo: hiddenCard.trailingAnchor),
            statsLabel.bottomAnchor.constraint(equalTo: hiddenCard.bottomAnchor, constant: -6),
        ])
    }

    func configure(_ block: CCBlock) {
        let text = block.text.isEmpty ? " " : block.text
        if text.contains("|") {
            let segments = CCMarkdownNSRenderer.renderSegmented(text, isStreaming: block.isStreaming)
            if segments.containsTable {
                configureSegmented(segments)
            } else {
                configureSingleText(text, isStreaming: block.isStreaming)
            }
        } else {
            configureSingleText(text, isStreaming: block.isStreaming)
        }

        let stats = block.isStreaming ? nil : block.statsLine
        let showStats = stats != nil
        statsLabel.text = stats
        statsLabel.isHidden = !showStats
        statsZeroHeight.isActive = !showStats
        contentAboveStats.isActive = showStats
        contentToCard.isActive = !showStats
        hiddenCard.backgroundColor = .clear
    }

    private func configureSingleText(_ text: String, isStreaming: Bool) {
        let rendered = CCMarkdownNSRenderer.render(text)
        let next: NSAttributedString
        if isStreaming {
            let withCursor = NSMutableAttributedString(attributedString: rendered)
            withCursor.append(streamingCursor())
            next = withCursor
        } else {
            next = rendered
        }
        // Already a single text view: edit only what changed, so TextKit
        // keeps the layout of every unchanged paragraph (a streaming reply
        // re-lays out its last paragraph, not the whole reply).
        if tableViews.isEmpty, contentStack.arrangedSubviews.count == 1,
           contentStack.arrangedSubviews.first === textView {
            CCIncrementalText.apply(next, to: textView)
            return
        }
        clearSegments()
        contentStack.addArrangedSubview(textView)
        textView.attributedText = next
    }

    private func configureSegmented(_ segments: [CCMarkdownNSRenderer.RenderedSegment]) {
        clearSegments()
        let availableWidth = max(1, contentView.bounds.width - 20)
        for segment in segments {
            switch segment {
            case .text(let rendered):
                guard rendered.length > 0 else { continue }
                let tv = CCTranscriptTextView()
                configureTextView(tv)
                tv.attributedText = rendered
                contentStack.addArrangedSubview(tv)
            case .table(let rows):
                let table = CCTableView()
                table.configure(rows: rows, availableWidth: availableWidth)
                tableViews.append(table)
                contentStack.addArrangedSubview(table)
            }
        }
    }

    private func clearSegments() {
        for view in contentStack.arrangedSubviews {
            contentStack.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        tableViews.removeAll()
        textView.attributedText = nil
    }

    override func layoutSubviews() {
        // Explicit-sized collection cells do not receive the sizing override.
        // Reused / first-display cells must use the same inner width as templates.
        super.layoutSubviews()
        if contentView.bounds.width > 20 {
            tableViews.forEach { $0.updateAvailableWidth(contentView.bounds.width - 20) }
            contentView.layoutIfNeeded()
        }
    }

    private func streamingCursor() -> NSAttributedString {
        NSAttributedString(string: " ▌", attributes: [
            .font: ChatPaperTypography.mono(13),
            .foregroundColor: CCTermUI.tan,
        ])
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let width = collectionWidth(layoutAttributes)
        tableViews.forEach { $0.updateAvailableWidth(max(1, width - 20)) }
        return super.preferredLayoutAttributesFitting(layoutAttributes)
    }
}

private extension Array where Element == CCMarkdownNSRenderer.RenderedSegment {
    var containsTable: Bool {
        contains {
            if case .table = $0 { return true }
            return false
        }
    }
}

// MARK: - Thinking cell (collapsible)

/// `✻ Thinking…` — collapsible, dim italic. Mirrors `thinkingBlock`.
final class CCThinkingCell: CCBaseCell {
    static let reuseId = "CCThinkingCell"

    private let starLabel = CCSpinnerLabel()
    private let tagLabel = UILabel()
    private let chevron = UIImageView()
    private let headerButton = UIButton(type: .system)
    private let bodyView = CCTranscriptTextView()

    private var onToggle: (() -> Void)?
    private var bodyTopConstraint: NSLayoutConstraint!
    private var headerBottomConstraint: NSLayoutConstraint!

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        // ✻  (codeFont purple) — cycles claude's asterisk frames while in progress.
        starLabel.glyphs = ["✻"]
        starLabel.font = ChatPaperTypography.mono(ccCodeSize)
        starLabel.textColor = CCTermUI.purple
        starLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(starLabel)

        // Thinking…  (codeFont italic dim)
        tagLabel.text = L10n.CC.thinkingTag + "…"
        tagLabel.font = ChatPaperTypography.monoItalic(ccCodeSize)
        tagLabel.textColor = CCTermUI.dim
        tagLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(tagLabel)

        // chevron (system size 8 dim)
        chevron.tintColor = CCTermUI.dim
        chevron.contentMode = .scaleAspectFit
        chevron.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(chevron)

        // Invisible tap target over the header row.
        headerButton.translatesAutoresizingMaskIntoConstraints = false
        headerButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        contentView.addSubview(headerButton)

        // Body (codeFont italic dim, leading indent 16)
        configureTextView(bodyView)
        bodyView.font = ChatPaperTypography.monoItalic(ccCodeSize)
        bodyView.textColor = CCTermUI.dim
        contentView.addSubview(bodyView)

        // HStack spacing 5
        NSLayoutConstraint.activate([
            starLabel.topAnchor.constraint(equalTo: contentView.topAnchor),
            starLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),

            tagLabel.centerYAnchor.constraint(equalTo: starLabel.centerYAnchor),
            tagLabel.leadingAnchor.constraint(equalTo: starLabel.trailingAnchor, constant: 5),

            chevron.centerYAnchor.constraint(equalTo: starLabel.centerYAnchor),
            chevron.leadingAnchor.constraint(equalTo: tagLabel.trailingAnchor, constant: 5),
            chevron.widthAnchor.constraint(equalToConstant: 8),
            chevron.heightAnchor.constraint(equalToConstant: 8),

            headerButton.topAnchor.constraint(equalTo: contentView.topAnchor),
            headerButton.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            headerButton.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            headerButton.bottomAnchor.constraint(equalTo: starLabel.bottomAnchor),

            bodyView.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            bodyView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
        ])

        // VStack spacing 4 between header and body.
        bodyTopConstraint = bodyView.topAnchor.constraint(equalTo: starLabel.bottomAnchor, constant: 4)
        bodyView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor).isActive = true
        // When body hidden, header drives the bottom directly.
        headerBottomConstraint = starLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor)
    }

    func configure(_ block: CCBlock, expanded: Bool, onToggle: (() -> Void)?) {
        self.onToggle = onToggle

        // In-progress: asterisk pulse + "Thinking…" live tag + body forced open so
        // the streamed reasoning scrolls out terminal-style. Done: static ✻ +
        // the usual tap-to-expand.
        let inProgress = block.isStreaming
        starLabel.glyphs = inProgress ? CCSpinnerLabel.asterisk : ["✻"]
        starLabel.isAnimating = inProgress
        tagLabel.text = (inProgress ? L10n.CC.thinkingActive : L10n.CC.thinkingTag) + "…"
        chevron.isHidden = inProgress
        chevron.image = UIImage(lucide: expanded ? "chevron.down" : "chevron.right")?
            .withConfiguration(UIImage.SymbolConfiguration(pointSize: 8))

        let showBody = (expanded || inProgress) && !block.text.isEmpty
        if showBody {
            headerBottomConstraint.isActive = false
            bodyTopConstraint.isActive = true
            bodyView.isHidden = false
            bodyView.text = block.text
        } else {
            bodyTopConstraint.isActive = false
            bodyView.isHidden = true
            bodyView.text = nil
            headerBottomConstraint.isActive = true
        }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        starLabel.isAnimating = false
    }

    @objc private func toggleTapped() { onToggle?() }
}

// MARK: - Tool use cell  ("● ToolName(args)")

/// `● ToolName(arg summary)` — tan bullet, bold tool name, dim args. Mirrors `toolUseRow`.
final class CCToolUseCell: CCBaseCell {
    static let reuseId = "CCToolUseCell"

    private let bulletLabel = UILabel()
    private let spinner = CCSpinnerLabel()
    private let nameLabel = UILabel()
    private let chevron = UIImageView()
    private let headerButton = UIButton(type: .system)

    private var onToggle: (() -> Void)?
    /// True when the one-line header would hide content (long/multi-line args) —
    /// only then do we show the chevron and accept taps.
    private var expandable = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        // ● (system size 11 tan, top padding 2)
        bulletLabel.text = "●"
        bulletLabel.font = ChatPaperTypography.system(11)
        bulletLabel.textColor = CCTermUI.tan
        bulletLabel.translatesAutoresizingMaskIntoConstraints = false
        bulletLabel.setContentHuggingPriority(.required, for: .horizontal)
        bulletLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        contentView.addSubview(bulletLabel)

        // Running spinner — stacked on the bullet's spot, shown while in-flight.
        spinner.font = ChatPaperTypography.mono(11, weight: .bold)
        spinner.textColor = CCTermUI.tan
        spinner.isHidden = true
        spinner.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(spinner)

        // name (mono 13 bold fgBright) + (args) (codeFont dim). Collapsed = 1 line
        // (terminal-tight); tap to expand to the full multi-line args.
        nameLabel.numberOfLines = 1
        nameLabel.lineBreakMode = .byTruncatingTail
        nameLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(nameLabel)

        // Disclosure chevron (system size 9 dim) — shown only when expandable.
        chevron.tintColor = CCTermUI.dim
        chevron.contentMode = .scaleAspectFit
        chevron.translatesAutoresizingMaskIntoConstraints = false
        chevron.setContentHuggingPriority(.required, for: .horizontal)
        chevron.setContentCompressionResistancePriority(.required, for: .horizontal)
        contentView.addSubview(chevron)

        // Invisible tap target over the whole row.
        headerButton.translatesAutoresizingMaskIntoConstraints = false
        headerButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        contentView.addSubview(headerButton)

        NSLayoutConstraint.activate([
            // top-align HStack spacing 7; bullet has .padding(.top, 2)
            bulletLabel.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 2),
            bulletLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),

            spinner.centerYAnchor.constraint(equalTo: bulletLabel.centerYAnchor),
            spinner.leadingAnchor.constraint(equalTo: bulletLabel.leadingAnchor),

            nameLabel.topAnchor.constraint(equalTo: contentView.topAnchor),
            nameLabel.leadingAnchor.constraint(equalTo: bulletLabel.trailingAnchor, constant: 7),
            nameLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            chevron.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 3),
            chevron.leadingAnchor.constraint(equalTo: nameLabel.trailingAnchor, constant: 6),
            chevron.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            chevron.widthAnchor.constraint(equalToConstant: 9),
            chevron.heightAnchor.constraint(equalToConstant: 9),

            headerButton.topAnchor.constraint(equalTo: contentView.topAnchor),
            headerButton.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            headerButton.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            headerButton.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
    }

    func configure(_ block: CCBlock, expanded: Bool, onToggle: (() -> Void)?) {
        self.onToggle = onToggle
        let name = block.toolName ?? "tool"
        // Workflow calls carry `{name, args}` (named) or `{script}` (inline),
        // which argSummary's generic key list misses — show the workflow name +
        // task instead of a bare "Workflow", mirroring the terminal header.
        let summary = name == "Workflow"
            ? Self.workflowSummary(block.text)
            : Self.argSummary(block.text)

        // Expandable when the args wouldn't fit one line — multi-line, or long
        // enough to truncate. A short summary stays a plain one-liner (no chevron).
        expandable = !block.isRunning
            && ((name == "Agent" && !summary.isEmpty)
                || summary.contains("\n") || name.count + summary.count > 44)

        let attr = NSMutableAttributedString(string: name, attributes: [
            .font: ChatPaperTypography.mono(13, weight: .bold),
            .foregroundColor: CCTermUI.fgBright,
        ])
        if name == "Agent" {
            // This is the tool invocation, not evidence of child lifecycle.
            let status = block.isRunning
                ? (L10n.isZh ? "正在调用" : "Invoking")
                : (L10n.isZh ? "任务状态未同步" : "Task status unavailable")
            attr.append(NSAttributedString(string: " · \(status)\n", attributes: [
                .font: ChatPaperTypography.mono(ccCodeSize), .foregroundColor: CCTermUI.dim,
            ]))
        }
        if !summary.isEmpty {
            // Collapsed: flatten newlines so the one-line header stays clean.
            let shown = expanded ? summary : summary.replacingOccurrences(of: "\n", with: " ")
            attr.append(NSAttributedString(string: "(\(shown))", attributes: [
                .font: ChatPaperTypography.mono(ccCodeSize),
                .foregroundColor: CCTermUI.dim,
            ]))
        }
        if block.isRunning && name != "Agent" {
            attr.append(NSAttributedString(string: " · \(L10n.CC.runningTag)", attributes: [
                .font: ChatPaperTypography.monoItalic(ccCodeSize),
                .foregroundColor: CCTermUI.tan,
            ]))
        }
        nameLabel.attributedText = attr
        nameLabel.numberOfLines = (expandable && expanded) ? 0 : (name == "Agent" ? 2 : 1)

        chevron.isHidden = !expandable
        chevron.image = UIImage(lucide: expanded ? "chevron.down" : "chevron.right")?
            .withConfiguration(UIImage.SymbolConfiguration(pointSize: 9))
        headerButton.isUserInteractionEnabled = expandable

        bulletLabel.isHidden = block.isRunning
        spinner.isHidden = !block.isRunning
        spinner.isAnimating = block.isRunning
    }

    @objc private func toggleTapped() { onToggle?() }

    override func prepareForReuse() {
        super.prepareForReuse()
        spinner.isAnimating = false
        onToggle = nil
    }

    /// Compact one-line summary of a tool's JSON input — ports `CCBlockView.argSummary`.
    static func argSummary(_ text: String) -> String {
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return "" }
        if let data = raw.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            for key in ["command", "file_path", "path", "pattern", "url", "description", "prompt", "query"] {
                if let v = obj[key] as? String, !v.isEmpty {
                    return v.replacingOccurrences(of: "\n", with: " ")
                }
            }
            return ""
        }
        return raw.replacingOccurrences(of: "\n", with: " ")
    }

    /// `Workflow` input is `{name, args}` (named) or `{script, …}` (inline). The
    /// live progress panel (Phases/agents/tokens) is a terminal-only redraw that
    /// never lands in the JSONL transcript, so the most we can mirror is the
    /// terminal's `<workflow-name>: <task>` header. The final result still
    /// arrives as the normal tool_result text + the assistant's markdown summary.
    static func workflowSummary(_ text: String) -> String {
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty, let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return "" }

        // Named workflow: {name, args}
        if let wfName = obj["name"] as? String, !wfName.isEmpty {
            var summary = wfName
            if let task = workflowArgsText(obj["args"]), !task.isEmpty {
                summary += ": " + task
            }
            return summary.replacingOccurrences(of: "\n", with: " ")
        }

        // Inline script: pull meta.name / meta.description out of the literal.
        if let script = obj["script"] as? String {
            let parts = [
                firstMatch(in: script, pattern: "name\\s*:\\s*['\"]([^'\"]+)['\"]"),
                firstMatch(in: script, pattern: "description\\s*:\\s*['\"]([^'\"]+)['\"]"),
            ].compactMap { $0 }.filter { !$0.isEmpty }
            if !parts.isEmpty {
                return parts.joined(separator: ": ").replacingOccurrences(of: "\n", with: " ")
            }
        }

        // Inline without a parseable meta — fall back to top-level description.
        if let desc = obj["description"] as? String, !desc.isEmpty {
            return desc.replacingOccurrences(of: "\n", with: " ")
        }
        return ""
    }

    private static func workflowArgsText(_ args: Any?) -> String? {
        if let s = args as? String { return s }
        if let dict = args as? [String: Any] {
            for key in ["question", "task", "prompt", "query", "description"] {
                if let v = dict[key] as? String, !v.isEmpty { return v }
            }
        }
        return nil
    }

    private static func firstMatch(in text: String, pattern: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: pattern) else { return nil }
        let range = NSRange(text.startIndex..., in: text)
        guard let m = re.firstMatch(in: text, range: range), m.numberOfRanges > 1,
              let r = Range(m.range(at: 1), in: text) else { return nil }
        return String(text[r])
    }
}

// MARK: - AskUserQuestion read-only card

/// Shows a historical AskUserQuestion record or a live answerable question.
/// A transcript tool call alone never authorizes sending. Live runner/terminal
/// requests supply the typed route; the same card then shows options and Other.
final class CCAskQuestionCell: CCBaseCell {
    static let reuseId = "CCAskQuestionCell"

    private let card = UIView()
    private let stack = UIStackView()
    private var onToggle: (() -> Void)?
    /// Last rendered (block id, expanded) — lets `configure` skip the JSON re-parse
    /// + full stackview rebuild when `reconfigureVisible()` reruns it during an
    /// unrelated turn's streaming and nothing about THIS card changed. Cleared on
    /// reuse so a recycled cell always rebuilds for its new content.
    private var renderedId: String?
    private var renderedExpanded = false
    /// Answers are back-filled onto the SAME block id later (`CCBlock.askAnswers`,
    /// set when the answer tool_result lands) — the fast-path guard must miss on
    /// that change or the card never shows the chosen options.
    private var renderedAskAnswers: [String: String]?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        card.translatesAutoresizingMaskIntoConstraints = false
        card.backgroundColor = CCTermUI.bgRaise
        card.layer.cornerRadius = 8
        card.layer.borderWidth = 1
        // Neutral/dim border (NOT the yellow used by the answerable CCPromptCell) —
        // signals informational/read-only, not "awaiting your input".
        card.nextingBorderColor(CCTermUI.dim.withAlphaComponent(0.3))
        contentView.addSubview(card)

        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.spacing = 10
        stack.alignment = .fill
        card.addSubview(stack)

        NSLayoutConstraint.activate([
            card.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 2),
            card.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            card.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            card.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -2),

            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 12),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -12),
        ])
    }

    func configure(_ block: CCBlock, expanded: Bool, onToggle: @escaping () -> Void) {
        self.onToggle = onToggle
        // The tool_use input JSON never changes; the id, the collapse state and
        // the back-filled answers can. Skip the rebuild when none moved.
        if block.id == renderedId, expanded == renderedExpanded,
           block.askAnswers == renderedAskAnswers { return }
        renderedId = block.id
        renderedExpanded = expanded
        renderedAskAnswers = block.askAnswers
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }

        // Header: "Claude 提了一个选择题"
        stack.addArrangedSubview(
            makeLabel(L10n.CC.askedTitle, font: ChatPaperTypography.mono(12.5, weight: .semibold), color: CCTermUI.tan)
        )

        let questions = Self.parseQuestions(block.text)
        var hasAnyPreview = false

        if questions.isEmpty {
            // Malformed/empty input — degrade to the generic arg summary so the row
            // is never a blank card.
            let fallback = CCToolUseCell.argSummary(block.text)
            if !fallback.isEmpty {
                stack.addArrangedSubview(
                    makeLabel(fallback, font: ChatPaperTypography.mono(ccCodeSize), color: CCTermUI.dim)
                )
            }
        }

        for q in questions {
            let section = UIStackView()
            section.axis = .vertical
            section.spacing = 5
            section.alignment = .fill

            if let header = q.header, !header.isEmpty {
                var headerText = header
                if q.multiSelect { headerText += "  ·  \(L10n.CC.selectMultiple)" }
                section.addArrangedSubview(
                    makeLabel(headerText, font: ChatPaperTypography.mono(11, weight: .semibold), color: CCTermUI.dim)
                )
            }
            section.addArrangedSubview(
                makeLabel(q.question, font: ChatPaperTypography.mono(13), color: CCTermUI.fgBright)
            )

            // Answered card (answers back-filled from the tool_result): mark the
            // chosen options ✓, dim the rest — mirrors the official transcript.
            let answer = block.askAnswers?[q.question]
            let chosen = Self.chosenLabels(answer: answer, options: q.options)
            for opt in q.options {
                let isChosen = chosen.contains(opt.label)
                let color: UIColor = answer == nil ? CCTermUI.fg : (isChosen ? CCTermUI.green : CCTermUI.dim)
                section.addArrangedSubview(
                    makeLabel("\(isChosen ? "✓" : "•")  \(opt.label)",
                              font: ChatPaperTypography.mono(12.5, weight: isChosen ? .semibold : .regular),
                              color: color)
                )
                if let desc = opt.description, !desc.isEmpty {
                    section.addArrangedSubview(
                        makeLabel(desc, font: ChatPaperTypography.mono(11), color: CCTermUI.dim, indent: 16)
                    )
                }
                if let preview = opt.preview, !preview.isEmpty {
                    hasAnyPreview = true
                    if expanded { section.addArrangedSubview(makePreview(preview)) }
                }
            }
            // Free-text answer (Other…) that matches no option label; the
            // "(no option selected)" sentinel is already localized by the model.
            if let answer, chosen.isEmpty, answer != "(no option selected)" {
                section.addArrangedSubview(
                    makeLabel("→  \(answer)", font: ChatPaperTypography.mono(12.5, weight: .semibold), color: CCTermUI.green)
                )
            }
            stack.addArrangedSubview(section)
        }

        if hasAnyPreview {
            let toggle = UIButton(type: .system)
            var cfg = UIButton.Configuration.plain()
            cfg.title = expanded ? L10n.CC.hidePreview : L10n.CC.showPreview
            cfg.image = UIImage(lucide: expanded ? "chevron.down" : "chevron.right")
            cfg.imagePadding = 6
            cfg.contentInsets = NSDirectionalEdgeInsets(top: 2, leading: 0, bottom: 2, trailing: 0)
            cfg.baseForegroundColor = CCTermUI.cyan
            toggle.configuration = cfg
            toggle.titleLabel?.font = ChatPaperTypography.mono(11.5)
            toggle.contentHorizontalAlignment = .leading
            toggle.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
            stack.addArrangedSubview(toggle)
        }

        // Neutral record footer; flips to "已作答/Answered" once the answer
        // tool_result back-fills the block.
        stack.addArrangedSubview(
            makeLabel(block.askAnswers == nil ? L10n.CC.askReadOnly : L10n.CC.askAnsweredFooter,
                      font: ChatPaperTypography.monoItalic(11), color: CCTermUI.dim)
        )
    }

    /// Option labels the user chose. multiSelect answers join labels with ", ",
    /// so candidates are the whole answer plus its ", " components; only exact
    /// label matches count — anything else renders as the free-text row.
    private static func chosenLabels(answer: String?, options: [AQOption]) -> Set<String> {
        guard let answer, !answer.isEmpty else { return [] }
        var candidates = Set(answer.components(separatedBy: ", "))
        candidates.insert(answer)
        return Set(options.map(\.label).filter { candidates.contains($0) })
    }

    @objc private func toggleTapped() { onToggle?() }

    // MARK: - Answerable mode (ask_user MCP tool)

    /// Local per-question answer state. `selected` holds chosen option indices
    /// (`Self.otherIndex` for the "Other" free-text option); `otherText` is its
    /// content. multiSelect allows >1 selection, single-select keeps exactly one.
    private static let otherIndex = -1

    private var askRequest: CCAskRequest?
    private var askPresentationQuestions: [CCAskQuestion] = []
    private var askStates: [CCAskAnswerState] = []
    private var askSubmitted = false
    private var onAskSubmit: (([String: Any]) -> Void)?
    private var onAskDismiss: (() -> Void)?
    private var onHeightChanged: (() -> Void)?
    /// Option button tags encode (questionIndex, optionIndex) so a single target
    /// can route taps; `otherIndex` reuses the same scheme.
    private func askTag(_ q: Int, _ opt: Int) -> Int { q * 10_000 + (opt + 1_000) }
    private func askDecodeTag(_ tag: Int) -> (q: Int, opt: Int) { (tag / 10_000, tag % 10_000 - 1_000) }

    /// Build the ANSWERABLE card (a real answer path exists, unlike the read-only
    /// `configure(_:expanded:onToggle:)` tool_use variant). Rebuilds fully whenever
    /// the request id or the submitted state changes; otherwise leaves the live
    /// selection UI untouched (so a tap doesn't tear down the in-progress answer).
    func configureAnswerable(
        _ ask: CCAskRequest,
        presentationQuestions: [CCAskQuestion],
        onSubmit: @escaping ([String: Any]) -> Void,
        onDismiss: @escaping () -> Void,
        onHeightChanged: @escaping () -> Void
    ) {
        self.onAskSubmit = onSubmit
        self.onAskDismiss = onDismiss
        self.onHeightChanged = onHeightChanged

        // A new request id resets all local answer state.
        if askRequest?.id != ask.id {
            askRequest = ask
            askStates = ask.answerStates
            askSubmitted = false
            renderedId = nil   // force the read-only fast-path guard to miss
        }
        // Keep the local tap latch until the model publishes a submission
        // revision. A synchronous height reconfigure can precede its async send.
        if ask.submitting || askRequest?.submissionRevision != ask.submissionRevision {
            askSubmitted = ask.submitting
        }
        askRequest = ask
        askPresentationQuestions = presentationQuestions
        rebuildAnswerable()
    }

    private func rebuildAnswerable() {
        guard let ask = askRequest else { return }
        // Answerable = "awaiting your input" → yellow border (matches CCPromptCell).
        card.nextingBorderColor(CCTermUI.yellow.withAlphaComponent(0.45))
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }

        stack.addArrangedSubview(
            makeLabel(L10n.CC.askAnswerableTitle, font: ChatPaperTypography.mono(12.5, weight: .semibold), color: CCTermUI.tan)
        )

        for (qi, wireQuestion) in ask.questions.enumerated() {
            let q = askPresentationQuestions.indices.contains(qi) ? askPresentationQuestions[qi] : wireQuestion
            let section = UIStackView()
            section.axis = .vertical
            section.spacing = 6
            section.alignment = .fill

            if let header = q.header, !header.isEmpty {
                var headerText = header
                if q.multiSelect { headerText += "  ·  \(L10n.CC.selectMultiple)" }
                section.addArrangedSubview(
                    makeLabel(headerText, font: ChatPaperTypography.mono(11, weight: .semibold), color: CCTermUI.dim)
                )
            }
            section.addArrangedSubview(
                makeLabel(q.question, font: ChatPaperTypography.mono(13), color: CCTermUI.fgBright)
            )

            let state = askStates[qi]
            for (oi, opt) in q.options.enumerated() {
                section.addArrangedSubview(
                    makeOptionButton(
                        title: opt.label, description: opt.description,
                        selected: state.selected.contains(oi),
                        tag: askTag(qi, oi)))
            }

            // Native AskUserQuestion always allows an "Other" free-text answer.
            let otherSelected = state.selected.contains(Self.otherIndex)
            section.addArrangedSubview(
                makeOptionButton(
                    title: L10n.CC.askOther, description: nil,
                    selected: otherSelected,
                    tag: askTag(qi, Self.otherIndex)))
            let otherField = makeOtherField(qi: qi, text: state.otherText)
            otherField.isUserInteractionEnabled = !askSubmitted
            section.addArrangedSubview(otherField)

            stack.addArrangedSubview(section)
        }

        if askSubmitted {
            let awaitingReceipt: Bool
            if case .runner = ask.route { awaitingReceipt = true } else { awaitingReceipt = false }
            stack.addArrangedSubview(
                makeLabel(ask.awaitingConfirmation ? L10n.CC.askConfirmUnknown : awaitingReceipt ? L10n.CC.askSending : L10n.CC.askSubmitted, font: ChatPaperTypography.monoItalic(11), color: CCTermUI.green)
            )
            if ask.awaitingConfirmation {
                let check = UIButton(type: .system)
                check.setTitle(L10n.CC.askCheckResult, for: .normal)
                check.addAction(UIAction { [weak self] _ in
                    guard let self else { return }
                    self.onAskSubmit?(self.askRequest?.sentAnswers ?? [:])
                }, for: .touchUpInside)
                stack.addArrangedSubview(check)
            }
            return
        }

        // Submit + dismiss row.
        let buttonRow = UIStackView()
        buttonRow.axis = .horizontal
        buttonRow.spacing = 8
        buttonRow.alignment = .fill
        buttonRow.distribution = .fill

        let submit = UIButton(type: .system)
        var sc = UIButton.Configuration.filled()
        sc.title = L10n.CC.askSend
        sc.baseBackgroundColor = CCTermUI.cyan
        sc.baseForegroundColor = CCTermUI.bg
        sc.contentInsets = ChatPaperTypography.insets(top: 9, leading: 14, bottom: 9, trailing: 14)
        submit.configuration = sc
        submit.titleLabel?.font = ChatPaperTypography.mono(12.5, weight: .semibold)
        submit.layer.cornerRadius = 7
        submit.clipsToBounds = true
        submit.isEnabled = allQuestionsAnswered()
        submit.alpha = submit.isEnabled ? 1 : 0.45
        submit.addTarget(self, action: #selector(askSubmitTapped), for: .touchUpInside)
        submit.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let dismiss = UIButton(type: .system)
        var dc = UIButton.Configuration.plain()
        dc.title = L10n.CC.askDismiss
        dc.baseForegroundColor = CCTermUI.dim
        dc.contentInsets = ChatPaperTypography.insets(top: 9, leading: 12, bottom: 9, trailing: 12)
        dismiss.configuration = dc
        dismiss.titleLabel?.font = ChatPaperTypography.mono(12.5)
        dismiss.addTarget(self, action: #selector(askDismissTapped), for: .touchUpInside)
        dismiss.setContentHuggingPriority(.required, for: .horizontal)

        buttonRow.addArrangedSubview(submit)
        if case .runner = ask.route {} else { buttonRow.addArrangedSubview(dismiss) }
        stack.addArrangedSubview(buttonRow)
    }

    /// A question is answered once it has ≥1 selection, and — if "Other" is chosen —
    /// non-empty free text.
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
        // Single-select questions in the native picker are radio-ish, but a unified
        // checkbox glyph works for both; multiSelect semantics live in the tap path.
        config.image = UIImage(lucide: selected ? "checkmark.circle.fill" : "circle")
        config.imagePadding = 8
        config.contentInsets = ChatPaperTypography.insets(top: 9, leading: 10, bottom: 9, trailing: 10)
        var titleAttr = AttributedString(title)
        titleAttr.font = ChatPaperTypography.mono(12.5)
        if let description, !description.isEmpty {
            var sub = AttributedString("\n" + description)
            sub.font = ChatPaperTypography.mono(11)
            sub.foregroundColor = CCTermUI.dim
            titleAttr.append(sub)
        }
        config.attributedTitle = titleAttr
        config.titleAlignment = .leading
        button.configuration = config
        button.tintColor = selected ? CCTermUI.cyan : CCTermUI.fg
        button.contentHorizontalAlignment = .leading
        button.layer.cornerRadius = 7
        button.layer.borderWidth = 0.5
        button.nextingBorderColor((selected ? CCTermUI.cyan : CCTermUI.hairline))
        button.backgroundColor = CCTermUI.bg
        button.tag = tag
        button.isEnabled = !askSubmitted
        button.addTarget(self, action: #selector(askOptionTapped(_:)), for: .touchUpInside)
        return button
    }

    private func makeOtherField(qi: Int, text: String) -> UIView {
        let field = UITextField()
        field.translatesAutoresizingMaskIntoConstraints = false
        field.font = ChatPaperTypography.mono(12.5)
        field.textColor = CCTermUI.fgBright
        field.text = text
        field.placeholder = L10n.CC.askOtherPlaceholder
        field.borderStyle = .roundedRect
        field.backgroundColor = CCTermUI.bg
        field.autocorrectionType = .no
        field.returnKeyType = .done
        field.tag = qi
        field.delegate = self
        field.addTarget(self, action: #selector(askOtherChanged(_:)), for: .editingChanged)
        field.heightAnchor.constraint(equalToConstant: ChatPaperTypography.spacing(36)).isActive = true
        return field
    }

    @objc private func askOptionTapped(_ sender: UIButton) {
        guard !askSubmitted, let ask = askRequest else { return }
        let (qi, oi) = askDecodeTag(sender.tag)
        guard qi >= 0, qi < askStates.count, qi < ask.questions.count else { return }
        let state = askStates[qi]
        let multi = ask.questions[qi].multiSelect

        if state.selected.contains(oi) {
            state.selected.remove(oi)
        } else {
            if !multi || oi == Self.otherIndex { state.selected.removeAll() }
            if oi != Self.otherIndex { state.selected.remove(Self.otherIndex) }
            state.selected.insert(oi)
        }
        // Selection changes can wrap option labels differently; re-measure.
        rebuildAnswerable()
        onHeightChanged?()
    }

    @objc private func askOtherChanged(_ sender: UITextField) {
        let qi = sender.tag
        guard qi >= 0, qi < askStates.count else { return }
        askStates[qi].otherText = sender.text ?? ""
        if let ask = askRequest, qi < ask.questions.count {
            askStates[qi].selected.removeAll()
            askStates[qi].selected.insert(Self.otherIndex)
        }
        for case let section as UIStackView in stack.arrangedSubviews {
            for case let button as UIButton in section.arrangedSubviews where button.tag >= 999 {
                let (questionIndex, optionIndex) = askDecodeTag(button.tag)
                guard questionIndex == qi else { continue }
                let selected = askStates[qi].selected.contains(optionIndex)
                button.configuration?.image = UIImage(lucide: selected ? "checkmark.circle.fill" : "circle")
                button.tintColor = selected ? CCTermUI.cyan : CCTermUI.fg
            }
        }
        // Avoid a full rebuild
        // (it would resign the field's first responder mid-typing). Refresh the
        // submit button enablement in place.
        refreshSubmitEnabled()
    }

    private func refreshSubmitEnabled() {
        // Find the submit button in the last (button) row and update its enablement.
        guard let buttonRow = stack.arrangedSubviews.last as? UIStackView,
              let submit = buttonRow.arrangedSubviews.first as? UIButton else { return }
        let enabled = allQuestionsAnswered()
        submit.isEnabled = enabled
        submit.alpha = enabled ? 1 : 0.45
    }

    @objc private func askSubmitTapped() {
        guard !askSubmitted, let ask = askRequest, allQuestionsAnswered() else { return }
        endEditing(true)
        var answers: [String: Any] = [:]
        for (qi, q) in ask.questions.enumerated() {
            let state = askStates[qi]
            // Resolve selected indices to their label strings; "Other" → free text.
            let labels: [String] = state.selected.sorted().compactMap { idx in
                if idx == Self.otherIndex {
                    let t = state.otherText.trimmingCharacters(in: .whitespacesAndNewlines)
                    return t.isEmpty ? nil : t
                }
                guard idx >= 0, idx < q.options.count else { return nil }
                return q.options[idx].label
            }
            guard !labels.isEmpty else { continue }
            // single-select → String; multiSelect → [String] (wire contract).
            answers[q.question] = q.multiSelect ? labels : labels[0]
        }
        askSubmitted = true
        rebuildAnswerable()
        onHeightChanged?()
        onAskSubmit?(answers)
    }

    @objc private func askDismissTapped() {
        guard !askSubmitted else { return }
        endEditing(true)
        onAskDismiss?()
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        onToggle = nil
        renderedId = nil
        askRequest = nil
        askPresentationQuestions = []
        askStates = []
        askSubmitted = false
        onAskSubmit = nil
        onAskDismiss = nil
        onHeightChanged = nil
        // Restore the read-only neutral border for a recycled read-only use.
        card.nextingBorderColor(CCTermUI.dim.withAlphaComponent(0.3))
    }

    // MARK: helpers

    private func makeLabel(_ text: String, font: UIFont, color: UIColor, indent: CGFloat = 0) -> UIView {
        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.numberOfLines = 0
        label.font = font
        label.textColor = color
        label.text = text
        guard indent > 0 else { return label }
        let wrap = UIView()
        wrap.translatesAutoresizingMaskIntoConstraints = false
        wrap.addSubview(label)
        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: wrap.topAnchor),
            label.bottomAnchor.constraint(equalTo: wrap.bottomAnchor),
            label.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: indent),
            label.trailingAnchor.constraint(equalTo: wrap.trailingAnchor),
        ])
        return wrap
    }

    /// ASCII preview mockup in a monospaced, horizontally-scrollable block so wide
    /// art keeps its column alignment instead of wrapping (same intent as the CC
    /// markdown table rule: show the full cell content, never an ellipsis).
    private func makePreview(_ text: String) -> UIView {
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.showsHorizontalScrollIndicator = true
        scroll.showsVerticalScrollIndicator = false
        scroll.backgroundColor = CCTermUI.bg
        scroll.layer.cornerRadius = 6
        scroll.clipsToBounds = true

        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.numberOfLines = 0
        label.lineBreakMode = .byClipping
        label.font = ChatPaperTypography.mono(10.5)
        label.textColor = CCTermUI.fg
        label.text = text.trimmingCharacters(in: .newlines)
        scroll.addSubview(label)

        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 8),
            label.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 8),
            label.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -8),
            label.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -8),
            // Pin the scroll view's height to the (unconstrained-width) label height
            // so the self-sizing cell measures correctly; width overflows → scrolls.
            scroll.heightAnchor.constraint(equalTo: label.heightAnchor, constant: 16),
        ])
        return scroll
    }

    // MARK: parse

    private struct AQOption { let label: String; let description: String?; let preview: String? }
    private struct AQQuestion { let question: String; let header: String?; let multiSelect: Bool; let options: [AQOption] }

    private static func parseQuestions(_ text: String) -> [AQQuestion] {
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let qs = obj["questions"] as? [[String: Any]]
        else { return [] }
        return qs.compactMap { q -> AQQuestion? in
            guard let question = q["question"] as? String, !question.isEmpty else { return nil }
            let options = (q["options"] as? [[String: Any]] ?? []).compactMap { o -> AQOption? in
                guard let label = o["label"] as? String else { return nil }
                return AQOption(
                    label: label,
                    description: o["description"] as? String,
                    preview: o["preview"] as? String
                )
            }
            return AQQuestion(
                question: question,
                header: q["header"] as? String,
                multiSelect: q["multiSelect"] as? Bool ?? false,
                options: options
            )
        }
    }
}

extension CCAskQuestionCell: UITextFieldDelegate {
    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        return true
    }
}

// MARK: - Closed tool image  ("  Image · name   ▸ expand")

/// An image a tool read mid-turn (Claude Code `Read` of a screenshot). The
/// official TUI never paints it, so the paper keeps one dim line under the
/// tool result and fetches nothing until the user opens it.
final class CCToolImageClosedCell: CCBaseCell {
    static let reuseId = "CCToolImageClosedCell"

    private let spacerLabel = UILabel()
    private let titleLabel = UILabel()
    private let openButton = UIButton(type: .system)
    private var onOpen: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        // Invisible ⎿ keeps the line aligned with the tool result text above.
        spacerLabel.text = "⎿"
        spacerLabel.alpha = 0
        spacerLabel.translatesAutoresizingMaskIntoConstraints = false
        spacerLabel.setContentHuggingPriority(.required, for: .horizontal)
        contentView.addSubview(spacerLabel)

        titleLabel.textColor = CCTermUI.dim
        titleLabel.numberOfLines = 1
        titleLabel.lineBreakMode = .byTruncatingMiddle
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(titleLabel)

        openButton.contentHorizontalAlignment = .trailing
        openButton.setContentHuggingPriority(.required, for: .horizontal)
        openButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        openButton.setTitleColor(CCTermUI.blue, for: .normal)
        openButton.translatesAutoresizingMaskIntoConstraints = false
        openButton.addTarget(self, action: #selector(openTapped), for: .touchUpInside)
        contentView.addSubview(openButton)

        contentView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(openTapped)))

        NSLayoutConstraint.activate([
            spacerLabel.topAnchor.constraint(equalTo: contentView.topAnchor),
            spacerLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 4),
            titleLabel.topAnchor.constraint(equalTo: contentView.topAnchor),
            titleLabel.leadingAnchor.constraint(equalTo: spacerLabel.trailingAnchor, constant: 7),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: openButton.leadingAnchor, constant: -6),
            titleLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            openButton.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
            openButton.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ block: CCBlock, onOpen: @escaping () -> Void) {
        self.onOpen = onOpen
        spacerLabel.font = ChatPaperTypography.mono(ccCodeSize)
        titleLabel.font = ChatPaperTypography.mono(ccCodeSize)
        openButton.titleLabel?.font = ChatPaperTypography.mono(11)
        let kind = L10n.isZh ? "图片" : "Image"
        let name = block.media?.filename ?? ""
        titleLabel.text = name.isEmpty ? kind : "\(kind) · \(name)"
        let action = L10n.isZh ? "▸ 展开" : "▸ expand"
        openButton.setTitle(action, for: .normal)
        openButton.accessibilityLabel = "\(titleLabel.text ?? kind), \(action)"
    }

    @objc private func openTapped() { onOpen?() }
}

// MARK: - Tool result cell  ("⎿ output")

/// `⎿ output` — indented dim mono, collapsible, diff-colored. Mirrors `toolResultRow`.
final class CCToolResultCell: CCBaseCell {
    static let reuseId = "CCToolResultCell"

    private let arrowLabel = UILabel()
    private let outputView = CCTranscriptTextView()
    private let expandButton = UIButton(type: .system)

    private var onToggle: (() -> Void)?
    private var disclosureHeight: NSLayoutConstraint!

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        // ⎿ (codeFont dim)
        arrowLabel.text = "⎿"
        arrowLabel.font = ChatPaperTypography.mono(ccCodeSize)
        arrowLabel.textColor = CCTermUI.dim
        arrowLabel.translatesAutoresizingMaskIntoConstraints = false
        arrowLabel.setContentHuggingPriority(.required, for: .horizontal)
        arrowLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        contentView.addSubview(arrowLabel)

        configureTextView(outputView)
        contentView.addSubview(outputView)

        expandButton.contentHorizontalAlignment = .trailing
        expandButton.setContentHuggingPriority(.required, for: .horizontal)
        expandButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        expandButton.translatesAutoresizingMaskIntoConstraints = false
        expandButton.titleLabel?.font = ChatPaperTypography.mono(11)
        expandButton.setTitleColor(CCTermUI.blue, for: .normal)
        expandButton.addTarget(self, action: #selector(toggleTapped), for: .touchUpInside)
        contentView.addSubview(expandButton)

        disclosureHeight = expandButton.heightAnchor.constraint(equalToConstant: 16)
        disclosureHeight.isActive = true

        // Keep the disclosure inside the measured row.
        NSLayoutConstraint.activate([
            arrowLabel.topAnchor.constraint(equalTo: contentView.topAnchor),
            arrowLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 4),

            outputView.topAnchor.constraint(equalTo: contentView.topAnchor),
            outputView.leadingAnchor.constraint(equalTo: arrowLabel.trailingAnchor, constant: 7),
            outputView.trailingAnchor.constraint(equalTo: expandButton.leadingAnchor, constant: -6),
            outputView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            outputView.heightAnchor.constraint(greaterThanOrEqualTo: expandButton.heightAnchor),

            expandButton.topAnchor.constraint(equalTo: outputView.topAnchor),
            expandButton.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
        ])

    }

    // One rendered output line, with the disclosure beside it. Every nonempty
    // result stays expandable, including short strings that wrap at large sizes.
    private static let previewLines = 1
    private static let previewChars = 120

    func configure(_ block: CCBlock, expanded: Bool, onToggle: (() -> Void)?) {
        self.onToggle = onToggle
        arrowLabel.font = ChatPaperTypography.mono(ccCodeSize)
        expandButton.titleLabel?.font = ChatPaperTypography.mono(11)
        disclosureHeight.constant = ceil(ChatPaperTypography.mono(11).lineHeight)

        let lines = block.text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let hasOutput = !block.text.isEmpty
        let collapsed = !expanded && hasOutput
        var shownLines = collapsed ? Array(lines.prefix(Self.previewLines)) : lines
        if collapsed {
            // Character cap too, so a single-line blob still shrinks.
            var remaining = Self.previewChars
            var capped: [String] = []
            for line in shownLines {
                guard remaining > 0 else { break }
                let take = String(line.prefix(remaining))
                remaining -= take.count
                capped.append(take)
            }
            shownLines = capped
        }
        let isDiff = Self.looksLikeDiff(lines)

        // Output body
        if block.text.isEmpty {
            outputView.attributedText = NSAttributedString(string: "(empty)", attributes: [
                .font: ChatPaperTypography.mono(ccCodeSize),
                .foregroundColor: CCTermUI.dim,
            ])
        } else if block.isError {
            outputView.attributedText = NSAttributedString(string: shownLines.joined(separator: "\n"), attributes: [
                .font: ChatPaperTypography.mono(ccCodeSize),
                .foregroundColor: CCTermUI.red,
            ])
        } else if isDiff {
            outputView.attributedText = Self.diffAttributed(shownLines)
        } else {
            outputView.attributedText = NSAttributedString(string: shownLines.joined(separator: "\n"), attributes: [
                .font: ChatPaperTypography.mono(ccCodeSize),
                .foregroundColor: CCTermUI.dim,
            ])
        }
        // Logical lines can soft-wrap into many visual rows; clamp what is drawn.
        outputView.textContainer.maximumNumberOfLines = collapsed ? Self.previewLines : 0
        outputView.textContainer.lineBreakMode = collapsed ? .byTruncatingTail : .byWordWrapping

        expandButton.isHidden = !hasOutput
        let title = expanded
            ? (L10n.isZh ? "▾ 收起" : "▾ collapse")
            : (L10n.isZh ? "▸ 展开" : "▸ expand")
        expandButton.setTitle(hasOutput ? title : nil, for: .normal)
        expandButton.accessibilityLabel = L10n.isZh ? "工具结果，\(title)" : "Tool result, \(title)"
    }

    @objc private func toggleTapped() { onToggle?() }

    // MARK: Diff coloring (ports CCBlockView)

    private static func diffAttributed(_ lines: [String]) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for (i, line) in lines.enumerated() {
            let shown = line.isEmpty ? " " : line
            out.append(NSAttributedString(string: shown, attributes: [
                .font: ChatPaperTypography.mono(ccCodeSize),
                .foregroundColor: diffColor(line),
            ]))
            if i < lines.count - 1 {
                out.append(NSAttributedString(string: "\n"))
            }
        }
        return out
    }

    private static func diffColor(_ line: String) -> UIColor {
        let t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("@@") { return CCTermUI.cyan }
        if line.hasPrefix("+++") || line.hasPrefix("---") { return CCTermUI.dim }
        if line.hasPrefix("+") { return CCTermUI.green }
        if line.hasPrefix("-") { return CCTermUI.red }
        return CCTermUI.dim
    }

    private static func looksLikeDiff(_ lines: [String]) -> Bool {
        var signed = 0
        for l in lines {
            if l.hasPrefix("@@") { return true }
            if (l.hasPrefix("+") && !l.hasPrefix("+++")) || (l.hasPrefix("-") && !l.hasPrefix("---")) {
                signed += 1
            }
        }
        return signed >= 2
    }
}

// MARK: - System cell

/// Dim mono system line, centered. Mirrors `systemRow`.
final class CCSystemCell: CCBaseCell {
    static let reuseId = "CCSystemCell"

    private let label = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        label.font = ChatPaperTypography.mono(10)
        label.textColor = CCTermUI.dim
        label.textAlignment = .center
        label.numberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(label)

        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: contentView.topAnchor),
            label.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            label.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            label.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
        ])
    }

    func configure(_ block: CCBlock) {
        label.text = block.text
    }
}

// MARK: - Voice-pending (transcribing) ghost cell

/// A local-only placeholder shown while a held-to-talk voice message is being
/// transcribed (STT in flight). It sits where the user's message will land —
/// same box geometry as `CCUserCell` for spatial continuity — but is clearly a
/// *placeholder*, not text the user typed: a dim accent (not the cyan user
/// accent), a mic glyph, an animated Braille spinner, and a short "转文字中"
/// label. Crucially it is NOT a `.user` text bubble and is excluded from the
/// working/active derivation, so it never paints the agent "✻ Vibing…" row — the
/// agent isn't working yet, the phone is. The block becomes `.user` (and this
/// cell is replaced by `CCUserCell`) once STT completes or fails.
final class CCVoicePendingCell: CCBaseCell {
    static let reuseId = "CCVoicePendingCell"

    private let bubble = UIView()
    private let accent = UIView()
    private let micView = UIImageView()
    private let spinner = CCSpinnerLabel()
    private let textLabel = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        // Same framed box as the user bubble, but dimmed — reads as a placeholder
        // the message will settle into, not as something the human said.
        bubble.translatesAutoresizingMaskIntoConstraints = false
        bubble.backgroundColor = CCTermUI.dim.withAlphaComponent(0.06)
        bubble.layer.cornerRadius = 10
        bubble.layer.borderWidth = 0.5
        bubble.nextingBorderColor(CCTermUI.dim.withAlphaComponent(0.25))
        bubble.clipsToBounds = true
        contentView.addSubview(bubble)

        accent.translatesAutoresizingMaskIntoConstraints = false
        accent.backgroundColor = CCTermUI.dim.withAlphaComponent(0.45)
        bubble.addSubview(accent)

        micView.image = UIImage(lucide: "mic.fill")?
            .withConfiguration(UIImage.SymbolConfiguration(pointSize: 11, weight: .medium))
        micView.tintColor = CCTermUI.dim
        micView.contentMode = .scaleAspectFit
        micView.translatesAutoresizingMaskIntoConstraints = false
        micView.setContentHuggingPriority(.required, for: .horizontal)
        bubble.addSubview(micView)

        spinner.glyphs = CCSpinnerLabel.braille
        spinner.font = ChatPaperTypography.mono(13)
        spinner.textColor = CCTermUI.dim
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.setContentHuggingPriority(.required, for: .horizontal)
        bubble.addSubview(spinner)

        textLabel.text = L10n.CC.voicePendingLabel
        textLabel.font = ChatPaperTypography.mono(13)
        textLabel.textColor = CCTermUI.dim
        textLabel.translatesAutoresizingMaskIntoConstraints = false
        bubble.addSubview(textLabel)

        NSLayoutConstraint.activate([
            bubble.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 3),
            bubble.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -3),
            bubble.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            bubble.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),

            accent.leadingAnchor.constraint(equalTo: bubble.leadingAnchor),
            accent.topAnchor.constraint(equalTo: bubble.topAnchor),
            accent.bottomAnchor.constraint(equalTo: bubble.bottomAnchor),
            accent.widthAnchor.constraint(equalToConstant: 3),

            micView.leadingAnchor.constraint(equalTo: accent.trailingAnchor, constant: 11),
            micView.centerYAnchor.constraint(equalTo: bubble.centerYAnchor),
            micView.widthAnchor.constraint(equalToConstant: 14),

            spinner.leadingAnchor.constraint(equalTo: micView.trailingAnchor, constant: 8),
            spinner.centerYAnchor.constraint(equalTo: bubble.centerYAnchor),

            textLabel.leadingAnchor.constraint(equalTo: spinner.trailingAnchor, constant: 6),
            textLabel.trailingAnchor.constraint(lessThanOrEqualTo: bubble.trailingAnchor, constant: -12),
            textLabel.topAnchor.constraint(equalTo: bubble.topAnchor, constant: 9),
            textLabel.bottomAnchor.constraint(equalTo: bubble.bottomAnchor, constant: -9),
        ])
    }

    func configure() {
        textLabel.text = L10n.CC.voicePendingLabel
        spinner.isAnimating = true
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        spinner.isAnimating = false
    }
}

// MARK: - Transcript status cell

final class CCTranscriptStatusCell: CCBaseCell {
    static let reuseId = "CCTranscriptStatusCell"

    private let container = UIView()
    private let iconLabel = CCSpinnerLabel()
    private let textLabel = UILabel()
    private let tap = UITapGestureRecognizer()
    var onTap: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        container.translatesAutoresizingMaskIntoConstraints = false
        container.backgroundColor = CCTermUI.bgRaise.withAlphaComponent(0.72)
        container.layer.cornerRadius = 8
        contentView.addSubview(container)

        iconLabel.translatesAutoresizingMaskIntoConstraints = false
        iconLabel.font = ChatPaperTypography.mono(11, weight: .semibold)
        iconLabel.textColor = CCTermUI.dim
        iconLabel.textAlignment = .center
        iconLabel.glyphs = CCSpinnerLabel.braille
        iconLabel.setContentHuggingPriority(.required, for: .horizontal)
        container.addSubview(iconLabel)

        textLabel.translatesAutoresizingMaskIntoConstraints = false
        textLabel.font = ChatPaperTypography.mono(11.5)
        textLabel.textColor = CCTermUI.dim
        textLabel.numberOfLines = 0
        container.addSubview(textLabel)
        tap.addTarget(self, action: #selector(statusTapped))
        container.addGestureRecognizer(tap)
        container.isUserInteractionEnabled = true

        NSLayoutConstraint.activate([
            container.topAnchor.constraint(equalTo: contentView.topAnchor),
            container.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 28),
            container.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -28),
            container.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            container.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

            iconLabel.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 10),
            iconLabel.topAnchor.constraint(equalTo: container.topAnchor, constant: 7),
            iconLabel.widthAnchor.constraint(equalToConstant: 16),

            textLabel.leadingAnchor.constraint(equalTo: iconLabel.trailingAnchor, constant: 7),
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
            iconLabel.glyphs = CCSpinnerLabel.braille
            iconLabel.textColor = CCTermUI.cyan
            iconLabel.isAnimating = true
        case .info:
            iconLabel.isAnimating = false
            iconLabel.text = "i"
            iconLabel.textColor = CCTermUI.dim
        case .error:
            iconLabel.isAnimating = false
            iconLabel.text = "!"
            iconLabel.textColor = CCTermUI.yellow
        }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        iconLabel.isAnimating = false
        textLabel.text = nil
        onTap = nil
    }
}

// MARK: - Prompt cell

final class CCPromptCell: CCBaseCell {
    static let reuseId = "CCPromptCell"

    private let container = UIView()
    private let titleLabel = UILabel()
    private let detailLabel = UILabel()
    private let optionsStack = UIStackView()
    private var onSelect: ((CCPromptOption) -> Void)?
    private var options: [CCPromptOption] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupUI()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func setupUI() {
        container.translatesAutoresizingMaskIntoConstraints = false
        container.backgroundColor = CCTermUI.bgRaise
        container.layer.cornerRadius = 8
        container.layer.borderWidth = 1
        container.nextingBorderColor(CCTermUI.yellow.withAlphaComponent(0.45))
        contentView.addSubview(container)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = ChatPaperTypography.mono(13, weight: .semibold)
        titleLabel.textColor = CCTermUI.fgBright
        titleLabel.numberOfLines = 0
        container.addSubview(titleLabel)

        detailLabel.translatesAutoresizingMaskIntoConstraints = false
        detailLabel.font = ChatPaperTypography.mono(12)
        detailLabel.textColor = CCTermUI.dim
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

    func configure(_ prompt: CCPrompt, onSelect: @escaping (CCPromptOption) -> Void) {
        titleLabel.text = prompt.title
        if let detail = prompt.detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            detailLabel.text = detail
            detailLabel.isHidden = false
        } else {
            detailLabel.text = ""
            detailLabel.isHidden = true
        }
        self.onSelect = onSelect
        self.options = prompt.options
        optionsStack.arrangedSubviews.forEach { view in
            optionsStack.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        for option in prompt.options {
            let button = UIButton(type: .system)
            var config = UIButton.Configuration.plain()
            config.title = option.label
            config.image = UIImage(lucide: option.selected ? "checkmark.circle.fill" : "circle")
            config.imagePadding = 8
            config.contentInsets = ChatPaperTypography.insets(top: 9, leading: 10, bottom: 9, trailing: 10)
            button.configuration = config
            let lower = option.label.lowercased()
            let isDeny = lower.contains("deny") || lower.hasPrefix("no") || option.label.contains("拒绝")
            button.tintColor = isDeny ? CCTermUI.red : CCTermUI.cyan
            button.contentHorizontalAlignment = .leading
            button.titleLabel?.font = ChatPaperTypography.mono(12.5)
            button.layer.cornerRadius = 7
            button.layer.borderWidth = 0.5
            button.nextingBorderColor(CCTermUI.hairline)
            button.backgroundColor = CCTermUI.bg
            button.tag = option.id
            button.addTarget(self, action: #selector(optionTapped(_:)), for: .touchUpInside)
            optionsStack.addArrangedSubview(button)
        }
    }

    @objc private func optionTapped(_ sender: UIButton) {
        guard let promptOption = options.first(where: { $0.id == sender.tag }) else { return }
        onSelect?(promptOption)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        onSelect = nil
        options = []
    }
}

// MARK: - Shared text-view config

// MARK: - Measuring rows without a laid-out cell

extension CCAssistantCell {
    /// A row this cell shows as one text view: its height is the text's
    /// height plus fixed chrome, so it can be measured from the text alone.
    struct TextRow: Equatable {
        var markdown: String
        var statsLine: String?
    }

    /// Horizontal padding around the text (10 + 10, `setupUI`).
    static let textInset: CGFloat = 20

    /// nil for a row laid out otherwise: streaming (cursor), or text that may
    /// hold a table (segments) — those measure through the cell.
    static func textRow(_ block: CCBlock) -> TextRow? {
        guard block.kind == .assistant, block.subagent == nil, !block.isStreaming, !block.text.contains("|")
        else { return nil }
        return TextRow(markdown: block.text.isEmpty ? " " : block.text, statsLine: block.statsLine)
    }
}

extension CCToolUseCell {
    /// Non-nil when `configure` draws exactly one line holding only ASCII in
    /// its fixed fonts: the row's height then does not depend on the text.
    static func oneLineVariant(_ block: CCBlock, expanded: Bool) -> String? {
        let name = block.toolName ?? "tool"
        guard name != "Agent" else { return nil }
        let summary = name == "Workflow" ? workflowSummary(block.text) : argSummary(block.text)
        let expandable = !block.isRunning && (summary.contains("\n") || name.count + summary.count > 44)
        guard !(expandable && expanded), !block.isRunning,
              CCTranscriptText.isPlainASCII(name), CCTranscriptText.isPlainASCII(summary.replacingOccurrences(of: "\n", with: " "))
        else { return nil }
        return summary.isEmpty ? "name" : "args"
    }
}

extension CCToolResultCell {
    /// Non-nil when `configure` draws exactly one line of the fixed mono
    /// font holding only ASCII: the row's height then does not depend on its
    /// text (same variant, same height).
    static func oneLineVariant(_ block: CCBlock, expanded: Bool) -> String? {
        guard !expanded else { return nil }
        if block.text.isEmpty { return "empty" }
        let firstLine = block.text.prefix { $0 != "\n" }.prefix(previewChars)
        guard !firstLine.isEmpty, CCTranscriptText.isPlainASCII(firstLine) else { return nil }
        return "line"
    }
}

extension CCTranscriptText {
    /// Printable ASCII and tabs only: every glyph comes from the row's own
    /// font, so no fallback font can change the line height.
    static func isPlainASCII<S: StringProtocol>(_ text: S) -> Bool {
        text.unicodeScalars.allSatisfy { ($0.value >= 0x20 && $0.value < 0x7F) || $0.value == 0x09 }
    }
}

/// The fitted height of a transcript text view (`configureTranscriptDefaults`:
/// no insets, no line padding, unlimited lines) holding `text` at `width`,
/// computed with a private TextKit 2 stack instead of a laid-out view. Equals
/// `UITextView.sizeThatFits` (checked row by row by the chat-page performance
/// harness) and is safe off the main thread: every call owns its stack and
/// only reads the immutable string.
enum CCTextMeasure {
    static func height(_ text: NSAttributedString, width: CGFloat, scale: CGFloat) -> CGFloat {
        let storage = NSTextContentStorage()
        let layout = NSTextLayoutManager()
        let container = NSTextContainer(size: CGSize(width: max(width, 1), height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        layout.textContainer = container
        storage.addTextLayoutManager(layout)
        storage.attributedString = text
        layout.ensureLayout(for: layout.documentRange)
        let used = max(layout.usageBoundsForTextContainer.height, 0)
        return ceil(used * scale) / scale
    }
}

/// Replaces a text view's content with `next` by editing only the paragraphs
/// that differ. The result is exactly `next`; TextKit keeps the layout of the
/// unchanged leading paragraphs, so a growing (streaming) or re-shown row
/// costs its changed tail instead of the whole text.
enum CCIncrementalText {
    static func apply(_ next: NSAttributedString, to textView: UITextView) {
        let storage = textView.textStorage
        let old = storage.string as NSString
        let new = next.string as NSString
        guard old.length > 0, new.length > 0 else {
            textView.attributedText = next
            return
        }
        let limit = min(old.length, new.length)
        var same = 0
        var oldBuffer = [unichar](repeating: 0, count: 256)
        var newBuffer = [unichar](repeating: 0, count: 256)
        scan: while same < limit {
            let count = min(256, limit - same)
            old.getCharacters(&oldBuffer, range: NSRange(location: same, length: count))
            new.getCharacters(&newBuffer, range: NSRange(location: same, length: count))
            for k in 0..<count where oldBuffer[k] != newBuffer[k] {
                same += k
                break scan
            }
            same += count
        }
        if same == old.length, same == new.length, storage.isEqual(to: next) { return }
        // Restart at the paragraph holding the first difference: markdown
        // styling of a paragraph can change as more of it arrives.
        let boundary = same == 0 ? 0
            : old.range(of: "\n", options: .backwards, range: NSRange(location: 0, length: same)).location
        let start = boundary == NSNotFound ? 0 : boundary + 1
        guard start > 0,
              storage.attributedSubstring(from: NSRange(location: 0, length: start))
                .isEqual(to: next.attributedSubstring(from: NSRange(location: 0, length: start)))
        else {
            textView.attributedText = next
            return
        }
        storage.beginEditing()
        storage.replaceCharacters(
            in: NSRange(location: start, length: old.length - start),
            with: next.attributedSubstring(from: NSRange(location: start, length: new.length - start)))
        storage.endEditing()
        textView.invalidateIntrinsicContentSize()
    }
}

/// Transcript text view. Mirrors the main chat's `SelectableMessageTextView`:
/// real UIKit text selection is enabled (long-press selects a range, the system
/// menu offers Copy plus a custom "Copy All"), and tapping a renderer-provided
/// code-copy link copies that block. The cell content is counter-flipped upright
/// (see `CCBaseCell`), so selection geometry behaves exactly as it does in the
/// main chat. CC keeps its own subclass (never reuse the main-chat one).
final class CCTranscriptTextView: UITextView, UITextViewDelegate {
    override func copy(_ sender: Any?) {
        if !OutgoingMessageReceiptView.copySelectedTextIfNeeded(in: self) { super.copy(sender) }
    }

    /// Wired by the owning cell (`CCBaseCell.configureTextView`): opens the
    /// shared full-text reader for this view's content. Nil for fragment views
    /// that have no whole-message channel (markdown table cells), where the
    /// menu item is withheld.
    var onSelectText: ((String) -> Void)?

    func configureTranscriptDefaults() {
        isEditable = false
        isSelectable = true
        isScrollEnabled = false
        backgroundColor = .clear
        textContainerInset = .zero
        textContainer.lineFragmentPadding = 0
        dataDetectorTypes = []
        // Keep the renderer's own link colors (code-copy link, markdown links)
        // instead of UIKit's default blue/underline override.
        linkTextAttributes = [:]
        translatesAutoresizingMaskIntoConstraints = false
        delegate = self
    }

    func textView(_ textView: UITextView, shouldInteractWith URL: URL, in characterRange: NSRange, interaction: UITextItemInteraction) -> Bool {
        if let code = CCMarkdownNSRenderer.codeBlockContent(for: URL) {
            UIPasteboard.general.string = code
            flashCopied()
            return false
        }
        // A loopback or file link names the computer, not this phone.
        if URL.isFileURL { return false }
        if let host = URL.host?.lowercased(), ["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"].contains(host) {
            return false
        }
        return true // real markdown links open normally
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(copyAllAction) { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func buildMenu(with builder: UIMenuBuilder) {
        super.buildMenu(with: builder)
        var children: [UIAction] = []
        if onSelectText != nil {
            children.append(UIAction(title: L10n.Chat.selectText, image: UIImage(lucide: "text.viewfinder")) { [weak self] _ in
                self?.selectTextAction()
            })
        }
        if let payload = fullTextPayload {
            children.append(UIAction(title: L10n.CC.copyAll, image: UIImage(lucide: "doc.on.doc")) { [weak self] _ in
                UIPasteboard.general.string = payload
                self?.flashCopied()
            })
        }
        let menu = UIMenu(title: "", options: .displayInline, children: children)
        builder.insertSibling(menu, afterMenu: .standardEdit)
    }

    /// The view's full string, or nil when empty/whitespace — both menu
    /// actions share this payload and the same guard.
    private var fullTextPayload: String? {
        let payload = TranscriptCopyInteraction.sourceText(from: self) ?? attributedText?.string ?? text ?? ""
        return payload.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : payload
    }

    private func selectTextAction() {
        guard let payload = fullTextPayload else { return }
        onSelectText?(payload)
    }

    @objc private func copyAllAction() {
        guard let payload = fullTextPayload else { return }
        UIPasteboard.general.string = payload
        flashCopied()
    }

    private func flashCopied() {
        let original = backgroundColor
        backgroundColor = CCTermUI.fgBright.withAlphaComponent(0.06)
        UIView.animate(withDuration: 0.25) {
            self.backgroundColor = original
        }
    }
}

