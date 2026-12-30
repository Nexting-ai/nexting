import Foundation
import NextingRemoteProtocol
import Testing

private func key(_ order: UInt64, down: Bool, epoch: UInt64 = 4, code: UInt16 = 0) -> RemoteInputEvent {
    RemoteInputEvent.keyboard(sequence: 100 + order, keyCode: code, isDown: down)
        .stamped(inputEpoch: epoch)
        .withOrderSequence(order)
}

private func orders(_ events: [RemoteInputEvent]) -> [UInt64] {
    events.compactMap(\.orderSequence)
}

@Test
func orderSequenceRoundTripsAndStaysOffTheLegacyWire() throws {
    let legacy = try RemoteInputCodec.encode(
        .keyboard(sequence: 1, keyCode: 0, isDown: true).stamped(inputEpoch: 2)
    )
    #expect(!String(decoding: legacy, as: UTF8.self).contains("orderSequence"))
    let sequenced = key(7, down: true)
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(sequenced)) == sequenced)
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(sequenced)).orderSequence == 7)
}

@Test
func orderSequenceRequiresAnEpochAndAPositiveSafeValue() {
    let unstamped = RemoteInputEvent.keyboard(sequence: 1, keyCode: 0, isDown: true)
        .withOrderSequence(1)
    #expect(throws: RemoteWireError.self) { try RemoteInputCodec.encode(unstamped) }
    #expect(throws: RemoteWireError.self) { try RemoteInputCodec.encode(key(0, down: true)) }
    #expect(throws: RemoteWireError.self) {
        try RemoteInputCodec.encode(key(RemoteInputEpoch.maximumSafeInteger + 1, down: true))
    }
}

@Test
func announcementIsRecognizedOnlyInItsExactShape() throws {
    #expect(RemoteInputRedundancyCodec.isAnnouncement(RemoteInputRedundancyCodec.announcement()))
    #expect(!RemoteInputRedundancyCodec.isAnnouncement(Data(#"{"type":"inputRedundancy","version":2}"#.utf8)))
    #expect(!RemoteInputRedundancyCodec.isAnnouncement(
        try RemoteHostMessageCodec.encode(.controlReady(inputEpoch: 1))
    ))
    #expect(throws: (any Error).self) {
        try RemoteHostMessageCodec.decode(RemoteInputRedundancyCodec.announcement())
    }
}

@Test
func counterIsDensePerEpochAndNeverRestartsFromALateOlderEpoch() {
    var counter = RemoteInputOrderCounter()
    let base = RemoteInputEvent.keyboard(sequence: 1, keyCode: 0, isDown: true)
    #expect(counter.stamp(base).orderSequence == nil)
    #expect(counter.stamp(base.stamped(inputEpoch: 3)).orderSequence == 1)
    #expect(counter.stamp(base.stamped(inputEpoch: 3)).orderSequence == 2)
    #expect(counter.stamp(base.stamped(inputEpoch: 4)).orderSequence == 1)
    // A late release stamped with the previous epoch stays unsequenced.
    #expect(counter.stamp(base.stamped(inputEpoch: 3)).orderSequence == nil)
    #expect(counter.stamp(base.stamped(inputEpoch: 4)).orderSequence == 2)
    #expect(counter.isCurrent(epoch: 4))
    #expect(!counter.isCurrent(epoch: 3))
    #expect(!counter.isCurrent(epoch: nil))
}

@Test
func sequencerDeliversFirstCopyOnceAndDropsDuplicates() {
    var sequencer = RemoteInputSequencer()
    #expect(orders(sequencer.accept(key(1, down: true), path: .fast)) == [1])
    #expect(sequencer.accept(key(1, down: true), path: .fast).isEmpty)
    #expect(sequencer.accept(key(1, down: true), path: .reliable).isEmpty)
    #expect(orders(sequencer.accept(key(2, down: false), path: .reliable)) == [2])
    #expect(sequencer.accept(key(2, down: false), path: .fast).isEmpty)
    #expect(sequencer.diagnostics.fastPathWins == 1)
    #expect(sequencer.diagnostics.reliablePathWins == 1)
    #expect(sequencer.diagnostics.duplicatesDropped == 3)
}

@Test
func fastCopyNeverOvertakesAMissingPredecessorSoKeyUpCannotPrecedeKeyDown() {
    var sequencer = RemoteInputSequencer()
    // key-up (2) arrives on a fast copy while key-down (1) waits for SCTP.
    #expect(sequencer.accept(key(2, down: false), path: .fast).isEmpty)
    #expect(sequencer.accept(key(3, down: true, code: 1), path: .fast).isEmpty)
    #expect(sequencer.heldCount == 2)
    let released = sequencer.accept(key(1, down: true), path: .reliable)
    #expect(orders(released) == [1, 2, 3])
    #expect(released.map(\.isDown) == [true, false, true])
    #expect(sequencer.diagnostics.reorderWaits == 2)
    // Their late reliable copies are duplicates.
    #expect(sequencer.accept(key(2, down: false), path: .reliable).isEmpty)
    #expect(sequencer.accept(key(3, down: true, code: 1), path: .reliable).isEmpty)
    #expect(sequencer.heldCount == 0)
}

