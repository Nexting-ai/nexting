import Foundation

/// A Grok record as the session protocol carries it (version 1 of
/// `GrokBlock`, apps/web/src/grok-transcript.ts): native kind, record ID and
/// source position, tool call ID, an unreadable-record issue and image
/// references. Never a local path.
struct GrokWireBlock: Codable, Equatable {
    struct Issue: Codable, Equatable {
        let code: String
        let retryable: Bool
    }

    let v: Int
    let kind: String
    let id: String
    var epoch: String? = nil
    var offset: Int? = nil
    var sub: Int? = nil
    var slot: Int? = nil
    var toolCallId: String? = nil
    var issue: Issue? = nil
    var incomplete: Bool? = nil
    var media: [GrokTranscriptMedia]? = nil
}

/// The official TUI status line of the open conversation.
struct GrokWireLive: Codable, Equatable {
    var active: Bool = false
    var label: String? = nil
    var phase: String? = nil
    var startedAt: String? = nil
    var outcome: String? = nil
}

/// A row of the open-source paper before projection: a computer record, a
/// live row still streaming, or one of the person's own messages on its way.
struct GrokPaperLine: Equatable {
    enum Delivery: Equatable { case none, waiting, sending, received, unknown, refused, failed }
    let id: String
    let role: String
    let text: String
    var block: GrokWireBlock? = nil
    var delivery: Delivery = .none
    var sentAt: Date? = nil
    var reason: String? = nil
}

/// The open-source adapter in front of the production Grok paper: turns
/// session lines into production `GrokTUIBlock`s (the paper folds them into
/// turns and TUI rows itself) and the live state into the working line.
enum GrokBlockProjection {
    /// IDs of the person's own unconfirmed bubbles on the paper.
    static let localPrefix = "local:"

    struct Paper: Equatable {
        var blocks: [GrokTUIBlock]
        var working: GrokWorkingStatus
        /// The newest row while the turn is streaming (gets the TUI cursor).
        var streamingId: String?
        var streaming: Bool
    }

    /// Production row kind of a record, or of a legacy text line.
    static func kind(of line: GrokPaperLine) -> String {
        if let block = line.block {
            if block.issue != nil { return "unavailable" }
            switch block.kind {
            case "user", "thought", "text", "tool_call", "plan", "error", "unavailable": return block.kind
            default: return "unavailable"
            }
        }
        switch line.role {
        case "user", "user_text": return "user"
        case "thought", "thinking": return "thought"
        case "tool", "tool_call", "tool_call_update": return "tool_call"
        case "plan": return "plan"
        case "error": return "error"
        default: return "text"
        }
    }

    static func block(_ line: GrokPaperLine) -> GrokTUIBlock? {
        let kind = kind(of: line)
        let media = line.block?.media.flatMap { $0.isEmpty ? nil : $0 }
        let local = line.delivery != .none
        if local {
            return GrokTUIBlock(
                id: localPrefix + line.id, kind: "user", text: line.text, isUser: true,
                delivery: GrokSendDeliveryPolicy.persist(delivery(line.delivery)),
                sentAt: line.sentAt, media: media, deliveryReason: reason(line))
        }
        // Control-plane noise (a cancelled turn, a dropped connection) is
        // not the session failing; production never paints it.
        if kind == "error", GrokTranscriptPolicy.isControlNoise(line.text) { return nil }
        if line.text.isEmpty, media == nil, kind != "unavailable" { return nil }
        return GrokTUIBlock(id: line.id, kind: kind, text: line.text, isUser: kind == "user",
                            sentAt: line.sentAt, media: media)
    }

    static func delivery(_ value: GrokPaperLine.Delivery) -> GrokSendDelivery? {
        switch value {
        case .none: return nil
        case .waiting: return .waiting
        case .sending: return .pending
        case .received: return .delivered
        case .unknown, .refused, .failed: return .failed
        }
    }

    private static func reason(_ line: GrokPaperLine) -> String? {
        switch line.delivery {
        case .unknown: return GrokSendReason.unconfirmed
        case .refused, .failed: return line.reason
        default: return nil
        }
    }

    static func paper(lines: [GrokPaperLine], live: GrokWireLive?) -> Paper {
        let blocks = lines.compactMap(block)
        let active = live?.active == true
        var working = GrokWorkingStatus.hidden
        if active {
            let label = live?.label.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
                ?? GrokTuiStatusPolicy.lineLabel(live?.phase)
                ?? "Waiting for response"
            working = GrokWorkingStatus(visible: true, label: label, since: date(live?.startedAt))
        } else if let last = lines.last, last.delivery == .sending || last.delivery == .received {
            // Production: right after a phone send, before the computer's
            // first status line.
            working = GrokWorkingStatus(visible: true, label: "Waiting for response", since: last.sentAt)
        }
        let last = blocks.last
        let streamingId = active && last?.kind == "text" ? last?.id : nil
        return Paper(blocks: blocks, working: working, streamingId: streamingId, streaming: active)
    }

    static func date(_ raw: String?) -> Date? {
        guard let raw, !raw.isEmpty else { return nil }
        let full = ISO8601DateFormatter()
        full.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return full.date(from: raw) ?? ISO8601DateFormatter().date(from: raw)
    }
}
