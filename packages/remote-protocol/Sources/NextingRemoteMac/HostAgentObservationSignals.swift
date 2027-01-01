import Foundation

/// The ingress is synchronous: a focus storm cannot create a Task/actor mailbox
/// entry per event. Only one newest revision waits behind the executing probe.
public final class HostAgentObservationSignals: @unchecked Sendable {
    public let events: AsyncStream<UInt64>
    private let continuation: AsyncStream<UInt64>.Continuation
    private let lock = NSLock()
    private var value: UInt64 = 0
    private var stopped = false
    private var timer: DispatchSourceTimer?

    public init() {
        (events, continuation) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
    }

    public var revision: UInt64 { lock.withLock { value } }

    public func invalidate() {
        lock.withLock {
            guard !stopped else { return }
            value &+= 1
            continuation.yield(value)
        }
    }

    public func isCurrent(_ revision: UInt64) -> Bool {
        lock.withLock { !stopped && value == revision }
    }

    public func startFallbackTimer() {
        lock.withLock {
            guard !stopped, timer == nil else { return }
            let source = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
            source.schedule(deadline: .now() + 5, repeating: 5, leeway: .milliseconds(250))
            source.setEventHandler { [weak self] in self?.invalidate() }
            timer = source
            source.resume()
        }
    }

    public func finish() {
        lock.withLock {
            guard !stopped else { return }
            stopped = true
            timer?.cancel()
            timer = nil
            continuation.finish()
        }
    }

    /// One consumer for an observation lease. There is no separate Task for a
    /// probe: cancellation keeps ownership until the supplied operation returns.
    public func consume(_ probe: @Sendable (UInt64) async -> Bool) async {
        var previousStart: ContinuousClock.Instant?
        var consumed: UInt64 = 0
        for await event in events {
            guard !Task.isCancelled else { break }
            if event <= consumed { continue }
            do {
                try await Task.sleep(until: Self.startTime(now: .now, previous: previousStart), clock: .continuous)
            } catch { break }
            let current = revision
            consumed = current
            guard isCurrent(current), !Task.isCancelled else { break }
            previousStart = .now
            if !(await probe(current)) { break }
        }
    }

    public static func startTime(now: ContinuousClock.Instant, previous: ContinuousClock.Instant?) -> ContinuousClock.Instant {
        max(now.advanced(by: .milliseconds(150)), previous?.advanced(by: .seconds(1)) ?? now)
    }

    deinit { timer?.cancel(); continuation.finish() }
}

/// Shared by periodic and explicit probes, including replacement remote sessions.
/// Cancellation/soft timeout does not release the slot: only actual return does.
final class HostAgentProbeAdmission: @unchecked Sendable {
    private let lock = NSLock()
    private var occupied = false
    private var lastStarted: ContinuousClock.Instant?
    func acquire(minimumInterval: Duration = .zero) -> Bool {
        lock.withLock {
            guard !occupied, lastStarted.map({ $0.duration(to: .now) >= minimumInterval }) ?? true else { return false }
            lastStarted = .now
            occupied = true
            return true
        }
    }
    func release() { lock.withLock { occupied = false } }
}
