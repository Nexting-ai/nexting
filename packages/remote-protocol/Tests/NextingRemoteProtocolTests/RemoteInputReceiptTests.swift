import Testing
@testable import NextingRemoteProtocol

@Test func inputReceiptMeasuresDeliveryWithoutPretendingToProveApplicationResponse() {
    var tracker = RemoteInputReceiptTracker()
    let receipt = RemoteInputReceipt(sequence: 42, epoch: 3)
    tracker.queued(receipt, at: 10)
    tracker.sent(receipt, at: 10.01)
    #expect(tracker.acknowledged(.init(sequence: 42, epoch: 2), at: 10.2) == nil)
    let fields = tracker.acknowledged(receipt, at: 10.21)
    #expect(abs((fields?["inputQueueMs"] ?? -1) - 10) < 0.001)
    #expect(abs((fields?["inputSendToAckMs"] ?? -1) - 200) < 0.001)
    #expect(tracker.acknowledged(receipt, at: 10.22) == nil)
    let display = tracker.presented(at: 10.25)
    #expect(display.count == 1)
    #expect(abs((display.first?["inputAckToPresentationMs"] ?? -1) - 40) < 0.001)
    #expect(tracker.presented(at: 10.26).isEmpty)
}

@Test func inputReceiptResetExpiryAndCapacityPreventStaleAttribution() {
    var tracker = RemoteInputReceiptTracker()
    let receipt = RemoteInputReceipt(sequence: 1, epoch: 1)
    tracker.queued(receipt, at: 0)
    #expect(tracker.acknowledged(receipt, at: 16) == nil)
    tracker.queued(receipt, at: 20)
    tracker.reset()
    #expect(tracker.acknowledged(receipt, at: 20.1) == nil)
    for sequence in 1...65 { tracker.queued(.init(sequence: UInt64(sequence), epoch: 1), at: 30) }
    #expect(tracker.acknowledged(receipt, at: 30.1) == nil)
    #expect(tracker.acknowledged(.init(sequence: 65, epoch: 1), at: 30.1) != nil)
    tracker.reset()
    #expect(tracker.presented(at: 30.2).isEmpty)
}

@Test func receiptIgnoresUnsentInvalidAndClockReversedEvidence() {
    var tracker = RemoteInputReceiptTracker()
    let receipt = RemoteInputReceipt(sequence: 1, epoch: 1)
    tracker.queued(receipt, at: 5)
    #expect(tracker.acknowledged(receipt, at: .nan) == nil)
    #expect(tracker.acknowledged(receipt, at: 6) != nil)
    #expect(tracker.presented(at: .infinity).isEmpty)
    #expect(tracker.presented(at: 6.1).count == 1)
    tracker.queued(receipt, at: 10)
    #expect(tracker.acknowledged(receipt, at: 9) == nil)
}
