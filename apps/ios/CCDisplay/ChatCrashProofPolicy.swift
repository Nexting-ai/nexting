import Foundation

/// Crash-proof bounds for transcript layout.
/// Foundation only so a `swiftc` check can lock the caps without the simulator.
///
/// Home already clips before `Text`. One chat path did not: a huge
/// agent reply was parsed, highlighted, and Auto Layout-measured as one
/// unbounded UITextView on the main thread (streaming re-measured every tick).
/// That is a watchdog / CoreText / JSCore kill. Copy/export keep the original.
enum ChatCrashProofPolicy {
    static let maxTranscriptChars = 12_000
    static let maxTranscriptLines = 240
    static let maxStreamingChars = 4_000
    static let maxStreamingLines = 80
    static let maxDocumentChars = 80_000
    static let maxDocumentLines = 2_000
    static let maxCellHeight: Double = 2_400
    static let maxCodeHighlightChars = 4_000
    static let maxMathChars = 400

    enum Purpose: String {
        case transcript
        case streaming
        case document
    }

    static func sanitize(_ s: String) -> String {
        guard s.contains("\0") else { return s }
        return s.replacingOccurrences(of: "\0", with: "")
    }

    static func clip(_ s: String, maxChars: Int, maxLines: Int) -> String {
        var out = s
        if out.count > maxChars {
            out = String(out.prefix(maxChars)) + " …"
        }
        let lines = out.split(separator: "\n", omittingEmptySubsequences: false)
        if lines.count > maxLines {
            out = lines.prefix(maxLines).joined(separator: "\n") + " …"
        }
        return out
    }

    static func layoutMarkdown(_ s: String, purpose: Purpose) -> String {
        let clean = sanitize(s)
        switch purpose {
        case .transcript:
            return clip(clean, maxChars: maxTranscriptChars, maxLines: maxTranscriptLines)
        case .streaming:
            return clip(clean, maxChars: maxStreamingChars, maxLines: maxStreamingLines)
        case .document:
            return clip(clean, maxChars: maxDocumentChars, maxLines: maxDocumentLines)
        }
    }

    static func boundedHeight(
        _ raw: Double,
        level: ChatTextScalePolicy.Level = ChatTextScalePolicy.currentLevel()
    ) -> Double {
        guard raw.isFinite, raw > 0 else { return 1 }
        // The cap bounds the base layout; the in-app 标准/大/超大 multiplier
        // raises it so an extra-large paper is not clipped earlier than a
        // standard one showing the same message.
        let cap = ChatTextScalePolicy.scaled(maxCellHeight, level: level)
        return min(raw, cap)
    }

    /// One paper row's share of a long reply. Each row stays well inside the
    /// streaming/transcript/height caps above, so a long answer is painted in
    /// full as consecutive rows instead of being silently cut by those caps.
    static let replyChunkChars = 1_200
    static let replyChunkLines = 40

    /// Splits at paragraph boundaries. A fenced code block or a table is never
    /// split; an oversized paragraph splits by line, an oversized line by length.
    /// Greedy from the start, so a growing streaming reply keeps earlier chunks.
    static func replyChunks(_ text: String) -> [String] {
        guard text.count > replyChunkChars || text.split(separator: "\n", omittingEmptySubsequences: false).count > replyChunkLines
        else { return [text] }
        var blocks: [(text: String, atomic: Bool)] = []
        var current: [String] = []
        var inFence = false
        func flush(atomic: Bool = false) {
            if !current.isEmpty { blocks.append((current.joined(separator: "\n"), atomic)) }
            current = []
        }
        for line in text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                if inFence { current.append(line); flush(atomic: true); inFence = false; continue }
                flush(); inFence = true; current.append(line); continue
            }
            if inFence { current.append(line); continue }
            if trimmed.isEmpty { flush(); continue }
            current.append(line)
        }
        flush(atomic: inFence)

        var chunks: [String] = []
        var chunk = ""
        func lineCount(_ s: String) -> Int { s.split(separator: "\n", omittingEmptySubsequences: false).count }
        func fits(_ s: String) -> Bool { s.count <= replyChunkChars && lineCount(s) <= replyChunkLines }
        func emit() { if !chunk.isEmpty { chunks.append(chunk); chunk = "" } }
        func add(_ piece: String) {
            let joined = chunk.isEmpty ? piece : chunk + "\n\n" + piece
            if fits(joined) { chunk = joined } else { emit(); chunk = piece }
        }
        for block in blocks {
            let table = block.text.trimmingCharacters(in: .whitespaces).hasPrefix("|")
            if fits(block.text) || block.atomic || table { add(block.text); continue }
            var lines: [String] = []
            for line in block.text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) {
                var rest = Substring(line)
                while rest.count > replyChunkChars {
                    lines.append(String(rest.prefix(replyChunkChars)))
                    rest = rest.dropFirst(replyChunkChars)
                }
                lines.append(String(rest))
            }
            var part = ""
            for line in lines {
                let joined = part.isEmpty ? line : part + "\n" + line
                if fits(joined) { part = joined } else { if !part.isEmpty { add(part) }; part = line }
            }
            if !part.isEmpty { add(part) }
        }
        emit()
        return chunks.isEmpty ? [text] : chunks
    }

    static func shouldHighlightCode(_ code: String) -> Bool {
        code.count <= maxCodeHighlightChars
    }

    static func shouldRenderMath(_ latex: String) -> Bool {
        latex.count <= maxMathChars
    }

    /// In-process cache key. Never the full markdown — a 100 KB
    /// reply as an NSCache key is itself a memory spike.
    static func cacheKey(
        _ text: String,
        streaming: Bool,
        purpose: Purpose
    ) -> String {
        var hasher = Hasher()
        hasher.combine(text)
        hasher.combine(streaming)
        hasher.combine(purpose.rawValue)
        let prefix = String(text.prefix(48))
        return "\(streaming ? 1 : 0)|\(purpose.rawValue)|\(text.count)|\(hasher.finalize())|\(prefix)"
    }
}
