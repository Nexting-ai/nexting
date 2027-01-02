import Foundation

enum CodexQuestionPolicy {
    /// Local Skip never dispatches an answer or permission decision.
    static func canDismiss(isMessageAsync: Bool, submitting: Bool, unconfirmed: Bool, available: Bool) -> Bool {
        isMessageAsync || (!submitting && !unconfirmed && available)
    }
}

struct CodexQuestionAnswerDraft: Codable, Equatable {
    var selected: Set<Int> = []
    var otherText = ""
}

/// In-memory draft of an answer card. The open-source paper shows questions
/// read-only; answers go through the session's approval cards.
@MainActor final class CodexQuestionDraftState {
    var answers: [String: CodexQuestionAnswerDraft] = [:]
    var available = true
    var submitting = false
    var unconfirmed = false
    var error: String?
    private(set) var responseId: String

    init(responseId: String = UUID().uuidString) { self.responseId = responseId }

    func beginSubmission() -> Bool {
        guard !unconfirmed else { return false }
        unconfirmed = true
        return true
    }

    func allowRetry() {
        responseId = UUID().uuidString
        unconfirmed = false
        error = nil
    }
}
