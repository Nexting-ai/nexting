import UIKit
import ImageIO

// Production ACP agent paper: the bounded text/picture row used for picture
// messages and as the shared full-text reader. The open-source app leaves out
// the composer's attachment tray, photo pickers and approval cards (it has its
// own composer and approvals), and opens text and pictures in its own readers.

/// One prepared geometry is used for both measurement and display. It contains no authority.
struct ManagedAgentPreparedRow {
    let item: ManagedAgentTranscriptItem
    let attributedText: NSAttributedString
    let title: String
    let expanded: Bool
    let height: CGFloat
    let textHeight: CGFloat
    let detailHeight: CGFloat
    let contentWidth: CGFloat
    /// Non-nil for picture rows: the picture is the message, shown at its own aspect ratio.
    var imageSize: CGSize? = nil
}

@MainActor
final class ManagedAgentTranscriptCell: UITableViewCell {
    private let surface = UIView()
    private let heading = UIButton(type: .system)
    private let detail = UILabel()
    private let body = CCTranscriptTextView()
    private let receipt = OutgoingMessageReceiptView()
    private let picture = UIImageView()
    private let imageButton = UIButton(type: .system)
    private let readButton = UIButton(type: .system)
    private let copyButton = UIButton(type: .system)
    private var prepared: ManagedAgentPreparedRow?
    private var onToggle: (() -> Void)?
    private var imageTask: Task<Void, Never>?
    private var imageGeneration = UUID()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        selectionStyle = .none
        surface.layer.cornerRadius = 16
        surface.layer.cornerCurve = .continuous
        contentView.addSubview(surface)
        [heading, detail, body, picture, imageButton, readButton, copyButton, receipt].forEach(surface.addSubview)
        body.configureTranscriptDefaults()
        body.translatesAutoresizingMaskIntoConstraints = true
        body.onSelectText = { [weak self] _ in self?.readFullText() }
        heading.contentHorizontalAlignment = .leading
        heading.titleLabel?.font = ChatPaperTypography.system(12, weight: .semibold)
        heading.titleLabel?.lineBreakMode = .byTruncatingTail
        heading.addTarget(self, action: #selector(toggle), for: .touchUpInside)
        detail.font = ChatPaperTypography.system(11)
        detail.textColor = .secondaryLabel
        detail.numberOfLines = 2
        picture.contentMode = .scaleAspectFit
        picture.accessibilityIdentifier = "managed-transcript.image"
        picture.clipsToBounds = true
        picture.layer.cornerRadius = 14
        picture.layer.cornerCurve = .continuous
        picture.backgroundColor = UIColor(NextingTheme.surfaceLight)
        picture.isUserInteractionEnabled = true
        picture.isAccessibilityElement = true
        picture.accessibilityTraits = [.image, .button]
        picture.accessibilityLabel = Self.copy("图片，轻点查看", "Image, tap to view")
        picture.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(openImage)))
        imageButton.setTitle(Self.copy("查看图片", "View image"), for: .normal)
        imageButton.accessibilityLabel = Self.copy("查看完整图片", "View full image")
        imageButton.addTarget(self, action: #selector(openImage), for: .touchUpInside)
        readButton.addTarget(self, action: #selector(readFullText), for: .touchUpInside)
        copyButton.addTarget(self, action: #selector(copyFullText), for: .touchUpInside)
        for button in [readButton, copyButton] {
            button.titleLabel?.font = ChatPaperTypography.system(11)
            button.contentHorizontalAlignment = .leading
        }
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    static func prepare(_ item: ManagedAgentTranscriptItem, width: CGFloat,
                        expanded: Bool, engineTitle: String) -> ManagedAgentPreparedRow {
        let safeWidth = width.isFinite ? max(80, width) : 320
        if let data = item.imageData {
            let size = pictureSize(data, maxWidth: min(240, safeWidth - 32))
            let showsReceipt = item.role == .user && (item.sentAt != nil || item.targetDelivered)
            return ManagedAgentPreparedRow(item: item, attributedText: NSAttributedString(), title: "",
                expanded: expanded, height: ChatCrashProofPolicy.boundedHeight(6 + size.height + (showsReceipt ? 22 : 0) + 6),
                textHeight: 0, detailHeight: 0, contentWidth: size.width, imageSize: size)
        }
        let contentWidth = max(32, (safeWidth - 32) * (item.role == .user ? 0.9 : 1) - 24)
        let preview = ManagedAgentTranscriptPreview.text(item, expanded: expanded)
        let attributed: NSAttributedString
        if item.role == .user {
            attributed = NSAttributedString(string: preview, attributes: [
                .font: ChatPaperTypography.system(15), .foregroundColor: UIColor.label,
            ])
        } else {
            attributed = CCMarkdownNSRenderer.render(preview)
        }
        let measured = preview.isEmpty ? 0 : CCTextMeasure.height(attributed, width: contentWidth, scale: UIScreen.main.scale)
        // Keep a row bounded while always providing the shared full-source reader.
        let textHeight = min(item.role.isFoldable && !expanded ? 76 : 560, max(0, measured))
        let detailHeight: CGFloat = item.detail.isEmpty ? 0 : min(48, ceil((item.detail as NSString).boundingRect(
            with: CGSize(width: contentWidth, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: ChatPaperTypography.system(11)], context: nil).height) + 4)
        let imageHeight: CGFloat = item.imageData == nil ? 0 : 204
        let showsReceipt = item.role == .user && (item.sentAt != nil || item.targetDelivered)
        let actionsHeight: CGFloat = item.text.isEmpty ? (showsReceipt ? 18 : 0) : 36
        let height = ChatCrashProofPolicy.boundedHeight(12 + 12 + 28 + detailHeight + textHeight + imageHeight + actionsHeight + 12)
        let roleTitle: String
        switch item.role {
        case .user: roleTitle = copy("你", "You")
        case .assistant: roleTitle = engineTitle
        case .thought: roleTitle = copy("思考", "Thinking")
        case .tool: roleTitle = copy("工具", "Tool")
        case .status: roleTitle = copy("状态", "Status")
        case .activity: roleTitle = copy("活动记录", "Activity")
        }
        return ManagedAgentPreparedRow(item: item, attributedText: attributed,
            title: item.title.isEmpty ? roleTitle : item.title,
            expanded: expanded, height: height, textHeight: textHeight,
            detailHeight: detailHeight, contentWidth: contentWidth)
    }

    /// Header-only read of pixel size; nothing is decoded during measurement.
    nonisolated static func pictureSize(_ data: Data, maxWidth: CGFloat) -> CGSize {
        var pixels = CGSize(width: 1, height: 1)
        if let source = CGImageSourceCreateWithData(data as CFData, nil),
           let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
           let w = props[kCGImagePropertyPixelWidth] as? CGFloat, let h = props[kCGImagePropertyPixelHeight] as? CGFloat,
           w > 0, h > 0, w.isFinite, h.isFinite {
            let rotated = ((props[kCGImagePropertyOrientation] as? Int) ?? 1) >= 5
            pixels = rotated ? CGSize(width: h, height: w) : CGSize(width: w, height: h)
        }
        let boxWidth = max(64, maxWidth.isFinite ? maxWidth : 240), boxHeight: CGFloat = 280
        let scale = min(boxWidth / pixels.width, boxHeight / pixels.height)
        return CGSize(width: max(64, floor(pixels.width * scale)), height: max(64, floor(pixels.height * scale)))
    }

    func configure(_ next: ManagedAgentPreparedRow, onToggle: (() -> Void)? = nil) {
        let priorImage = prepared?.item.imageData
        let priorID = prepared?.item.id
        prepared = next; self.onToggle = onToggle
        let pictureOnly = next.imageSize != nil
        [heading, detail, body, readButton, copyButton].forEach { $0.isHidden = pictureOnly }
        imageButton.isHidden = true
        body.attributedText = next.attributedText
        TranscriptCopyInteraction.configure(on: body, text: next.item.text)
        receipt.update(next.item.role == .user
            ? OutgoingMessageReceipt(sentAt: next.item.sentAt, confirmed: next.item.targetDelivered) : nil)
        detail.text = next.item.detail
        detail.isHidden = next.item.detail.isEmpty
        let fold = next.item.role.isFoldable
        let chevron = fold ? (next.expanded ? "chevron.down" : "chevron.right") : nil
        heading.setImage(chevron.flatMap { UIImage(systemName: $0) }, for: .normal)
        heading.setTitle((fold ? "  " : "") + next.title, for: .normal)
        heading.tintColor = next.item.role == .thought ? CCTermUI.purple : CCTermUI.fg
        heading.isEnabled = !fold || onToggle != nil
        heading.isUserInteractionEnabled = fold && onToggle != nil
        heading.accessibilityTraits = fold ? .button : .header
        heading.accessibilityValue = fold ? (next.expanded ? Self.copy("已展开", "Expanded") : Self.copy("已折叠", "Collapsed")) : nil
        surface.backgroundColor = next.item.role == .user ? UIColor(NextingTheme.surfaceHover) :
            (fold ? UIColor(NextingTheme.surfaceLight) : .clear)
        surface.layer.borderWidth = fold ? 0.5 : 0
        surface.layer.borderColor = UIColor.separator.withAlphaComponent(0.35).cgColor
        readButton.setTitle(Self.copy("选择全文", "Select full text"), for: .normal)
        copyButton.setTitle(Self.copy("复制全文", "Copy all"), for: .normal)
        detail.isHidden = pictureOnly || next.item.detail.isEmpty
        readButton.isHidden = pictureOnly || next.item.text.isEmpty
        copyButton.isHidden = pictureOnly || next.item.text.isEmpty
        picture.isHidden = next.item.imageData == nil
        imageButton.isHidden = next.item.imageData == nil || pictureOnly
        imageButton.setTitle(Self.copy("查看图片", "View image"), for: .normal)
        if pictureOnly { surface.backgroundColor = .clear; surface.layer.borderWidth = 0 }
        if priorID != next.item.id || priorImage != next.item.imageData {
            imageTask?.cancel(); imageGeneration = UUID(); picture.image = nil
            if let data = next.item.imageData {
                let generation = imageGeneration
                imageTask = Task { [weak self] in
                    let thumbnail = await Task.detached(priority: .userInitiated) { () -> CGImage? in
                        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
                        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
                            kCGImageSourceCreateThumbnailFromImageAlways: true,
                            kCGImageSourceThumbnailMaxPixelSize: 1024,
                            kCGImageSourceCreateThumbnailWithTransform: true,
                            kCGImageSourceShouldCacheImmediately: true,
                        ] as CFDictionary)
                    }.value
                    guard let self, !Task.isCancelled, self.imageGeneration == generation else { return }
                    self.picture.image = thumbnail.map { UIImage(cgImage: $0) }
                    if thumbnail == nil {
                        self.imageButton.setTitle(Self.copy("图片无法预览", "Image preview unavailable"), for: .normal)
                        self.imageButton.isHidden = false; self.setNeedsLayout()
                    }
                }
            }
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let row = prepared else { return }
        if let size = row.imageSize {
            let x = row.item.role == .user ? max(16, bounds.width - size.width - 16) : 16
            surface.frame = CGRect(x: x, y: 6, width: size.width, height: max(1, bounds.height - 12))
            picture.frame = CGRect(origin: .zero, size: size)
            imageButton.frame = picture.frame
            if !receipt.isHidden {
                let s = receipt.intrinsicContentSize
                receipt.frame = CGRect(x: size.width - ceil(s.width), y: size.height + 6, width: ceil(s.width), height: ceil(s.height))
            }
            return
        }
        let outerWidth = min(max(1, bounds.width - 32), row.contentWidth + 24)
        let x = row.item.role == .user ? max(16, bounds.width - outerWidth - 16) : 16
        surface.frame = CGRect(x: x, y: 6, width: outerWidth, height: max(1, bounds.height - 12))
        let w = max(1, outerWidth - 24)
        heading.frame = CGRect(x: 12, y: 8, width: w, height: 28)
        var y: CGFloat = 36
        detail.frame = CGRect(x: 12, y: y, width: w, height: row.detailHeight); y += row.detailHeight
        body.frame = CGRect(x: 12, y: y, width: w, height: row.textHeight); y += row.textHeight
        if row.item.imageData != nil {
            picture.frame = CGRect(x: 12, y: y + 4, width: w, height: 176)
            imageButton.frame = CGRect(x: 12, y: y + 176, width: w, height: 28)
            y += 204
        }
        let width = receipt.isHidden ? 0 : ceil(receipt.intrinsicContentSize.width)
        let half = max(1, (w - (width > 0 ? width + 8 : 0)) / 2)
        if !receipt.isHidden {
            let height = ceil(receipt.intrinsicContentSize.height)
            let actionsHeight: CGFloat = row.item.text.isEmpty ? 18 : 36
            receipt.frame = CGRect(x: 12 + w - width, y: y + actionsHeight - height, width: width, height: height)
        }
        readButton.frame = CGRect(x: 12, y: y + 4, width: half, height: 32)
        copyButton.frame = CGRect(x: 12 + half, y: y + 4, width: half, height: 32)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        imageTask?.cancel(); imageTask = nil; imageGeneration = UUID()
        prepared = nil; onToggle = nil
        body.attributedText = nil; picture.image = nil
        TranscriptCopyInteraction.clear(on: body)
    }
    @objc private func toggle() { onToggle?() }
    @objc private func copyFullText() {
        guard let text = prepared?.item.text, !text.isEmpty else { return }
        UIPasteboard.general.string = text
        UIAccessibility.post(notification: .announcement, argument: Self.copy("已复制", "Copied"))
    }
    @objc private func readFullText() {
        guard let text = prepared?.item.text, let presenter = presenter else { return }
        Self.presentTextReader(text: text, from: presenter)
    }
    static func presentTextReader(text: String, from presenter: UIViewController) {
        guard !text.isEmpty, presenter.presentedViewController == nil else { return }
        let reader = UINavigationController(rootViewController: AcpTextReaderController(text: text))
        if let sheet = reader.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.prefersGrabberVisible = true
        }
        presenter.present(reader, animated: true)
    }
    @objc private func openImage() {
        guard let data = prepared?.item.imageData, let presenter = presenter else { return }
        guard let image = UIImage(data: data) else { return }
        presenter.present(CCImageViewer(image: image), animated: true)
    }
    private var presenter: UIViewController? {
        var responder: UIResponder? = self
        while let value = responder {
            if let controller = value as? UIViewController, controller.presentedViewController == nil { return controller }
            responder = value.next
        }
        return nil
    }
    private static func copy(_ zh: String, _ en: String) -> String { L10n.isZh ? zh : en }
}

extension UITableView {
    /// Unlike scrolling to the last message, this includes any live approval cards after it.
    func scrollToAgentPaperEnd(animated: Bool) {
        layoutIfNeeded()
        let bottom = contentSize.height - bounds.height + adjustedContentInset.bottom
        setContentOffset(CGPoint(x: contentOffset.x, y: max(-adjustedContentInset.top, bottom)), animated: animated)
    }
}

/// Full source text of a row, selectable and copyable.
final class AcpTextReaderController: UIViewController {
    private let text: String
    init(text: String) { self.text = text; super.init(nibName: nil, bundle: nil) }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let body = UITextView()
        body.text = text
        body.isEditable = false
        body.isSelectable = true
        body.font = ChatPaperTypography.system(15)
        body.adjustsFontForContentSizeCategory = true
        body.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        body.frame = view.bounds
        body.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(body)
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: L10n.isZh ? "复制全文" : "Copy all", primaryAction: UIAction { [text] _ in
            UIPasteboard.general.string = text
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
    }
}
