import Foundation

/// Send identifiers are metadata. Remove them from the visible message.
enum NextingSendMarker {
    private static let pattern = try! NSRegularExpression(
        pattern: #"<!--\s*nexting-send:([A-Za-z0-9-]+)\s*-->"#
    )

    /// A quoted message may contain other markers. Only the final one
    /// can identify the send that produced this entry.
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
