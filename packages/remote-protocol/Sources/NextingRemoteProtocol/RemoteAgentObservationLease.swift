import Foundation

/// Optional observation has its own sequence space and an expiring lease.
/// It can neither inject input nor keep itself running after the phone leaves.
public struct RemoteAgentObservationLease: Sendable {
    public static let lifetime: Duration = .seconds(8)
    private var lastSequence: UInt64 = 0
    private var expiresAt: ContinuousClock.Instant?

    public init() {}

    public mutating func receive(
        _ input: RemoteInputEvent,
        generation: String,
        inputEpoch: UInt64,
        now: ContinuousClock.Instant = .now
    ) -> Bool {
        guard input.kind == .agentObserve, input.generation == generation,
            input.inputEpoch == inputEpoch, input.sequence > lastSequence,
            let enabled = input.isDown
        else { return false }
        lastSequence = input.sequence
        expiresAt = enabled ? now.advanced(by: Self.lifetime) : nil
        return true
    }

    public var sequence: UInt64 { lastSequence }

    public mutating func revoke() { expiresAt = nil }

    public func isActive(now: ContinuousClock.Instant = .now) -> Bool {
        expiresAt.map { $0 > now } ?? false
    }
}
