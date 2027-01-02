import UIKit

// Render scheduling, caching and code actions belong to the transcript host.
extension CCMarkdownNSRenderer {
    // MARK: - Rendered cache

    private static let cache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.countLimit = 300
        c.totalCostLimit = 12 * 1024 * 1024
        return c
    }()

    private static let highlighter = PaperCodeHighlighter()

    /// Builds Highlightr (a JavaScriptCore context plus ~1 MB of highlight.js;
    /// 0.5–1.3 s cold on the simulator) off the main thread at launch, so the
    /// first code block a chat paints never pays for it on the main thread.
    /// Repeat calls only touch the already-built static.
    static func warmHighlighterInBackground() {
        DispatchQueue.global(qos: .userInitiated).async { _ = highlighter }
    }

    /// Custom URL scheme for code block copy actions in transcript text views.
    static let codeCopyScheme = "agentcontrol-copy"

    /// Box so `[RenderedSegment]` (a Swift enum array) can live in an NSCache.
    private final class SegmentBox {
        let segs: [RenderedSegment]
        init(_ segs: [RenderedSegment]) { self.segs = segs }
    }

    /// Segmented results are re-derived on every cell configure AND every
    /// offscreen size pass — twice per frame for a streaming table. Cache them
    /// (keyed by text + streaming flag) so a finished message renders once and a
    /// growing one only re-parses when its text actually changes.
    private static let segmentCache: NSCache<NSString, SegmentBox> = {
        let c = NSCache<NSString, SegmentBox>()
        c.countLimit = 300
        return c
    }()

    /// Parse markdown into text and table segments. Tables are returned as raw
    /// row data so the caller can render them with proper word-wrapping UILabels
    /// instead of truncating tab-stop NSAttributedString.
    static func transcriptSegments(_ markdown: String, isStreaming: Bool = false) -> [RenderedSegment] {
        let purpose: ChatCrashProofPolicy.Purpose = isStreaming ? .streaming : .transcript
        let prepared = ChatCrashProofPolicy.layoutMarkdown(markdown, purpose: purpose)
        let key = ChatCrashProofPolicy.cacheKey(prepared, streaming: isStreaming, purpose: purpose) as NSString
        if let hit = segmentCache.object(forKey: key) { return scaleSegments(hit.segs) }

        let result = segments(in: prepared, isStreaming: isStreaming,
                              decorate: { $0 }) { body, language in
            renderCodeBlock(body, language: language)
        }
        segmentCache.setObject(SegmentBox(result), forKey: key)
        return scaleSegments(result)
    }

    // MARK: - Public

    // A plain reply uses the same styling while growing and once committed.
    // The cell supplies the streaming cursor after rendering the body.
    static func transcript(_ markdown: String, streaming _: Bool) -> NSAttributedString {
        render(markdown)
    }

    static func render(_ markdown: String) -> NSAttributedString {
        let prepared = ChatCrashProofPolicy.layoutMarkdown(markdown, purpose: .transcript)
        let key = ChatCrashProofPolicy.cacheKey(prepared, streaming: false, purpose: .transcript) as NSString
        if let hit = cache.object(forKey: key) { return ChatPaperTypography.applying(hit) }

        let frozen = attributedBody(in: prepared,
                                    decorate: { $0 }) { body, language in
            renderCodeBlock(body, language: language)
        }
        cache.setObject(frozen, forKey: key)
        return ChatPaperTypography.applying(frozen)
    }

    static func purgeCachedRenders() {
        cache.removeAllObjects()
        segmentCache.removeAllObjects()
    }

    /// Background prewarm so the first paint after a poll is cache-hot. Texts
    /// arrive in paper order; warm newest first, because a CC paper opens at its
    /// tail and the reader sees the newest rows before any older ones.
    static func prewarm(_ texts: [String]) {
        DispatchQueue.global(qos: .utility).async {
            for t in texts.reversed() where !t.isEmpty { _ = render(t) }
        }
    }

    // MARK: - Code Block Rendering

    private static func renderCodeBlock(_ code: String, language: String?) -> NSAttributedString {
        formattedCode(code, language: language) { trimmed in
            highlighter?.highlight(trimmed, language: language)
        }
    }
}

// Use the default Markdown link policy.
extension CCInlineStyle: PaperInlineStyle {}