@Test
func reliableArrivalProvesAGapWasNeverSentAndReleasesHeldSuccessors() {
    var sequencer = RemoteInputSequencer()
    #expect(orders(sequencer.accept(key(1, down: true), path: .reliable)) == [1])
    // 2 failed locally (backpressure) and has no fast copy; 4 is held.
    #expect(sequencer.accept(key(4, down: true), path: .fast).isEmpty)
    #expect(orders(sequencer.accept(key(3, down: false), path: .reliable)) == [3, 4])
    #expect(sequencer.diagnostics.reliableGapSkips == 1)
    #expect(sequencer.accept(key(2, down: true), path: .fast).isEmpty)
}

@Test
func newerEpochDiscardsHeldCopiesAndOlderEpochIsNeverReplayed() {
    var sequencer = RemoteInputSequencer()
    #expect(sequencer.accept(key(2, down: true, epoch: 4), path: .fast).isEmpty)
    // Recovery opened epoch 5; the held epoch-4 copy must never be applied.
    #expect(orders(sequencer.accept(key(1, down: true, epoch: 5), path: .fast)) == [1])
    #expect(sequencer.heldCount == 0)
    #expect(sequencer.accept(key(1, down: true, epoch: 4), path: .reliable).isEmpty)
    #expect(sequencer.accept(key(3, down: true, epoch: 4), path: .reliable).isEmpty)
    #expect(sequencer.diagnostics.staleEpochDropped == 2)
    #expect(orders(sequencer.accept(key(2, down: false, epoch: 5), path: .reliable)) == [2])
}

@Test
func holdWindowIsBoundedAndOverflowFallsBackToTheReliableCopy() {
    var sequencer = RemoteInputSequencer(maximumHeld: 2)
    #expect(sequencer.accept(key(2, down: true), path: .fast).isEmpty)
    #expect(sequencer.accept(key(3, down: false), path: .fast).isEmpty)
    #expect(sequencer.accept(key(4, down: true), path: .fast).isEmpty)
    #expect(sequencer.diagnostics.holdOverflowDrops == 1)
    #expect(orders(sequencer.accept(key(1, down: true), path: .reliable)) == [1, 2, 3])
    #expect(orders(sequencer.accept(key(4, down: true), path: .reliable)) == [4])
}

@Test
func unsequencedInputPassesThroughUnchanged() {
    var sequencer = RemoteInputSequencer()
    let legacy = RemoteInputEvent.keyboard(sequence: 1, keyCode: 0, isDown: true).stamped(inputEpoch: 4)
    #expect(sequencer.accept(legacy, path: .reliable) == [legacy])
    #expect(sequencer.diagnostics.isEmpty)
}

@Test
func lossySimulationAppliesEveryEventExactlyOnceInOrderWithoutStuckKeys() {
    // Deterministic lossy delivery: each event has a reliable copy (always
    // arrives, possibly late and in order) and four independent fast copies.
    var generator = SplitMix(seed: 0x5EED)
    var sequencer = RemoteInputSequencer()
    let count: UInt64 = 400
    struct Arrival { let time: Int; let event: RemoteInputEvent; let path: RemoteInputSequencer.Path }
    var arrivals: [Arrival] = []
    var reliableClock = 0
    for order in 1...count {
        let event = key(order, down: order % 2 == 1, code: UInt16((order - 1) / 2 % 16))
        let sendTime = Int(order) * 5
        // Ordered reliable stream: a lost packet delays everything behind it.
        let retransmit = generator.next() % 4 == 0 ? 200 : 0
        reliableClock = max(reliableClock, sendTime + 40 + retransmit)
        arrivals.append(.init(time: reliableClock, event: event, path: .reliable))
        for offset in [0, 10, 30, 60] where generator.next() % 3 != 0 {
            arrivals.append(.init(time: sendTime + offset + 40 + Int(generator.next() % 30),
                event: event, path: .fast))
        }
    }
    var applied: [RemoteInputEvent] = []
    for arrival in arrivals.sorted(by: { $0.time < $1.time }) {
        applied += sequencer.accept(arrival.event, path: arrival.path)
    }
    #expect(orders(applied) == Array(1...count))
    var pressed = Set<UInt16>()
    for event in applied {
        guard let code = event.keyCode else { continue }
        if event.isDown == true {
            #expect(!pressed.contains(code))
            pressed.insert(code)
        } else {
            #expect(pressed.contains(code))
            pressed.remove(code)
        }
    }
    #expect(pressed.isEmpty)
    #expect(sequencer.diagnostics.fastPathWins > sequencer.diagnostics.reliablePathWins)
    #expect(sequencer.heldCount == 0)
}

private struct SplitMix {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
