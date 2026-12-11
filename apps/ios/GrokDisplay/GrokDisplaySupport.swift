import Foundation

// Small production types the Grok Build paper reads, copied without the
// production session model, cloud client, outbox and media service.

/// One image or file of a Grok row: the canonical reference the computer can
/// resolve again (`ref`), its state, and the server address once resolved.
/// Never a local path. Field names follow the bridge's history format 2
/// (packages/bridge/cc-bridge/src/engine/grok/history-result.ts).
struct GrokTranscriptMedia: Codable, Equatable {
    var ref: String? = nil
    var state: String? = nil
    var reason: String? = nil
    var retryable: Bool? = nil
    var url: String? = nil
    var thumbUrl: String? = nil
    var thumbnailUrl: String? = nil
    var mediaId: String? = nil
    var thumbMediaId: String? = nil
    var thumbnailMediaId: String? = nil
    var fullUrl: String? = nil
    var fullMediaId: String? = nil
    var filename: String? = nil
    var mimeType: String? = nil
    var encrypted: Bool? = nil
    var e2eSessionId: String? = nil
    var width: Int? = nil
    var height: Int? = nil
    var sizeBytes: Int? = nil
    var expiresAt: String? = nil

    /// The same reference in the shape the open-source image loader reads
    /// (`CCMediaLoader`, `SessionTransport.readImage`).
    var transcriptMedia: CCTranscriptMedia {
        CCTranscriptMedia(mediaId: mediaId, url: url, filename: filename, mimeType: mimeType,
                          sizeBytes: sizeBytes, width: width, height: height, expiresAt: expiresAt,
                          degraded: nil, encrypted: encrypted, e2eSessionId: e2eSessionId,
                          thumbUrl: thumbUrl, thumbMediaId: thumbMediaId, state: state, reason: reason)
    }
}

enum GrokSendDelivery: String, Equatable {
    case pending
    case queued
    /// The phone could not reach the computer; it goes out by itself.
    case waiting
    case delivered
    case failed
}

/// Persisted reason codes of an unsent phone row (`deliveryReason`).
enum GrokSendReason {
    static let computerOffline = "computer_offline"
    static let imageUnavailable = "image_unavailable"
    static let mediaKeyUnavailable = "media_key_unavailable"
    static let tooManyImages = "too_many_images"
    static let notConnected = "not_connected"
    /// Open-source: the send left the phone but the computer has not
    /// confirmed it.
    static let unconfirmed = "unconfirmed"
}

/// Phone Grok send lifecycle as the paper paints it (production
/// `GrokSendDeliveryPolicy`, display part only).
enum GrokSendDeliveryPolicy {
    static let maxAttachments = 8

    static func canRetry(reasonCode: String?) -> Bool {
        switch reasonCode {
        case "attachment_missing", "too_large", "unsupported", "auth", GrokSendReason.tooManyImages: return false
        default: return true
        }
    }

    static func needsSignIn(reasonCode: String?) -> Bool { reasonCode == "auth" }

    static func canDiscard(delivery: GrokSendDelivery?, handOffUnknown: Bool) -> Bool {
        delivery == .failed || (delivery == .waiting && !handOffUnknown)
    }

    static func showsWaitingCaption(_ delivery: GrokSendDelivery?) -> Bool { delivery == .waiting }
    static func showsSendingSpinner(_ delivery: GrokSendDelivery?) -> Bool { delivery == .pending }
    static func showsQueuedCaption(_ delivery: GrokSendDelivery?) -> Bool { delivery == .queued }

    static func persist(_ delivery: GrokSendDelivery?) -> String? { delivery?.rawValue }

    static func paint(_ raw: String?) -> GrokSendDelivery? {
        switch (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines) {
        case "pending": return .pending
        case "queued": return .queued
        case "waiting": return .waiting
        case "failed": return .failed
        case "delivered": return .delivered
        default: return nil
        }
    }

