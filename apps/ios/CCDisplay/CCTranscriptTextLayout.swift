import UIKit

// MARK: - Height caching protocol

/// The host (a collection view) supplies a per-id height cache so the base cell
/// can skip the expensive `systemLayoutSizeFitting` once measured. Mirrors
/// `ChatCollectionView`'s `bubbleId`/`cachedHeight` pattern.
@MainActor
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
        // This cell supplies both dimensions. Asking UIKit to fit first would
        // run Auto Layout even on a cache hit. Keep the layout's input intact.
        guard let attrs = layoutAttributes.copy() as? UICollectionViewLayoutAttributes else {
            return super.preferredLayoutAttributesFitting(layoutAttributes)
        }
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

    private var replyID: String?

    override func prepareForReuse() {
        super.prepareForReuse()
        replyID = nil
        textView.selectedTextRange = nil
    }

    func configure(_ block: CCBlock) {
        // Preserve selections only while this row still represents the same reply.
        if replyID != block.id {
            if textView.selectedRange.length != 0 { textView.selectedTextRange = nil }
            replyID = block.id
        }
        let text = block.text.isEmpty ? " " : block.text
        if text.contains("|") {
            let segments = CCMarkdownNSRenderer.transcriptSegments(text, isStreaming: block.isStreaming)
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
        if statsLabel.text != stats { statsLabel.text = stats }
        if statsLabel.isHidden == showStats {
            statsLabel.isHidden = !showStats
            // Release the old bottom constraint before activating its replacement.
            (showStats ? contentToCard : contentAboveStats)?.isActive = false
            statsZeroHeight.isActive = !showStats
            (showStats ? contentAboveStats : contentToCard)?.isActive = true
        }
    }

    private func configureSingleText(_ text: String, isStreaming: Bool) {
        let rendered = CCMarkdownNSRenderer.transcript(text, streaming: isStreaming)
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
        if !tableViews.isEmpty, contentView.bounds.width > 20 {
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

/// Keep the attributed prefix that survives a streaming edit. A Markdown
/// delimiter can restyle earlier text, so matching characters alone never
/// authorize a partial replacement.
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
        // Keep complete clusters only. Revisit the last matching one because
        // a following scalar can extend it (accent, emoji joiner, CRLF).
        var start = 0
        if same > 0 {
            let tail = old.rangeOfComposedCharacterSequence(at: same - 1).location
            if tail == new.rangeOfComposedCharacterSequence(at: same - 1).location { start = tail }
        }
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
