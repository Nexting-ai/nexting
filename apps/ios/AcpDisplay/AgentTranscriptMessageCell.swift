import UIKit

struct AgentTranscriptPreparedRow {
    let item: ManagedAgentTranscriptItem
    let expanded: Bool
    let engineTitle: String
    let width: CGFloat
    let height: CGFloat
    var detailHeight: CGFloat = 0
}

struct AgentTranscriptExpansion {
    private var scope = ""
    private var expanded = Set<String>()
    mutating func bind(scope value: String) {
        if scope != value { scope = value; expanded.removeAll() }
    }
    func isExpanded(_ item: ManagedAgentTranscriptItem) -> Bool {
        item.role == .user || item.role.isFoldable ? expanded.contains(item.id) : true
    }
    mutating func toggle(_ item: ManagedAgentTranscriptItem) {
        guard item.role == .user || item.role.isFoldable else { return }
        if !expanded.insert(item.id).inserted { expanded.remove(item.id) }
    }
    mutating func retain(ids: Set<String>) { expanded.formIntersection(ids) }
}

/// Each engine owns its protocol and state. This presentation-only adapter reuses
/// mature message cells without creating Codex/Claude sessions or delivery status.
/// (Production ACP agent paper; file links open through `onFilePreview`, which
/// the open-source app reads from the computer, never as a local file.)
@MainActor
final class AgentTranscriptMessageCell: UITableViewCell, TranscriptQuoteReceiving, TranscriptTextReading {
    var onReadTranscriptText: ((String) -> Void)?
    var transcriptSourceText: String? { row?.item.text }
    private let detailLabel = UILabel()
    var onQuoteText: ((String) -> Void)?
    private var onFilePreview: ((CodexFileReferenceDisplay) -> Void)?
    private var native: UICollectionViewCell?
    private var nativeRole: ManagedAgentTranscriptRole?
    private var nativeEngineTitle = ""
    private var imageCell: ManagedAgentTranscriptCell?
    private var row: AgentTranscriptPreparedRow?
    private static let measurer = AgentTranscriptMessageCell(style: .default, reuseIdentifier: nil)

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        selectionStyle = .none
        detailLabel.numberOfLines = 3
        detailLabel.font = .preferredFont(forTextStyle: .caption1)
        detailLabel.adjustsFontForContentSizeCategory = true
        contentView.addSubview(detailLabel)
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    static func prepare(_ item: ManagedAgentTranscriptItem, width: CGFloat,
                        expanded: Bool, engineTitle: String) -> AgentTranscriptPreparedRow {
        let width = max(80, width.isFinite ? width : 320)
        let provisional = AgentTranscriptPreparedRow(item: item, expanded: expanded, engineTitle: engineTitle, width: width, height: 1)
        measurer.configure(provisional)
        let height: CGFloat
        if item.imageData != nil {
            height = ManagedAgentTranscriptCell.prepare(item, width: width,
                expanded: expanded, engineTitle: engineTitle).height
        } else if let native = measurer.native {
            let innerWidth = contentWidth(item, width: width, engineTitle: engineTitle)
            native.bounds.size = CGSize(width: innerWidth, height: 1)
            native.contentView.bounds.size = native.bounds.size
            height = native.contentView.systemLayoutSizeFitting(
                CGSize(width: innerWidth, height: UIView.layoutFittingCompressedSize.height),
                withHorizontalFittingPriority: .required,
                verticalFittingPriority: .fittingSizeLevel).height + 20
        } else { height = 1 }
        let detail = item.imageData == nil ? detailText(item, engineTitle: engineTitle) : ""
        let detailHeight = detail.isEmpty ? 0 : min(60, ceil((detail as NSString).boundingRect(
            with: CGSize(width: contentWidth(item, width: width, engineTitle: engineTitle) - (engineTitle == "Antigravity" ? 16 : 0), height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: UIFont.preferredFont(forTextStyle: .caption1)], context: nil).height)) + 6
        return AgentTranscriptPreparedRow(item: item, expanded: expanded, engineTitle: engineTitle, width: width,
            height: ChatCrashProofPolicy.boundedHeight(max(1, height + detailHeight)), detailHeight: detailHeight)
    }