    /// Image markdown and `[Image #n]` go; a whole-line file link
    /// `[name](url)` keeps nothing (its name is chrome, not typed text) when
    /// `keepFileNames` is false, or reads as its name when true. Encrypted
    /// references never show.
    static func stripAttachmentMarkup(
        _ raw: String, keepFileNames: Bool = false, preserveLink: (String) -> Bool = { _ in false }
    ) -> String {
        var text = raw
        text = text.replacingOccurrences(
            of: #"!\[(?:\\\]|[^\]])*\]\([^)]*\)"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(
            of: #"\[Image #\d+\]"#, with: "", options: .regularExpression)
        if let links = try? NSRegularExpression(pattern: #"(?m)^[ \t]*\[((?:\\\]|[^\]])*)\]\(([^)\s]+)\)[ \t]*$"#) {
            let caption = NSMutableString(string: text)
            let range = NSRange(location: 0, length: caption.length)
            for link in links.matches(in: text, range: range).reversed() {
                guard !preserveLink(caption.substring(with: link.range(at: 2))) else { continue }
                let replacement = keepFileNames ? caption.substring(with: link.range(at: 1)) : ""
                caption.replaceCharacters(in: link.range, with: replacement)
            }
            text = caption as String
        }
        text = text.replacingOccurrences(of: #"\\\]"#, with: "]", options: .regularExpression)
        text = text.replacingOccurrences(
            of: #"e2e-media:v1:[A-Za-z0-9_-]+"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum GrokHistoryAttachmentState: String, Equatable {
    case pending
    case loading
    case ready
    case unavailable
}

enum GrokHistoryRecoveryPolicy {
    static func clientMediaState(
        serverState: String?,
        imageLoaded: Bool,
        downloadFailed: Bool
    ) -> GrokHistoryAttachmentState {
        if downloadFailed { return .unavailable }
        if imageLoaded { return .ready }
        let server = GrokHistoryAttachmentState(rawValue: serverState ?? "")
            ?? ((serverState == nil || serverState == "ready") ? .loading : .pending)
        if server == .ready { return .loading }
        return server
    }
}

enum GrokCachePolicy {
    static func isDisplayable(_ item: GrokTranscriptMedia) -> Bool {
        switch item.state {
        case "pending", "loading", "unavailable": return false
        default: return !((item.thumbUrl ?? item.url) ?? "").isEmpty
        }
    }
}

enum GrokHistoryUserCopy {
    static func imageUnavailable(isZh: Bool) -> String {
        isZh ? "图片暂时无法显示" : "Image can't be shown right now"
    }

    static func sourceImageMissing(isZh: Bool) -> String {
        isZh ? "原图片已不在这台电脑上" : "The original image is no longer on this computer"
    }

    static func recordUnavailable(isZh: Bool) -> String {
        isZh ? "这条内容暂时无法显示" : "This item can't be shown right now"
    }

    static func olderPageFailed(isZh: Bool) -> String {
        isZh ? "更早消息暂未加载 · 重试" : "Earlier messages didn't load · Retry"
    }

    static func retryImage(isZh: Bool) -> String {
        isZh ? "重试图片" : "Retry image"
    }

    static func attachmentCopy(reason: String?, isZh: Bool) -> String {
        if reason == "source_missing" { return sourceImageMissing(isZh: isZh) }
        return imageUnavailable(isZh: isZh)
    }
}

/// Official TUI status line (`∴ Responding... 12s`).
enum GrokTuiStatusPolicy {
    static let statusTickSeconds: TimeInterval = 1

    static func elapsedLabel(_ interval: TimeInterval) -> String {
        "\(max(0, Int(interval.rounded(.down))))s"
    }

    static func lineLabel(_ tuiPhase: String?) -> String? {
        switch tuiPhase {
        case "waiting_for_model": return "Waiting for response"
        case "streaming_reasoning": return "Thinking"
        case "streaming_text": return "Responding"
        case "tool_execution": return "Running tool"
        case "permission_prompt": return "Action Required"
        default: return nil
        }
    }

    /// The status words as painted: the official TUI words stay the wire
    /// value; in Chinese they read as the production app's activity words.
    /// Unknown words show as they came.
    static func displayLabel(_ label: String, zh: Bool) -> String {
        guard zh else { return label }
        let line = label.trimmingCharacters(in: .whitespacesAndNewlines)
        switch line {
        case "Preparing": return "准备中"
        case "Thinking": return "思考中"
        case "Responding": return "在回复"
        case "Waiting for response": return "等模型回复"
        case "Running tool": return "在用工具"
        case "Working": return "进行中"
        case "Action Required": return "等待批准"
        default: break
        }
        if line.hasPrefix("Running: ") { return toolPhrase(String(line.dropFirst(9))) }
        if line.hasPrefix("Retrying") { return "在重试" }
        return label
    }

    /// A running tool in plain Chinese, as the production app names it.
    private static func toolPhrase(_ raw: String) -> String {
        var name = raw.trimmingCharacters(in: .whitespaces)
        if name.hasPrefix("mcp__"), let last = name.components(separatedBy: "__").last, !last.isEmpty { name = last }
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-.")
        guard !name.isEmpty, name.count <= 40, name.unicodeScalars.allSatisfy({ allowed.contains($0) }) else { return "在用工具" }
        switch name {
        case "Read": return "在读文件"
        case "Edit", "Write", "MultiEdit", "NotebookEdit": return "在改文件"
        case "Grep", "Glob": return "在搜索文件"
        case "WebSearch", "WebFetch": return "在查网页"
        default: return "在用 \(name)"
        }
    }
}

/// Production `GrokTUIImageThumbs` statics: what a row's caption shows and
/// which images its strip draws.
enum GrokTUIImageThumbs {
    /// Images draw in the strip, so their markdown goes; a file link line
    /// reads as its file name — or goes when the strip already shows that
    /// file; never a raw link or an encrypted reference.
    static func visibleCaption(
        _ text: String,
        media: [GrokTranscriptMedia]? = nil
    ) -> String {
        let stripShowsFiles = media?.contains { !($0.mimeType ?? "image/").hasPrefix("image/") } == true
        return GrokSendDeliveryPolicy.stripAttachmentMarkup(text, keepFileNames: !stripShowsFiles) { target in
            guard let url = URL(string: target) else { return false }
            return CodexLinkPolicy.isLoopbackLink(url)
        }
    }

    /// Every image of the row (the strip wraps into rows; no "first 4").
    static func resolved(
        _ media: [GrokTranscriptMedia]?,
        markdown: String
    ) -> [GrokTranscriptMedia] {
        if let media, !media.isEmpty { return media }
        return markdownImageMedia(markdown)
    }

    /// Images a reply links as markdown. Only absolute http(s) addresses:
    /// a local path or file URL is never read by the phone.
    static func markdownImageMedia(_ text: String) -> [GrokTranscriptMedia] {
        let regex = try? NSRegularExpression(pattern: #"!\[[^\]]*\]\(([^)]+)\)"#)
        let range = NSRange(text.startIndex..., in: text)
        let matches = regex?.matches(in: text, range: range) ?? []
        return matches.compactMap { match in
            guard match.numberOfRanges > 1,
                  let urlRange = Range(match.range(at: 1), in: text)
            else { return nil }
            let url = String(text[urlRange])
            let lower = url.lowercased()
            guard lower.hasPrefix("https://") || lower.hasPrefix("http://") else { return nil }
            return GrokTranscriptMedia(url: url, mimeType: "image/jpeg")
        }
    }
}

extension L10n {
    enum Grok {
        static var sending: String { isZh ? "发送中…" : "Sending…" }
        static var queued: String { isZh ? "已排队" : "Queued" }
        static var working: String { isZh ? "正在处理..." : "Working…" }
        static var attachmentUploadFailed: String { isZh ? "附件上传失败" : "Attachment upload failed" }
        static var attachmentTooLarge: String { isZh ? "附件过大" : "Attachment too large" }
        static var attachmentUnsupported: String { isZh ? "附件类型不支持" : "Attachment type not supported" }
        static var attachmentSignIn: String { isZh ? "需要重新登录才能上传" : "Sign in again to upload" }
        static var attachmentMissing: String { isZh ? "附件已不在这台手机上" : "Attachment is no longer on this phone" }
        static var computerOffline: String { isZh ? "电脑不在线，消息未发送" : "Computer offline · not sent" }
        static var imageUnavailable: String { isZh ? "电脑没能取得图片，消息未发送" : "The computer could not get the image · not sent" }
        static var mediaKeyUnavailable: String { isZh ? "加密图片无法解密，消息未发送" : "An encrypted image couldn't be decrypted · not sent" }
        static var notConnected: String { isZh ? "未连接，消息未发送" : "No connection · not sent" }
        static var unconfirmed: String { isZh ? "电脑尚未确认" : "Not yet confirmed by the computer" }
        static var signIn: String { isZh ? "登录" : "Sign in" }
        static var waitingForConnection: String { isZh ? "网络问题 · 正在重试" : "Network problem · Retrying" }
        static func attachmentLimit(_ max: Int) -> String { isZh ? "最多 \(max) 个附件" : "Up to \(max) attachments" }
    }
}
