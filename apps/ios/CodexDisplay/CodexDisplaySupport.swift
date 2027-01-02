import Foundation

// Small production types the Codex paper reads, copied without the production
// session model, cloud client and delivery ledger. Field names follow the
// computer bridge's `TranscriptEntry` (packages/bridge/cc-bridge/src/types.ts).

/// A user answer to an asynchronous Codex question, quoted above the answer.
struct CodexQuestionReply: Codable, Equatable, Hashable {
    let question: String
    let answer: String
}

/// Delivery of the person's own message. The open-source app has no cloud
/// queue: a message is on its way, not confirmed, refused, waiting for the
/// connection, or delivered.
enum CodexDeliveryState: String, Codable, Equatable {
    case confirming
    case unconfirmed
    case failedRetryable
    case delivered
    case waitingForConnection
}

struct CodexDeliveryStatus: Codable, Equatable {
    var state: CodexDeliveryState
    var checkAgainAvailable: Bool
    var waitingSince: Date? = nil
    var failureReason: String? = nil
    var handOffUnknown: Bool? = nil

    var showsSpinner: Bool { state == .confirming }
    var showsStatusCard: Bool {
        switch state {
        case .unconfirmed, .failedRetryable, .waitingForConnection: return true
        case .confirming, .delivered: return false
        }
    }
    var allowsRetry: Bool {
        switch state {
        case .unconfirmed, .failedRetryable: return true
        case .confirming, .delivered, .waitingForConnection: return false
        }
    }
}

/// Late results of a subagent read are dropped after the account changes.
/// The open-source app has one paired computer per session list.
@MainActor enum CodexInterruptStore {
    private(set) static var generation = UUID()
    static func clear() { generation = UUID() }
}

enum CodexLinkPolicy {
    /// A link to the computer's own loopback address (a dev server the agent
    /// started). It only resolves on the computer.
    static func isLoopbackLink(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
            || host == "0.0.0.0" || host.hasSuffix(".localhost") || host.hasPrefix("127.")
    }
}

enum CodexPaperMetrics {
    static let radiusLG: CGFloat = 16

    /// A text-size change re-renders the paper's cached Markdown.
    @MainActor static func purgeMarkdownCaches() {
        PaperMarkdownRenderer.codex.purgeCachedRenders()
        CodexMarkdownNSRenderer.purgeCachedRenders()
    }
}
