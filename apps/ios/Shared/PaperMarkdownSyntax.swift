import UIKit

/// Parsing shared by transcript renderers. Each host owns its colors, caching
/// and how a recognized link is resolved.
enum PaperMarkdownSyntax {
    struct Segment {
        let content: String
        let language: String?
        let isCodeBlock: Bool
    }

    static func splitCodeBlocks(_ text: String) -> [Segment] {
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

    static func parseListItem(_ line: String) -> String? {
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
}

protocol PaperInlineStyle {
    static var bodyFont: UIFont { get }
    static var boldFont: UIFont { get }
    static var italicFont: UIFont { get }
    static var boldItalicFont: UIFont { get }
    static var codeFont: UIFont { get }
    static var textColor: UIColor { get }
    static var codeColor: UIColor { get }
    static var linkColor: UIColor { get }
    static var inlineCodeBackground: UIColor { get }
    static var inlineCodeMarker: NSAttributedString.Key? { get }
    static func linkEnd(in destination: Substring) -> String.Index?
    static func linkURL(_ destination: String) -> URL?
}

extension PaperInlineStyle {
    static var inlineCodeMarker: NSAttributedString.Key? { nil }
    static func linkEnd(in destination: Substring) -> String.Index? { destination.firstIndex(of: ")") }
    static func linkURL(_ destination: String) -> URL? { URL(string: destination) }
}

/// Scans text for inline markdown patterns and produces attributed string.
final class PaperInlineScanner<Style: PaperInlineStyle> {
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
                    appendStyled(content, font: Style.boldItalicFont)
                    continue
                }
                if let content = scanDelimited("**") {
                    flushPlain()
                    appendStyled(content, font: Style.boldFont)
                    continue
                }
            }

            // Italic: *
            if ch == "*", peek(1) != "*", peek(1) != " ", peek(1) != nil {
                if let content = scanDelimited("*") {
                    flushPlain()
                    appendStyled(content, font: Style.italicFont)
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
                if scanImageMarkdown() != nil {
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
                    let font = (baseAttributes[.font] as? UIFont) ?? Style.bodyFont
                    let color = (baseAttributes[.foregroundColor] as? UIColor) ?? Style.textColor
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

        guard let end = Style.linkEnd(in: text[pos...]) else { return nil }
        index = text.index(after: end)
        return (linkText, String(text[pos..<end]))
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
        attrs[.font] = Style.codeFont
        attrs[.foregroundColor] = Style.codeColor
        attrs[.backgroundColor] = Style.inlineCodeBackground
        if let marker = Style.inlineCodeMarker { attrs[marker] = true }
        result.append(NSAttributedString(string: content, attributes: attrs))
    }

    private func appendLink(_ text: String, url: String) {
        var attrs = baseAttributes
        attrs[.foregroundColor] = Style.linkColor
        attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
        if let linkURL = Style.linkURL(url) {
            attrs[.link] = linkURL
        }
        result.append(NSAttributedString(string: text, attributes: attrs))
    }
}
