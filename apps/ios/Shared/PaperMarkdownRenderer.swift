import UIKit
import Highlightr
import os

/// Codex and Cursor use the same layout and highlighting, while attributed
/// text and copy links stay scoped to the surface that created them.
final class PaperMarkdownRenderer: PaperInlineStyle {
    static let codex = PaperMarkdownRenderer(prefix: "nexting")
    static let cursor = PaperMarkdownRenderer(prefix: "agentcontrol.cursor")

    let codeBlockAttribute: NSAttributedString.Key
    let codePayloadAttribute: NSAttributedString.Key
    let codeHeaderAttribute: NSAttributedString.Key
    static var codeColor: UIColor { accentColor }
    static var linkColor: UIColor { accentColor }

    private init(prefix: String) {
        codeBlockAttribute = .init(prefix + ".codeBlock")
        codePayloadAttribute = .init(prefix + ".codePayload")
        codeHeaderAttribute = .init(prefix + ".codeHeader")
    }

    // MARK: - Colors (match NextingTheme)

    static let textColor = NextingTheme.uiTextPrimary
    static let accentColor = NextingTheme.uiAccent
    static let secondaryColor = NextingTheme.uiTextSecondary
    private static let codeBackground = NextingTheme.adaptiveUIColor(0xF5F5F5, 0x26292E)
    static let inlineCodeBackground = NextingTheme.adaptiveUIColor(0xF0F0F0, 0x2D3036)

