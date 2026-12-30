import Foundation

/// Receiver-local display data, independent of the complete snapshot used by
/// quality policy. Missing counters stay unknown; this is never sent on the wire.
public struct RemoteConnectionStatistics: Equatable, Sendable {
    public let roundTripTimeMs: Double?
    public let packetLossFraction: Double?
    public let receivedVideoBitrateBps: Double?

    public init(roundTripTimeMs: Double?, packetLossFraction: Double?, receivedVideoBitrateBps: Double?) {
        self.roundTripTimeMs = Self.nonnegative(roundTripTimeMs)
        self.packetLossFraction = Self.nonnegative(packetLossFraction).flatMap { $0 <= 1 ? $0 : nil }
        self.receivedVideoBitrateBps = Self.nonnegative(receivedVideoBitrateBps)
    }

    private static func nonnegative(_ value: Double?) -> Double? {
        value.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
    }
}
