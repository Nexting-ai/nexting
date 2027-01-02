import UIKit

// Small production helpers the Claude Code paper calls. Copied without the
// production app's account, media-host and preview controllers.

extension UIImage {
    /// Production maps a few names to Lucide assets; the open-source paper
    /// uses the matching SF Symbols.
    convenience init?(lucide name: String) {
        self.init(systemName: name)
    }
}

@MainActor
private enum NextingBorderAssociation {
    static var key: UInt8 = 0
}

extension UIView {
    /// A layer holds a resolved CGColor, so refresh it when its owner changes traits.
    func nextingBorderColor(_ color: UIColor) {
        if objc_getAssociatedObject(self, &NextingBorderAssociation.key) == nil {
            registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: UIView, _: UITraitCollection) in
                guard let color = objc_getAssociatedObject(view, &NextingBorderAssociation.key) as? UIColor else { return }
                view.layer.borderColor = color.resolvedColor(with: view.traitCollection).cgColor
            }
        }
        objc_setAssociatedObject(self, &NextingBorderAssociation.key, color, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        layer.borderColor = color.resolvedColor(with: traitCollection).cgColor
    }
}

enum CCTranscriptText {
    static func stickyPreview(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }
}

/// Production phones append this marker to the text they send so the committed
/// copy can settle the outbox. The open-source app does not add it, but a
/// conversation also used from the production app may contain it.
enum NextingSendMarker {
    private static let pattern = try! NSRegularExpression(
        pattern: #"<!--\s*nexting-send:([A-Za-z0-9-]+)\s*-->"#
    )

    /// composePayload appends the send identity last. Quoted text can itself
    /// contain an older marker and must never acknowledge that older send.
    static func trailingId(in text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasSuffix("-->"), let start = trimmed.range(of: "<!--", options: .backwards)?.lowerBound else { return nil }
        let suffix = NSRange(start..., in: trimmed)
        guard let match = pattern.firstMatch(in: trimmed, range: suffix),
              match.range == suffix, let id = Range(match.range(at: 1), in: trimmed) else { return nil }
        return String(trimmed[id])
    }

    static func strip(_ text: String) -> String {
        let range = NSRange(text.startIndex..., in: text)
        let stripped = pattern.stringByReplacingMatches(
            in: text, range: range, withTemplate: ""
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        return stripped
    }
}
