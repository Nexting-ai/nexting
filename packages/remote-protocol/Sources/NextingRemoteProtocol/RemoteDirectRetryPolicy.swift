import Foundation

/// The user owns the overall wait; only failed rounds are paced here.
public enum RemoteDirectRetryPolicy {
    public static func delay(attempt: Int) -> Duration {
        .seconds([0, 1, 2, 4, 8, 15][min(max(0, attempt), 5)])
    }

    /// Fits the existing 64-byte reason envelope, so older signaling servers
    /// preserve the round marker. This is correlation, not authentication.
    public static func failureReason(offer: RemoteSessionDescription?) -> String {
        guard let offer else { return "ice_failed" }
        let hash = offer.sdp.utf8.reduce(UInt64(14_695_981_039_346_656_037)) {
            ($0 ^ UInt64($1)) &* 1_099_511_628_211
        }
        return "ice_failed:" + String(hash, radix: 16)
    }

    public static func confirmsFailure(_ reason: String?, offer: RemoteSessionDescription?, allowLegacy: Bool) -> Bool {
        if reason == "ice_failed" { return allowLegacy }
        guard offer != nil else { return false }
        return reason == failureReason(offer: offer)
    }
}
