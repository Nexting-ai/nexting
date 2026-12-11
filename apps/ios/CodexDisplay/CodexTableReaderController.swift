import UIKit

/// A local snapshot of an already received table. No network or engine actions.
final class CodexTableReaderController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private struct Field {
        let row: Int
        let column: Int
        let part: Int
        let text: String
    }
    private let document: CodexTableDocument
    private let isSnapshot: Bool
    private let focusRow: Int?
    private var fields: [Field] = []
    private let mode = UISegmentedControl()
    private let horizontal = UIScrollView()
    private let table = UITableView(frame: .zero, style: .plain)
    private var columns: [CGFloat]?
    private var gridHeader: CodexTableRowView?
    private var lastWidth: CGFloat = 0
    private var comparison: Bool { mode.selectedSegmentIndex == 1 }

    init(document: CodexTableDocument, isSnapshot: Bool, focusRow: Int? = nil) {
        self.document = document
        self.isSnapshot = isSnapshot
        self.focusRow = focusRow
        super.init(nibName: nil, bundle: nil)
        for (column, header) in document.headers.enumerated() where !document.rows.isEmpty && header.count > CodexTableDocument.previewCharacters {
            for (part, page) in CodexTableDocument.pages(header).enumerated() {
                fields.append(Field(row: -1, column: column, part: part, text: page))
            }
        }
        let rows = document.rows.isEmpty ? [document.headers] : document.rows
        let indexes = focusRow.map { [$0] } ?? Array(rows.indices)
        for row in indexes where rows.indices.contains(row) {
            for column in 0..<document.columnCount {
                let value = column < rows[row].count ? rows[row][column] : ""
                for (part, page) in CodexTableDocument.pages(value).enumerated() {
                    fields.append(Field(row: document.rows.isEmpty ? -1 : row, column: column, part: part, text: page))
                }
            }
        }
    }
    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = CodexTUITheme.bg
        title = isSnapshot ? L10n.CodexTable.snapshot : L10n.CodexTable.title
        if navigationController?.viewControllers.first === self {
            navigationItem.leftBarButtonItem = UIBarButtonItem(title: L10n.Codex.doneFence, style: .plain,
                                                               target: self, action: #selector(close))
        }
        navigationItem.rightBarButtonItem = UIBarButtonItem(image: UIImage(lucide: "doc.on.doc"),
                                                            style: .plain, target: self, action: #selector(copyTable))
        navigationItem.rightBarButtonItem?.accessibilityLabel = L10n.CodexTable.copy
        mode.insertSegment(withTitle: L10n.CodexTable.read, at: 0, animated: false)
        mode.insertSegment(withTitle: L10n.CodexTable.compare, at: 1, animated: false)
        mode.selectedSegmentIndex = 0
        mode.setEnabled(document.columnCount <= 64 && focusRow == nil, forSegmentAt: 1)
        mode.addTarget(self, action: #selector(changeMode), for: .valueChanged)
        view.addSubview(mode)
        horizontal.alwaysBounceHorizontal = false
        horizontal.isDirectionalLockEnabled = true
        view.addSubview(horizontal)
        horizontal.addSubview(table)
        table.backgroundColor = CodexTUITheme.bg
        table.separatorStyle = .none
        table.sectionHeaderTopPadding = 0
        table.dataSource = self
        table.delegate = self
        table.estimatedRowHeight = 140
        table.rowHeight = UITableView.automaticDimension
        table.register(CodexTableFieldCell.self, forCellReuseIdentifier: "field")
        table.register(UITableViewCell.self, forCellReuseIdentifier: "grid")
        NotificationCenter.default.addObserver(self, selector: #selector(typeChanged),
                                               name: ChatTextScalePolicy.didChangeNotification, object: nil)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let safe = view.safeAreaInsets
        let width = max(1, view.bounds.width - safe.left - safe.right)
        mode.frame = CGRect(x: safe.left + 16, y: safe.top + 8, width: max(1, width - 32), height: 36)
        horizontal.frame = CGRect(x: safe.left, y: mode.frame.maxY + 8, width: width,
                                  height: max(1, view.bounds.height - safe.bottom - mode.frame.maxY - 8))
        let resized = abs(lastWidth - width) > 1
        if resized {
            lastWidth = width
            columns = CodexTableTypography.widths(document, width: width, forceGrid: true)
        }
        let tableWidth = comparison ? max(width, columns?.reduce(0, +) ?? width) : width
        table.frame = CGRect(x: 0, y: 0, width: tableWidth, height: horizontal.bounds.height)
        horizontal.contentSize = CGSize(width: tableWidth, height: horizontal.bounds.height)
        if resized {
            let anchor = table.indexPathsForVisibleRows?.first
            rebuildHeader()
            table.reloadData()
            if let anchor, anchor.row < table.numberOfRows(inSection: 0) {
                table.scrollToRow(at: anchor, at: .top, animated: false)
            }
        }
    }

    private func rebuildHeader() {
        guard comparison, let columns else { gridHeader = nil; return }
        let header = CodexTableRowView()
        let height = header.configure(document: document, row: document.headers,
                                      width: table.bounds.width, columns: columns, header: true, limitColumns: false)
        header.frame = CGRect(x: 0, y: 0, width: table.bounds.width, height: height)
        gridHeader = header
    }

    @objc private func changeMode() {
        // Preserve the original row across reading/comparison switches.
        let oldIndex = table.indexPathsForVisibleRows?.first?.row ?? 0
        let row = max(0, comparison ? (fields.indices.contains(oldIndex) ? fields[oldIndex].row : 0) : oldIndex)
        horizontal.contentOffset = .zero
        view.setNeedsLayout()
        view.layoutIfNeeded()
        rebuildHeader()
        table.reloadData()
        let target = comparison ? row : (fields.firstIndex { $0.row == row } ?? 0)
        if target < table.numberOfRows(inSection: 0) {
            table.scrollToRow(at: IndexPath(row: target, section: 0), at: .top, animated: false)
        }
    }

    @objc private func typeChanged() {
        CodexPaperMetrics.purgeMarkdownCaches()
        lastWidth = 0
        view.setNeedsLayout()
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        comparison ? document.rows.count : fields.count
    }

    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? { gridHeader }
    func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
        gridHeader?.measuredHeight ?? 0
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if comparison {
            let cell = tableView.dequeueReusableCell(withIdentifier: "grid", for: indexPath)
            cell.contentView.subviews.forEach { $0.removeFromSuperview() }
            let row = CodexTableRowView()
            let height = row.configure(document: document, row: document.rows[indexPath.row],
                                       width: table.bounds.width, columns: columns, limitColumns: false)
            row.translatesAutoresizingMaskIntoConstraints = false
            cell.contentView.addSubview(row)
            let button = UIButton(type: .system)
            button.setTitle(L10n.CodexTable.readRow(indexPath.row + 1), for: .normal)
            button.titleLabel?.font = ChatPaperTypography.system(13, weight: .medium)
            button.contentHorizontalAlignment = .leading
            button.translatesAutoresizingMaskIntoConstraints = false
            button.addAction(UIAction { [weak self] _ in self?.openRow(indexPath.row) }, for: .touchUpInside)
            cell.contentView.addSubview(button)
            NSLayoutConstraint.activate([
                row.topAnchor.constraint(equalTo: cell.contentView.topAnchor),
                row.leadingAnchor.constraint(equalTo: cell.contentView.leadingAnchor),
                row.trailingAnchor.constraint(equalTo: cell.contentView.trailingAnchor),
                row.heightAnchor.constraint(equalToConstant: height),
                button.topAnchor.constraint(equalTo: row.bottomAnchor),
                button.leadingAnchor.constraint(equalTo: row.leadingAnchor, constant: 10),
                button.widthAnchor.constraint(equalToConstant: min(table.bounds.width - 20, 300)),
                button.heightAnchor.constraint(equalToConstant: 44),
                button.bottomAnchor.constraint(equalTo: cell.contentView.bottomAnchor)
            ])
            cell.selectionStyle = .none
            return cell
        }
        guard let cell = tableView.dequeueReusableCell(withIdentifier: "field", for: indexPath) as? CodexTableFieldCell else {
            return UITableViewCell()
        }
        let field = fields[indexPath.row]
        let header = CodexTableTypography.text(CodexTableDocument.preview(CodexTableTypography.header(document, column: field.column))).string
        let caption = field.row < 0 ? L10n.CodexTable.header(field.column + 1, continuation: field.part > 0)
            : L10n.CodexTable.field(field.row + 1, header, continuation: field.part > 0)
        cell.configure(caption: caption, value: field.text,
                       startsRow: field.column == 0 && field.part == 0)
        return cell
    }

    private func openRow(_ row: Int) {
        let reader = CodexTableReaderController(document: document, isSnapshot: isSnapshot, focusRow: row)
        navigationController?.pushViewController(reader, animated: true)
    }

    @objc private func close() { dismiss(animated: true) }
    @objc private func copyTable() {
        UIPasteboard.general.string = document.markdown
        navigationItem.rightBarButtonItem?.image = UIImage(lucide: "checkmark")
        navigationItem.rightBarButtonItem?.accessibilityLabel = L10n.CodexTable.copied
        UIAccessibility.post(notification: .announcement, argument: L10n.CodexTable.copied)
    }
}

