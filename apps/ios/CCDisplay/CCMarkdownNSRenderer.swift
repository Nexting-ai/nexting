import UIKit
import Highlightr
import os

/// Renders a CC assistant block's markdown into a terminal-themed
/// `NSAttributedString`, cached so a poll-driven reload never re-parses.
/// Mirrors `MarkdownNSRenderer` but uses the `CCTerm` light-terminal palette and
/// a monospace body (Claude Code's native look). Highlightr theme: atom-one-light.
enum CCMarkdownNSRenderer {
    static let fg = CCTermUI.fg
    static let fgBright = CCTermUI.fgBright
    static let dim = CCTermUI.dim

    static let bodySize: CGFloat = 13
    static let codeSize: CGFloat = 12.5

    static func bodyFont(_ weight: UIFont.Weight = .regular) -> UIFont {
        UIFont.monospacedSystemFont(ofSize: bodySize, weight: weight)
    }

    static var codeFont: UIFont { .monospacedSystemFont(ofSize: codeSize, weight: .regular) }

    /// Monospace italic (monospaced system fonts don't have a native italic, so
    /// synthesize the slant via the symbolic-traits descriptor).
    static var italicBodyFont: UIFont {
        let base = bodyFont()
        if let desc = base.fontDescriptor.withSymbolicTraits(.traitItalic) {
            return UIFont(descriptor: desc, size: bodySize)
        }
        return base
    }

    /// Bold-italic monospace.
    static var boldItalicBodyFont: UIFont {
        let base = bodyFont(.semibold)
        if let desc = base.fontDescriptor.withSymbolicTraits([.traitBold, .traitItalic]) {
            return UIFont(descriptor: desc, size: bodySize)
        }
        return base
    }

    private static let headingFonts: [Int: UIFont] = [
        1: bodyFont(.bold),
        2: bodyFont(.bold),
        3: bodyFont(.semibold),
        4: bodyFont(.semibold),
    ]

    private static var defaultAttributes: [NSAttributedString.Key: Any] {
        let para = NSMutableParagraphStyle()
        para.lineSpacing = 2
        para.paragraphSpacing = 4
        return [
            .font: bodyFont(),
            .foregroundColor: fgBright,
            .paragraphStyle: para,
        ]
    }

    // MARK: - Rendered cache

