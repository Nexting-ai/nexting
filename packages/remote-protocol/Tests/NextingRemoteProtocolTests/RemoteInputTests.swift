import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func staleMotionExpiresWithoutDroppingCommittedClickOrKeyUp() {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    let now = ContinuousClock.now
    buffer.append(.pointerAbsolute(sequence: 1, x: 100, y: 200), at: now)
    buffer.append(.button(sequence: 2, button: .left, isDown: true), at: now)
    buffer.append(.button(sequence: 3, button: .left, isDown: false), at: now)
    buffer.append(.pointerMove(sequence: 4, dx: 20, dy: 0), at: now)
    #expect(buffer.drain(at: now + .seconds(1)).map(\.sequence) == [1, 2, 3])
    #expect(buffer.expiredMotionCount == 1)
}

@Test
func coalescingCannotKeepAncientMotionAliveThroughFreshSamples() throws {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    let now = ContinuousClock.now
    buffer.append(.pointerMove(sequence: 1, dx: 10, dy: 0, motionX: 10, motionY: 0), at: now)
    buffer.append(.pointerMove(sequence: 2, dx: 10, dy: 0, motionX: 20, motionY: 0), at: now + .milliseconds(200))
    buffer.append(.pointerMove(sequence: 3, dx: 2, dy: 0, motionX: 22, motionY: 0), at: now + .milliseconds(300))
    buffer.append(.pointerMove(sequence: 4, dx: 3, dy: 0, motionX: 25, motionY: 0), at: now + .milliseconds(310))
    let latest = try #require(buffer.drain(at: now + .milliseconds(320)).first)
    #expect(latest.deltaX == 5)
    #expect(latest.motionX == 5) // Every cumulative total excludes discarded travel.
    #expect(buffer.expiredMotionCount == 1)
}

@Test
func directTouchCarriesAbsoluteRemotePixels() {
    let event = RemoteInputEvent.pointerAbsolute(
        sequence: 8,
        x: 1_280,
        y: 720
    )

    #expect(event.kind == .pointerAbsolute)
    #expect(event.positionX == 1_280)
    #expect(event.positionY == 720)
    #expect(!event.isReliable)
}

@Test
func unlockRequestCarriesNoCredentialAndRoundTrips() throws {
    let event = RemoteInputEvent.unlockRequest(
        sequence: 42,
        generation: "generation-1"
    )
    try event.validate()
    #expect(event.isReliable)
    #expect(event.text == nil)
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(event)) == event)
}

@Test
func unlockCredentialValidatesBoundsRoundTripsAndNeverUsesMotionRedundancy() throws {
    let event = RemoteInputEvent.unlockCredential(
        sequence: 43,
        generation: "generation-1",
        credential: "correct-horse-battery-staple"
    ).stamped(inputEpoch: 3)
    try event.validate()
    #expect(event.isReliable)
    #expect(!RemoteInputRedundancyPolicy.isFastPathKind(event.kind))
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(event)) == event)

    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputEvent.unlockCredential(
            sequence: 44,
            generation: "generation-1",
            credential: ""
        ).validate()
    }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputEvent.unlockCredential(
            sequence: 45,
            generation: "generation-1",
            credential: "abc\0def"
        ).validate()
    }
    #expect(throws: RemoteWireError.messageTooLarge) {
        try RemoteInputEvent.unlockCredential(
            sequence: 46,
            generation: "generation-1",
            credential: String(repeating: "x", count: 4_097)
        ).validate()
    }
}

@Test
func movementCoalescesButButtonTransitionsDoNot() {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(.pointerMove(sequence: 1, dx: 3, dy: 4))
    buffer.append(.pointerMove(sequence: 2, dx: 5, dy: 6))
    buffer.append(.button(sequence: 3, button: .left, isDown: true))

    #expect(buffer.drain().map(\.sequence) == [2, 3])
}

