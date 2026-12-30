import Foundation

/// Confirms system input injection only, never application response or pixels.
public struct RemoteInputReceipt: Codable, Equatable, Hashable, Sendable {
    public let sequence: UInt64
    public let epoch: UInt64

    public init(sequence: UInt64, epoch: UInt64) {
        self.sequence = sequence
        self.epoch = epoch
    }

    public static func requested(by event: RemoteInputEvent) -> Self? {
        guard event.kind == .button, event.isDown == true,
            event.sequence > 0, let epoch = event.inputEpoch else { return nil }
        return .init(sequence: event.sequence, epoch: epoch)
    }
}

/// Bounded, passive diagnostics. Missing receipts never retry a click or gate input.
public struct RemoteInputReceiptTracker: Sendable {
    private struct Entry: Sendable {
        let receipt: RemoteInputReceipt
        let queued: Double
        var sent: Double?
        var acknowledged: Double?
    }
    private var pending: [Entry] = []
    public init() {}

    public mutating func queued(_ receipt: RemoteInputReceipt, at now: Double) {
        expire(at: now)
        guard now.isFinite, !pending.contains(where: { $0.receipt == receipt }) else { return }
        if pending.count >= 64 { pending.removeFirst() }
        pending.append(.init(receipt: receipt, queued: now))
    }

    public mutating func sent(_ receipt: RemoteInputReceipt, at now: Double) {
        guard now.isFinite, let index = pending.firstIndex(where: { $0.receipt == receipt }),
            now >= pending[index].queued, pending[index].sent == nil else { return }
        pending[index].sent = now
    }

    public mutating func acknowledged(_ receipt: RemoteInputReceipt, at now: Double) -> [String: Double]? {
        expire(at: now)
        guard now.isFinite, let index = pending.firstIndex(where: { $0.receipt == receipt }),
            pending[index].acknowledged == nil else { return nil }
        let entry = pending[index]
        pending[index].acknowledged = now
        var fields = identity(receipt, stage: 5)
        fields["inputQueuedToAckMs"] = (now - entry.queued) * 1000
        if let sent = entry.sent, sent <= now {
            fields["inputQueueMs"] = (sent - entry.queued) * 1000
            fields["inputSendToAckMs"] = (now - sent) * 1000
        }
        return fields
    }

    /// First presentation *after receipt*, not a claim that this frame contains
    /// the application result. It may have been captured before the click.
    public mutating func presented(at now: Double) -> [[String: Double]] {
        guard now.isFinite else { return [] }
        expire(at: now)
        var results: [[String: Double]] = []
        pending.removeAll { entry in
            guard let acknowledged = entry.acknowledged, now >= acknowledged else { return false }
            var fields = identity(entry.receipt, stage: 6)
            fields["inputAckToPresentationMs"] = (now - acknowledged) * 1000
            results.append(fields)
            return true
        }
        return results
    }

    public mutating func reset() { pending.removeAll(keepingCapacity: true) }

    private mutating func expire(at now: Double) {
        guard now.isFinite else { return }
        pending.removeAll { now < $0.queued || now - $0.queued > 15 }
    }
}

private func identity(_ receipt: RemoteInputReceipt, stage: Double) -> [String: Double] {
    ["inputStage": stage, "inputSequence": Double(receipt.sequence), "inputEpoch": Double(receipt.epoch)]
}
