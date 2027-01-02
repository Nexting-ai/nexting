// Table controls and accessibility descriptions use the same row and column coordinates.

extension L10n {
    enum CodexTable {
        static func column(_ n: Int) -> String { L10n.isZh ? "第 \(n) 列" : "Column \(n)" }
        static var compare: String { L10n.isZh ? "表格对照" : "Compare" }
        static var copied: String { L10n.isZh ? "已复制完整表格" : "Complete table copied" }
        static var copy: String { L10n.isZh ? "复制完整表格" : "Copy complete table" }
        static func field(_ row: Int, _ header: String, continuation: Bool) -> String {
            let label = L10n.isZh ? "第 \(row) 行 · \(header)" : "Row \(row) · \(header)"
            return continuation ? label + (L10n.isZh ? "（续）" : " (continued)") : label
        }
        static func header(_ column: Int, continuation: Bool) -> String {
            let label = L10n.isZh ? "表头 · 第 \(column) 列" : "Header · column \(column)"
            return continuation ? label + (L10n.isZh ? "（续）" : " (continued)") : label
        }
        static var open: String { L10n.isZh ? "展开表格" : "Open table" }
        static func preview(_ shown: Int, _ rows: Int, _ columns: Int) -> String {
            L10n.isZh ? "预览前 \(shown) 行 · 查看全部 \(rows) 行、\(columns) 列" : "Preview: \(shown) rows · Open all \(rows) rows, \(columns) columns"
        }
        static var read: String { L10n.isZh ? "逐条阅读" : "Read" }
        static func readRow(_ n: Int) -> String { L10n.isZh ? "阅读第 \(n) 行全文" : "Read full row \(n)" }
        static var snapshot: String { L10n.isZh ? "表格 · 打开时的内容" : "Table · snapshot at opening" }
        static var title: String { L10n.isZh ? "表格" : "Table" }
    }
}