@Test
func coalescedMovementPreservesTravelAndNewestCumulativeTotals() throws {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(
        .pointerMove(
            sequence: 1,
            dx: 3,
            dy: 4,
            motionX: 3,
            motionY: 4
        )
    )
    buffer.append(
        .pointerMove(
            sequence: 2,
            dx: 5,
            dy: 6,
            motionX: 8,
            motionY: 10
        )
    )

    let event = try #require(buffer.drain().first)
    #expect(event.sequence == 2)
    #expect(event.deltaX == 8)
    #expect(event.deltaY == 10)
    #expect(event.motionX == 8)
    #expect(event.motionY == 10)
}

@Test
func scrollCoalescesWithoutCrossingReliableBoundaries() {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(.scroll(sequence: 1, dx: 1, dy: -2))
    buffer.append(.scroll(sequence: 2, dx: 3, dy: -4))
    buffer.append(.button(sequence: 3, button: .left, isDown: true))
    buffer.append(.scroll(sequence: 4, dx: 5, dy: -6))
    buffer.append(.scroll(sequence: 5, dx: 7, dy: -8))

    let events = buffer.drain()
    #expect(events.map(\.sequence) == [2, 3, 5])
    #expect(events.map(\.deltaX) == [4, nil, 12])
    #expect(events.map(\.deltaY) == [-6, nil, -14])
    #expect(events.first?.isReliable == false)
}

@Test
func alternatingDisposableInputStaysBoundedAndPreservesTravel() throws {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)

    for index in 0..<100 {
        let sequence = UInt64(index * 3)
        buffer.append(
            .pointerMove(
                sequence: sequence,
                dx: 1,
                dy: 2,
                motionX: Double(index + 1),
                motionY: Double((index + 1) * 2)
            )
        )
        buffer.append(.scroll(sequence: sequence + 1, dx: 3, dy: -4))
        buffer.append(
            .pointerAbsolute(
                sequence: sequence + 2,
                x: Double(index),
                y: Double(index + 1)
            )
        )
    }

    let events = buffer.drain()
    let movement = try #require(events.first { $0.kind == .pointerMove })
    let scroll = try #require(events.first { $0.kind == .scroll })
    let absolute = try #require(events.first { $0.kind == .pointerAbsolute })

    #expect(events.count == 3)
    #expect(movement.deltaX == 100)
    #expect(movement.deltaY == 200)
    #expect(movement.motionX == 100)
    #expect(movement.motionY == 200)
    #expect(scroll.deltaX == 300)
    #expect(scroll.deltaY == -400)
    #expect(absolute.positionX == 99)
    #expect(absolute.positionY == 100)
}

@Test
func newMotionCoordinatesValidateAndLegacyPayloadStillDecodes() throws {
    let event = RemoteInputEvent.pointerAbsolute(
        sequence: 8,
        x: 1_280,
        y: 720,
        normalizedX: 0.5,
        normalizedY: 0.25
    )
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(event)) == event)

    let legacy = Data(
        #"{"kind":"pointer.move","sequence":9,"deltaX":2,"deltaY":3,"pressedKeys":[],"pressedButtons":[],"modifiers":0}"#.utf8
    )
    let decodedLegacy = try RemoteInputCodec.decode(legacy)
    #expect(decodedLegacy.motionX == nil)
    #expect(decodedLegacy.normalizedX == nil)

    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputEvent.pointerMove(
            sequence: 10,
            dx: 1,
            dy: 1,
            motionX: 2,
            motionY: nil
        ).validate()
    }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputEvent.pointerAbsolute(
            sequence: 11,
            x: 10,
            y: 20,
            normalizedX: 1.01,
            normalizedY: 0.5
        ).validate()
    }
}