    private static let cache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.countLimit = 300
        c.totalCostLimit = 12 * 1024 * 1024
        return c
    }()

    /// Serializes Highlightr only — it drives one JavaScriptCore context and is
    /// not thread-safe. Everything else in a render is thread-confined, so the
    /// main thread's measurement never queues behind a background prewarm of a
    /// whole paper (a render-wide lock blocked the main thread ~0.8 s on a cold
    /// CC open). Unfair lock donates priority to the holder.
    private static let highlightLock = OSAllocatedUnfairLock()

    private static let highlightr: Highlightr? = {
        let h = Highlightr()
        h?.setTheme(to: "atom-one-light")
        return h
    }()

    /// Builds Highlightr (a JavaScriptCore context plus ~1 MB of highlight.js;
    /// 0.5–1.3 s cold on the simulator) off the main thread at launch, so the
    /// first code block a chat paints never pays for it on the main thread.
    /// Repeat calls only touch the already-built static.
    static func warmHighlighterInBackground() {
        DispatchQueue.global(qos: .userInitiated).async { _ = highlightr }
    }

    /// Custom URL scheme for code block copy actions in transcript text views.
    static let codeCopyScheme = "agentcontrol-copy"

    private static let codeBlockCache: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.countLimit = 300
        return cache
    }()

    static func codeBlockContent(for url: URL) -> String? {
        guard url.scheme == codeCopyScheme else { return nil }
        let key = (url.host ?? "") as NSString
        return codeBlockCache.object(forKey: key) as String?
    }

    private static let newline = NSAttributedString(string: "\n")

    // MARK: - Segmented rendering (for UILabel-based table cells)

    enum RenderedSegment {
        case text(NSAttributedString)
        case table(rows: [[String]])
    }

    /// Box so `[RenderedSegment]` (a Swift enum array) can live in an NSCache.
    private final class SegmentBox {
        let segs: [RenderedSegment]
        init(_ segs: [RenderedSegment]) { self.segs = segs }
    }

    /// Segmented results are re-derived on every cell configure AND every
    /// offscreen size pass — twice per frame for a streaming table. Cache them
    /// (keyed by text + streaming flag) so a finished message renders once and a
    /// growing one only re-parses when its text actually changes.
    private static let segmentCache: NSCache<NSString, SegmentBox> = {
        let c = NSCache<NSString, SegmentBox>()
        c.countLimit = 300
        return c
    }()

    /// Parse markdown into text and table segments. Tables are returned as raw
    /// row data so the caller can render them with proper word-wrapping UILabels
    /// instead of truncating tab-stop NSAttributedString.
    static func renderSegmented(_ markdown: String, isStreaming: Bool = false) -> [RenderedSegment] {
        let purpose: ChatCrashProofPolicy.Purpose = isStreaming ? .streaming : .transcript
        let prepared = ChatCrashProofPolicy.layoutMarkdown(markdown, purpose: purpose)
        let key = ChatCrashProofPolicy.cacheKey(prepared, streaming: isStreaming, purpose: purpose) as NSString
        if let hit = segmentCache.object(forKey: key) { return scaleSegments(hit.segs) }

        var result: [RenderedSegment] = []
        let segs = PaperMarkdownSyntax.splitCodeBlocks(prepared)

        for (idx, seg) in segs.enumerated() {
            let isLast = idx == segs.count - 1
            if seg.isCodeBlock {
                let code = renderCodeBlock(seg.content, language: seg.language)
                let wrapped = NSMutableAttributedString()
                if result.last != nil { wrapped.append(newline) }
                wrapped.append(code)
                if !isLast { wrapped.append(newline) }
                result.append(.text(wrapped))
            } else {
                for span in MathRenderer.splitDisplayMath(seg.content) {
                    switch span {
                    case .text(let prose):
                        appendProseSegments(from: prose, into: &result, isStreaming: isStreaming)
                    case .display(let latex):
                        appendDisplayMath(latex, into: &result, isStreaming: isStreaming)
                    }
                }
            }
        }

        // Trim trailing newlines from last text segment.
        if case .text(let last) = result.last {
            let m = NSMutableAttributedString(attributedString: last)
            while m.length > 0, m.string.hasSuffix("\n") {
                m.deleteCharacters(in: NSRange(location: m.length - 1, length: 1))
            }
            result[result.count - 1] = .text(m)
        }

        // Append streaming cursor to last text segment.
        if isStreaming, case .text(let last) = result.last {
            let m = NSMutableAttributedString(attributedString: last)
            m.append(NSAttributedString(string: " ▌", attributes: [
                .font: UIFont.monospacedSystemFont(ofSize: bodySize, weight: .regular),
                .foregroundColor: CCTermUI.tan,
            ]))
            result[result.count - 1] = .text(m)
        }

        segmentCache.setObject(SegmentBox(result), forKey: key)
        return scaleSegments(result)
    }

    private static func appendProseSegments(from text: String, into result: inout [RenderedSegment], isStreaming: Bool = false) {
        let lines = text.components(separatedBy: "\n")
        var proseLines: [String] = []
        var i = 0

        func flushProse() {
            guard !proseLines.isEmpty else { return }
            let prose = proseLines.joined(separator: "\n")
            proseLines.removeAll()
            let rendered = renderBlock(prose, isStreaming: isStreaming)
            if rendered.length == 0 { return }
            // Merge with last text segment if possible.
            if case .text(let prev) = result.last {
                let m = NSMutableAttributedString(attributedString: prev)
                m.append(newline)
                m.append(rendered)
                result[result.count - 1] = .text(m)
            } else {
                result.append(.text(rendered))
            }
        }

        while i < lines.count {
            let trimmed = lines[i].trimmingCharacters(in: .whitespaces)

            if trimmed.hasPrefix("|"), i + 1 < lines.count,
               isTableSeparator(lines[i + 1].trimmingCharacters(in: .whitespaces)) {
                flushProse()
                var rows: [[String]] = [tableCells(trimmed)]
                var j = i + 2
                while j < lines.count {
                    let t = lines[j].trimmingCharacters(in: .whitespaces)
                    guard t.hasPrefix("|"), t.count > 1 else { break }
                    rows.append(tableCells(t))
                    j += 1
                }
                result.append(.table(rows: rows))
                i = j
                continue
            }

            proseLines.append(lines[i])
            i += 1
        }

        flushProse()
    }

    // MARK: - Public

    static func render(_ markdown: String) -> NSAttributedString {
        let prepared = ChatCrashProofPolicy.layoutMarkdown(markdown, purpose: .transcript)
        let key = ChatCrashProofPolicy.cacheKey(prepared, streaming: false, purpose: .transcript) as NSString
        if let hit = cache.object(forKey: key) { return ChatPaperTypography.applying(hit) }

        let out = NSMutableAttributedString()
        for seg in PaperMarkdownSyntax.splitCodeBlocks(prepared) {
            if seg.isCodeBlock {
                if out.length > 0 { out.append(newline) }
                out.append(renderCodeBlock(seg.content, language: seg.language))
                out.append(newline)
            } else {
                for span in MathRenderer.splitDisplayMath(seg.content) {
                    switch span {
                    case .text(let prose):
                        out.append(renderBlock(prose))
                    case .display(let latex):
                        if out.length > 0 && !out.string.hasSuffix("\n") { out.append(newline) }
                        out.append(displayMathBlock(latex))
                        out.append(newline)
                    }
                }
            }
        }

        // Trim trailing newlines.
        while out.length > 0, out.string.hasSuffix("\n") {
            out.deleteCharacters(in: NSRange(location: out.length - 1, length: 1))
        }

        let frozen = NSAttributedString(attributedString: out)
        cache.setObject(frozen, forKey: key)
        return ChatPaperTypography.applying(frozen)
    }

    static func purgeCachedRenders() {
        cache.removeAllObjects()
        segmentCache.removeAllObjects()
    }

    private static func scaleSegments(_ segs: [RenderedSegment]) -> [RenderedSegment] {
        segs.map { seg in
            switch seg {
            case .text(let text):
                return .text(ChatPaperTypography.applying(text))
            case .table:
                return seg
            }
        }
    }

    /// Background prewarm so the first paint after a poll is cache-hot. Texts
    /// arrive in paper order; warm newest first, because a CC paper opens at its
    /// tail and the reader sees the newest rows before any older ones.
    static func prewarm(_ texts: [String]) {
        DispatchQueue.global(qos: .utility).async {
            for t in texts.reversed() where !t.isEmpty { _ = render(t) }
        }
    }

    // MARK: - Code Block Rendering

    private static func renderCodeBlock(_ code: String, language: String?) -> NSAttributedString {
        let trimmed = code.trimmingCharacters(in: .newlines)
        let out = NSMutableAttributedString()

        let headerPara = NSMutableParagraphStyle()
        headerPara.lineSpacing = 0

        let langText = language?.lowercased() ?? ""
        let codeId = UUID().uuidString
        codeBlockCache.setObject(trimmed as NSString, forKey: codeId as NSString)

        let header = NSMutableAttributedString()
        if !langText.isEmpty {
            header.append(NSAttributedString(string: langText, attributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 11, weight: .medium),
                .foregroundColor: dim,
                .paragraphStyle: headerPara,
            ]))
        }
        let copyText = langText.isEmpty ? "Copy" : "  ·  Copy"
        if let copyURL = URL(string: "\(codeCopyScheme)://\(codeId)") {
            header.append(NSAttributedString(string: copyText, attributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 11, weight: .medium),
                .foregroundColor: CCTermUI.blue,
                .link: copyURL,
                .paragraphStyle: headerPara,
            ]))
        }
        if header.length > 0 {
            out.append(header)
            out.append(newline)
        }

        let codePara = NSMutableParagraphStyle()
        codePara.lineSpacing = 2

        var highlighted: NSAttributedString?
        if ChatCrashProofPolicy.shouldHighlightCode(trimmed), let highlightr {
            highlightLock.withLockUnchecked {
                _ = ObjCExceptionCatcher.catchException {
                    highlighted = highlightr.highlight(trimmed, as: language, fastRender: true)
                }
            }
        }
        if let highlighted {
            let mutable = NSMutableAttributedString(attributedString: highlighted)
            MarkdownSyntaxPalette.adapt(mutable)
            let full = NSRange(location: 0, length: mutable.length)
            mutable.addAttribute(.font, value: codeFont, range: full)
            mutable.addAttribute(.paragraphStyle, value: codePara, range: full)
            // Drop Highlightr's per-run background so the cell controls the card color.
            mutable.removeAttribute(.backgroundColor, range: full)
            out.append(mutable)
            return out
        }

        // Fallback: plain monospace.
        out.append(NSAttributedString(string: trimmed, attributes: [
            .font: codeFont,
            .foregroundColor: fgBright,
            .paragraphStyle: codePara,
        ]))
        return out
    }

    // MARK: - Block-Level Rendering

    private static func renderBlock(_ text: String, isStreaming: Bool = false) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let lines = text.components(separatedBy: "\n")

        var i = 0
        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                // Skip consecutive blank lines — paragraph spacing handles gaps.
                if i > 0 && i < lines.count - 1 {
                    let prevLine = lines[i - 1].trimmingCharacters(in: .whitespaces)
                    if !prevLine.isEmpty {
                        result.append(newline)
                    }
                }
                i += 1
                continue
            }

            // Table: `| a | b |` header + `|---|---|` separator + body rows.
            if trimmed.hasPrefix("|"), i + 1 < lines.count,
               isTableSeparator(lines[i + 1].trimmingCharacters(in: .whitespaces)) {
                var rows: [[String]] = [tableCells(trimmed)]
                var j = i + 2
                while j < lines.count {
                    let t = lines[j].trimmingCharacters(in: .whitespaces)
                    guard t.hasPrefix("|"), t.count > 1 else { break }
                    rows.append(tableCells(t))
                    j += 1
                }
                if result.length > 0 { result.append(newline) }
                result.append(renderTable(rows))
                if j < lines.count { result.append(newline) }
                i = j
                continue
            }

            // Heading.
            if let heading = parseHeading(trimmed) {
                if result.length > 0 { result.append(newline) }
                result.append(heading)
                if i < lines.count - 1 { result.append(newline) }
                i += 1
                continue
            }

            // Blockquote — incl. bare `>` separator lines. Render a left quote
            // rule (vertical bar) + dim content, never a literal `>` arrow.
            if trimmed.hasPrefix(">") {
                if result.length > 0 { result.append(newline) }
                let content: String
                if trimmed == ">" {
                    content = ""
                } else if trimmed.hasPrefix("> ") {
                    content = String(trimmed.dropFirst(2))
                } else {
                    content = String(trimmed.dropFirst(1))
                }
                let para = NSMutableParagraphStyle()
                para.firstLineHeadIndent = 0
                para.headIndent = 14
                para.lineSpacing = 2
                para.paragraphSpacing = 2
                para.tabStops = [NSTextTab(textAlignment: .left, location: 14)]
                // Left quote bar — drawn on every line (incl. empty ones) so the
                // gutter reads as one continuous rule.
                let line = NSMutableAttributedString(string: "\u{258E}\t", attributes: [
                    .font: bodyFont(),
                    .foregroundColor: dim,
                    .paragraphStyle: para,
                ])
                if !content.isEmpty {
                    let quoteBase: [NSAttributedString.Key: Any] = [
                        .font: italicBodyFont,
                        .foregroundColor: dim,
                        .paragraphStyle: para,
                    ]
                    line.append(CCInlineScanner(text: content, baseAttributes: quoteBase, isStreaming: isStreaming).scan())
                }
                result.append(line)
                if i < lines.count - 1 { result.append(newline) }
                i += 1
                continue
            }

            // List item.
            if let listItem = PaperMarkdownSyntax.parseListItem(trimmed) {
                if result.length > 0 { result.append(newline) }
                let para = NSMutableParagraphStyle()
                para.firstLineHeadIndent = 0
                para.headIndent = 14
                para.lineSpacing = 2
                para.paragraphSpacing = 2
                para.paragraphSpacingBefore = 2
                para.tabStops = [NSTextTab(textAlignment: .left, location: 14)]
                let bullet = NSMutableAttributedString(string: "\u{2022}\t", attributes: [
                    .font: bodyFont(),
                    .foregroundColor: fgBright,
                    .paragraphStyle: para,
                ])
                bullet.append(renderInline(listItem, paragraphStyle: para, isStreaming: isStreaming))
                result.append(bullet)
                if i < lines.count - 1 { result.append(newline) }
                i += 1
                continue
            }

            // Normal paragraph line.
            if result.length > 0 && !result.string.hasSuffix("\n") { result.append(newline) }
            result.append(renderInline(trimmed, isStreaming: isStreaming))
            i += 1
        }

        return result
    }

    private static func parseHeading(_ line: String) -> NSAttributedString? {
        var level = 0
        for ch in line {
            if ch == "#" { level += 1 } else { break }
        }
        guard level >= 1, level <= 4, line.count > level,
              line[line.index(line.startIndex, offsetBy: level)] == " " else {
            return nil
        }
        let content = String(line.dropFirst(level + 1))
        let font = headingFonts[level] ?? headingFonts[4]!
        let para = NSMutableParagraphStyle()
        para.paragraphSpacingBefore = level <= 2 ? 8 : 4
        para.paragraphSpacing = 2
        para.lineSpacing = 2
        return NSAttributedString(string: content, attributes: [
            .font: font,
            .foregroundColor: fgBright,
            .paragraphStyle: para,
        ])
    }

    // MARK: - Table Rendering

    /// Widest a table may grow — column positions are absolute tab stops, so the
    /// cap must track the device width (the cell itself can't tell us; render
    /// results are cached width-independent).
    static let maxTableWidth: CGFloat = max(280, UIScreen.main.bounds.width - 64)

    /// `|---|:---:|` style separator row?
    private static func isTableSeparator(_ trimmed: String) -> Bool {
        guard trimmed.hasPrefix("|") else { return false }
        let cells = tableCells(trimmed)
        return !cells.isEmpty && cells.allSatisfy { c in
            !c.isEmpty && c.contains("-") && c.allSatisfy { "-: ".contains($0) }
        }
    }

    /// Split `| a | b |` into trimmed cell strings (leading/trailing pipes dropped).
    private static func tableCells(_ trimmed: String) -> [String] {
        var t = trimmed
        if t.hasPrefix("|") { t.removeFirst() }
        if t.hasSuffix("|") { t.removeLast() }
        return t.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }

    /// Terminal-style table: bold header, dim rule, dim `│` separators. Columns
    /// align via measured tab stops — CJK glyphs aren't an exact multiple of the
    /// mono space width, so space-padding (the terminal's trick) can't line up here.
    private static func renderTable(_ rows: [[String]]) -> NSAttributedString {
        let colCount = rows.map(\.count).max() ?? 0
        guard colCount > 0 else { return NSAttributedString() }

        func renderCell(_ text: String, bold: Bool) -> NSAttributedString {
            CCInlineScanner(text: text, baseAttributes: [
                .font: bodyFont(bold ? .semibold : .regular),
                .foregroundColor: fgBright,
            ]).scan()
        }
        var rendered: [[NSAttributedString]] = rows.enumerated().map { r, row in
            (0..<colCount).map { j in
                renderCell(j < row.count ? row[j] : "", bold: r == 0)
            }
        }

        // Measure natural column widths. If the table would overflow the screen,
        // switch to a stacked layout so content wraps instead of being clipped or
        // replaced with ellipses.
        var colW = [CGFloat](repeating: 0, count: colCount)
        for row in rendered {
            for (j, cell) in row.enumerated() {
                colW[j] = max(colW[j], ceil(cell.size().width))
            }
        }
        let separator = NSAttributedString(string: "│ ", attributes: [
            .font: bodyFont(), .foregroundColor: dim,
        ])
        let gap: CGFloat = 12
        let sepW = ceil(separator.size().width)
        let chrome = CGFloat(colCount - 1) * (gap + sepW)
        let natural = colW.reduce(0, +)
        if natural + chrome > maxTableWidth {
            // Any overflow: degrade to stacked layout that wraps instead of
            // truncating. Proportional shrink + "…" truncation always loses
            // content on phone-width CJK tables.
            if rows.count > 1 {
                return renderStackedTable(rows)
            }
        }

        let para = NSMutableParagraphStyle()
        para.lineSpacing = 2
        para.paragraphSpacing = 2
        para.lineBreakMode = .byClipping
        var x: CGFloat = 0
        var stops: [NSTextTab] = []
        for j in 0..<(colCount - 1) {
            x += colW[j] + gap
            stops.append(NSTextTab(textAlignment: .left, location: x))
            x += sepW
        }
        para.tabStops = stops
        let totalW = x + colW[colCount - 1]

        func buildRow(_ cells: [NSAttributedString]) -> NSAttributedString {
            let row = NSMutableAttributedString()
            for (j, cell) in cells.enumerated() {
                if j > 0 {
                    row.append(NSAttributedString(string: "\t", attributes: [.font: bodyFont()]))
                    row.append(separator)
                }
                row.append(cell)
            }
            row.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: row.length))
            return row
        }

        let out = NSMutableAttributedString()
        out.append(buildRow(rendered[0]))
        out.append(newline)

        // Dim rule under the header, sized to the table width.
        let dash = NSAttributedString(string: "─", attributes: [.font: bodyFont()])
        let dashCount = min(400, max(4, Int(totalW / max(1, dash.size().width))))
        out.append(NSAttributedString(
            string: String(repeating: "─", count: dashCount),
            attributes: [.font: bodyFont(), .foregroundColor: dim, .paragraphStyle: para]))

        for row in rendered.dropFirst() {
            out.append(newline)
            out.append(buildRow(row))
        }
        return out
    }

    /// Phone-width fallback for tables too wide to shrink: each data row becomes
    /// a stanza of "header → value" lines (the value WRAPS — nothing truncated),
    /// with a dim rule between rows. Loses the grid, keeps every character.
    private static func renderStackedTable(_ rows: [[String]]) -> NSAttributedString {
        let headers = rows.first ?? []
        let colCount = rows.map(\.count).max() ?? 0

        func headerCell(_ j: Int) -> NSAttributedString {
            NSAttributedString(string: j < headers.count ? headers[j] : "", attributes: [
                .font: bodyFont(.semibold), .foregroundColor: dim,
            ])
        }
        func valueCell(_ text: String) -> NSAttributedString {
            CCInlineScanner(text: text, baseAttributes: [
                .font: bodyFont(), .foregroundColor: fgBright,
            ]).scan()
        }

        // Label column: widest header, capped so the value keeps most of the line.
        let gap: CGFloat = 12
        var labelW: CGFloat = 0
        for j in 0..<colCount { labelW = max(labelW, ceil(headerCell(j).size().width)) }
        labelW = min(labelW, floor(maxTableWidth * 0.4))

        let para = NSMutableParagraphStyle()
        para.lineSpacing = 2
        para.paragraphSpacing = 2
        para.lineBreakMode = .byWordWrapping
        para.tabStops = [NSTextTab(textAlignment: .left, location: labelW + gap)]
        para.headIndent = labelW + gap

        let rulePara = NSMutableParagraphStyle()
        rulePara.lineSpacing = 2
        rulePara.paragraphSpacing = 2
        let dashW = max(1, NSAttributedString(string: "─", attributes: [.font: bodyFont()]).size().width)
        let rule = NSAttributedString(
            string: String(repeating: "─", count: min(400, max(4, Int(maxTableWidth / dashW)))),
            attributes: [.font: bodyFont(), .foregroundColor: dim, .paragraphStyle: rulePara])

        let out = NSMutableAttributedString()
        for (r, row) in rows.dropFirst().enumerated() {
            if r > 0 {
                out.append(newline); out.append(rule); out.append(newline)
            }
            var first = true
            for j in 0..<colCount {
                let value = j < row.count ? row[j] : ""
                if value.isEmpty { continue }
                if !first { out.append(newline) }
                first = false
                let line = NSMutableAttributedString()
                line.append(headerCell(j))
                line.append(NSAttributedString(string: "\t", attributes: [.font: bodyFont()]))
                line.append(valueCell(value))
                line.addAttribute(.paragraphStyle, value: para,
                                  range: NSRange(location: 0, length: line.length))
                out.append(line)
            }
        }
        return out
    }

    // MARK: - Inline Rendering

    private static func renderInline(_ text: String, paragraphStyle: NSParagraphStyle? = nil, isStreaming: Bool = false) -> NSAttributedString {
        var attrs = defaultAttributes
        if let ps = paragraphStyle { attrs[.paragraphStyle] = ps }
        let scanner = CCInlineScanner(text: text, baseAttributes: attrs, isStreaming: isStreaming)
        return scanner.scan()
    }

    // MARK: - Display Math

    /// A `\[ … \]` / `$$ … $$` span rendered centered on its own line. Falls back
    /// to monospace inner text if SwiftMath can't parse the LaTeX.
    static func displayMathBlock(_ latex: String, isStreaming: Bool = false) -> NSAttributedString {
        let para = NSMutableParagraphStyle()
        para.alignment = .center
        para.paragraphSpacingBefore = 4
        para.paragraphSpacing = 4
        if !isStreaming,
           ChatCrashProofPolicy.shouldRenderMath(latex),
           let math = MathRenderer.attachment(latex: latex, display: true, font: bodyFont(), color: fgBright) {
            let m = NSMutableAttributedString(attributedString: math)
            m.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: m.length))
            return m
        }
        return NSAttributedString(string: latex.trimmingCharacters(in: .whitespacesAndNewlines), attributes: [
            .font: codeFont,
            .foregroundColor: dim,
            .paragraphStyle: para,
        ])
    }

    private static func appendDisplayMath(_ latex: String, into result: inout [RenderedSegment], isStreaming: Bool = false) {
        let block = displayMathBlock(latex, isStreaming: isStreaming)
        if case .text(let prev) = result.last {
            let m = NSMutableAttributedString(attributedString: prev)
            if m.length > 0 && !m.string.hasSuffix("\n") { m.append(newline) }
            m.append(block)
            result[result.count - 1] = .text(m)
        } else {
            result.append(.text(block))
        }
    }
}

// MARK: - Inline Scanner

/// Scans text for inline markdown patterns and produces an attributed string.
private typealias CCInlineScanner = PaperInlineScanner<CCInlineStyle>

private enum CCInlineStyle: PaperInlineStyle {
    static var bodyFont: UIFont { CCMarkdownNSRenderer.bodyFont() }
    static var boldFont: UIFont { CCMarkdownNSRenderer.bodyFont(.semibold) }
    static var italicFont: UIFont { CCMarkdownNSRenderer.italicBodyFont }
    static var boldItalicFont: UIFont { CCMarkdownNSRenderer.boldItalicBodyFont }
    static var codeFont: UIFont { CCMarkdownNSRenderer.codeFont }
    static var textColor: UIColor { CCMarkdownNSRenderer.fgBright }
    static var codeColor: UIColor { CCMarkdownNSRenderer.fgBright }
    static var inlineCodeBackground: UIColor { CCTermUI.bgRaise }
    static var linkColor: UIColor { CCTermUI.blue }
}
