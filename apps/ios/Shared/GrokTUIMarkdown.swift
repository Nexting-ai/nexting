import Foundation

enum GrokTUIMarkdown {
    static func prepare(_ markdown: String, columns: Int = GrokTUIChrome.tableWrapColumns) -> String {
        renderTables(markdown, columns: columns)
    }

    static func displayWidth(_ text: String) -> Int {
        text.reduce(0) { $0 + (isWide($1) ? 2 : 1) }
    }

    static func thinkingPreview(
        _ text: String,
        lines: Int = GrokTUIChrome.thinkingTruncatedLines,
        columns: Int = GrokTUIChrome.thinkingWrapColumns
    ) -> (shown: String, truncated: Bool) {
        guard lines > 0 else { return ("", true) }
        // Height-cache keys and visible rows both request this preview during
        // layout. Stop as soon as another visual line is proven; splitting
        // the entire hidden thought makes each layout pass scan megabytes.
        let limit = max(columns, 1)
        var shown: [String] = []
        var current = ""
        var width = 0
        for character in text {
            if character.isNewline {
                shown.append(current)
                if shown.count == lines { return (shown.joined(separator: "\n"), true) }
                current = ""
                width = 0
                continue
            }
            let nextWidth = isWide(character) ? 2 : 1
            if width + nextWidth > limit && !current.isEmpty {
                shown.append(current)
                if shown.count == lines { return (shown.joined(separator: "\n"), true) }
                current = ""
                width = 0
            }
            current.append(character)
            width += nextWidth
        }
        return (text, false)
    }

    static func visualLineCount(
        _ text: String,
        columns: Int = GrokTUIChrome.thinkingWrapColumns
    ) -> Int {
        visualLines(text, columns: columns).count
    }

    static func visualLines(_ text: String, columns: Int) -> [String] {
        let raw = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .map(String.init)
        if raw.isEmpty { return [""] }
        return raw.flatMap { wrapLine($0, columns: max(columns, 1)) }
    }

    private static func wrapLine(_ line: String, columns: Int) -> [String] {
        if line.isEmpty { return [""] }
        var rows: [String] = []
        var current = ""
        var width = 0
        for ch in line {
            let w = isWide(ch) ? 2 : 1
            if width + w > columns && !current.isEmpty {
                rows.append(current)
                current = String(ch)
                width = w
            } else {
                current.append(ch)
                width += w
            }
        }
        if !current.isEmpty { rows.append(current) }
        return rows
    }

    private static func isWide(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first else { return false }
        return scalar.value >= 0x2E80
    }

    static func renderTables(
        _ markdown: String,
        columns: Int = GrokTUIChrome.tableWrapColumns
    ) -> String {
        let lines = markdown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .map(String.init)
        var out: [String] = []
        var i = 0
        while i < lines.count {
            if let table = readTable(lines, start: i) {
                out.append(boxTable(table.rows, columns: max(columns, 8)))
                i = table.end
            } else {
                out.append(lines[i])
                i += 1
            }
        }
        return out.joined(separator: "\n")
    }

    private static func readTable(_ lines: [String], start: Int) -> (rows: [[String]], end: Int)? {
        guard start + 1 < lines.count,
              isTableRow(lines[start]),
              isSeparator(lines[start + 1]) else { return nil }
        var rows: [[String]] = [cells(lines[start])]
        var i = start + 2
        while i < lines.count, isTableRow(lines[i]), !isSeparator(lines[i]) {
            rows.append(cells(lines[i]))
            i += 1
        }
        return (rows, i)
    }

    private static func isTableRow(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        return t.contains("|") && t.filter { $0 == "|" }.count >= 2
    }

    private static func isSeparator(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.contains("|") else { return false }
        let body = t.replacingOccurrences(of: "|", with: "")
            .replacingOccurrences(of: "-", with: "")
            .replacingOccurrences(of: ":", with: "")
            .replacingOccurrences(of: " ", with: "")
        return body.isEmpty
    }

    private static func cells(_ line: String) -> [String] {
        var parts = line.split(separator: "|", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
        if parts.first == "" { parts.removeFirst() }
        if parts.last == "" { parts.removeLast() }
        return parts
    }

    private static func boxTable(_ rows: [[String]], columns: Int) -> String {
        let cols = rows.map(\.count).max() ?? 0
        guard cols > 0 else { return "" }
        func cell(_ row: [String], _ c: Int) -> String {
            row.indices.contains(c) ? row[c] : ""
        }
        // "│ " + cells + " │ " between + " │"  =>  sum(widths) + 3*cols + 1
        let chrome = 3 * cols + 1
        let inner = max(cols, columns - chrome)
        let natural = (0..<cols).map { c in
            max(1, rows.map { displayWidth(cell($0, c)) }.max() ?? 1)
        }
        let widths = columnWidths(natural: natural, inner: inner)
        func pad(_ text: String, _ width: Int) -> String {
            let extra = max(0, width - displayWidth(text))
            return extra == 0 ? text : text + String(repeating: " ", count: extra)
        }
        func rule(_ left: String, _ mid: String, _ right: String) -> String {
            left + widths.map { String(repeating: "─", count: $0 + 2) }.joined(separator: mid) + right
        }
        let wrapped = rows.map { row in
            (0..<cols).map { c in wrapLine(cell(row, c), columns: widths[c]) }
        }
        var lines: [String] = [rule("┌", "┬", "┐")]
        for (index, wrappedRow) in wrapped.enumerated() {
            let height = wrappedRow.map(\.count).max() ?? 1
            for y in 0..<height {
                let parts = (0..<cols).map { c in
                    let pieces = wrappedRow[c]
                    return pad(y < pieces.count ? pieces[y] : "", widths[c])
                }
                lines.append("│ " + parts.joined(separator: " │ ") + " │")
            }
            if index == 0, wrapped.count > 1 {
                lines.append(rule("├", "┼", "┤"))
            }
        }
        lines.append(rule("└", "┴", "┘"))
        return lines.joined(separator: "\n")
    }

    /// Fair-share columns: nothing wider than `inner/n` until leftover
    /// goes to the naturally longest cell. Short columns keep a readable
    /// floor so a Mac-width table still looks like the TUI on a phone.
    private static func columnWidths(natural: [Int], inner: Int) -> [Int] {
        let n = natural.count
        guard n > 0 else { return [] }
        let floor = inner >= 4 * n ? 4 : (inner >= 2 * n ? 2 : 1)
        let fair = max(floor, inner / n)
        var widths = natural.map { min($0, max(floor, fair)) }
        var overflow = widths.reduce(0, +) - inner
        while overflow > 0 {
            guard let i = widths.indices.max(by: { widths[$0] < widths[$1] }),
                  widths[i] > floor else { break }
            widths[i] -= 1
            overflow -= 1
        }
        let leftover = inner - widths.reduce(0, +)
        if leftover > 0, let i = natural.indices.max(by: { natural[$0] < natural[$1] }) {
            let give = min(leftover, max(0, natural[i] - widths[i]))
            widths[i] += give
        }
        return widths
    }
}
