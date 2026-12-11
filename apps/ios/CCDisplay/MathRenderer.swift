import UIKit
import SwiftMath

private final class AppearanceMathAttachment: NSTextAttachment {
    var darkImage: UIImage?

    override func image(forBounds imageBounds: CGRect, textContainer: NSTextContainer?,
                        characterIndex charIndex: Int) -> UIImage? {
        if UITraitCollection.current.userInterfaceStyle == .dark, let darkImage { return darkImage }
        return super.image(forBounds: imageBounds, textContainer: textContainer, characterIndex: charIndex)
    }
}

/// Shared LaTeX-math support for the three markdown renderers (base
/// `MarkdownNSRenderer` → Codex + main chat, and `CCMarkdownNSRenderer` → Claude
/// Code). The model emits math with TeX delimiters — display `\[ … \]` / `$$ … $$`
/// and inline `\( … \)` / `$ … $` — which the plain markdown scanners printed
/// verbatim (raw `\frac{3}{4}` etc. on the phone while the desktop app rendered
/// them via KaTeX). This turns each math span into a rendered image
/// (`NSTextAttachment`) via SwiftMath, so measured height == rendered height
/// (the attachment carries a deterministic `bounds`, safe for the transcript
/// lists' explicit offscreen sizing).
enum MathRenderer {

    /// Top-level split result: normal prose vs. an extracted display-math span.
    enum Span {
        case text(String)
        case display(String) // inner LaTeX, delimiters stripped
    }

    // SwiftMath's font manager is process-global; serialize image builds so a
    // background pre-render (base renderer holds its own lock too) can't race
    // first-use font loading.
    private static let lock = NSLock()

    // MARK: - Display-math extraction (block level)

    /// Carve `\[ … \]` and `$$ … $$` (may span newlines) out of `text`, leaving
    /// the rest as prose. Inline `\( … \)` / `$ … $` are left untouched for the
    /// per-line inline scanner (`matchInlineMath`).
    static func splitDisplayMath(_ text: String) -> [Span] {
        guard text.contains("\\[") || text.contains("$$") else { return [.text(text)] }
        var spans: [Span] = []
        var plain = ""
        var i = text.startIndex
        func flush() {
            if !plain.isEmpty { spans.append(.text(plain)); plain = "" }
        }
        while i < text.endIndex {
            let ch = text[i]
            // \[ … \]
            if ch == "\\", let n = idx(text, i, 1), n < text.endIndex, text[n] == "[",
               let (inner, end) = scanClose(text, from: text.index(after: n), first: "\\", second: "]") {
                flush(); spans.append(.display(inner)); i = end; continue
            }
            // $$ … $$
            if ch == "$", let n = idx(text, i, 1), n < text.endIndex, text[n] == "$",
               let (inner, end) = scanClose(text, from: text.index(after: n), first: "$", second: "$") {
                flush(); spans.append(.display(inner)); i = end; continue
            }
            plain.append(ch)
            i = text.index(after: i)
        }
        flush()
        return spans
    }

    // MARK: - Inline-math match (called by the per-line inline scanners)

    /// If `text` at `index` opens an inline-math span (`\( … \)` or `$ … $` on the
    /// same line), returns the inner LaTeX and the index just past the close.
    static func matchInlineMath(_ text: String, at index: String.Index) -> (latex: String, end: String.Index)? {
        let ch = text[index]
        // \( … \)
        if ch == "\\", let n = idx(text, index, 1), n < text.endIndex, text[n] == "(" {
            var pos = text.index(after: n)
            var inner = ""
            while pos < text.endIndex {
                if text[pos] == "\n" { return nil } // inline math never crosses a line
                if text[pos] == "\\", let p1 = idx(text, pos, 1), p1 < text.endIndex, text[p1] == ")" {
                    return inner.isEmpty ? nil : (inner, text.index(after: p1))
                }
                inner.append(text[pos]); pos = text.index(after: pos)
            }
            return nil
        }
        // $ … $ (single dollar; guarded against currency like "$5 and $10")
        if ch == "$", let n = idx(text, index, 1), n < text.endIndex, text[n] != "$", text[n] != " " {
            var pos = n
            var inner = ""
            while pos < text.endIndex {
                let c = text[pos]
                if c == "\n" { return nil }
                if c == "$" {
                    guard !inner.isEmpty, !inner.hasSuffix(" ") else { return nil }
                    // Require a TeX-ish token so bare "$5$" stays literal currency.
                    guard inner.contains(where: { "\\^_{}".contains($0) || $0.isLetter }) else { return nil }
                    return (inner, text.index(after: pos))
                }
                inner.append(c); pos = text.index(after: pos)
            }
            return nil
        }
        return nil
    }

    // MARK: - Rendering

    /// Render `latex` to an inline/display `NSTextAttachment` string, or nil if
    /// SwiftMath can't parse it (caller falls back to literal text).
    static func attachment(latex: String, display: Bool, font: UIFont, color: UIColor) -> NSAttributedString? {
        let trimmed = latex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        lock.lock()
        defer { lock.unlock() }
        func render(_ ink: UIColor) -> UIImage? {
            let math = MTMathImage(latex: trimmed, fontSize: font.pointSize, textColor: ink,
                                   labelMode: display ? .display : .text, textAlignment: .left)
            let (error, image) = math.asImage()
            return error == nil ? image : nil
        }
        let light = color.resolvedColor(with: UITraitCollection(userInterfaceStyle: .light))
        let dark = color.resolvedColor(with: UITraitCollection(userInterfaceStyle: .dark))
        guard let image = render(light), image.size.width > 0.5, image.size.height > 0.5 else { return nil }
        let attachment = AppearanceMathAttachment()
        attachment.image = image
        if light != dark { attachment.darkImage = render(dark) }
        if display {
            attachment.bounds = CGRect(origin: .zero, size: image.size)
        } else {
            // Center the formula on the surrounding text's cap-height midline.
            let midline = font.capHeight / 2
            attachment.bounds = CGRect(
                x: 0, y: midline - image.size.height / 2,
                width: image.size.width, height: image.size.height
            )
        }
        return NSAttributedString(attachment: attachment)
    }

    // MARK: - Helpers

    private static func idx(_ text: String, _ from: String.Index, _ offset: Int) -> String.Index? {
        text.index(from, offsetBy: offset, limitedBy: text.endIndex)
    }

    /// Scan from `start` to a two-character close delimiter, returning the inner
    /// content and the index just past the close.
    private static func scanClose(_ text: String, from start: String.Index, first: Character, second: Character) -> (String, String.Index)? {
        var pos = start
        var inner = ""
        while pos < text.endIndex {
            if text[pos] == first, let p1 = idx(text, pos, 1), p1 < text.endIndex, text[p1] == second {
                return (inner, text.index(after: p1))
            }
            inner.append(text[pos]); pos = text.index(after: pos)
        }
        return nil
    }
}