@Test
func clickCountRoundTripsAndIsRestrictedToButtons() throws {
    for count: UInt8 in 1...3 {
        let click = RemoteInputEvent.button(sequence: 1, button: .left, isDown: true, clickCount: count)
        try click.validate()
        #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(click)) == click)
    }

    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputEvent.button(
            sequence: 2,
            button: .left,
            isDown: true,
            clickCount: 4
        ).validate()
    }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputEvent.pointerMove(
            sequence: 3,
            dx: 1,
            dy: 1,
            clickCount: 2
        ).validate()
    }
}

@Test
func clearingBufferedInputPreventsReplayAfterRecovery() {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(
        .keyboard(
            sequence: 30,
            keyCode: 0x04,
            modifiers: [],
            isDown: true
        )
    )
    buffer.append(.button(sequence: 31, button: .left, isDown: true))

    buffer.clear()
    buffer.append(.pointerMove(sequence: 32, dx: 1, dy: 2))

    #expect(buffer.drain().map(\.sequence) == [32])
}

@Test
func locatedButtonTransitionIsReliableAndRequiresBothCoordinates() throws {
    let event = RemoteInputEvent.button(
        sequence: 3,
        button: .left,
        isDown: true,
        positionX: 1_280,
        positionY: 720
    )

    #expect(event.isReliable)
    #expect(event.positionX == 1_280)
    #expect(event.positionY == 720)
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(event)) == event)

    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputEvent(
            kind: .button,
            sequence: 4,
            generation: nil,
            deltaX: nil,
            deltaY: nil,
            positionX: 10,
            positionY: nil,
            button: .left,
            isDown: true,
            pressedKeys: [],
            pressedButtons: []
        ).validate()
    }
}

@Test
func movementOnBothSidesOfReliableTransitionPreservesOrdering() {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(.pointerMove(sequence: 1, dx: 3, dy: 4))
    buffer.append(.button(sequence: 2, button: .left, isDown: true))
    buffer.append(.pointerMove(sequence: 3, dx: 5, dy: 6))
    buffer.append(.pointerMove(sequence: 4, dx: 7, dy: 8))
    buffer.append(.button(sequence: 5, button: .left, isDown: false))

    #expect(buffer.drain().map(\.sequence) == [1, 2, 4, 5])
}

@Test
func reconnectSnapshotReleasesEveryPressedInput() {
    let snapshot = RemoteInputEvent.releasedStateSnapshot(
        sequence: 9,
        generation: "generation-2"
    )

    #expect(snapshot.kind == .releasedState)
    #expect(snapshot.sequence == 9)
    #expect(snapshot.generation == "generation-2")
    #expect(snapshot.pressedKeys.isEmpty)
    #expect(snapshot.pressedButtons.isEmpty)
    #expect(snapshot.isReliable)
}

@Test
func keyboardAndDisplaySelectionUseReliableControlFrames() throws {
    let keyDown = RemoteInputEvent.keyboard(
        sequence: 10,
        keyCode: 0x04,
        modifiers: [.command],
        isDown: true
    )
    let scroll = RemoteInputEvent.scroll(sequence: 11, dx: 0, dy: -24)
    let display = RemoteInputEvent.selectDisplay(
        sequence: 12,
        displayId: "display-main"
    )

    for event in [keyDown, display] {
        #expect(event.isReliable)
        #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(event)) == event)
    }
    #expect(!scroll.isReliable)
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(scroll)) == scroll)
    #expect(keyDown.keyCode == 0x04)
    #expect(keyDown.modifiers == [.command])
}

@Test
func committedUnicodeTextUsesReliableControlFrames() throws {
    let event = RemoteInputEvent.text(
        sequence: 13,
        text: "你好 👋 Nexting"
    )

    #expect(event.kind == .text)
    #expect(event.text == "你好 👋 Nexting")
    #expect(event.isReliable)
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(event)) == event)
}

@Test
func committedTextRejectsEmptyAndOversizedPayloads() {
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputEvent.text(sequence: 14, text: "").validate()
    }
    #expect(throws: RemoteWireError.messageTooLarge) {
        try RemoteInputEvent.text(
            sequence: 15,
            text: String(repeating: "a", count: 4_097)
        ).validate()
    }
}

