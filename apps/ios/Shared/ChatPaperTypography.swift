import SwiftUI
import UIKit

enum ChatPaperTypography {
    static func pointSize(
        _ base: CGFloat,
        level: ChatTextScalePolicy.Level = ChatTextScalePolicy.currentLevel()
    ) -> CGFloat {
        CGFloat(ChatTextScalePolicy.scaled(Double(base), level: level))
    }

    /// Type-adjacent layout on the conversation paper.
    /// Same rounded 1.18 / 1.35 multiplier as `pointSize`.
    static func spacing(
        _ base: CGFloat,
        level: ChatTextScalePolicy.Level = ChatTextScalePolicy.currentLevel()
    ) -> CGFloat {
        pointSize(base, level: level)
    }

    static func insets(_ base: UIEdgeInsets) -> UIEdgeInsets {
        UIEdgeInsets(
            top: spacing(base.top),
            left: spacing(base.left),
            bottom: spacing(base.bottom),
            right: spacing(base.right)
        )
    }

    static func insets(
        top: CGFloat,
        leading: CGFloat,
        bottom: CGFloat,
        trailing: CGFloat
    ) -> NSDirectionalEdgeInsets {
        NSDirectionalEdgeInsets(
            top: spacing(top),
            leading: spacing(leading),
            bottom: spacing(bottom),
            trailing: spacing(trailing)
        )
    }

    static func applyFlowSpacing(
        _ layout: UICollectionViewFlowLayout?,
        lineSpacing: CGFloat,
        sectionInset: UIEdgeInsets
    ) {
        guard ChatTextScalePolicy.Surfaces.paperSpacing else { return }
        guard let layout else { return }
        layout.minimumLineSpacing = spacing(lineSpacing)
        layout.sectionInset = insets(sectionInset)
    }

    static func system(
        _ base: CGFloat,
        weight: UIFont.Weight = .regular
    ) -> UIFont {
        .systemFont(ofSize: pointSize(base), weight: weight)
    }

    static func mono(
        _ base: CGFloat,
        weight: UIFont.Weight = .regular
    ) -> UIFont {
        .monospacedSystemFont(ofSize: pointSize(base), weight: weight)
    }

    static func italic(_ base: CGFloat) -> UIFont {
        .italicSystemFont(ofSize: pointSize(base))
    }

    /// Monospace italic (monospaced system fonts have no native italic —
    /// synthesize the slant via the symbolic-traits descriptor), scaled by
    /// the in-app level.
    static func monoItalic(_ base: CGFloat) -> UIFont {
        let font = mono(base)
        if let desc = font.fontDescriptor.withSymbolicTraits(.traitItalic) {
            return UIFont(descriptor: desc, size: font.pointSize)
        }
        return font
    }

    static func applying(_ source: NSAttributedString) -> NSAttributedString {
        let level = ChatTextScalePolicy.currentLevel()
        if level == .standard { return source }
        let length = source.length
        guard length > 0 else { return source }
        let out = NSMutableAttributedString(attributedString: source)
        let full = NSRange(location: 0, length: length)
        out.enumerateAttribute(.font, in: full) { value, range, _ in
            guard let font = value as? UIFont else { return }
            out.addAttribute(
                .font,
                value: font.withSize(pointSize(font.pointSize, level: level)),
                range: range
            )
        }
        out.enumerateAttribute(.paragraphStyle, in: full) { value, range, _ in
            guard let para = (value as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle
            else { return }
            para.lineSpacing = pointSize(para.lineSpacing, level: level)
            para.paragraphSpacing = pointSize(para.paragraphSpacing, level: level)
            if para.minimumLineHeight > 0 {
                para.minimumLineHeight = pointSize(para.minimumLineHeight, level: level)
            }
            if para.maximumLineHeight > 0 {
                para.maximumLineHeight = pointSize(para.maximumLineHeight, level: level)
            }
            // Hanging indents and tab stops are point metrics too: bullets,
            // quote bars, and table columns must move with the glyphs.
            para.headIndent = pointSize(para.headIndent, level: level)
            para.firstLineHeadIndent = pointSize(para.firstLineHeadIndent, level: level)
            para.tailIndent = pointSize(para.tailIndent, level: level)
            if !para.tabStops.isEmpty {
                para.tabStops = para.tabStops.map {
                    NSTextTab(
                        textAlignment: $0.alignment,
                        location: pointSize($0.location, level: level),
                        options: $0.options
                    )
                }
            }
            para.defaultTabInterval = pointSize(para.defaultTabInterval, level: level)
            out.addAttribute(.paragraphStyle, value: para, range: range)
        }
        return out
    }
}
