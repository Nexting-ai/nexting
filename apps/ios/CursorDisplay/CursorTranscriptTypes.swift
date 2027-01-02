import Foundation
import UIKit

// Ported from the production Cursor display layer: the transcript block the
// production reducer builds, and the presentation that turns blocks into the
// official Cursor Agent rows (user bubble, Worked / Thought / explored /
// edited folds, Markdown reply). Session models, controllers and stores stay
// in the production app; the open-source app builds these blocks from the
// session protocol (CursorBlockProjection).

struct CursorTodo: Identifiable, Equatable, Sendable {
    var id: String
    var text: String
    var completed: Bool
}

struct CursorTask: Identifiable, Equatable, Sendable {
    var id: String
    var title: String
    var status: String
    var detail: String?
}

struct CursorArtifact: Identifiable, Equatable, Sendable {
    var id: String
    var title: String
    var mimeType: String?
    var imageData: Data?
}

struct CursorTranscriptBlock: Identifiable, Equatable, Sendable {
    enum Kind: String, Sendable {
        case user, assistant, thought, tool, system, plan, task, artifact
    }
    var id: String
    var kind: Kind
    var text: String
    var toolName: String?
    /// The file a tool touched, by its last path component only.
    var toolPath: String? = nil
    /// Tells two files of the same name apart (the full path stays on the computer).
    var toolPathKey: String? = nil
    var toolCommand: String? = nil
    var additions: Int = 0
    var deletions: Int = 0
    var isStreaming: Bool = false
    var sending: Bool = false
    var failed: Bool = false
    /// Waiting for the phone's network: status card, Delete, no Retry.
    var waiting: Bool = false
    var canRetry: Bool = false
    var hiddenOnOfficialWindow: Bool = false
    var media: [CursorTranscriptPresentation.CursorPaintedMedia]? = nil
    var intentId: String? = nil
    var deliveryText: String? = nil
    var checkDelivery: Bool = false
    var sentAt: Date? = nil
    var handoffConfirmed: Bool = false
    /// Sequence of the event that created the block: the bounded paper
    /// window unloads and attaches whole events.
    var sequence: Int? = nil
    /// The event's session, including when source history appears beside its CLI continuation.
    var sourceSessionId: String? = nil
}
