import Foundation

/// Codex prose tables retain their source; preview limits never limit the document.
struct CodexTableDocument: Equatable {
    enum Alignment: Equatable { case left, center, right }
    let headers: [String]
    let rows: [[String]]
    let alignments: [Alignment]
    let markdown: String

    let columnCount: Int

    init(headers: [String], rows: [[String]], alignments: [Alignment], markdown: String) {
        self.headers = headers
        self.rows = rows
        self.alignments = alignments
        self.markdown = markdown
        self.columnCount = max(headers.count, rows.map(\.count).max() ?? 0)
    }

    static let previewRows = 4
    static let previewColumns = 6
    static let previewCharacters = 240
    static let pageCharacters = 1_200

    static func read(_ lines: [String], at start: Int) -> (document: Self, end: Int)? {
        guard start + 1 < lines.count, hasDelimiter(lines[start]) else { return nil }
        let headers = cells(lines[start])
        let rules = cells(lines[start + 1])
        guard !headers.isEmpty, headers.count == rules.count,
              rules.allSatisfy(isRule) else { return nil }
        var rows: [[String]] = []
        var end = start + 2
        while end < lines.count {
            let line = lines[end].trimmingCharacters(in: .whitespacesAndNewlines)
            guard !line.isEmpty, hasDelimiter(line),
                  !line.hasPrefix("```"), !line.hasPrefix("~~~") else { break }
            rows.append(cells(line))
            end += 1
        }
        let alignments: [Alignment] = rules.map {
            if $0.hasPrefix(":"), $0.hasSuffix(":") { return .center }
            return $0.hasSuffix(":") ? .right : .left
        }
        return (Self(headers: headers, rows: rows, alignments: alignments,
                     markdown: lines[start..<end].joined(separator: "\n")), end)
    }

    private static func isRule(_ value: String) -> Bool {
        var rule = value
        if rule.hasPrefix(":") { rule.removeFirst() }
        if rule.hasSuffix(":") { rule.removeLast() }
        return rule.count >= 3 && rule.allSatisfy { $0 == "-" }
    }

    static func hasDelimiter(_ line: String) -> Bool {
        var escaped = false
        for character in line {
            if character == "|", !escaped { return true }
            escaped = character == "\\" && !escaped
        }
        return false
    }

    /// Keep escaped pipes in the cell's Markdown for the inline renderer.
    static func cells(_ line: String) -> [String] {
        let text = line.trimmingCharacters(in: .whitespacesAndNewlines)
        var parts: [String] = []
        var field = ""
        var escaped = false
        var endsInDelimiter = false
        for character in text {
            if character == "|", !escaped {
                parts.append(field.trimmingCharacters(in: .whitespacesAndNewlines))
                field = ""
                endsInDelimiter = true
            } else {
                field.append(character)
                endsInDelimiter = false
            }
            escaped = character == "\\" && !escaped
        }
        parts.append(field.trimmingCharacters(in: .whitespacesAndNewlines))
        if text.hasPrefix("|"), !parts.isEmpty { parts.removeFirst() }
        if endsInDelimiter, !parts.isEmpty { parts.removeLast() }
        return parts
    }

    /// Bounded rendering, not storage. The visible ellipsis always accompanies
    /// an explicit full-table action. Character boundaries preserve emoji/CJK.
    static func preview(_ value: String) -> String {
        let prefix = value.prefix(previewCharacters + 1)
        return prefix.count > previewCharacters
            ? String(prefix.prefix(previewCharacters)) + "…" : value
    }

    static func pages(_ value: String) -> [String] {
        guard !value.isEmpty else { return [""] }
        var pages: [String] = []
        var start = value.startIndex
        while start < value.endIndex {
            let end = value.index(start, offsetBy: pageCharacters, limitedBy: value.endIndex) ?? value.endIndex
            pages.append(String(value[start..<end]))
            start = end
        }
        return pages
    }
}

