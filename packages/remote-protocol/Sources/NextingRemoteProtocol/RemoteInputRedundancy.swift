import Foundation

/// Loss-resilient discrete input (clicks, keys, text).
///
/// The reliable ordered `control` channel stays authoritative. After a host
/// announces support, the controller stamps every control-channel input of
/// the active epoch with a dense per-epoch `orderSequence` and also sends
/// clicks/keys/text as duplicate copies on the unordered, zero-retransmit
/// `motion` channel. The host applies the first copy of each order sequence,
/// strictly in order, so a lost packet waiting for SCTP retransmission no
/// longer delays later discrete input that already arrived on a fast copy.
public enum RemoteInputRedundancyCapability {
    /// Controller → host through `requestedCapabilities.features`. A host
    /// sends the in-band announcement only to controllers advertising it;
    /// older controllers would treat the announcement as invalid input.
    public static let v1 = "input.redundant.v1"
}

public enum RemoteInputRedundancyPolicy {
    /// Fast-copy offsets after the reliable copy was accepted locally. The
    /// immediate copy avoids receiver head-of-line blocking behind an earlier
    /// retransmission; later copies leave the original packet's loss burst.
    /// All channels share one SCTP congestion window: in the native loss
    /// harness a fourth copy (0/10/30/60 ms) produced more association stalls
    /// than these three, so do not add copies without that evidence.
    public static let fastCopyDelays: [Duration] = [
        .zero, .milliseconds(20), .milliseconds(60),
    ]
    /// Fast copies waiting for an earlier order sequence. Overflow drops only
    /// the fast copy; its reliable copy still arrives in order.
    public static let maximumHeldEvents = 64

    public static func isFastPathKind(_ kind: RemoteInputKind) -> Bool {
        kind == .button || kind == .keyboard || kind == .text
    }
}

/// Host → controller announcement on the ordered control channel, sent
/// immediately before each data-channel `controlReady` so it always precedes
/// the first input of the epoch it enables.
public enum RemoteInputRedundancyCodec {
    public static let messageType = "inputRedundancy"
    private static let maximumBytes = 256

    private struct Envelope: Codable {
        let type: String
        let version: Int
    }

    public static func announcement() -> Data {
        // Fixed literal: encoding cannot fail and needs no validation path.
        Data(#"{"type":"inputRedundancy","version":1}"#.utf8)
    }

    public static func isAnnouncement(_ data: Data) -> Bool {
        guard data.count <= maximumBytes,
            let envelope = try? JSONDecoder().decode(Envelope.self, from: data)
        else { return false }
        return envelope.type == messageType && envelope.version == 1
    }
}

public struct RemoteInputRedundancyDiagnostics: Equatable, Sendable {
    /// Host: first arrival of an order sequence came from a fast copy.
    public var fastPathWins = 0
    /// Host: first arrival came from the reliable control channel.
    public var reliablePathWins = 0
    /// Host: copies whose order sequence was already applied or held.
    public var duplicatesDropped = 0
    /// Host: fast copies that waited for an earlier order sequence.
    public var reorderWaits = 0
    /// Host: order sequences the reliable channel proved were never sent.
    public var reliableGapSkips = 0
    /// Host: copies from an older input epoch (never replayed).
    public var staleEpochDropped = 0
    /// Host: fast copies dropped because the bounded hold window was full.
    public var holdOverflowDrops = 0
    /// Controller: fast copies accepted by the local data channel.
    public var fastCopiesSent = 0
    /// Controller: fast copies abandoned (closed, epoch changed, backpressure).
    public var fastCopiesAbandoned = 0

    public init() {}

    public var isEmpty: Bool { self == .init() }

    /// Numeric-only summary; never contains input contents.
    public var summary: String {
        "fastWins=\(fastPathWins) reliableWins=\(reliablePathWins) "
            + "duplicates=\(duplicatesDropped) reorderWaits=\(reorderWaits) "
            + "gapSkips=\(reliableGapSkips) staleEpoch=\(staleEpochDropped) "
            + "holdOverflow=\(holdOverflowDrops) copiesSent=\(fastCopiesSent) "
            + "copiesAbandoned=\(fastCopiesAbandoned)"
    }
}

/// Controller-side dense per-epoch order counter.
public struct RemoteInputOrderCounter: Sendable {
    private var epoch: UInt64?
    private var next: UInt64 = 1

