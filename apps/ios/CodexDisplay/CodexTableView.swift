import UIKit

/// Native cell measurements shared by the inline table and the complete reader.
enum CodexTableTypography {
    static var font: UIFont { ChatPaperTypography.system(14.5) }

    static func text(_ source: String, bold: Bool = false) -> NSAttributedString {
        let source = source.replacingOccurrences(of: "\\|", with: "|")
            .replacingOccurrences(of: "<br>", with: "\n")
            .replacingOccurrences(of: "<br/>", with: "\n")
            .replacingOccurrences(of: "<br />", with: "\n")
        let parsed = (try? AttributedString(markdown: source, options: .init(
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible))) ?? AttributedString(source)
        let result = NSMutableAttributedString()
        for run in parsed.runs {
            let intent = run.inlinePresentationIntent ?? []
            var font = intent.contains(.code) ? ChatPaperTypography.mono(14) : self.font
            var traits = font.fontDescriptor.symbolicTraits
            if bold || intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
            if intent.contains(.emphasized) { traits.insert(.traitItalic) }
            if let descriptor = font.fontDescriptor.withSymbolicTraits(traits) {
                font = UIFont(descriptor: descriptor, size: font.pointSize)
            }
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = ChatPaperTypography.spacing(3)
            var attrs: [NSAttributedString.Key: Any] = [
                .font: font, .foregroundColor: CodexTUITheme.fg, .paragraphStyle: paragraph
            ]
            if intent.contains(.code) { attrs[.backgroundColor] = CodexTUITheme.rowBg }
            if intent.contains(.strikethrough) { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = run.link { attrs[.link] = link }
            result.append(NSAttributedString(string: String(parsed[run.range].characters), attributes: attrs))
        }
        return result
    }

    static func widths(_ document: CodexTableDocument, width: CGFloat, forceGrid: Bool = false) -> [CGFloat]? {
        // Only the initial rows choose the layout. New stream rows don't keep
        // redistributing existing columns. Measurement work is bounded per cell.
        guard document.columnCount <= 64 else { return nil }
        let sample = [document.headers] + Array(document.rows.prefix(3))
        let natural = (0..<document.columnCount).map { column in
            sample.map { row -> Double in
                guard column < row.count else { return 0 }
                let value = text(CodexTableDocument.preview(row[column]))
                return Double(value.size().width)
            }.max() ?? 0
        }
        return CodexTableLayout.columns(natural: natural, width: Double(width),
                                        fontSize: Double(font.pointSize), forceGrid: forceGrid)?.map { CGFloat($0) }
    }

    static func header(_ document: CodexTableDocument, column: Int) -> String {
        if column < document.headers.count, !document.headers[column].isEmpty { return document.headers[column] }
        return L10n.CodexTable.column(column + 1)
    }
}

/// Every cell owns its wrapping and height. Rules are actual views, never glyphs.
final class CodexTableRowView: UIView {
    private(set) var measuredHeight: CGFloat = 0
    private(set) var isTruncated = false
    private var rules: [UIView] = []

    @discardableResult
    func configure(document: CodexTableDocument, row: [String], width: CGFloat,
                   columns: [CGFloat]?, header: Bool = false, preview: Bool = true, limitColumns: Bool = true) -> CGFloat {
        subviews.forEach { $0.removeFromSuperview() }
        rules.removeAll()
        isTruncated = false
        let count = limitColumns ? min(document.columnCount, CodexTableDocument.previewColumns) : document.columnCount
        let gap = ChatPaperTypography.spacing(8)
        var y: CGFloat = 10
        var x: CGFloat = 0
        var rowHeight: CGFloat = 0
        for column in 0..<count {
            let raw = column < row.count ? row[column] : ""
            let value = preview ? CodexTableDocument.preview(raw) : raw
            if value != raw { isTruncated = true }
            let columnWidth = columns?[column] ?? width
            let textWidth = max(1, columnWidth - 20)
            if columns == nil {
                let label = UILabel()
                label.font = ChatPaperTypography.system(12, weight: .medium)
                label.textColor = CodexTUITheme.dim
                label.numberOfLines = 2
                let rawHeader = CodexTableTypography.header(document, column: column)
                let previewHeader = CodexTableDocument.preview(rawHeader)
                label.text = CodexTableTypography.text(previewHeader).string
                if rawHeader != previewHeader { isTruncated = true }
                let height = ceil(label.sizeThatFits(CGSize(width: textWidth, height: .greatestFiniteMagnitude)).height)
                label.frame = CGRect(x: 10, y: y, width: textWidth, height: height)
                addSubview(label)
                y += height + 4
            }
            let textView = UITextView()
            textView.isEditable = false
            textView.isScrollEnabled = false
            textView.backgroundColor = .clear
            textView.textContainerInset = .zero
            textView.textContainer.lineFragmentPadding = 0
            textView.linkTextAttributes = [.foregroundColor: CodexTUITheme.accent, .underlineStyle: NSUnderlineStyle.single.rawValue]
            let rendered = CodexTableTypography.text(value, bold: header || (columns == nil && column == 0))
            let attributed = NSMutableAttributedString(attributedString: rendered)
            if columns != nil, column < document.alignments.count {
                attributed.enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: attributed.length)) { attr, range, _ in
                    let style = (attr as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle ?? NSMutableParagraphStyle()
                    switch document.alignments[column] {
                    case .left: style.alignment = .left
                    case .center: style.alignment = .center
                    case .right: style.alignment = .right
                    }
                    attributed.addAttribute(.paragraphStyle, value: style, range: range)
                }
            }
            textView.attributedText = attributed
            let fullHeight = ceil(textView.sizeThatFits(CGSize(width: textWidth, height: .greatestFiniteMagnitude)).height)
            let cap = preview ? ceil(CodexTableTypography.font.lineHeight * 4 + ChatPaperTypography.spacing(24)) : fullHeight
            let height = max(CodexTableTypography.font.lineHeight, min(fullHeight, cap))
            if fullHeight > cap {
                isTruncated = true
                textView.textContainer.maximumNumberOfLines = 4
                textView.textContainer.lineBreakMode = .byTruncatingTail
            }
            textView.accessibilityLabel = "\(CodexTableTypography.header(document, column: column)): \(attributed.string)"
            textView.frame = CGRect(x: columns == nil ? 10 : x + 10, y: columns == nil ? y : 10,
                                    width: textWidth, height: height)
            addSubview(textView)
            if columns == nil {
                y += height + gap + 8
            } else {
                x += columnWidth
                rowHeight = max(rowHeight, height + 20)
                if column < count - 1 {
                    let rule = UIView()
                    rule.backgroundColor = CodexTUITheme.cardBorder
                    rule.frame = CGRect(x: x - 0.5, y: 0, width: 0.5, height: 1)
                    addSubview(rule)
                    rules.append(rule)
                }
            }
        }
        measuredHeight = ceil(columns == nil ? max(y - gap, 30) : max(rowHeight, 30))
        rules.forEach { $0.frame.size.height = measuredHeight }
        backgroundColor = header ? CodexTUITheme.rowBg : CodexTUITheme.bg
        let bottom = UIView(frame: CGRect(x: 0, y: measuredHeight - 0.5, width: width, height: 0.5))
        bottom.backgroundColor = CodexTUITheme.separator
        addSubview(bottom)
        return measuredHeight
    }
}

