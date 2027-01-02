import SwiftUI
import UIKit

enum GrokMarkdown {
    private static let bodySize: CGFloat = 15.5
    private static let codeSize: CGFloat = 13.5

    private static let cache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.countLimit = 300
        c.totalCostLimit = 8 * 1024 * 1024
        return c
    }()

    static func tableColumns(for width: CGFloat) -> Int {
        let font = ChatTextScalePolicy.currentLevel() == .standard
            ? UIFont.monospacedSystemFont(ofSize: codeSize, weight: .regular)
            : ChatPaperTypography.mono(codeSize)
        let dash = ("─" as NSString).size(withAttributes: [.font: font]).width
        return max(24, Int(floor(width / max(dash, 1))))
    }

    static func render(
        _ markdown: String,
        isStreaming: Bool,
        columns: Int = GrokTUIChrome.tableWrapColumns
    ) -> NSAttributedString {
        let prepared = GrokTUIMarkdown.prepare(markdown, columns: columns)
        let key = "\(isStreaming ? "1" : "0")\u{1}\(columns)\u{1}\(prepared)" as NSString
        if let hit = cache.object(forKey: key) { return ChatPaperTypography.applying(hit) }

        let source = MarkdownNSRenderer.render(prepared, isStreaming: isStreaming)
        let out = NSMutableAttributedString(attributedString: source)
        let full = NSRange(location: 0, length: out.length)

        out.enumerateAttributes(in: full) { attrs, range, _ in
            var replacement: [NSAttributedString.Key: Any] = [:]
            let isLink = attrs[.link] != nil
            let isCode = attrs[.backgroundColor] != nil

            if let font = attrs[.font] as? UIFont {
                replacement[.font] = mappedFont(from: font, isCode: isCode)
            } else {
                replacement[.font] = UIFont.systemFont(ofSize: bodySize, weight: .regular)
            }

            replacement[.foregroundColor] = isLink ? GrokTUITheme.uiLink : (isCode ? GrokTUITheme.uiCode : GrokTUITheme.uiText)
            if isLink {
                replacement[.underlineStyle] = NSUnderlineStyle.single.rawValue
            }
            if isCode {
                replacement[.backgroundColor] = GrokTUITheme.uiCodeBg
            }
            replacement[.paragraphStyle] = paragraphStyle(from: attrs[.paragraphStyle] as? NSParagraphStyle)
            out.addAttributes(replacement, range: range)
        }
        restyleBoxTables(out)

        if isStreaming {
            out.append(NSAttributedString(string: " ▌", attributes: [
                .font: UIFont.systemFont(ofSize: bodySize, weight: .regular),
                .foregroundColor: GrokTUITheme.uiMuted,
            ]))
        }

        let frozen = NSAttributedString(attributedString: out)
        cache.setObject(frozen, forKey: key)
        return ChatPaperTypography.applying(frozen)
    }

    static func purgeCachedRenders() {
        cache.removeAllObjects()
    }

    private static func mappedFont(from font: UIFont, isCode: Bool) -> UIFont {
        if isCode { return .monospacedSystemFont(ofSize: codeSize, weight: .regular) }
        let traits = font.fontDescriptor.symbolicTraits
        let weight: UIFont.Weight
        if traits.contains(.traitBold) {
            weight = font.pointSize >= 17 ? .semibold : .semibold
        } else {
            weight = .regular
        }
        let size: CGFloat
        if font.pointSize >= 18 { size = 20 }
        else if font.pointSize >= 17 { size = 18 }
        else if font.pointSize >= 15.5 { size = 16.5 }
        else { size = bodySize }
        let base = UIFont.systemFont(ofSize: size, weight: weight)
        guard traits.contains(.traitItalic),
              let desc = base.fontDescriptor.withSymbolicTraits(.traitItalic) else {
            return base
        }
        return UIFont(descriptor: desc, size: size)
    }

    private static func paragraphStyle(from source: NSParagraphStyle?) -> NSParagraphStyle {
        let para = (source?.mutableCopy() as? NSMutableParagraphStyle) ?? NSMutableParagraphStyle()
        para.lineSpacing = max(para.lineSpacing, 3.5)
        para.paragraphSpacing = max(para.paragraphSpacing, 8)
        return para
    }

    private static func restyleBoxTables(_ out: NSMutableAttributedString) {
        let text = out.string as NSString
        var location = 0
        let box = CharacterSet(charactersIn: "┌┬┐├┼┤└┴┘│")
        while location < text.length {
            let range = text.lineRange(for: NSRange(location: location, length: 0))
            let line = text.substring(with: range)
            if let first = line.unicodeScalars.first, box.contains(first) {
                let para = NSMutableParagraphStyle()
                para.lineSpacing = 0
                para.paragraphSpacing = 0
                para.lineBreakMode = .byClipping
                out.addAttributes([
                    .font: UIFont.monospacedSystemFont(ofSize: codeSize, weight: .regular),
                    .foregroundColor: GrokTUITheme.uiText,
                    .paragraphStyle: para,
                ], range: range)
            }
            location = range.location + range.length
        }
    }
}
