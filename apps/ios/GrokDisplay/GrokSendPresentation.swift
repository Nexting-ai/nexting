import Foundation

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
