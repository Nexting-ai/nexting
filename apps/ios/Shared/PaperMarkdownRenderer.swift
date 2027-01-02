import UIKit

/// Codex and Cursor use the same layout and highlighting, while attributed
/// text and copy links stay scoped to the surface that created them.
final class PaperMarkdownRenderer {
    static let codex = PaperMarkdownRenderer(prefix: "nexting")
    static let cursor = PaperMarkdownRenderer(prefix: "agentcontrol.cursor")

    private let body: PaperMarkdownBody

    private init(prefix: String) {
        body = PaperMarkdownBody(prefix: prefix, copyScheme: "agentcontrol-copy")
    }

    func codeBlockContent(for url: URL) -> String? {
        body.codeBlockContent(for: url)
    }

    // MARK: - Rendered cache

    private let renderedCache: NSCache<NSString, NSAttributedString> = {
        let cache = NSCache<NSString, NSAttributedString>()
        cache.countLimit = 200
        cache.totalCostLimit = 10 * 1024 * 1024 // 10MB
        return cache
    }()

    // MARK: - Public

    /// `isStreaming` skips Highlightr for code blocks: while a reply streams, the
    /// growing code block was re-highlighted (JavaScriptCore) on the main thread
    /// every ~50ms, which — with CoreText re-laying-out the whole growing string —
    /// froze the main thread for seconds (the TBaseFont/TLine/JSCore hangs). Plain
    /// monospace during streaming; the committed render (isStreaming=false, a
    /// different cache key) highlights once.
    func render(
        _ markdown: String,
        isStreaming: Bool = false,
        purpose: ChatCrashProofPolicy.Purpose = .transcript
    ) -> NSAttributedString {
        let performance = ContentPerformance.begin(.markdown, size: markdown.utf8.count)
        defer { ContentPerformance.end(performance) }
        let resolved: ChatCrashProofPolicy.Purpose = isStreaming ? .streaming : purpose
        let prepared = ChatCrashProofPolicy.layoutMarkdown(markdown, purpose: resolved)
        let cacheKey = ChatCrashProofPolicy.cacheKey(
            prepared, streaming: isStreaming, purpose: resolved
        ) as NSString
        if let cached = renderedCache.object(forKey: cacheKey) {
            return cached
        }

        let result = body.render(prepared, isStreaming: isStreaming, purpose: resolved) { trimmed, language in
            guard !isStreaming, ChatCrashProofPolicy.shouldHighlightCode(trimmed) else { return nil }
            return Self.highlighter?.highlight(trimmed, language: language)
        }
        renderedCache.setObject(result, forKey: cacheKey)
        return result
    }

    func purgeCachedRenders() {
        renderedCache.removeAllObjects()
    }

    // MARK: - Highlightr (lazy singleton)

    private static let highlighter = PaperCodeHighlighter()

    /// Builds Highlightr (a JavaScriptCore context plus ~1 MB of highlight.js;
    /// 0.5–1.3 s cold on the simulator) off the main thread at launch, so the
    /// first code block a chat paints never pays for it on the main thread.
    /// Repeat calls only touch the already-built static.
    static func warmHighlighterInBackground() {
        DispatchQueue.global(qos: .userInitiated).async { _ = highlighter }
    }
}