/// Widths are supplied by the native text measurer at the selected type size.
/// No screen singleton, character-count columns or font shrinking.
enum CodexTableLayout {
    static func columns(natural: [Double], width: Double, fontSize: Double, forceGrid: Bool = false) -> [Double]? {
        guard !natural.isEmpty, width.isFinite, width > 0, fontSize > 0 else { return nil }
        let padding = 20.0
        let desired = natural.map { min(max($0, fontSize * 2), fontSize * 9) + padding }
        let total = desired.reduce(0, +)
        guard forceGrid || (natural.count <= 6 && total <= width) else { return nil }
        let extra = max(0, width - total) / Double(desired.count)
        return desired.map { $0 + extra }
    }
}


enum CodexMarkdownSegment: Equatable {
    case prose(String)
    case table(CodexTableDocument)
    case fence(language: String?, code: String)

    static func parse(_ source: String) -> [CodexMarkdownSegment] {
        let lines = source.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var out: [CodexMarkdownSegment] = []
        var prose: [String] = []
        var i = 0

        func flushProse() {
            let text = prose.joined(separator: "\n")
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                out.append(.prose(text))
            }
            prose.removeAll(keepingCapacity: true)
        }

        while i < lines.count {
            let trimmed = lines[i].trimmingCharacters(in: .whitespacesAndNewlines)
            if let marker = fenceMarker(trimmed) {
                flushProse()
                let lang = String(trimmed.dropFirst(marker.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                i += 1
                var body: [String] = []
                while i < lines.count {
                    let close = lines[i].trimmingCharacters(in: .whitespacesAndNewlines)
                    if close.hasPrefix(marker) {
                        i += 1
                        break
                    }
                    body.append(lines[i])
                    i += 1
                }
                out.append(.fence(
                    language: lang.isEmpty ? nil : lang,
                    code: body.joined(separator: "\n").trimmingCharacters(in: CharacterSet(charactersIn: "\n"))
                ))
                continue
            }
            if let table = CodexTableDocument.read(lines, at: i) {
                flushProse()
                out.append(.table(table.document))
                i = table.end
                continue
            }
            prose.append(lines[i])
            i += 1
        }
        flushProse()
        return out
    }


    private static func fenceMarker(_ trimmed: String) -> String? {
        if trimmed.hasPrefix("```") { return "```" }
        if trimmed.hasPrefix("~~~") { return "~~~" }
        return nil
    }
}

struct CodexStreamingMarkdownProjection: Equatable {
    let stablePrefix: String
    let mutableSuffix: String
    let mutableSuffixIsStructured: Bool
}

/// Keeps streaming Markdown append-only at the paper level. A closed block can
/// be parsed once and kept stable; the current open block remains a raw prose
/// tail until its structure is unambiguous. This avoids reparsing a growing
/// code fence, table, list, or formula on every token.
enum CodexStreamingMarkdownPolicy {
    static func project(_ source: String) -> CodexStreamingMarkdownProjection {
        guard !source.isEmpty else {
            return CodexStreamingMarkdownProjection(
                stablePrefix: "", mutableSuffix: "", mutableSuffixIsStructured: false)
        }

        let lines = source.components(separatedBy: "\n")
        var safeLineCount = 0
        var fenceMarker: String?
        var displayMath: String?
        var backtickOpen = false
        var dollarOpen = false
        var lineHasUnclosedLink = false

        for index in lines.indices {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)

            if let marker = fenceMarker {
                if trimmed.hasPrefix(marker) {
                    fenceMarker = nil
                    safeLineCount = index + 1
                }
                continue
            }

            if let delimiter = displayMath {
                if trimmed.contains(delimiter) {
                    displayMath = nil
                    safeLineCount = index + 1
                }
                continue
            }

            if let marker = fenceMarkerFor(trimmed) {
                fenceMarker = marker
                continue
            }

            if let delimiter = displayMathDelimiter(in: trimmed) {
                if hasClosingDisplayMath(in: trimmed, delimiter: delimiter) {
                    safeLineCount = index + 1
                } else {
                    displayMath = delimiter
                }
                continue
            }

            updateInlineState(
                line,
                backtickOpen: &backtickOpen,
                dollarOpen: &dollarOpen,
                lineHasUnclosedLink: &lineHasUnclosedLink)

            if trimmed.isEmpty,
               !backtickOpen,
               !dollarOpen,
               !lineHasUnclosedLink {
                safeLineCount = index + 1
            }
        }

