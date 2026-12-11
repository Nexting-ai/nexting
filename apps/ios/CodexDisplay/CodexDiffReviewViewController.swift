import UIKit

/// Read-only file-change review. This is deliberately a native surface: opening
/// it never sends `/review`, starts a turn, or mutates the working tree.
final class CodexDiffReviewViewController: UIViewController {
    private let changes: [CodexFileUpdateChange]
    private let totalChangeCount: Int
    private let summaryLabel = UILabel()
    private let fileScroll = UIScrollView()
    private let fileStack = UIStackView()
    private let diffView = UITextView()
    private let emptyLabel = UILabel()
    private var fileButtons: [UIButton] = []
    private var selectedIndex = 0

    var onOpenFile: ((CodexFileReferenceDisplay) -> Void)?

    init(block: CodexBlock) {
        let allChanges = block.fileChanges ?? []
        totalChangeCount = allChanges.count
        changes = Array(allChanges.prefix(CodexFileChangeReviewPolicy.maximumFiles))
        super.init(nibName: nil, bundle: nil)
        title = L10n.Codex.reviewChangesTitle
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = CodexTUITheme.bg
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            title: L10n.Codex.close,
            style: .plain,
            target: self,
            action: #selector(closeTapped)
        )
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            title: L10n.Codex.openFile,
            style: .plain,
            target: self,
            action: #selector(openFileTapped)
        )
        setupUI()
        configureFileButtons()
        selectFile(at: 0)
    }

    private func setupUI() {
        summaryLabel.translatesAutoresizingMaskIntoConstraints = false
        summaryLabel.font = ChatPaperTypography.system(15, weight: .medium)
        summaryLabel.textColor = CodexTUITheme.dim
        summaryLabel.numberOfLines = 2
        summaryLabel.text = L10n.Codex.reviewSummary(
            shown: changes.count,
            total: totalChangeCount
        )

        fileScroll.translatesAutoresizingMaskIntoConstraints = false
        fileScroll.showsHorizontalScrollIndicator = false
        fileScroll.alwaysBounceHorizontal = true

        fileStack.translatesAutoresizingMaskIntoConstraints = false
        fileStack.axis = .horizontal
        fileStack.alignment = .fill
        fileStack.spacing = 8
        fileScroll.addSubview(fileStack)

        diffView.translatesAutoresizingMaskIntoConstraints = false
        diffView.isEditable = false
        diffView.isSelectable = true
        diffView.alwaysBounceVertical = true
        diffView.backgroundColor = UIColor.secondarySystemBackground
        diffView.layer.cornerRadius = 12
        diffView.layer.borderWidth = 1
        diffView.nextingBorderColor(CodexTUITheme.cardBorder)
        diffView.textContainerInset = UIEdgeInsets(top: 14, left: 12, bottom: 18, right: 12)
        diffView.accessibilityLabel = L10n.Codex.fileDiff

        emptyLabel.translatesAutoresizingMaskIntoConstraints = false
        emptyLabel.font = .systemFont(ofSize: 16, weight: .medium)
        emptyLabel.textColor = CodexTUITheme.dim
        emptyLabel.textAlignment = .center
        emptyLabel.numberOfLines = 0
        emptyLabel.text = L10n.Codex.noDiffAvailable

        view.addSubview(summaryLabel)
        view.addSubview(fileScroll)
        view.addSubview(diffView)
        view.addSubview(emptyLabel)

        NSLayoutConstraint.activate([
            summaryLabel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 14),
            summaryLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 18),
            summaryLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -18),

            fileScroll.topAnchor.constraint(equalTo: summaryLabel.bottomAnchor, constant: 12),
            fileScroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            fileScroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            fileScroll.heightAnchor.constraint(equalToConstant: 44),

            fileStack.topAnchor.constraint(equalTo: fileScroll.contentLayoutGuide.topAnchor),
            fileStack.bottomAnchor.constraint(equalTo: fileScroll.contentLayoutGuide.bottomAnchor),
            fileStack.leadingAnchor.constraint(equalTo: fileScroll.contentLayoutGuide.leadingAnchor, constant: 18),
            fileStack.trailingAnchor.constraint(equalTo: fileScroll.contentLayoutGuide.trailingAnchor, constant: -18),
            fileStack.heightAnchor.constraint(equalTo: fileScroll.frameLayoutGuide.heightAnchor),

            diffView.topAnchor.constraint(equalTo: fileScroll.bottomAnchor, constant: 12),
            diffView.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 12),
            diffView.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -12),
            diffView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -12),

            emptyLabel.centerXAnchor.constraint(equalTo: diffView.centerXAnchor),
            emptyLabel.centerYAnchor.constraint(equalTo: diffView.centerYAnchor),
            emptyLabel.leadingAnchor.constraint(greaterThanOrEqualTo: diffView.leadingAnchor, constant: 24),
            emptyLabel.trailingAnchor.constraint(lessThanOrEqualTo: diffView.trailingAnchor, constant: -24),
        ])
    }

    private func configureFileButtons() {
        for (index, change) in changes.enumerated() {
            var configuration = UIButton.Configuration.gray()
            configuration.title = fileTitle(change)
            configuration.contentInsets = NSDirectionalEdgeInsets(
                top: 7, leading: 12, bottom: 7, trailing: 12
            )
            let button = UIButton(configuration: configuration)
            button.tag = index
            button.titleLabel?.font = .systemFont(ofSize: 14, weight: .semibold)
            button.addTarget(self, action: #selector(fileTapped(_:)), for: .touchUpInside)
            button.accessibilityLabel = L10n.Codex.reviewFile(
                index + 1,
                title: fileTitle(change)
            )
            fileStack.addArrangedSubview(button)
            fileButtons.append(button)
        }
    }

    private func selectFile(at index: Int) {
        guard changes.indices.contains(index) else {
            diffView.isHidden = true
            emptyLabel.isHidden = false
            navigationItem.rightBarButtonItem?.isEnabled = false
            return
        }
        selectedIndex = index
        for (buttonIndex, button) in fileButtons.enumerated() {
            var configuration = button.configuration ?? .gray()
            configuration.baseBackgroundColor =
                buttonIndex == index ? UIColor.systemGray4 : UIColor.systemGray6
            configuration.baseForegroundColor = CodexTUITheme.fg
            button.configuration = configuration
        }
        let change = changes[index]
        let preview = CodexFileChangeReviewPolicy.boundedDiff(change.diff)
        let diff = preview.text
            .trimmingCharacters(in: .whitespacesAndNewlines)
        diffView.isHidden = diff.isEmpty
        emptyLabel.isHidden = !diff.isEmpty
        diffView.attributedText = attributedDiff(
            change,
            diff: diff,
            truncated: preview.truncated
        )
        diffView.setContentOffset(.zero, animated: false)
        navigationItem.rightBarButtonItem?.isEnabled = true
    }

    private func attributedDiff(
        _ change: CodexFileUpdateChange,
        diff: String,
        truncated: Bool
    ) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let header = "\(change.path)\n"
        result.append(NSAttributedString(string: header, attributes: [
            .font: ChatPaperTypography.mono(13, weight: .semibold),
            .foregroundColor: CodexTUITheme.fg,
        ]))
        let lines = diff.split(separator: "\n", omittingEmptySubsequences: false)
        for line in lines {
            let text = String(line)
            let color: UIColor
            if text.hasPrefix("@@") {
                color = .systemBlue
            } else if text.hasPrefix("+") && !text.hasPrefix("+++") {
                color = .systemGreen
            } else if text.hasPrefix("-") && !text.hasPrefix("---") {
                color = .systemRed
            } else {
                color = CodexTUITheme.dim
            }
            result.append(NSAttributedString(string: "\(text)\n", attributes: [
                .font: ChatPaperTypography.mono(13, weight: .regular),
                .foregroundColor: color,
            ]))
        }
        if truncated {
            result.append(NSAttributedString(string: "\(L10n.Codex.diffTruncated)\n", attributes: [
                .font: ChatPaperTypography.mono(13, weight: .semibold),
                .foregroundColor: CodexTUITheme.dim,
            ]))
        }
        return result
    }

    private func fileTitle(_ change: CodexFileUpdateChange) -> String {
        let target = change.movePath ?? change.path
        let component = URL(fileURLWithPath: target).lastPathComponent
        return component.isEmpty ? target : component
    }

    private func reference(for change: CodexFileUpdateChange) -> CodexFileReferenceDisplay {
        let target = change.movePath ?? change.path
        return CodexFileReferenceDisplay(
            title: fileTitle(change),
            subtitle: L10n.Codex.fileChangeSubtitle,
            target: target,
            openTitle: L10n.Codex.open
        )
    }

    @objc private func fileTapped(_ sender: UIButton) { selectFile(at: sender.tag) }
    @objc private func closeTapped() { dismiss(animated: true) }

    @objc private func openFileTapped() {
        guard changes.indices.contains(selectedIndex) else { return }
        onOpenFile?(reference(for: changes[selectedIndex]))
    }
}
