import Foundation

/// Reduce a caption and its attachment strip together. This never loads
/// anything. The reader decides which links to keep or turn into images.
enum GrokAttachmentPresentation {
    static func visibleCaption<Item>(
        _ text: String, media: [Item]?, mimeType: KeyPath<Item, String?>,
        isLoopback: (URL) -> Bool
    ) -> String {
        let stripShowsFiles = media?.contains { !($0[keyPath: mimeType] ?? "image/").hasPrefix("image/") } == true
        return GrokSendDeliveryPolicy.stripAttachmentMarkup(text, keepFileNames: !stripShowsFiles) { target in
            guard let url = URL(string: target) else { return false }
            return isLoopback(url)
        }
    }

    static func resolved<Item>(_ media: [Item]?, fallback: @autoclosure () -> [Item]) -> [Item] {
        if let media, !media.isEmpty { return media }
        return fallback()
    }

    static func markdownImages<Item>(_ text: String, makeImage: (String) -> Item?) -> [Item] {
        let regex = try? NSRegularExpression(pattern: #"!\[[^\]]*\]\(([^)]+)\)"#)
        let range = NSRange(text.startIndex..., in: text)
        let matches = regex?.matches(in: text, range: range) ?? []
        return matches.compactMap { match in
            guard match.numberOfRanges > 1,
                  let urlRange = Range(match.range(at: 1), in: text)
            else { return nil }
            return makeImage(String(text[urlRange]))
        }
    }
}
