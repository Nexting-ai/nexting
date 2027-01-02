import Foundation

enum NextingChatSessionPolicy {
    static func clipTitle(_ text: String, max: Int = 40) -> String {
        let oneLine = text.split { $0.isNewline || $0.isWhitespace }
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if oneLine.isEmpty { return "" }
        if oneLine.count <= max { return oneLine }
        return String(oneLine.prefix(max)).trimmingCharacters(in: .whitespaces) + "…"
    }
}
