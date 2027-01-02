import Foundation

/// An image reference on a Cursor block (`CursorMedia` in
/// apps/web/src/cursor-transcript.ts): an object on the person's own server, or a
/// placeholder the computer is still producing or could not produce.
struct CursorWireMedia: Codable, Equatable {
    var url: String? = nil
    var thumbUrl: String? = nil
    var mediaId: String? = nil
    var thumbMediaId: String? = nil
    var filename: String? = nil
    var mimeType: String? = nil
    var encrypted: Bool? = nil
    var e2eSessionId: String? = nil
    var width: Int? = nil
    var height: Int? = nil
    var loading: Bool? = nil
    var failed: Bool? = nil
}

/// One Cursor transcript block as the session protocol carries it
/// (`CursorBlock` v1 in apps/web/src/cursor-transcript.ts).
struct CursorWireBlock: Codable, Equatable {
    var v: Int? = nil
    let key: String
    let kind: String
    var text: String = ""
    var toolName: String? = nil
    var toolFile: String? = nil
    var toolFileKey: String? = nil
    var toolCommand: String? = nil
    var additions: Int? = nil
    var deletions: Int? = nil
    var streaming: Bool? = nil
    var media: [CursorWireMedia]? = nil
    var intentId: String? = nil
    var sentAt: String? = nil
    var seq: Int? = nil
}

struct CursorWireTodo: Codable, Equatable { var id: String; var text: String; var completed: Bool }
struct CursorWireTask: Codable, Equatable { var id: String; var title: String; var status: String; var detail: String? = nil }
struct CursorWireArtifact: Codable, Equatable {
    var id: String
    var title: String? = nil
    var mimeType: String? = nil
    /// Base64 image bytes the computer generated (bounded by the session protocol).
    var imageData: String? = nil
}
/// The working tree's changes, read-only (`cursor_scm_request` diff).
struct CursorWireReview: Codable, Equatable {
    var diff: String
    var truncated: Bool
    var files: [String]
    var additions: Int
    var deletions: Int
    var changed: Int
}

/// The open conversation's footer state and review.
struct CursorWireLive: Codable, Equatable {
    var todos: [CursorWireTodo] = []
    var tasks: [CursorWireTask] = []
    var artifacts: [CursorWireArtifact] = []
    var review: CursorWireReview? = nil
    /// The computer's error code when it could not read the working tree.
    var reviewError: String? = nil
    /// The computer can read this conversation's working tree (Cursor's own
    /// sessions; Cursor Desktop conversations cannot).
    var reviewable: Bool = false
}

/// A row of the open-source paper before projection: a committed block, or
/// one of the person's own messages on its way.
struct CursorPaperLine: Equatable {
    enum Delivery: Equatable { case none, waiting, sending, received, unknown, refused, failed }
    let id: String
    let role: String
    let text: String
    var block: CursorWireBlock?
    var delivery: Delivery = .none
    var sentAt: Date?
    var reason: String?
}

/// Session-protocol lines → the production Cursor reducer's blocks. The
/// production presentation (`CursorTranscriptPresentation.rows`) then turns
/// them into the official Cursor Agent rows.
enum CursorBlockProjection {
    /// Row IDs of the person's own unsent bubbles carry this prefix, so a
    /// Retry / Delete names the session protocol's line.
    static let localPrefix = "local-line:"

    static func blocks(lines: [CursorPaperLine]) -> [CursorTranscriptBlock] {
        // Preserve transcript order even when a local row precedes its
        // echo in the restored snapshot. Committed rows are never filtered.
        var pending = CursorPendingRows()
        for line in lines where line.block?.kind == "user" {
            pending.observeUser(id: line.id, intentId: line.block?.intentId)
        }
        return lines.compactMap { line in
            if let block = line.block { return committed(line.id, block) }
            guard let row = local(line) else { return nil }
            if line.delivery != .none && !pending.claim(id: row.id, intentId: line.id) { return nil }
            return row
        }
    }

