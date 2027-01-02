import UIKit

extension UIImage {
    /// Production maps a few names to Lucide assets; the open-source paper
    /// uses the matching SF Symbols.
    convenience init?(lucide name: String) {
        self.init(systemName: name)
    }
}

enum CCTranscriptText {
    static func stickyPreview(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }
}
