import Foundation

/// Shared paint-tick rules for agent papers (CC first; Codex already splits
/// chrome the same way). Token / spinner updates must not relayout the
/// transcript. First paint must not Auto Layout every committed row.
enum AgentTranscriptPaintPolicy {
    static let newestExactPrefetch = 16
    static let paperCoalesceMs = 50
    static let hitchFrameMs = 16
    static let hitchWarnMs = 100
    /// Off-screen placeholder only. Exact measure still uses
    /// `ChatCrashProofPolicy.maxCellHeight` (2400). A 240-row paper of 2400pt
    /// estimates is a viewport of blank and a watchdog kill on enter.
    static let maxEstimatedHeight: Double = 96
    static let collapsedToolLines = 3
    static let collapsedUserLines = 12
    static let collapsedToolChars = 240

    enum Tick: String, Equatable {
        case skip
        case chromeOnly
        case paper
    }

    enum HitchBand: String, Equatable {
        case none
        case frame
        case warn
    }

    enum RowKind: String, Equatable {
        case user
        case assistant
        case thinking
        case toolUse
        case toolResult
        case image
        case system
        case voicePending
        case working
        case prompt
        case ask
        case historyStatus
    }

    struct PaperFingerprint: Equatable {
        var ids: [String]
        var rowSigs: [Int]
        var working: Bool
        var promptId: String?
        var askId: String?
        var history: String?
    }

    struct ChromeFingerprint: Equatable {
        var tokens: Int?
        var startedAtMs: Int?
        var activity: String?
        var tip: String?
    }

    static func tick(
        previousPaper: PaperFingerprint?,
        nextPaper: PaperFingerprint,
        previousChrome: ChromeFingerprint?,
        nextChrome: ChromeFingerprint
    ) -> Tick {
        if previousPaper == nextPaper {
            return previousChrome == nextChrome ? .skip : .chromeOnly
        }
        return .paper
    }

    static func shouldExactMeasure(
        reversedIndex: Int,
        visibleLowerBound: Int?,
        visibleUpperBound: Int?,
        prefetchNewest: Int = newestExactPrefetch
    ) -> Bool {
        guard reversedIndex >= 0 else { return false }
        if reversedIndex < prefetchNewest { return true }
        if let lo = visibleLowerBound, let hi = visibleUpperBound, hi > lo {
            let pad = 2
            return reversedIndex >= max(0, lo - pad) && reversedIndex < hi + pad
        }
        return false
    }

    /// A forced refresh may prepare an offscreen view, but never while suspended.
    static func shouldFlushPaper(
        isOnScreen: Bool, inBackground: Bool = false, force: Bool = false
    ) -> Bool {
        !inBackground && (isOnScreen || force)
    }

    /// Placeholder geometry only; never truncate the text supplied to a cell.
    /// Bound the scan as well as Auto Layout work for large offscreen messages.
    static func estimatedTextHeight(_ text: String, width: Double) -> Double {
        let sample = String(String.UnicodeScalarView(text.unicodeScalars.prefix(1024)))
        let safeWidth = width.isFinite ? min(max(width, 1), 4096) : 390
        let charactersPerLine = max(12, Int(safeWidth / 16))
        let wrappedLines = sample.split(separator: "\n", omittingEmptySubsequences: false)
            .reduce(0) { $0 + max(1, ($1.count + charactersPerLine - 1) / charactersPerLine) }
        return min(maxEstimatedHeight, 32 + Double(wrappedLines) * 22)
    }

    static func hitchBand(ms: Int) -> HitchBand {
        if ms > hitchWarnMs { return .warn }
        if ms > hitchFrameMs { return .frame }
        return .none
    }

    static func lineCount(_ text: String) -> Int {
        if text.isEmpty { return 1 }
        var n = 1
        for b in text.utf8 where b == 10 { n += 1 }
        return n
    }

    static func rowSig(
        id: String,
        kind: String,
        text: String,
        running: Bool,
        streaming: Bool,
        failed: Bool,
        extra: String = ""
    ) -> Int {
        // Do not walk a 100k tool blob — a fingerprint pass that hashed every
        // character would itself hitch. Length + ends catch streaming growth
        // and poll no-ops; a same-length middle edit is not a CC/Codex path.
        var hasher = Hasher()
        hasher.combine(id)
        hasher.combine(kind)
        hasher.combine(text.utf8.count)
        hasher.combine(fnvEnds(text))
        hasher.combine(running)
        hasher.combine(streaming)
        hasher.combine(failed)
        hasher.combine(extra)
        return hasher.finalize()
    }

    private static func fnvEnds(_ text: String) -> Int {
        let bytes = text.utf8
        var hash = 2166136261
        for b in bytes.prefix(80) { hash ^= Int(b); hash &*= 16777619 }
        for b in bytes.suffix(80) { hash ^= Int(b); hash &*= 16777619 }
        return hash
    }

    static func estimatedHeight(
        kind: RowKind,
        lineCount: Int,
        charCount: Int,
        expanded: Bool
    ) -> Double {
        let lines = max(lineCount, 1)
        let height: Double
        switch kind {
        case .working:
            height = 28
        case .prompt:
            height = 56
        case .ask:
            height = 120
        case .historyStatus:
            height = 36
        case .voicePending:
            height = 44
        case .image:
            height = 180
        case .system:
            height = 8 + Double(min(lines, 6)) * 16
        case .toolUse:
            height = expanded ? 22 + Double(lines) * 16 : 28
        case .toolResult:
            let shown = expanded ? lines : min(lines, collapsedToolLines)
            let disclosure = (!expanded && (lines > collapsedToolLines || charCount > collapsedToolChars))
                || expanded
            height = 8 + Double(shown) * 16 + (disclosure ? 20 : 0)
        case .thinking:
            height = expanded ? 24 + Double(lines) * 18 : 24
        case .user:
            let shown = expanded ? lines : min(lines, collapsedUserLines)
            height = 24 + Double(shown) * 18
        case .assistant:
            height = 16 + Double(min(lines, 80)) * 18
        }
        guard height.isFinite, height > 0 else { return 1 }
        return min(height, maxEstimatedHeight)
    }
}