    private static func detailText(_ item: ManagedAgentTranscriptItem, engineTitle: String) -> String {
        if ["Kimi Code", "Antigravity"].contains(engineTitle), item.role == .tool || item.role == .activity, ["completed", "in_progress", "running"].contains(item.detail) { return "" }
        // The step line above already says it failed; its red output need not repeat it.
        if engineTitle == "Antigravity", item.role == .activity, item.detail == "failed" { return "" }
        guard item.role == .tool || item.role == .activity else { return item.detail }
        switch item.detail {
        case "in_progress", "running": return L10n.isZh ? "执行中" : "Running"
        case "completed": return L10n.isZh ? "已完成" : "Completed"
        case "failed": return L10n.isZh ? "执行失败" : "Failed"
        case "pending": return L10n.isZh ? "等待执行" : "Pending"
        default: return item.detail
        }
    }

    private static func contentWidth(_ item: ManagedAgentTranscriptItem, width: CGFloat, engineTitle: String) -> CGFloat {
        max(32, (width - 32) * (item.role == .user && !["Kimi Code", "Antigravity"].contains(engineTitle) ? 0.9 : 1))
    }

    func configure(_ next: AgentTranscriptPreparedRow, onToggle: (() -> Void)? = nil,
                   onQuote: ((String) -> Void)? = nil, onSelectText: ((String) -> Void)? = nil,
                   onFilePreview: ((CodexFileReferenceDisplay) -> Void)? = nil) {
        onQuoteText = onQuote
        self.onFilePreview = onFilePreview
        onReadTranscriptText = onSelectText
        row = next
        let item = next.item
        detailLabel.text = Self.detailText(item, engineTitle: next.engineTitle)
        detailLabel.textColor = item.detail == "failed" ? .systemRed : .secondaryLabel
        detailLabel.textAlignment = item.role == .user && next.engineTitle != "Antigravity" ? .right : .left
        detailLabel.isHidden = next.detailHeight == 0
        if item.imageData != nil {
            native?.prepareForReuse()
            (native as? CCBaseCell)?.onSelectText = nil
            native?.isHidden = true
            if imageCell == nil {
                let image = ManagedAgentTranscriptCell(style: .default, reuseIdentifier: nil)
                contentView.addSubview(image); imageCell = image
            }
            imageCell?.isHidden = false
            imageCell?.configure(ManagedAgentTranscriptCell.prepare(item, width: next.width,
                expanded: next.expanded, engineTitle: next.engineTitle), onToggle: onToggle)
            setNeedsLayout(); return
        }
        imageCell?.prepareForReuse(); imageCell?.isHidden = true
        if nativeRole != item.role || nativeEngineTitle != next.engineTitle {
            native?.prepareForReuse(); native?.removeFromSuperview()
            let cell: UICollectionViewCell
            switch item.role {
            case .user where next.engineTitle == "Antigravity": cell = AntigravityUserCell(frame: .zero)
            case .tool where next.engineTitle == "Antigravity": cell = AntigravityToolCell(frame: .zero)
            case .user: cell = next.engineTitle == "Kimi Code" ? CCUserCell(frame: .zero) : CodexUserCell(frame: .zero)
            case .assistant: cell = CodexAssistantCell(frame: .zero)
            case .thought: cell = CCThinkingCell(frame: .zero)
            case .tool: cell = next.engineTitle == "Pi" ? CodexToolUseCell(frame: .zero) : CCToolUseCell(frame: .zero)
            case .activity: cell = next.engineTitle == "Pi" ? CodexToolResultCell(frame: .zero) : CCToolResultCell(frame: .zero)
            case .status: cell = CCSystemCell(frame: .zero)
            }
            // These cells normally live in a flipped collection. Our table is not flipped.
            cell.contentView.transform = .identity
            native = cell; nativeRole = item.role; nativeEngineTitle = next.engineTitle; contentView.addSubview(cell)
        }
        guard let native else { return }
        native.isHidden = false
        (native as? CCBaseCell)?.onSelectText = onSelectText
        var codex = CodexBlock(id: item.id, kind: item.role == .user ? .user : .assistant,
            text: item.text, isError: false, streamKey: nil, isStreaming: item.isStreaming)
        var claude = CCBlock(id: item.id, kind: .thinking, text: item.text,
            toolName: item.title.isEmpty ? nil : item.title, isError: false, streamKey: nil)
        claude.isStreaming = item.isStreaming
        switch native {
        case let cell as AntigravityUserCell:
            cell.configure(text: item.text, sentAt: item.sentAt, delivered: item.targetDelivered, expanded: next.expanded, onToggle: onToggle)
        case let cell as AntigravityToolCell:
            cell.configure(title: item.title, input: item.text, status: item.detail, expanded: next.expanded, onToggle: onToggle)
        case let cell as CCUserCell:
            claude.kind = .user
            claude.sentAt = item.sentAt
            claude.handoffConfirmed = item.targetDelivered
            cell.configure(claude, expanded: next.expanded, onToggle: onToggle)
        case let cell as CodexUserCell:
            codex.sentAt = item.sentAt
            codex.handoffConfirmed = item.targetDelivered
            cell.configure(codex, expanded: next.expanded, deliveryDetailsExpanded: false, onToggle: onToggle)
        case let cell as CodexAssistantCell:
            cell.configure(codex, tableWidth: Self.contentWidth(item, width: next.width, engineTitle: next.engineTitle), onFilePreview: { [weak self] reference in
                // Opens the hosting page's preview, like a file link in the reply; otherwise the path is copied.
                if let open = self?.onFilePreview { open(reference) } else { UIPasteboard.general.string = reference.target }
            })
        case let cell as CodexToolUseCell:
            codex.kind = .toolUse
            codex.preparedToolPresentation = CodexPreparedToolPresentation(
                title: item.title, automation: nil,
                details: item.text.isEmpty ? nil : [
                    .init(label: L10n.isZh ? "输入" : "Input", value: item.text)
                ])
            cell.configure(codex, expanded: next.expanded, onToggle: onToggle)
        case let cell as CodexToolResultCell:
            codex.kind = .toolResult
            codex.isError = item.detail == "failed"
            cell.configure(codex, expanded: next.expanded,
                           width: Self.contentWidth(item, width: next.width, engineTitle: next.engineTitle), onToggle: onToggle)
        case let cell as CCThinkingCell:
            cell.configure(claude, expanded: next.expanded, onToggle: onToggle)
        case let cell as CCToolUseCell:
            claude.kind = .toolUse
            claude.isRunning = item.detail == "in_progress" || item.detail == "running"
            claude.isError = item.detail == "failed"
            cell.configure(claude, expanded: next.expanded, onToggle: onToggle)
        case let cell as CCToolResultCell:
            claude.kind = .toolResult
            claude.isError = item.detail == "failed"
            cell.configure(claude, expanded: next.expanded, onToggle: onToggle)
        case let cell as CCSystemCell:
            claude.kind = .system; cell.configure(claude)
        default: break
        }
        // Long press / native text selection keeps the complete original source,
        // including content hidden by an existing cell's preview policy.
        TranscriptCopyInteraction.configure(on: native.contentView, text: item.text)
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let row else { return }
        imageCell?.frame = contentView.bounds
        let width = Self.contentWidth(row.item, width: bounds.width, engineTitle: row.engineTitle)
        let x = row.item.role == .user ? bounds.width - width - 16 : 16
        native?.frame = CGRect(x: x, y: 10, width: width, height: max(1, row.height - 20 - row.detailHeight))
        native?.contentView.frame = native?.bounds ?? .zero
        // Antigravity's note sits under the step's words, past the dot or prompt.
        let inset: CGFloat = row.engineTitle == "Antigravity" && [.tool, .user].contains(row.item.role) ? 16 : 0
        detailLabel.frame = CGRect(x: x + inset, y: row.height - 10 - row.detailHeight + 6,
            width: width - inset, height: max(0, row.detailHeight - 6))
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        native?.prepareForReuse(); (native as? CCBaseCell)?.onSelectText = nil
        imageCell?.prepareForReuse(); row = nil; onQuoteText = nil; onReadTranscriptText = nil; onFilePreview = nil
        detailLabel.text = nil; detailLabel.isHidden = true
    }
}
