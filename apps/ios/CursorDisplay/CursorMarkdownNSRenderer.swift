// Ported from the production app's shared chat Markdown renderer, which the
// production Cursor paper draws with (`CursorMarkdownPaint`). Renamed so the
// open-source app's simpler `MarkdownNSRenderer` (other engines) stays as is.
import UIKit
import Highlightr
import os

/// Converts Markdown text to NSAttributedString for display in UITextView.
/// Handles: bold, italic, inline code, code blocks, links, headings, lists, blockquotes, pipe tables.
enum CursorMarkdownNSRenderer {

    /// Semantic markers; chat views opt into card layout without changing other readers.
    static let codeBlockAttribute = NSAttributedString.Key("agentcontrol.cursor.codeBlock")
    static let codePayloadAttribute = NSAttributedString.Key("agentcontrol.cursor.codePayload")
    static let codeHeaderAttribute = NSAttributedString.Key("agentcontrol.cursor.codeHeader")

    // MARK: - Colors (match NextingTheme)

    static let textColor = NextingTheme.uiTextPrimary
    static let accentColor = NextingTheme.uiAccent
    static let secondaryColor = NextingTheme.uiTextSecondary
    private static let codeBackground = NextingTheme.adaptiveUIColor(0xF5F5F5, 0x26292E)
    fileprivate static let inlineCodeBackground = NextingTheme.adaptiveUIColor(0xF0F0F0, 0x2D3036)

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

