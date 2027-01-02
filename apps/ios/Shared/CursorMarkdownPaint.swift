import SwiftUI
import UIKit

enum CursorMarkdownPaint {
    static let linkColor = NextingTheme.adaptiveUIColor(0x3B82F5, 0x9BBCF4)

    static func attributed(_ markdown: String, isStreaming: Bool) -> NSAttributedString {
        // Cursor uses the same transcript surface as the other agent modes.
        // Keep the full wire text for copy/history, but never hand an
        // unbounded reply to the renderer/CoreText on the main thread.
        // The production chat renderer (apps/ios/CursorDisplay) draws the body.
        let purpose: ChatCrashProofPolicy.Purpose = isStreaming ? .streaming : .transcript
        let layoutText = ChatCrashProofPolicy.layoutMarkdown(markdown, purpose: purpose)
        let source = PaperMarkdownRenderer.cursor.render(layoutText, isStreaming: isStreaming)
        let out = NSMutableAttributedString(attributedString: source)
        let full = NSRange(location: 0, length: out.length)
        out.enumerateAttribute(.link, in: full) { value, range, _ in
            guard value != nil else { return }
            out.addAttribute(.foregroundColor, value: linkColor, range: range)
            out.addAttribute(.underlineStyle, value: NSUnderlineStyle.single.rawValue, range: range)
        }
        return ChatPaperTypography.applying(out)
    }
}
