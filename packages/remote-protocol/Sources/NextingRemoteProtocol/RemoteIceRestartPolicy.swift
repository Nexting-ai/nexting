import Foundation

/// Capability negotiated through the session record's
/// `negotiatedCapabilities.hostFeatures`: the host understands the
/// `restartRequest` signal and can drive an ICE restart (or re-offer an
/// in-flight one) when the controller's media path dies. Hosts that predate
/// the tolerant decoder (`.ignored`) throw on unknown signal types, so the
/// controller must only send `restartRequest` when this feature is present.
public enum RemoteIceRestartCapability {
    public static let restartRequestV1 = "ice.restartRequest.v1"

    public static func hostSupportsRestartRequest(
        hostFeatures: [String]?
    ) -> Bool {
        hostFeatures?.contains(restartRequestV1) == true
    }
}

/// Controller-side pacing for restart requests. The Mac is the offerer, so
/// a phone whose candidates all died (WiFi↔cellular switch) can only ask.
/// Nudges are rare edges, not a stream: one on ICE failure while signaling
/// is up, one after a signaling rejoin that brought no restart offer, with
/// room for one more real network change inside the same outage.
public enum RemoteIceRestartRequestPolicy {
    public static let maximumPerOutage = 3

    /// Grace after a signaling rejoin for a buffered or in-flight host offer
    /// before asking for a fresh one. Cloud flushes buffered frames instantly
    /// on join; a host that noticed the outage on its own offers within its
    /// own detection + gather window, well under this bound.
    public static let offerGraceSeconds = 3

    public static func shouldRequest(
        requestedCount: Int,
        hostSupports: Bool
    ) -> Bool {
        hostSupports && requestedCount < maximumPerOutage
    }
}