    private static let renderedCache: NSCache<NSString, NSAttributedString> = {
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
    static func render(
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
        let segments = splitCodeBlocks(prepared)

        for segment in segments {
            if segment.isCodeBlock {
                if result.length > 0 { result.append(newline) }
                result.append(renderCodeBlock(segment.content, language: segment.language, isStreaming: isStreaming))
                result.append(newline)
            } else {
                for span in MathRenderer.splitDisplayMath(segment.content) {
                    switch span {
                    case .text(let prose):
                        result.append(renderBlock(
                            prose, isStreaming: isStreaming, purpose: resolved))
                    case .display(let latex):
                        if result.length > 0 && !result.string.hasSuffix("\n") { result.append(newline) }
                        result.append(displayMathBlock(latex, isStreaming: isStreaming))
                        result.append(newline)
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

    static func purgeCachedRenders() {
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
    private static let codeBlockCache: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.countLimit = 200
        return cache
    }()

    /// Retrieve stored code block content for a copy action URL.
    static func codeBlockContent(for url: URL) -> String? {
        guard url.scheme == codeCopyScheme else { return nil }
        return codeBlockCache.object(forKey: (url.host ?? "") as NSString) as String?
    }

    // MARK: - Code Block Splitting

    private struct Segment {
        let content: String
        let language: String?
        let isCodeBlock: Bool
    }

    private static func splitCodeBlocks(_ text: String) -> [Segment] {
        var segments: [Segment] = []
        let pattern = "```([a-zA-Z]*)\n?([\\s\\S]*?)```"
        guard let regex = try? NSRegularExpression(pattern: pattern) else {
            return [Segment(content: text, language: nil, isCodeBlock: false)]
        }

        var lastEnd = text.startIndex
        let nsRange = NSRange(text.startIndex..., in: text)
        regex.enumerateMatches(in: text, range: nsRange) { match, _, _ in
            guard let match, let fullRange = Range(match.range, in: text),
                  let langRange = Range(match.range(at: 1), in: text),
                  let codeRange = Range(match.range(at: 2), in: text) else { return }

            let before = String(text[lastEnd..<fullRange.lowerBound])
            if !before.isEmpty { segments.append(Segment(content: before, language: nil, isCodeBlock: false)) }

            let lang = String(text[langRange])
            segments.append(Segment(
                content: String(text[codeRange]),
                language: lang.isEmpty ? nil : lang,
                isCodeBlock: true
            ))
            lastEnd = fullRange.upperBound
        }

        let remaining = String(text[lastEnd...])
        if !remaining.isEmpty { segments.append(Segment(content: remaining, language: nil, isCodeBlock: false)) }
        return segments
    }

    // MARK: - Code Block Rendering

    private static func renderCodeBlock(_ code: String, language: String?, isStreaming: Bool = false) -> NSAttributedString {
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
                .foregroundColor: secondaryColor,
                .backgroundColor: codeBackground,
                .paragraphStyle: headerPara,
            ]))
        }

        // Copy link (right side, uses custom URL scheme)
        let codeId = UUID().uuidString
        codeBlockCache.setObject(trimmed as NSString, forKey: codeId as NSString)
        let copyText = langText.isEmpty ? "Copy" : "  ·  Copy"
        if let copyURL = URL(string: "\(codeCopyScheme)://\(codeId)") {
            headerStr.append(NSAttributedString(string: copyText, attributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 11, weight: .medium),
                .foregroundColor: accentColor.withAlphaComponent(0.7),
                .backgroundColor: codeBackground,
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
        if !isStreaming, ChatCrashProofPolicy.shouldHighlightCode(trimmed), let highlightr {
            highlightLock.withLockUnchecked {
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
                .font: codeFont,
                .backgroundColor: codeBackground,
                .paragraphStyle: codePara,
            ], range: NSRange(location: 0, length: mutableHighlighted.length))
            result.append(mutableHighlighted)
        } else {
            // Fallback: plain monospace
            result.append(NSAttributedString(string: trimmed, attributes: [
                .font: codeFont,
                .foregroundColor: accentColor.withAlphaComponent(0.9),
                .backgroundColor: codeBackground,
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
            if let listItem = parseListItem(trimmed) {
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

    private static func parseListItem(_ line: String) -> String? {
        if line.hasPrefix("- ") { return String(line.dropFirst(2)) }
        if line.hasPrefix("* ") { return String(line.dropFirst(2)) }
        // Numbered list: "1. ", "2. ", etc.
        if let dotIdx = line.firstIndex(of: "."),
           dotIdx > line.startIndex,
           line[line.startIndex..<dotIdx].allSatisfy(\.isNumber),
           line.index(after: dotIdx) < line.endIndex,
           line[line.index(after: dotIdx)] == " " {
            return String(line[line.index(dotIdx, offsetBy: 2)...])
        }
        return nil
    }

    // MARK: - Inline Rendering

    private static func renderInline(_ text: String, paragraphStyle: NSParagraphStyle? = nil, isStreaming: Bool = false) -> NSAttributedString {
        let result = NSMutableAttributedString()
        var attrs = defaultAttributes
        if let ps = paragraphStyle { attrs[.paragraphStyle] = ps }

        // Process inline patterns: **bold**, *italic*, `code`, [links](url)
        let scanner = InlineScanner(text: text, baseAttributes: attrs, isStreaming: isStreaming)
        return scanner.scan()
    }

    private static let newline = NSAttributedString(string: "\n")
}

// MARK: - Inline Scanner

/// Scans text for inline markdown patterns and produces attributed string.
private class InlineScanner {
    private let text: String
    private let baseAttributes: [NSAttributedString.Key: Any]
    private let isStreaming: Bool
    private var index: String.Index
    private let result = NSMutableAttributedString()
    private var plainBuffer = ""

    init(text: String, baseAttributes: [NSAttributedString.Key: Any], isStreaming: Bool = false) {
        self.text = text
        self.baseAttributes = baseAttributes
        self.isStreaming = isStreaming
        self.index = text.startIndex
    }

    func scan() -> NSAttributedString {
        while index < text.endIndex {
            let ch = text[index]

            // Bold+Italic or Bold: **
            if ch == "*", peek(1) == "*" {
                if peek(2) == "*", let content = scanDelimited("***") {
                    flushPlain()
                    appendStyled(content, font: CursorMarkdownNSRenderer.boldItalicFont)
                    continue
                }
                if let content = scanDelimited("**") {
                    flushPlain()
                    appendStyled(content, font: CursorMarkdownNSRenderer.boldFont)
                    continue
                }
            }

            // Italic: *
            if ch == "*", peek(1) != "*", peek(1) != " ", peek(1) != nil {
                if let content = scanDelimited("*") {
                    flushPlain()
                    appendStyled(content, font: CursorMarkdownNSRenderer.italicFont)
                    continue
                }
            }

            // Inline code: `
            if ch == "`", peek(1) != "`" {
                if let content = scanDelimited("`") {
                    flushPlain()
                    appendCode(content)
                    continue
                }
            }

            // Image: ![alt](url) — skip entirely (images are rendered separately in media stack)
            if ch == "!", peek(1) == "[" {
                if let _ = scanImageMarkdown() {
                    flushPlain()
                    // Don't append anything — image is handled by media stack
                    continue
                }
            }

            // Link: [text](url)
            if ch == "[" {
                if let (linkText, url) = scanLink() {
                    flushPlain()
                    appendLink(linkText, url: url)
                    continue
                }
            }

            // Inline math: \( … \) or $ … $ — skipped while streaming (rendered
            // once on the committed frame, same precedent as Highlightr).
            if !isStreaming, ch == "\\" || ch == "$" {
                if let (latex, end) = MathRenderer.matchInlineMath(text, at: index) {
                    let font = (baseAttributes[.font] as? UIFont) ?? CursorMarkdownNSRenderer.bodyFont
                    let color = (baseAttributes[.foregroundColor] as? UIColor) ?? CursorMarkdownNSRenderer.textColor
                    if ChatCrashProofPolicy.shouldRenderMath(latex),
                       let math = MathRenderer.attachment(latex: latex, display: false, font: font, color: color) {
                        flushPlain()
                        // Inherit the line's paragraph style so the single attachment
                        // char doesn't get a divergent one from a later re-skin pass.
                        let m = NSMutableAttributedString(attributedString: math)
                        if let ps = baseAttributes[.paragraphStyle] {
                            m.addAttribute(.paragraphStyle, value: ps, range: NSRange(location: 0, length: m.length))
                        }
                        result.append(m)
                        index = end
                        continue
                    }
                }
            }

            plainBuffer.append(ch)
            advance()
        }

        flushPlain()
        return result
    }

    // MARK: - Helpers

    private func peek(_ offset: Int) -> Character? {
        guard let idx = text.index(index, offsetBy: offset, limitedBy: text.endIndex) else { return nil }
        return idx < text.endIndex ? text[idx] : nil
    }

    private func advance() {
        index = text.index(after: index)
    }

    private func flushPlain() {
        guard !plainBuffer.isEmpty else { return }
        result.append(NSAttributedString(string: plainBuffer, attributes: baseAttributes))
        plainBuffer = ""
    }

    /// Scan content between opening and closing delimiter (e.g., "**").
    /// Returns the content if found, nil otherwise.
    private func scanDelimited(_ delimiter: String) -> String? {
        let startIdx = index
        // Skip opening delimiter
        var pos = text.index(index, offsetBy: delimiter.count, limitedBy: text.endIndex) ?? text.endIndex
        guard pos < text.endIndex else {
            return nil
        }

        // Find closing delimiter
        var content = ""
        while pos < text.endIndex {
            if text[pos...].hasPrefix(delimiter) {
                // Found closing delimiter
                index = text.index(pos, offsetBy: delimiter.count, limitedBy: text.endIndex) ?? text.endIndex
                return content
            }
            content.append(text[pos])
            pos = text.index(after: pos)
        }

        // No closing delimiter found
        return nil
    }

    private func scanLink() -> (text: String, url: String)? {
        let startIdx = index
        guard text[index] == "[" else { return nil }
        var pos = text.index(after: index)

        // Find ]
        var linkText = ""
        while pos < text.endIndex, text[pos] != "]" {
            linkText.append(text[pos])
            pos = text.index(after: pos)
        }
        guard pos < text.endIndex else { return nil }
        pos = text.index(after: pos) // skip ]

        // Expect (
        guard pos < text.endIndex, text[pos] == "(" else { return nil }
        pos = text.index(after: pos)

        // Find )
        var url = ""
        while pos < text.endIndex, text[pos] != ")" {
            url.append(text[pos])
            pos = text.index(after: pos)
        }
        guard pos < text.endIndex else { return nil }
        pos = text.index(after: pos) // skip )

        index = pos
        return (linkText, url)
    }

    /// Scan ![alt](url) image markdown. Returns true if matched (content is discarded).
    private func scanImageMarkdown() -> Bool? {
        guard text[index] == "!" else { return nil }
        var pos = text.index(after: index) // skip !
        guard pos < text.endIndex, text[pos] == "[" else { return nil }
        pos = text.index(after: pos) // skip [

        // Find ]
        while pos < text.endIndex, text[pos] != "]" {
            pos = text.index(after: pos)
        }
        guard pos < text.endIndex else { return nil }
        pos = text.index(after: pos) // skip ]

        // Expect (
        guard pos < text.endIndex, text[pos] == "(" else { return nil }
        pos = text.index(after: pos) // skip (

        // Find )
        while pos < text.endIndex, text[pos] != ")" {
            pos = text.index(after: pos)
        }
        guard pos < text.endIndex else { return nil }
        pos = text.index(after: pos) // skip )

        index = pos
        return true
    }

    private func appendStyled(_ content: String, font: UIFont) {
        var attrs = baseAttributes
        attrs[.font] = font
        result.append(NSAttributedString(string: content, attributes: attrs))
    }

    private func appendCode(_ content: String) {
        var attrs = baseAttributes
        attrs[.font] = CursorMarkdownNSRenderer.codeFont
        attrs[.foregroundColor] = CursorMarkdownNSRenderer.accentColor
        attrs[.backgroundColor] = CursorMarkdownNSRenderer.inlineCodeBackground
        result.append(NSAttributedString(string: content, attributes: attrs))
    }

    private func appendLink(_ text: String, url: String) {
        var attrs = baseAttributes
        attrs[.foregroundColor] = CursorMarkdownNSRenderer.accentColor
        attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
        if let linkURL = URL(string: url) {
            attrs[.link] = linkURL
        }
        result.append(NSAttributedString(string: text, attributes: attrs))
    }
}

