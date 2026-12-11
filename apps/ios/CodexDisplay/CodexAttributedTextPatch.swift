import Foundation

/// Preserve laid-out paragraphs when streaming only changes the final paragraph.
/// Compare attributes as well as text: completing Markdown can restyle earlier ink.
enum CodexAttributedTextPatch {
    static func apply(_ next: NSAttributedString, to current: NSMutableAttributedString) {
        guard !current.isEqual(to: next) else { return }
        let newline = (current.string as NSString).range(of: "\n", options: .backwards)
        var prefixLength = newline.location == NSNotFound ? 0 : NSMaxRange(newline)
        if prefixLength > next.length {
            prefixLength = 0
        } else if prefixLength > 0 {
            let prefix = NSRange(location: 0, length: prefixLength)
            if !current.attributedSubstring(from: prefix).isEqual(to: next.attributedSubstring(from: prefix)) {
                prefixLength = 0
            }
        }
        // A newline is a UTF-16 boundary, including after emoji/composed text.
        // Changed attributes, arbitrary edits, deletions and a single paragraph
        // safely fall back to replacing the whole rendered value.
        current.beginEditing()
        current.replaceCharacters(
            in: NSRange(location: prefixLength, length: current.length - prefixLength),
            with: next.attributedSubstring(from: NSRange(location: prefixLength, length: next.length - prefixLength)))
        current.endEditing()
    }
}
