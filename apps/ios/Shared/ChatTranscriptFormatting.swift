import Foundation

enum ChatTranscriptFormatting {
    /// "↓ 1.2k tokens · 19s" — real numbers from the transcript.
    static func statsLine(tokens: Int?, started: Date?, finished: Date?) -> String? {
        var parts: [String] = []
        if let n = tokens {
            parts.append(n >= 1000 ? String(format: "↓ %.1fk tokens", Double(n) / 1000) : "↓ \(n) tokens")
        }
        if let a = started, let b = finished {
            let secs = Int(b.timeIntervalSince(a).rounded())
            if secs > 0 { parts.append("\(secs)s") }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    static func compactedText(tokens: String?, items: Int?, isZh: Bool) -> String {
        var parts: [String] = []
        if let tokens { parts.append(tokens) }
        if let items {
            parts.append(isZh ? "\(items) 条上下文" : "\(items) history items")
        }
        let base = isZh ? "Codex 已压缩上下文" : "Codex compacted context"
        return parts.isEmpty ? base : "\(base) · \(parts.joined(separator: " · "))"
    }
}
