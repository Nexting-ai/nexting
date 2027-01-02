import Foundation

enum GrokPaperPagePolicy {
    static let charactersPerPage = 800
    static let linesPerPage = 30

    static func split(_ source: String) -> [String] {
        guard !source.isEmpty else { return [""] }
        var pages: [String] = []
        var start = source.startIndex
        var cursor = start
        var count = 0
        var lines = 0
        while cursor < source.endIndex {
            let character = source[cursor]
            cursor = source.index(after: cursor)
            count += 1
            if character == "\n" || character == "\r\n" { lines += 1 }
            if count == charactersPerPage || lines == linesPerPage {
                pages.append(String(source[start..<cursor]))
                start = cursor
                count = 0
                lines = 0
            }
        }
        if start < source.endIndex { pages.append(String(source[start...])) }
        return pages
    }
}
