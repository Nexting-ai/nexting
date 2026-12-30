import Foundation

/// Capability negotiated through the session record's
/// `negotiatedCapabilities.hostFeatures`: the host understands the
/// `controlReadyRequest` signal and answers by re-sending its current
/// control readiness. Hosts that predate the tolerant decoder (`.ignored`)
/// throw on unknown signal types, so the controller must only send
/// `controlReadyRequest` when this feature is present.
public enum RemoteControlReadyRequestCapability {
    public static let controlReadyRequestV1 = "control.readyRequest.v1"

    public static func hostSupportsControlReadyRequest(
        hostFeatures: [String]?
    ) -> Bool {
        hostFeatures?.contains(controlReadyRequestV1) == true
    }
}

/// Controller-side pacing for readiness pulls. The host signals controlReady
/// on its own well inside a healthy connect; a pull is the rare edge where
/// that signal was lost to a signal-channel flap. Two pulls per session is
/// enough to distinguish loss from a host that simply cannot send.
public enum RemoteControlReadyRequestPolicy {
    /// Delays before each pull, counted from the control-transport connect.
    public static let requestDelays: [Duration] = [.milliseconds(1500), .seconds(3)]
    public static let maximumPerSession = requestDelays.count

    public static func shouldRequest(
        requestedCount: Int,
        hostSupports: Bool
    ) -> Bool {
        hostSupports && requestedCount < maximumPerSession
    }
}