@Test
func inputEpochStampingPreservesFactoryCallSitesAndRoundTrips() throws {
    let unstamped = RemoteInputEvent.button(
        sequence: 16,
        button: .left,
        isDown: true
    )
    let stamped = unstamped.stamped(inputEpoch: 7)

    #expect(unstamped.inputEpoch == nil)
    #expect(stamped.inputEpoch == 7)
    #expect(stamped.sequence == unstamped.sequence)
    #expect(stamped.kind == unstamped.kind)
    #expect(
        try RemoteInputCodec.decode(RemoteInputCodec.encode(stamped))
            == stamped
    )
}

@Test
func inputCodecKeepsInitialLegacyNilButRejectsUnsafeEpoch() throws {
    let legacy = RemoteInputEvent.pointerMove(sequence: 17, dx: 1, dy: 2)
    #expect(
        try RemoteInputCodec.decode(RemoteInputCodec.encode(legacy)).inputEpoch
            == nil
    )

    #expect(throws: RemoteWireError.invalidValue) {
        try legacy.stamped(
            inputEpoch: RemoteInputEpoch.maximumSafeInteger + 1
        ).validate()
    }
}

@Test
func hostReadyBeforeControllerDisconnectConvergesOnHostEpoch() {
    var state = RemoteControllerInputEpochState()

    let initialAccepted = state.acceptControlReady(inputEpoch: 0)
    let forwardAccepted = state.acceptControlReady(inputEpoch: 1)
    #expect(initialAccepted)
    #expect(forwardAccepted)
    #expect(state.highestHostReadyEpoch == 1)

    // The engine's disconnected callback can trail the host's input.begin and
    // controlReady. It must consume the host's forward epoch, not invent 2.
    let requiredEpoch = state.markConnectionLost()
    #expect(requiredEpoch == 1)
    #expect(state.activeInputEpoch == nil)
    state.markTransportRecovered()

    #expect(state.activeInputEpoch == 1)
    #expect(
        state.stamp(
            .keyboard(sequence: 18, keyCode: 0x04, isDown: true)
        )?.inputEpoch == 1
    )
}

@Test
func controllerDisconnectBeforeHostReadyConvergesOnHostEpoch() {
    var state = RemoteControllerInputEpochState()

    let initialAccepted = state.acceptControlReady(inputEpoch: 0)
    let requiredEpoch = state.markConnectionLost()
    let duplicateLossEpoch = state.markConnectionLost()
    let staleAccepted = state.acceptControlReady(inputEpoch: 0)
    let recoveredAccepted = state.acceptControlReady(inputEpoch: 1)
    #expect(initialAccepted)
    #expect(requiredEpoch == 1)
    #expect(duplicateLossEpoch == 1)
    #expect(!staleAccepted)
    #expect(recoveredAccepted)
    state.markTransportRecovered()

    #expect(state.activeInputEpoch == 1)
    #expect(
        state.stamp(
            .button(sequence: 19, button: .left, isDown: false)
        )?.inputEpoch == 1
    )
}

@Test
func controllerEpochStateTreatsDuplicateReadyAsIdempotentAndLowerAsStale() {
    var state = RemoteControllerInputEpochState()

    let firstAccepted = state.acceptControlReady(inputEpoch: 2)
    let duplicateAccepted = state.acceptControlReady(inputEpoch: 2)
    let lowerAccepted = state.acceptControlReady(inputEpoch: 1)
    #expect(firstAccepted)
    #expect(duplicateAccepted)
    #expect(!lowerAccepted)
    #expect(state.highestHostReadyEpoch == 2)
    #expect(state.activeInputEpoch == 2)
}