    static let bodyFont = UIFont.systemFont(ofSize: 15)
    static let boldFont = UIFont.systemFont(ofSize: 15, weight: .semibold)
    static let italicFont = UIFont.italicSystemFont(ofSize: 15)
    static let boldItalicFont: UIFont = {
        let base = UIFont.systemFont(ofSize: 15, weight: .semibold)
        if let desc = base.fontDescriptor.withSymbolicTraits([.traitBold, .traitItalic]) {
            return UIFont(descriptor: desc, size: 15)
        }
        return base
    }()
    static let codeFont = UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)
    private static let headingFonts: [Int: UIFont] = [
        1: .systemFont(ofSize: 18, weight: .semibold),
        2: .systemFont(ofSize: 17, weight: .semibold),
        3: .systemFont(ofSize: 15.5, weight: .semibold),
        4: .systemFont(ofSize: 15, weight: .semibold),
    ]

    private static var defaultAttributes: [NSAttributedString.Key: Any] {
        let para = NSMutableParagraphStyle()
        para.lineSpacing = 4
        para.paragraphSpacing = 6
        return [
            .font: bodyFont,
            .foregroundColor: textColor,
            .paragraphStyle: para,
        ]
    }

    // MARK: - Rendered cache

    private let renderedCache: NSCache<NSString, NSAttributedString> = {
        let cache = NSCache<NSString, NSAttributedString>()
        cache.countLimit = 200
        cache.totalCostLimit = 10 * 1024 * 1024 // 10MB
        return cache
    }()

    /// Serializes Highlightr only (one JavaScriptCore context, not thread-safe).
    /// The rest of a render is thread-confined, so main-thread measurement never
    /// queues behind a background prerender of the whole paper. Unfair lock
    /// donates priority to the holder.
    private static let highlightLock = OSAllocatedUnfairLock()

    // MARK: - Public

    /// `isStreaming` skips Highlightr for code blocks: while a reply streams, the
    /// growing code block was re-highlighted (JavaScriptCore) on the main thread
    /// every ~50ms, which — with CoreText re-laying-out the whole growing string —
    /// froze the main thread for seconds (the TBaseFont/TLine/JSCore hangs). Plain
    /// monospace during streaming; the committed render (isStreaming=false, a
    /// different cache key) highlights once.
    func render(
        _ markdown: String,
        isStreaming: Bool = false,
        purpose: ChatCrashProofPolicy.Purpose = .transcript
    ) -> NSAttributedString {
        let performance = ContentPerformance.begin(.markdown, size: markdown.utf8.count)
        defer { ContentPerformance.end(performance) }
        let resolved: ChatCrashProofPolicy.Purpose = isStreaming ? .streaming : purpose
        let prepared = ChatCrashProofPolicy.layoutMarkdown(markdown, purpose: resolved)
        let cacheKey = ChatCrashProofPolicy.cacheKey(
            prepared, streaming: isStreaming, purpose: resolved
        ) as NSString
        if let cached = renderedCache.object(forKey: cacheKey) {
            return cached
        }

        let result = NSMutableAttributedString()
        let segments = PaperMarkdownSyntax.splitCodeBlocks(prepared)

        for segment in segments {
            if segment.isCodeBlock {
                if result.length > 0 { result.append(Self.newline) }
                result.append(renderCodeBlock(segment.content, language: segment.language, isStreaming: isStreaming))
                result.append(Self.newline)
            } else {
                for span in MathRenderer.splitDisplayMath(segment.content) {
                    switch span {
                    case .text(let prose):
                        result.append(Self.renderBlock(
                            prose, isStreaming: isStreaming, purpose: resolved))
                    case .display(let latex):
                        if result.length > 0 && !result.string.hasSuffix("\n") { result.append(Self.newline) }
                        result.append(Self.displayMathBlock(latex, isStreaming: isStreaming))
                        result.append(Self.newline)
                    }
                }
            }
        }

        // Trim trailing newlines
        while result.length > 0, result.string.hasSuffix("\n") {
            result.deleteCharacters(in: NSRange(location: result.length - 1, length: 1))
        }

        renderedCache.setObject(result, forKey: cacheKey)
        return result
    }

    func purgeCachedRenders() {
        renderedCache.removeAllObjects()
    }

    // MARK: - Highlightr (lazy singleton)

    private static let highlightr: Highlightr? = {
        let h = Highlightr()
        h?.setTheme(to: "github")
        return h
    }()

    /// Builds Highlightr (a JavaScriptCore context plus ~1 MB of highlight.js;
    /// 0.5–1.3 s cold on the simulator) off the main thread at launch, so the
    /// first code block a chat paints never pays for it on the main thread.
    /// Repeat calls only touch the already-built static.
    static func warmHighlighterInBackground() {
        DispatchQueue.global(qos: .userInitiated).async { _ = highlightr }
    }

    /// Custom URL scheme for code block copy action.
    static let codeCopyScheme = "agentcontrol-copy"

    /// Stores code block content by UUID key. Uses NSCache for automatic memory management.
    private let codeBlockCache: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.countLimit = 200
        return cache
    }()

    /// Retrieve stored code block content for a copy action URL.
    func codeBlockContent(for url: URL) -> String? {
        guard url.scheme == Self.codeCopyScheme else { return nil }
        return codeBlockCache.object(forKey: (url.host ?? "") as NSString) as String?
    }

    // MARK: - Code Block Rendering

    private func renderCodeBlock(_ code: String, language: String?, isStreaming: Bool = false) -> NSAttributedString {
        let trimmed = code.trimmingCharacters(in: .newlines)
        let result = NSMutableAttributedString()

        // Language label + copy button header line
        let headerPara = NSMutableParagraphStyle()
        headerPara.alignment = .left
        headerPara.lineSpacing = 0

        let headerStr = NSMutableAttributedString()

        // Language label (left side)
        let langText = language?.lowercased() ?? ""
        if !langText.isEmpty {
            headerStr.append(NSAttributedString(string: langText, attributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 11, weight: .medium),
                .foregroundColor: Self.secondaryColor,
                .backgroundColor: Self.codeBackground,
                .paragraphStyle: headerPara,
            ]))
        }

        // Copy link (right side, uses custom URL scheme)
        let codeId = UUID().uuidString
        codeBlockCache.setObject(trimmed as NSString, forKey: codeId as NSString)
        let copyText = langText.isEmpty ? "Copy" : "  ·  Copy"
        if let copyURL = URL(string: "\(Self.codeCopyScheme)://\(codeId)") {
            headerStr.append(NSAttributedString(string: copyText, attributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 11, weight: .medium),
                .foregroundColor: Self.accentColor.withAlphaComponent(0.7),
                .backgroundColor: Self.codeBackground,
                .link: copyURL,
                .paragraphStyle: headerPara,
            ]))
        }

        if headerStr.length > 0 {
            headerStr.addAttribute(codePayloadAttribute, value: trimmed, range: NSRange(location: 0, length: headerStr.length))
            headerStr.addAttribute(codeHeaderAttribute, value: true, range: NSRange(location: 0, length: headerStr.length))
            result.append(headerStr)
            result.append(NSAttributedString(string: "\n"))
        }

        // Syntax-highlighted code
        let codePara = NSMutableParagraphStyle()
        codePara.lineSpacing = 2

        var highlighted: NSAttributedString?
        if !isStreaming, ChatCrashProofPolicy.shouldHighlightCode(trimmed), let highlightr = Self.highlightr {
            Self.highlightLock.withLockUnchecked {
                _ = ObjCExceptionCatcher.catchException {
                    highlighted = highlightr.highlight(trimmed, as: language, fastRender: true)
                }
            }
        }
        if let highlighted {
            // Apply our font and background on top of Highlightr's colors
            let mutableHighlighted = NSMutableAttributedString(attributedString: highlighted)
            MarkdownSyntaxPalette.adapt(mutableHighlighted)
            mutableHighlighted.addAttributes([
                .font: Self.codeFont,
                .backgroundColor: Self.codeBackground,
                .paragraphStyle: codePara,
            ], range: NSRange(location: 0, length: mutableHighlighted.length))
            result.append(mutableHighlighted)
        } else {
            // Fallback: plain monospace
            result.append(NSAttributedString(string: trimmed, attributes: [
                .font: Self.codeFont,
                .foregroundColor: Self.accentColor.withAlphaComponent(0.9),
                .backgroundColor: Self.codeBackground,
                .paragraphStyle: codePara,
            ]))
        }

        result.addAttribute(codeBlockAttribute, value: codeId, range: NSRange(location: 0, length: result.length))
        return result
    }

    // MARK: - Display Math

    /// A `\[ … \]` / `$$ … $$` span rendered centered on its own line. Falls back
    /// to monospace inner text if SwiftMath can't parse the LaTeX. While streaming
    /// we skip the SwiftMath image build (same precedent as Highlightr) — the
    /// growing reply re-renders every frame on the main thread, so the CoreText
    /// math typeset happens once, on the committed (isStreaming=false) frame.
    private static func displayMathBlock(_ latex: String, isStreaming: Bool = false) -> NSAttributedString {
        let para = NSMutableParagraphStyle()
        para.alignment = .center
        para.paragraphSpacingBefore = 6
        para.paragraphSpacing = 6
        if !isStreaming,
           ChatCrashProofPolicy.shouldRenderMath(latex),
           let math = MathRenderer.attachment(latex: latex, display: true, font: bodyFont, color: textColor) {
            let m = NSMutableAttributedString(attributedString: math)
            m.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: m.length))
            return m
        }
        return NSAttributedString(string: latex.trimmingCharacters(in: .whitespacesAndNewlines), attributes: [
            .font: codeFont,
            .foregroundColor: secondaryColor,
            .paragraphStyle: para,
        ])
    }

    // MARK: - Block-Level Rendering

    private static func renderBlock(
        _ text: String,
        isStreaming: Bool = false,
        purpose: ChatCrashProofPolicy.Purpose = .transcript
    ) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let lines = text.components(separatedBy: "\n")
        let maxTableRows = purpose == .document ? 200 : 80

        var i = 0
        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                // Skip consecutive blank lines — paragraph spacing handles gaps
                if i > 0 && i < lines.count - 1 {
                    let prevLine = lines[i - 1].trimmingCharacters(in: .whitespaces)
                    // Only emit newline if previous line wasn't also blank
                    if !prevLine.isEmpty {
                        result.append(newline)
                    }
                }
                i += 1
                continue
            }

            // GFM pipe table: header, `--- | ---` separator, rows. Outer pipes are
            // optional in GFM; models often drop them on body rows, which used to
            // end the table after its header and print the rows as raw text.
            if trimmed.contains("|"),
               i + 1 < lines.count,
               isTableSeparator(lines[i + 1].trimmingCharacters(in: .whitespaces)) {
                var block = [piped(trimmed), piped(lines[i + 1].trimmingCharacters(in: .whitespaces))]
                var j = i + 2
                while j < lines.count {
                    let next = lines[j].trimmingCharacters(in: .whitespaces)
                    guard next.contains("|"), !isTableSeparator(next) else { break }
                    block.append(piped(next))
                    j += 1
                }
                if let document = AgentFileTableDecoder.markdown(from: block.joined(separator: "\n"), maxRows: maxTableRows) {
                    if result.length > 0 { result.append(newline) }
                    result.append(renderMarkdownTable(document, purpose: purpose))
                    if j < lines.count { result.append(newline) }
                    i = j
                    continue
                }
            }

            // Heading
            if let heading = parseHeading(trimmed) {
                if result.length > 0 { result.append(newline) }
                result.append(heading)
                if i < lines.count - 1 { result.append(newline) }
                i += 1
                continue
            }

            // Blockquote
            if trimmed.hasPrefix("> ") {
                if result.length > 0 { result.append(newline) }
                let content = String(trimmed.dropFirst(2))
                let para = NSMutableParagraphStyle()
                para.firstLineHeadIndent = 12
                para.headIndent = 12
                para.lineSpacing = 3
                para.paragraphSpacing = 4
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: italicFont,
                    .foregroundColor: secondaryColor,
                    .paragraphStyle: para,
                ]
                result.append(NSAttributedString(string: content, attributes: attrs))
                if i < lines.count - 1 { result.append(newline) }
                i += 1
                continue
            }

            // List item
            if let listItem = PaperMarkdownSyntax.parseListItem(trimmed) {
                if result.length > 0 { result.append(newline) }
                let para = NSMutableParagraphStyle()
                para.firstLineHeadIndent = 0
                para.headIndent = 14
                para.lineSpacing = 3
                para.paragraphSpacing = 2
                para.paragraphSpacingBefore = 2
                para.tabStops = [NSTextTab(textAlignment: .left, location: 14)]
                let bullet = NSMutableAttributedString(string: "\u{2022}\t", attributes: [
                    .font: bodyFont,
                    .foregroundColor: textColor,
                    .paragraphStyle: para,
                ])
                bullet.append(renderInline(listItem, paragraphStyle: para, isStreaming: isStreaming))
                result.append(bullet)
                if i < lines.count - 1 { result.append(newline) }
                i += 1
                continue
            }

            // Normal paragraph line
            if result.length > 0 && !result.string.hasSuffix("\n") { result.append(newline) }
            result.append(renderInline(trimmed, isStreaming: isStreaming))
            i += 1
        }

        return result
    }

    static func isTableSeparator(_ trimmed: String) -> Bool {
        guard trimmed.contains("|"), trimmed.contains("-") else { return false }
        let cells = AgentFileTableDecoder.markdownCells(trimmed)
        return !cells.isEmpty && cells.allSatisfy { cell in
            !cell.isEmpty && cell.contains("-") && cell.allSatisfy { "-: ".contains($0) }
        }
    }

    static func piped(_ trimmed: String) -> String {
        var line = trimmed
        if !line.hasPrefix("|") { line = "| " + line }
        if !line.hasSuffix("|") { line += " |" }
        return line
    }

    private static func renderMarkdownTable(
        _ document: AgentFileTableDecoder.TableDocument,
        purpose: ChatCrashProofPolicy.Purpose
    ) -> NSAttributedString {
        let maxCols = 16
        let maxCell = purpose == .document ? 120 : 48
        let colCount = min(
            maxCols,
            max(document.headers.count, document.rows.map(\.count).max() ?? 0)
        )
        guard colCount > 0 else { return NSAttributedString() }

        func clipped(_ row: [String], _ column: Int) -> String {
            let raw = column < row.count ? row[column] : ""
            // Cells are monospace text: drop inline emphasis/code markers.
            let collapsed = raw
                .replacingOccurrences(of: "**", with: "")
                .replacingOccurrences(of: "`", with: "")
                .replacingOccurrences(of: "\n", with: " ")
                .replacingOccurrences(of: "\t", with: " ")
            if collapsed.count <= maxCell { return collapsed }
            return String(collapsed.prefix(maxCell))
        }

        let header = (0..<colCount).map { clipped(document.headers, $0) }
        let body = document.rows.prefix(purpose == .document ? 200 : 80).map { row in
            (0..<colCount).map { clipped(row, $0) }
        }
        var widths = [Int](repeating: 1, count: colCount)
        for column in 0..<colCount {
            widths[column] = max(widths[column], header[column].count)
            for row in body {
                widths[column] = max(widths[column], row[column].count)
            }
            widths[column] = min(widths[column], maxCell)
        }

        func padded(_ text: String, _ width: Int) -> String {
            if text.count >= width { return text }
            return text + String(repeating: " ", count: width - text.count)
        }

        func rowLine(_ cells: [String]) -> String {
            cells.enumerated().map { padded($1, widths[$0]) }.joined(separator: " │ ")
        }

        let para = NSMutableParagraphStyle()
        para.lineSpacing = 2
        para.paragraphSpacing = 2
        para.lineBreakMode = .byWordWrapping
        let headerFont = UIFont.monospacedSystemFont(ofSize: 13, weight: .semibold)
        let rowFont = codeFont
        let out = NSMutableAttributedString()
        out.append(NSAttributedString(string: rowLine(header), attributes: [
            .font: headerFont,
            .foregroundColor: textColor,
            .paragraphStyle: para,
        ]))
        out.append(newline)
        let rule = widths.map { String(repeating: "─", count: max(1, $0)) }.joined(separator: "─┼─")
        out.append(NSAttributedString(string: rule, attributes: [
            .font: rowFont,
            .foregroundColor: secondaryColor,
            .paragraphStyle: para,
        ]))
        for row in body {
            out.append(newline)
            out.append(NSAttributedString(string: rowLine(row), attributes: [
                .font: rowFont,
                .foregroundColor: textColor,
                .paragraphStyle: para,
            ]))
        }
        return out
    }

    private static func parseHeading(_ line: String) -> NSAttributedString? {
        var level = 0
        for ch in line {
            if ch == "#" { level += 1 } else { break }
        }
        guard level >= 1, level <= 4, line.count > level, line[line.index(line.startIndex, offsetBy: level)] == " " else {
            return nil
        }
        let content = String(line.dropFirst(level + 1))
        let font = headingFonts[level] ?? boldFont
        let para = NSMutableParagraphStyle()
        para.paragraphSpacingBefore = level <= 2 ? 8 : 4
        para.paragraphSpacing = 2
        para.lineSpacing = 2
        return NSAttributedString(string: content, attributes: [
            .font: font,
            .foregroundColor: textColor,
            .paragraphStyle: para,
        ])
    }

    // MARK: - Inline Rendering

    private static func renderInline(_ text: String, paragraphStyle: NSParagraphStyle? = nil, isStreaming: Bool = false) -> NSAttributedString {
        var attrs = defaultAttributes
        if let ps = paragraphStyle { attrs[.paragraphStyle] = ps }

        // Process inline patterns: **bold**, *italic*, `code`, [links](url)
        let scanner = PaperInlineScanner<PaperMarkdownRenderer>(text: text, baseAttributes: attrs, isStreaming: isStreaming)
        return scanner.scan()
    }

    private static let newline = NSAttributedString(string: "\n")
}