        let stablePrefix: String
        let mutableSuffix: String
        if safeLineCount == 0 {
            stablePrefix = ""
            mutableSuffix = source
        } else if safeLineCount >= lines.count {
            stablePrefix = source
            mutableSuffix = ""
        } else {
            stablePrefix = lines.prefix(safeLineCount).joined(separator: "\n") + "\n"
            mutableSuffix = lines.dropFirst(safeLineCount).joined(separator: "\n")
        }
        return CodexStreamingMarkdownProjection(
            stablePrefix: stablePrefix,
            mutableSuffix: mutableSuffix,
            mutableSuffixIsStructured: hasOpenStructure(
                mutableSuffix,
                fenceOpen: fenceMarker != nil,
                mathOpen: displayMath != nil,
                inlineOpen: backtickOpen || dollarOpen || lineHasUnclosedLink))
    }

    private static func fenceMarkerFor(_ line: String) -> String? {
        if line.hasPrefix("```") { return "```" }
        if line.hasPrefix("~~~") { return "~~~" }
        return nil
    }

    private static func displayMathDelimiter(in line: String) -> String? {
        if line.hasPrefix("$$") { return "$$" }
        if line.hasPrefix("\\[") { return "\\]" }
        return nil
    }

    private static func hasClosingDisplayMath(in line: String, delimiter: String) -> Bool {
        guard let first = line.range(of: delimiter) else { return false }
        return line[first.upperBound...].range(of: delimiter) != nil
    }

    private static func updateInlineState(
        _ line: String,
        backtickOpen: inout Bool,
        dollarOpen: inout Bool,
        lineHasUnclosedLink: inout Bool
    ) {
        var escaped = false
        var openBrackets = lineHasUnclosedLink ? 1 : 0
        for character in line {
            if escaped {
                escaped = false
                continue
            }
            if character == "\\" {
                escaped = true
                continue
            }
            if character == "`" { backtickOpen.toggle() }
            if character == "$" { dollarOpen.toggle() }
            if character == "[" { openBrackets += 1 }
            if character == "]", openBrackets > 0 { openBrackets -= 1 }
        }
        lineHasUnclosedLink = openBrackets > 0
    }

    private static func hasOpenStructure(
        _ suffix: String,
        fenceOpen: Bool,
        mathOpen: Bool,
        inlineOpen: Bool
    ) -> Bool {
        guard !suffix.isEmpty else { return false }
        if fenceOpen || mathOpen || inlineOpen { return true }
        let lines = suffix.components(separatedBy: "\n")
        guard lines.count >= 2 else { return false }
        let first = lines[0].trimmingCharacters(in: .whitespacesAndNewlines)
        let second = lines[1].trimmingCharacters(in: .whitespacesAndNewlines)
        return first.contains("|") && second.contains("|") && second.contains("-")
    }
}

/// Stable, lossless text pieces. The same source offsets are used at every
/// font size, so a typography change never changes the identity of the ink.
/// Closed pieces never change when more characters arrive at the tail.
enum CodexPaperTextPages {
    static let charactersPerPage = 1600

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
            // Both limits are rendering budgets. Concatenating the pieces always
            // gives the exact original, including blank lines and emoji clusters.
            if count == charactersPerPage || lines == 80 {
                pages.append(String(source[start..<cursor]))
                start = cursor; count = 0; lines = 0
            }
        }
        if start < source.endIndex { pages.append(String(source[start...])) }
        return pages
    }

    static func prefetchCount<Heights: Sequence>(_ heights: Heights, viewportHeight: Double) -> Int
        where Heights.Element == Double {
        let budget = max(1, viewportHeight.isFinite ? viewportHeight : 1) * 2
        var total = 0.0
        var count = 0
        for height in heights {
            count += 1
            total += max(1, height.isFinite ? height : budget)
            if total >= budget { break }
        }
        return count
    }

    static func tiles(_ segments: [CodexMarkdownSegment]) -> [CodexMarkdownSegment] {
        segments.flatMap { segment in
            switch segment {
            case .prose(let text): return split(text).map(CodexMarkdownSegment.prose)
            case .fence, .table: return [segment] // Bounded previews open their complete readers.
            }
        }
    }
}
