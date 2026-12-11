import Foundation

enum CodexFilePresentation {
    enum CardFamily: String {
        case document
        case text
        case image
        case audio
        case video
        case archive
        case model
    }

    private static let extensionFamilies: [String: CardFamily] = {
        var result: [String: CardFamily] = [:]
        func add(_ extensions: [String], _ family: CardFamily) {
            for value in extensions { result[value] = family }
        }
        add([
            "pdf", "doc", "docx", "rtf", "pages", "key", "numbers",
            "ppt", "pptx", "xls", "xlsx", "csv", "epub",
        ], .document)
        add([
            "txt", "md", "markdown", "mdx", "html", "htm", "css",
            "json", "xml", "yaml", "yml", "toml", "log", "swift",
            "ts", "tsx", "js", "jsx", "py", "rb", "go", "rs", "kt",
            "java", "c", "cc", "cpp", "h", "hpp", "m", "mm", "sql",
            "sh",
        ], .text)
        add([
            "png", "jpg", "jpeg", "gif", "heic", "webp", "tif",
            "tiff", "bmp", "svg",
        ], .image)
        add(["mp3", "m4a", "aac", "wav", "aiff", "caf", "flac"], .audio)
        add(["mp4", "m4v", "mov"], .video)
        add(["zip"], .archive)
        add(["usdz"], .model)
        return result
    }()

    static func recognizedFileExtension(path: String) -> String? {
        var value = path
        if let fragment = value.firstIndex(of: "#") {
            value = String(value[..<fragment])
        }
        if let colon = value.lastIndex(of: ":") {
            let suffix = value[value.index(after: colon)...]
            if !suffix.isEmpty, suffix.allSatisfy(\.isNumber) {
                value = String(value[..<colon])
            }
        }
        guard let dot = value.lastIndex(of: ".") else { return nil }
        let result = String(value[value.index(after: dot)...]).lowercased()
        return extensionFamilies[result] == nil ? nil : result
    }

    static func cardFamily(path: String) -> CardFamily? {
        recognizedFileExtension(path: path).flatMap { extensionFamilies[$0] }
    }

    private static let directivePattern = try? NSRegularExpression(
        pattern: #"(?<!:):{1,2}codex-file-citation\{((?:[^}"\\]|\\.|"(?:\\.|[^"\\])*")*)\}"#
    )
    private static let attributePattern = try? NSRegularExpression(
        pattern: #"(?:^|\s)([A-Za-z_][A-Za-z0-9_-]*)="((?:\\.|[^"\\])*)""#
    )

