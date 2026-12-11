import Foundation

enum AgentFileTableDecoder {
    private static let maxColumns = 64

    struct TableDocument {
        let headers: [String]
        let rows: [[String]]
    }

    static func csv(at url: URL, maxRows: Int = 500, maxBytes: Int = 2_000_000) -> TableDocument? {
        guard maxRows > 0, maxBytes > 0 else { return nil }
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard var data = try? handle.read(upToCount: maxBytes), !data.isEmpty else {
            return nil
        }
        if data.starts(with: [0xEF, 0xBB, 0xBF]) {
            data = data.dropFirst(3)
        }
        guard var text = String(data: data, encoding: .utf8), !text.isEmpty else {
            return nil
        }
        if text.contains("\0") {
            text = text.replacingOccurrences(of: "\0", with: "")
        }
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        return parseCSVDocument(text, maxRows: maxRows)
    }

    static func markdown(from text: String, maxRows: Int = 200) -> TableDocument? {
        guard maxRows > 0, !text.isEmpty else { return nil }
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .map(String.init)
        var index = 0
        while index < lines.count {
            if let document = readMarkdownTable(lines, start: index, maxRows: maxRows) {
                return document
            }
            index += 1
        }
        return nil
    }

    static func isMarkdownTableRow(_ trimmed: String) -> Bool {
        guard trimmed.hasPrefix("|") else { return false }
        let pipes = trimmed.reduce(into: 0) { count, ch in
            if ch == "|" { count += 1 }
        }
        return pipes >= 2 && !markdownCells(trimmed).isEmpty
    }

    static func isMarkdownTableSeparator(_ trimmed: String) -> Bool {
        guard isMarkdownTableRow(trimmed) else { return false }
        let cells = markdownCells(trimmed)
        return !cells.isEmpty && cells.allSatisfy { cell in
            !cell.isEmpty && cell.contains("-") && cell.allSatisfy { "-: ".contains($0) }
        }
    }

    static func markdownCells(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") { trimmed.removeFirst() }
        if trimmed.hasSuffix("|") { trimmed.removeLast() }
        return trimmed.split(separator: "|", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func readMarkdownTable(
        _ lines: [String],
        start: Int,
        maxRows: Int
    ) -> TableDocument? {
        guard start + 1 < lines.count else { return nil }
        let headerLine = lines[start].trimmingCharacters(in: .whitespaces)
        let separatorLine = lines[start + 1].trimmingCharacters(in: .whitespaces)
        guard isMarkdownTableRow(headerLine),
              !isMarkdownTableSeparator(headerLine),
              isMarkdownTableSeparator(separatorLine) else {
            return nil
        }
        let headers = cappedColumns(markdownCells(headerLine))
        guard !headers.isEmpty, headers.contains(where: { !$0.isEmpty }) else {
            return nil
        }
        var rows: [[String]] = []
        var index = start + 2
        while index < lines.count, rows.count < maxRows {
            let trimmed = lines[index].trimmingCharacters(in: .whitespaces)
            guard isMarkdownTableRow(trimmed), !isMarkdownTableSeparator(trimmed) else {
                break
            }
            rows.append(cappedColumns(markdownCells(trimmed)))
            index += 1
        }
        return TableDocument(headers: headers, rows: rows)
    }

    private static func parseCSVDocument(_ text: String, maxRows: Int) -> TableDocument? {
        let records = parseCSVRecords(text, maxRecords: maxRows + 1)
        guard let header = records.first else { return nil }
        let headers = cappedColumns(header)
        guard !headers.isEmpty, headers.contains(where: { !$0.isEmpty }) else {
            return nil
        }
        let rows = records.dropFirst().map(cappedColumns)
        return TableDocument(headers: headers, rows: rows)
    }

    private static func cappedColumns(_ row: [String]) -> [String] {
        Array(row.prefix(maxColumns))
    }

    private static func parseCSVRecords(_ text: String, maxRecords: Int) -> [[String]] {
        var records: [[String]] = []
        var record: [String] = []
        var field = ""
        var inQuotes = false
        var index = text.startIndex

        func finishField() {
            record.append(field)
            field = ""
        }

        func finishRecord() {
            finishField()
            if record.count == 1, record[0].isEmpty {
                record.removeAll(keepingCapacity: true)
                return
            }
            records.append(record)
            record.removeAll(keepingCapacity: true)
        }

        while index < text.endIndex, records.count < maxRecords {
            let character = text[index]
            if inQuotes {
                if character == "\"" {
                    let next = text.index(after: index)
                    if next < text.endIndex, text[next] == "\"" {
                        field.append("\"")
                        index = text.index(after: next)
                        continue
                    }
                    inQuotes = false
                    index = next
                    continue
                }
                field.append(character)
                index = text.index(after: index)
                continue
            }

            switch character {
            case "\"":
                inQuotes = true
                index = text.index(after: index)
            case ",":
                finishField()
                index = text.index(after: index)
            case "\n":
                finishRecord()
                index = text.index(after: index)
            case "\r":
                let next = text.index(after: index)
                if next < text.endIndex, text[next] == "\n" {
                    index = next
                }
                finishRecord()
                index = text.index(after: index)
            default:
                field.append(character)
                index = text.index(after: index)
            }
        }

        if records.count < maxRecords, inQuotes || !field.isEmpty || !record.isEmpty {
            finishRecord()
        }
        return records
    }
}