    private static func committed(_ id: String, _ wire: CursorWireBlock) -> CursorTranscriptBlock? {
        let kind: CursorTranscriptBlock.Kind
        switch wire.kind {
        case "user": kind = .user
        case "assistant": kind = .assistant
        case "thought": kind = .thought
        case "tool": kind = .tool
        case "plan": kind = .plan
        default: return nil
        }
        var block = CursorTranscriptBlock(
            id: id, kind: kind,
            text: kind == .plan && wire.text.isEmpty ? L10n.Cursor.plan : wire.text,
            toolName: wire.toolName)
        block.toolPath = wire.toolFile
        block.toolPathKey = wire.toolFileKey
        block.toolCommand = wire.toolCommand
        block.additions = max(0, wire.additions ?? 0)
        block.deletions = max(0, wire.deletions ?? 0)
        block.isStreaming = wire.streaming == true
        block.media = wire.media.map { $0.map(painted) }.flatMap { $0.isEmpty ? nil : $0 }
        block.intentId = wire.intentId
        block.sentAt = parseTS(wire.sentAt)
        block.sequence = wire.seq
        // As in production: a committed user block reached the computer.
        block.handoffConfirmed = kind == .user
        return block
    }

    private static func local(_ line: CursorPaperLine) -> CursorTranscriptBlock? {
        guard !line.text.isEmpty else { return nil }
        guard line.delivery != .none else {
            // A row without a Cursor block (an older computer): its text only.
            let kind: CursorTranscriptBlock.Kind
            switch line.role {
            case "user": kind = .user
            case "thought": kind = .thought
            case "assistant": kind = .assistant
            default: return nil
            }
            return CursorTranscriptBlock(id: line.id, kind: kind, text: line.text, toolName: nil)
        }
        var block = CursorTranscriptBlock(id: localPrefix + line.id, kind: .user, text: line.text, toolName: nil)
        block.sentAt = line.sentAt
        switch line.delivery {
        case .waiting:
            block.waiting = true
            block.deliveryText = L10n.Cursor.deliveryWaiting
        case .sending:
            block.sending = true
        case .received:
            block.handoffConfirmed = true
        case .unknown:
            block.failed = true
            block.canRetry = true
            block.checkDelivery = true
            block.deliveryText = L10n.Cursor.deliveryUnknown
        case .refused, .failed:
            block.failed = true
            block.canRetry = true
            block.deliveryText = line.reason.map { L10n.ui($0) } ?? L10n.Cursor.deliveryFailedRetryable
        case .none:
            break
        }
        return block
    }

    static func painted(_ media: CursorWireMedia) -> CursorTranscriptPresentation.CursorPaintedMedia {
        CursorTranscriptPresentation.CursorPaintedMedia(
            url: media.url, thumbUrl: media.thumbUrl, mediaId: media.mediaId, thumbMediaId: media.thumbMediaId,
            filename: media.filename, mimeType: media.mimeType, encrypted: media.encrypted,
            e2eSessionId: media.e2eSessionId, loading: media.loading, failed: media.failed,
            width: media.width, height: media.height)
    }

    static func todos(_ live: CursorWireLive?) -> [CursorTodo] {
        (live?.todos ?? []).map { CursorTodo(id: $0.id, text: $0.text, completed: $0.completed) }
    }

    static func tasks(_ live: CursorWireLive?) -> [CursorTask] {
        (live?.tasks ?? []).map { CursorTask(id: $0.id, title: $0.title, status: $0.status, detail: $0.detail) }
    }

    static func artifacts(_ live: CursorWireLive?) -> [CursorArtifact] {
        (live?.artifacts ?? []).map {
            CursorArtifact(id: $0.id, title: $0.title ?? L10n.Cursor.generatedImage, mimeType: $0.mimeType,
                           imageData: $0.imageData.flatMap { Data(base64Encoded: $0) })
        }
    }

    /// Production review summary, read-only (no pull request, no merge).
    static func review(_ wire: CursorWireReview) -> CursorReview {
        CursorReview(summary: L10n.Cursor.reviewSummary(wire.changed, truncated: wire.truncated),
                     files: wire.files, additions: wire.additions, deletions: wire.deletions, diff: wire.diff)
    }

    /// The open conversation's review: the changes, or why they could not be read.
    static func review(_ live: CursorWireLive?) -> CursorReview? {
        if let wire = live?.review { return review(wire) }
        guard let code = live?.reviewError else { return nil }
        return CursorReview(summary: L10n.Cursor.reviewUnavailable(code), files: [], additions: 0, deletions: 0, unavailable: true)
    }

    static func parseTS(_ value: String?) -> Date? {
        guard let value else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }
}