    /// Codex Desktop renders file-citation directives itself. The phone receives
    /// the raw rollout text, so translate the same directive to ordinary Markdown
    /// before layout. The existing Markdown renderer and file-card extractor can
    /// then share one representation.
    static func normalizedTranscript(_ raw: String) -> String {
        let source = normalizedHTMLPreviews(raw)
        guard let directivePattern else { return source }
        let sourceRange = NSRange(source.startIndex..<source.endIndex, in: source)
        let matches = directivePattern.matches(in: source, range: sourceRange)
        guard !matches.isEmpty else { return source }

        var output = source
        for match in matches.reversed() {
            guard let wholeRange = Range(match.range(at: 0), in: source),
                  let attributesRange = Range(match.range(at: 1), in: source) else {
                continue
            }
            let attributes = parseAttributes(String(source[attributesRange]))
            guard let path = attributes["path"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !path.isEmpty else {
                continue
            }
            let preferredLabel = attributes["label"]?.trimmingCharacters(in: .whitespacesAndNewlines)
            let filename = NSString(string: path).lastPathComponent
            let label = preferredLabel.flatMap { $0.isEmpty ? nil : $0 } ?? filename
            let target = markdownTarget(path)
            let replacement = hasExistingMarkdownLink(to: path, markdownTarget: target, in: source)
                ? ""
                : "[\(markdownLabel(label))](<\(target)>)"

            guard let replacementRange = Range(
                NSRange(wholeRange, in: source),
                in: output
            ) else { continue }
            output.replaceSubrange(replacementRange, with: replacement)
        }
        return output
    }

    /// Complete desktop preview directives become ordinary local-file links.
    /// Partial/invalid declarations stay readable; code examples are untouched.
    static func normalizedHTMLPreviews(_ source: String) -> String {
        guard let pattern = try? NSRegularExpression(
            pattern: #"visualize(\{[^]*\})"#) else { return source }
        var output = source
        let matches = pattern.matches(in: source, range: NSRange(source.startIndex..., in: source))
        for match in matches.reversed() {
            guard let range = Range(match.range, in: source),
                  let jsonRange = Range(match.range(at: 1), in: source) else { continue }
            // Backticks and tilde fences delimit literal examples, not attachments.
            let prefix = source[..<range.lowerBound]
            guard !isCodeLiteral(String(prefix)),
                  let data = String(source[jsonRange]).data(using: .utf8),
                  let fields = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let path = fields["path"] as? String,
                  !path.contains("\n"), !path.contains("\r"),
                  path.hasPrefix("/") || path.hasPrefix("~/"),
                  ["html", "htm"].contains(NSString(string: path).pathExtension.lowercased())
            else { continue }
            let label = NSString(string: path).lastPathComponent
            let replacement = "[\(markdownLabel(label))](<\(markdownTarget(path))>)"
            output.replaceSubrange(range, with: replacement)
        }
        return output
    }

    private static func isCodeLiteral(_ prefix: String) -> Bool {
        var fence: (Character, Int)?
        let lines = prefix.components(separatedBy: "\n")
        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard let first = trimmed.first, first == "`" || first == "~" else { continue }
            let count = trimmed.prefix { $0 == first }.count
            guard count >= 3 else { continue }
            if let current = fence {
                if current.0 == first && count >= current.1 { fence = nil }
            } else { fence = (first, count) }
        }
        if fence != nil { return true }
        let line = Array(lines.last ?? "")
        var open = 0
        var index = 0
        while index < line.count {
            if line[index] != "`" || (index > 0 && line[index - 1] == "\\") { index += 1; continue }
            var end = index
            while end < line.count && line[end] == "`" { end += 1 }
            let run = end - index
            if open == 0 { open = run } else if open == run { open = 0 }
            index = end
        }
        return open != 0
    }

    private static func hasExistingMarkdownLink(
        to path: String,
        markdownTarget: String,
        in source: String
    ) -> Bool {
        source.contains("](\(path))") || source.contains("](<\(markdownTarget)>)")
    }

    private static func parseAttributes(_ source: String) -> [String: String] {
        guard let attributePattern else { return [:] }
        let sourceRange = NSRange(source.startIndex..<source.endIndex, in: source)
        var attributes: [String: String] = [:]
        for match in attributePattern.matches(in: source, range: sourceRange) {
            guard let keyRange = Range(match.range(at: 1), in: source),
                  let valueRange = Range(match.range(at: 2), in: source) else {
                continue
            }
            attributes[String(source[keyRange])] = unescapedAttribute(String(source[valueRange]))
        }
        return attributes
    }

    private static func unescapedAttribute(_ source: String) -> String {
        var output = ""
        var escaped = false
        for character in source {
            if escaped {
                switch character {
                case "n": output.append("\n")
                case "r": output.append("\r")
                case "t": output.append("\t")
                default: output.append(character)
                }
                escaped = false
            } else if character == "\\" {
                escaped = true
            } else {
                output.append(character)
            }
        }
        if escaped { output.append("\\") }
        return output
    }

    private static func markdownLabel(_ source: String) -> String {
        source
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "[", with: "\\[")
            .replacingOccurrences(of: "]", with: "\\]")
    }

    private static func markdownTarget(_ source: String) -> String {
        source
            .replacingOccurrences(of: "\n", with: "")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: ">", with: "%3E")
    }
}