private final class CodexTableFieldCell: UITableViewCell {
    private let caption = UILabel()
    private let body = UITextView()
    private var top: NSLayoutConstraint!

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = CodexTUITheme.bg
        selectionStyle = .none
        caption.numberOfLines = 0
        caption.textColor = CodexTUITheme.dim
        body.isEditable = false
        body.isScrollEnabled = false
        body.backgroundColor = .clear
        body.textContainerInset = .zero
        body.textContainer.lineFragmentPadding = 0
        body.linkTextAttributes = [.foregroundColor: CodexTUITheme.accent, .underlineStyle: NSUnderlineStyle.single.rawValue]
        for child in [caption, body] {
            child.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(child)
        }
        top = caption.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 12)
        NSLayoutConstraint.activate([
            top,
            caption.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 20),
            caption.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -20),
            body.topAnchor.constraint(equalTo: caption.bottomAnchor, constant: 6),
            body.leadingAnchor.constraint(equalTo: caption.leadingAnchor),
            body.trailingAnchor.constraint(equalTo: caption.trailingAnchor),
            body.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -12)
        ])
    }
    required init?(coder: NSCoder) { nil }

    func configure(caption: String, value: String, startsRow: Bool) {
        self.caption.font = ChatPaperTypography.system(12, weight: .medium)
        self.caption.text = caption
        body.attributedText = CodexTableTypography.text(value, bold: startsRow)
        top.constant = startsRow ? 24 : 8
    }
}