@Test
func oldMacEpochZeroWaitsAfterRecoveryButWorksAfterFullSessionRebuild() {
    var recoveringState = RemoteControllerInputEpochState()

    let initialAccepted = recoveringState.acceptControlReady(inputEpoch: 0)
    let requiredEpoch = recoveringState.markConnectionLost()
    recoveringState.markTransportRecovered()
    let staleAccepted = recoveringState.acceptControlReady(inputEpoch: 0)
    #expect(initialAccepted)
    #expect(requiredEpoch == 1)
    #expect(!staleAccepted)
    #expect(recoveringState.activeInputEpoch == nil)

    var rebuiltState = RemoteControllerInputEpochState()
    let rebuiltAccepted = rebuiltState.acceptControlReady(inputEpoch: 0)
    #expect(rebuiltAccepted)
    #expect(rebuiltState.activeInputEpoch == 0)
}

private actor SuspendedInputBatchHarness {
    private var epoch: UInt64 = 1
    private var sentSequences: [UInt64] = []
    private var resumeFirstSend: CheckedContinuation<Void, Never>?

    func canSend(epoch expectedEpoch: UInt64) -> Bool {
        epoch == expectedEpoch
    }

    func send(_ event: RemoteInputEvent) async {
        sentSequences.append(event.sequence)
        guard sentSequences.count == 1 else { return }
        await withCheckedContinuation { continuation in
            resumeFirstSend = continuation
        }
    }

    func waitForFirstSend() async {
        while sentSequences.isEmpty {
            await Task.yield()
        }
    }

    func invalidateAndResume() {
        epoch &+= 1
        resumeFirstSend?.resume()
        resumeFirstSend = nil
    }

    func sent() -> [UInt64] {
        sentSequences
    }
}

@Test
func inputBatchStopsAfterEpochChangesDuringSuspendedSend() async throws {
    let harness = SuspendedInputBatchHarness()
    let events = [
        RemoteInputEvent.keyboard(
            sequence: 20,
            keyCode: 0x04,
            modifiers: [],
            isDown: true
        ),
        RemoteInputEvent.keyboard(
            sequence: 21,
            keyCode: 0x04,
            modifiers: [],
            isDown: false
        ),
        RemoteInputEvent.button(
            sequence: 22,
            button: .left,
            isDown: true
        ),
    ]

    let operation = Task {
        try await RemoteInputSendBatchOperation.run(
            events: events,
            canSend: { _ in await harness.canSend(epoch: 1) },
            send: { await harness.send($0) }
        )
    }
    await harness.waitForFirstSend()
    await harness.invalidateAndResume()
    try await operation.value

    #expect(await harness.sent() == [20])
}

private actor InputBatchCollector {
    private var events: [RemoteInputEvent] = []

    func send(_ event: RemoteInputEvent) {
        events.append(event)
    }

    func sentEvents() -> [RemoteInputEvent] {
        events
    }
}

@Test
func pendingDisplaySwitchPreservesPriorInputBeforeSelection() async throws {
    let collector = InputBatchCollector()
    let click = RemoteInputEvent.button(
        sequence: 10,
        button: .left,
        isDown: true
    )
    let select = RemoteInputEvent.selectDisplay(
        sequence: 11,
        displayId: "display-2"
    )

    try await RemoteInputSendBatchOperation.run(
        events: [click, select],
        canSend: { event in
            RemoteControllerInputAvailabilityPolicy.canSendBuffered(
                event: event,
                controllerState: .controlling,
                isDisconnecting: false,
                displaySwitchPending: true,
                pendingDisplaySelectionSequence: 11,
                awaitingSwitchFrame: false,
                awaitingRecoveryFrame: false,
                recoveryPresentationPending: false
            )
        },
        send: { await collector.send($0) }
    )

    #expect(await collector.sentEvents() == [click, select])
}

