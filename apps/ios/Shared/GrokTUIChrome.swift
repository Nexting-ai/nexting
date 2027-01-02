import Foundation

enum GrokTUIChrome {
    static let thinkingTruncatedLines = 3
    /// Phone-width wrap for official `truncated_lines`. A single long
    /// paragraph still folds at 3 visual rows, not 3 raw newlines.
    static let thinkingWrapColumns = 40
    /// Phone-width wrap for TUI box tables. Official Grok wraps cells to
    /// the current viewport, then redraws the box — it never wraps a
    /// Mac-width rule across a phone line.
    static let tableWrapColumns = 40
    static let expandableIndicator = "›"
    static let toolBullet = "◆"
    static let promptPrefix = ">"
    static let thinkingHeader = "Thinking"
    static let collapsedAccent = "❙"
    static let promptMinLines = 2
    static let executeFirstLines = 2
    static let executeLastLines = 3
    static let hunkSeparator = "…"
}