enum CodexFilePreviewRendering {
    enum Renderer: String {
        case pdf
        case html
        case markdown
        case text
        case image
        case animatedImage
        case media
        case archive
        case directory
        case table
        case quickLook
        case unsupported
    }

    /// Extensions that are source or config text even when iOS UTType maps
    /// them to a media type (`.ts` → MPEG-2 transport stream).
    private static let sourceTextExtensions: Set<String> = [
        "c", "cc", "cpp", "css", "cts", "go", "h", "hpp", "java", "js",
        "jsx", "json", "kt", "log", "m", "markdown", "md", "mdx", "mjs",
        "mm", "mts", "py", "rb", "rs", "sh", "sql", "swift", "toml",
        "ts", "tsx", "txt", "xml", "yaml", "yml",
    ]

    static func renderer(
        family: String?,
        kind: String,
        mimeType: String,
        filename: String
    ) -> Renderer {
        let normalizedFamily = family?.lowercased()
        let normalizedMIME = mimeType.lowercased()
        let ext = (filename as NSString).pathExtension.lowercased()
        if sourceTextExtensions.contains(ext) {
            if ext == "md" || ext == "mdx" || ext == "markdown" {
                return .markdown
            }
            return .text
        }
        if kind == "directory" || normalizedFamily == "directory" {
            return .directory
        }
        if kind == "missing" || normalizedFamily == "missing" {
            return .unsupported
        }
        if ext == "csv" || normalizedMIME == "text/csv" {
            return .table
        }
        if kind == "pdf" || normalizedFamily == "pdf"
            || normalizedMIME == "application/pdf" {
            return .pdf
        }
        if normalizedFamily == "html" || normalizedMIME == "text/html" {
            return .html
        }
        if normalizedFamily == "markdown" || normalizedMIME == "text/markdown" {
            return .markdown
        }
        if normalizedFamily == "text" || kind == "text" {
            return .text
        }
        if normalizedFamily == "image" || kind == "image" {
            return ext == "gif" || normalizedMIME == "image/gif"
                ? .animatedImage
                : .image
        }
        if normalizedFamily == "audio" || normalizedFamily == "video"
            || normalizedMIME.hasPrefix("audio/")
            || normalizedMIME.hasPrefix("video/") {
            return .media
        }
        if normalizedFamily == "archive" || normalizedMIME == "application/zip" {
            return .archive
        }
        if normalizedFamily == "document" || normalizedFamily == "ebook"
            || normalizedFamily == "model" || normalizedFamily == "binary"
            || kind == "binary" {
            return .quickLook
        }
        return .unsupported
    }

    /// Compatibility for the legacy inline renderer. Downloaded previews must
    /// still call QLPreviewController.canPreview on their concrete local URL.
    static func canUseQuickLook(kind: String, mimeType: String, hasContent: Bool) -> Bool {
        hasContent && renderer(
            family: nil,
            kind: kind,
            mimeType: mimeType,
            filename: "") == .quickLook
    }
}

enum AgentFilePreviewTarget {
    static func cacheScope(accountId: String, engine: String, sessionId: String,
                           cwd: String?, target: String) -> [String] {
        ["remote-preview-v2", accountId.lowercased(), engine, sessionId, cwd ?? "", target]
    }

    static func localPath(from url: URL) -> String? {
        if url.isFileURL {
            let path = url.path
            return path.isEmpty ? nil : path
        }
        let raw: String
        if let scheme = url.scheme, !scheme.isEmpty, scheme != "file" {
            if scheme == "http" || scheme == "https" || scheme == "agentcontrol-copy" {
                return nil
            }
            raw = url.absoluteString
        } else {
            raw = url.path.isEmpty ? url.absoluteString : url.path
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") { return nil }
        if lower.hasPrefix("/") || lower.hasPrefix("file://") { return trimmed }
        if CodexFilePresentation.recognizedFileExtension(path: lower) != nil {
            return trimmed
        }
        return nil
    }
}
