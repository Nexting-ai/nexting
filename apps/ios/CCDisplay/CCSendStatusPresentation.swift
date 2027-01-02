import Foundation

enum CCSendDeliveryPolicy {
    static func showsQueuedCaption(queued: Bool, sending: Bool, failed: Bool) -> Bool {
        queued && !sending && !failed
    }

    static func showsSendingSpinner(sending: Bool, failed: Bool) -> Bool {
        sending && !failed
    }
}

/// One display model for an unsettled send: the headline says
/// why it is not sent, the detail line is only the computer's own refusal.
/// Live and relaunched bubbles go through the same function.
enum CCSendStatusPresentation {
    struct Row: Equatable {
        let headline: String
        let detail: String?
        let alert: Bool
    }

    static func row(
        failed: Bool, waiting: Bool, retryAllowed: Bool,
        failureText: String?, failureReason: String?, failureDetail: String?,
        genericRetryable: String, awaitingConfirmation: String, waitingCopy: String
    ) -> Row? {
        if failed {
            let headline = failureText ?? failureReason
                ?? (retryAllowed ? genericRetryable : awaitingConfirmation)
            return Row(
                headline: headline,
                detail: failureText == nil ? failureDetail : nil,
                alert: retryAllowed || failureText != nil || failureReason != nil)
        }
        if waiting { return Row(headline: waitingCopy, detail: nil, alert: false) }
        return nil
    }
}