    public init() {}

    /// Returns the event stamped with the next order sequence of its epoch.
    /// Events without an epoch, or from an older epoch (late releases), stay
    /// unsequenced so they can never restart the current epoch's counter.
    public mutating func stamp(_ event: RemoteInputEvent) -> RemoteInputEvent {
        guard let inputEpoch = event.inputEpoch,
            epoch.map({ inputEpoch >= $0 }) ?? true
        else { return event.withOrderSequence(nil) }
        if epoch != inputEpoch {
            epoch = inputEpoch
            next = 1
        }
        let sequence = next
        next = min(next + 1, RemoteInputEpoch.maximumSafeInteger)
        return event.withOrderSequence(sequence)
    }

    public mutating func reset() {
        epoch = nil
        next = 1
    }

    /// A pending fast copy stays useful only while its epoch is still current.
    public func isCurrent(epoch: UInt64?) -> Bool {
        epoch != nil && self.epoch == epoch
    }
}

/// Host-side deduplication and ordering of redundant discrete input.
///
/// Guarantees, per input epoch:
/// - each order sequence is delivered at most once;
/// - delivery is strictly ascending, so key/button down and up never invert;
/// - a fast copy never skips a missing predecessor. Only the reliable ordered
///   channel can prove a predecessor was never sent, because its copies arrive
///   in order; that arrival releases held successors without waiting longer;
/// - a newer epoch discards held older-epoch copies; older-epoch copies are
///   dropped, never replayed into a recovered epoch.
public struct RemoteInputSequencer: Sendable {
    public enum Path: Sendable, Equatable {
        case fast
        case reliable
    }

    private var epoch: UInt64?
    private var nextExpected: UInt64 = 1
    private var held: [UInt64: RemoteInputEvent] = [:]
    private let maximumHeld: Int
    public private(set) var diagnostics = RemoteInputRedundancyDiagnostics()

    public init(maximumHeld: Int = RemoteInputRedundancyPolicy.maximumHeldEvents) {
        self.maximumHeld = max(1, maximumHeld)
    }

    public var heldCount: Int { held.count }

    /// Events ready for the existing epoch-fenced input pipeline, in order.
    public mutating func accept(
        _ event: RemoteInputEvent,
        path: Path
    ) -> [RemoteInputEvent] {
        guard let order = event.orderSequence, let inputEpoch = event.inputEpoch else {
            return [event]
        }
        if let epoch, inputEpoch < epoch {
            diagnostics.staleEpochDropped += 1
            return []
        }
        if epoch != inputEpoch {
            epoch = inputEpoch
            nextExpected = 1
            held.removeAll(keepingCapacity: true)
        }
        if order < nextExpected || held[order] != nil {
            diagnostics.duplicatesDropped += 1
            return []
        }
        if order > nextExpected {
            switch path {
            case .fast:
                guard held.count < maximumHeld else {
                    diagnostics.holdOverflowDrops += 1
                    return []
                }
                held[order] = event
                diagnostics.reorderWaits += 1
                return []
            case .reliable:
                // Ordered reliable delivery: predecessors that have not
                // arrived on this channel were never accepted by the
                // controller's channel. Release held fast copies before it.
                var released: [RemoteInputEvent] = []
                for key in held.keys.filter({ $0 < order }).sorted() {
                    if let value = held.removeValue(forKey: key) {
                        released.append(value)
                    }
                }
                diagnostics.reliableGapSkips += Int(order - nextExpected) - released.count
                diagnostics.fastPathWins += released.count
                diagnostics.reliablePathWins += 1
                released.append(event)
                nextExpected = order + 1
                released.append(contentsOf: drainHeld())
                return released
            }
        }
        switch path {
        case .fast: diagnostics.fastPathWins += 1
        case .reliable: diagnostics.reliablePathWins += 1
        }
        nextExpected = order + 1
        return [event] + drainHeld()
    }

    public mutating func reset() {
        epoch = nil
        nextExpected = 1
        held.removeAll(keepingCapacity: true)
    }

    private mutating func drainHeld() -> [RemoteInputEvent] {
        var released: [RemoteInputEvent] = []
        while let next = held.removeValue(forKey: nextExpected) {
            released.append(next)
            diagnostics.fastPathWins += 1
            nextExpected += 1
        }
        return released
    }
}