final class CodexTableView: UIView {
    private var document: CodexTableDocument?
    private var isStreaming = false
    private var height: CGFloat = 44
    private var layoutWidth: CGFloat = 0
    private(set) var usesGrid = false
    private(set) var visibleRows = 0
    private(set) var hasHiddenContent = false

    override var intrinsicContentSize: CGSize { CGSize(width: UIView.noIntrinsicMetric, height: height) }

    func configure(_ document: CodexTableDocument, width: CGFloat, isStreaming: Bool) {
        self.document = document
        self.isStreaming = isStreaming
        subviews.forEach { $0.removeFromSuperview() }
        let width = max(width, 1)
        layoutWidth = width
        let columns = CodexTableTypography.widths(document, width: width)
        usesGrid = columns != nil
        visibleRows = 0
        hasHiddenContent = document.columnCount > CodexTableDocument.previewColumns
        var y: CGFloat = 0
        if columns != nil {
            let header = CodexTableRowView()
            y += header.configure(document: document, row: document.headers, width: width, columns: columns, header: true)
            header.frame = CGRect(x: 0, y: 0, width: width, height: y)
            hasHiddenContent = hasHiddenContent || header.isTruncated
            addSubview(header)
        }
        for row in document.rows.prefix(CodexTableDocument.previewRows) {
            let view = CodexTableRowView()
            let rowHeight = view.configure(document: document, row: row, width: width, columns: columns)
            if visibleRows > 0, y + rowHeight > 850 { break }
            view.frame = CGRect(x: 0, y: y, width: width, height: rowHeight)
            addSubview(view)
            y += rowHeight
            visibleRows += 1
            hasHiddenContent = hasHiddenContent || view.isTruncated
        }
        hasHiddenContent = hasHiddenContent || visibleRows < document.rows.count
        let open = UIButton(type: .system)
        open.titleLabel?.font = ChatPaperTypography.system(13, weight: .medium)
        open.titleLabel?.numberOfLines = 0
        open.contentHorizontalAlignment = .leading
        open.setTitle(hasHiddenContent
            ? L10n.CodexTable.preview(visibleRows, document.rows.count, document.columnCount)
            : L10n.CodexTable.open, for: .normal)
        open.setImage(UIImage(lucide: "arrow.up.left.and.arrow.down.right"), for: .normal)
        open.tintColor = CodexTUITheme.accent
        open.addTarget(self, action: #selector(openTable), for: .touchUpInside)
        let buttonHeight = max(44, ceil(open.titleLabel?.sizeThatFits(CGSize(width: max(1, width - 40), height: .greatestFiniteMagnitude)).height ?? 20) + 20)
        open.frame = CGRect(x: 10, y: y + 4, width: max(1, width - 20), height: buttonHeight)
        addSubview(open)
        height = y + buttonHeight + 8
        invalidateIntrinsicContentSize()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.width > 1, abs(bounds.width - layoutWidth) > 1, let document {
            configure(document, width: bounds.width, isStreaming: isStreaming)
        }
    }

    @objc private func openTable() {
        guard let document else { return }
        var responder: UIResponder? = self
        while let current = responder {
            if let host = current as? UIViewController {
                guard host.presentedViewController == nil else { return }
                let reader = CodexTableReaderController(document: document, isSnapshot: isStreaming)
                let nav = UINavigationController(rootViewController: reader)
                nav.modalPresentationStyle = .pageSheet
                nav.sheetPresentationController?.detents = [.large()]
                nav.sheetPresentationController?.prefersGrabberVisible = true
                host.present(nav, animated: true)
                return
            }
            responder = current.next
        }
    }
}
