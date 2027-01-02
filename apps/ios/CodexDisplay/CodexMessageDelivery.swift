import Foundation

/// Where an optimistic user message sits before its committed copy arrives.
struct CodexLocalMessagePosition: Codable, Equatable {
    var entryIndex: Int
    var turnId: String? = nil
    var itemIndex: Int? = nil
    var afterMessageId: String? = nil
    var afterActivityId: String? = nil
}

extension CodexDeliveryStatus {
    static let confirming = Self(state: .confirming, checkAgainAvailable: false)
    static let failedRetryable = Self(state: .failedRetryable, checkAgainAvailable: false)
    static let delivered = Self(state: .delivered, checkAgainAvailable: false)
    static func unconfirmed(checkAgainAvailable: Bool = true) -> Self {
        Self(state: .unconfirmed, checkAgainAvailable: checkAgainAvailable)
    }
    static func failedRetryable(reason: String?) -> Self {
        Self(state: .failedRetryable, checkAgainAvailable: false, failureReason: reason)
    }
    static func waitingForConnection(since: Date, handOffUnknown: Bool = false) -> Self {
        Self(state: .waitingForConnection, checkAgainAvailable: false, waitingSince: since,
             handOffUnknown: handOffUnknown ? true : nil)
    }

    var allowsDiscard: Bool {
        allowsRetry || (state == .waitingForConnection && handOffUnknown != true)
    }

    var promisesAutomaticReplay: Bool { state == .waitingForConnection }
    var presentationIsHidden: Bool { state == .delivered }
}