@Test
func pendingDisplaySwitchBlocksInputAfterItsQueuedSelection() async throws {
    let collector = InputBatchCollector()
    let select = RemoteInputEvent.selectDisplay(
        sequence: 11,
        displayId: "display-2"
    )
    let click = RemoteInputEvent.button(
        sequence: 12,
        button: .left,
        isDown: true
    )

    try await RemoteInputSendBatchOperation.run(
        events: [select, click],
        canSend: { event in
            RemoteControllerInputAvailabilityPolicy.canSendBuffered(
                event: event,
                controllerState: .controlling,
                isDisconnecting: false,
                displaySwitchPending: true,
                pendingDisplaySelectionSequence: 11,
                awaitingSwitchFrame: false,
                awaitingRecoveryFrame: false,
                recoveryPresentationPending: false
            )
        },
        send: { await collector.send($0) }
    )

    #expect(await collector.sentEvents() == [select])
}

@Test
func pendingDisplaySwitchStillSendsSystemKeystrokes() {
    let key = RemoteInputEvent.keyboard(
        sequence: 40,
        keyCode: 99,
        modifiers: [.function],
        isDown: true
    )
    #expect(
        RemoteControllerInputAvailabilityPolicy.canSendBuffered(
            event: key,
            controllerState: .controlling,
            isDisconnecting: false,
            displaySwitchPending: true,
            pendingDisplaySelectionSequence: 11,
            awaitingSwitchFrame: true,
            awaitingRecoveryFrame: false,
            recoveryPresentationPending: false
        )
    )
}

@Test
func normalBufferedInputSendsWithoutPendingDisplaySwitch() {
    let click = RemoteInputEvent.button(
        sequence: 25,
        button: .left,
        isDown: true
    )

    #expect(
        RemoteControllerInputAvailabilityPolicy.canSendBuffered(
            event: click,
            controllerState: .controlling,
            isDisconnecting: false,
            displaySwitchPending: false,
            pendingDisplaySelectionSequence: nil,
            awaitingSwitchFrame: false,
            awaitingRecoveryFrame: false,
            recoveryPresentationPending: false
        )
    )
}

@Test
func displaySelectionCannotBypassRecoveryOrDisconnectGates() {
    let select = RemoteInputEvent.selectDisplay(
        sequence: 26,
        displayId: "display-2"
    )

    let blockedStates = [
        (true, false, false, false),
        (false, true, false, false),
        (false, false, true, false),
        (false, false, false, true),
    ]
    for state in blockedStates {
        #expect(
            !RemoteControllerInputAvailabilityPolicy.canSendBuffered(
                event: select,
                controllerState: .controlling,
                isDisconnecting: state.0,
                displaySwitchPending: true,
                pendingDisplaySelectionSequence: 26,
                awaitingSwitchFrame: state.1,
                awaitingRecoveryFrame: state.2,
                recoveryPresentationPending: state.3
            )
        )
    }
}

@Test
func timedOutDisplaySelectionCannotLeaveStaleBufferedInput() {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(.button(sequence: 27, button: .left, isDown: true))
    buffer.append(.selectDisplay(sequence: 28, displayId: "display-2"))
    buffer.append(.button(sequence: 29, button: .left, isDown: false))

    buffer.clear()

    #expect(buffer.drain().isEmpty)
}

@Test
func clipboardControlCarriesMetadataButNeverClipboardContent() throws {
    let event = RemoteInputEvent.clipboardMetadata(
        sequence: 13,
        metadata: .init(
            changeId: "change-1",
            uniformType: "public.utf8-plain-text",
            byteCount: 12,
            sha256: String(repeating: "a", count: 64)
        )
    )
    let wire = try RemoteInputCodec.encode(event)
    let text = String(decoding: wire, as: UTF8.self)

    #expect(text.contains("public.utf8-plain-text"))
    #expect(!text.contains("secret clipboard"))
    #expect(try RemoteInputCodec.decode(wire) == event)
}

@Test
func controlCodecRejectsNonFiniteCoordinatesAndOversizedFrames() {
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteInputCodec.encode(
            .pointerMove(sequence: 14, dx: .infinity, dy: 0)
        )
    }
    #expect(throws: RemoteWireError.messageTooLarge) {
        try RemoteInputCodec.encode(
            .selectDisplay(
                sequence: 15,
                displayId: String(repeating: "d", count: 65_537)
            )
        )
    }
}

@Test
func expiredMotionOffsetSurvivesLossOfTheFirstResumedPacket() throws {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    let now = ContinuousClock.now
    func move(_ sequence: UInt64, _ dx: Double, _ total: Double) -> RemoteInputEvent {
        .pointerMove(sequence: sequence, dx: dx, dy: 0, motionX: total, motionY: 0)
    }
    buffer.append(move(1, 10, 10), at: now)
    let prior = try #require(buffer.drain(at: now).first)
    buffer.append(move(2, 20, 30), at: now)
    #expect(buffer.drain(at: now + .seconds(1)).isEmpty)
    buffer.append(move(3, 2, 32), at: now + .seconds(1))
    _ = buffer.drain(at: now + .seconds(1)) // This datagram is lost.
    buffer.append(move(4, 3, 35), at: now + .seconds(1))
    let delivered = try #require(buffer.drain(at: now + .seconds(1)).first)
    #expect(try #require(delivered.motionX) - #require(prior.motionX) == 5)
    buffer.clear() // Same epoch pause keeps the offset.
    buffer.append(move(5, 4, 39), at: now + .seconds(1))
    #expect(buffer.drain(at: now + .seconds(1)).first?.motionX == 19)
    buffer.clear(resetMotionBasis: true)
    buffer.append(move(1, 1, 1), at: now + .seconds(1))
    #expect(buffer.drain(at: now + .seconds(1)).first?.motionX == 1)
}

@Test
func releaseStateGenerationMetadataDoesNotClearPriorReliableEvents() {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(.pointerMove(sequence: 1, dx: 2, dy: 0))
    buffer.append(.button(sequence: 2, button: .left, isDown: true))
    buffer.append(.releasedStateSnapshot(sequence: 3, generation: "session-generation"))
    #expect(buffer.drain().map(\.sequence) == [1, 2, 3])
}

@Test
func explicitPixelScrollPreservesUnitsAcrossWireEpochAndCoalescing() throws {
    var mapper = RemoteControllerGestureMapper()
    let first = try #require(mapper.scroll(dx: 0, dy: 10, unit: "pixel").first).stamped(inputEpoch: 7)
    let second = try #require(mapper.scroll(dx: 0, dy: 10, unit: "pixel").first).stamped(inputEpoch: 7)
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(try RemoteInputCodec.decode(RemoteInputCodec.encode(first)))
    buffer.append(second)
    let merged = try #require(buffer.drain().first)
    #expect(merged.deltaY == 20)
    #expect(merged.scrollUnit == "pixel")
    #expect(merged.inputEpoch == 7)
    #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(merged)) == merged)
}

@Test
func legacyScrollRemainsCompatibleAndDoesNotMergeWithExplicitPixels() throws {
    let legacy = RemoteInputEvent.scroll(sequence: 1, dx: 0, dy: 20)
    let data = try RemoteInputCodec.encode(legacy)
    #expect(!String(decoding: data, as: UTF8.self).contains("scrollUnit"))
    #expect(try RemoteInputCodec.decode(data).scrollUnit == nil)
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    buffer.append(legacy)
    buffer.append(.scroll(sequence: 2, dx: 0, dy: 20, unit: "pixel"))
    buffer.append(.scroll(sequence: 3, dx: 0, dy: 20))
    #expect(buffer.drain().map(\.sequence) == [1, 2, 3])
    #expect(throws: RemoteWireError.self) {
        try RemoteInputEvent.scroll(sequence: 4, dx: 0, dy: 1, unit: "invalid").validate()
    }
}
