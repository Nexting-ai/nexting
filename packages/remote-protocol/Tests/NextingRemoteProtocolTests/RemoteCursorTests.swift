import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func localCursorOverlayStaysPointerSized() {
    #expect(RemoteCursorOverlayMetrics.width == 6)
    #expect(RemoteCursorOverlayMetrics.height == 9)
}

@Test
func inboundCursorEchoIsHeldDuringLocalMotion() {
    var gate = RemoteCursorEchoGate()
    let live = cursorState(sequence: 1, x: 0.2, y: 0.3)
    let echo = cursorState(sequence: 2, x: 0.45, y: 0.55)

    #expect(gate.receiveInbound(live) == live)
    gate.beginLocalMotion()
    #expect(gate.receiveInbound(echo) == nil)
    gate.endLocalMotion(predicted: live)
    #expect(gate.receiveInbound(echo) == nil)
}

@Test
func afterLiftStaleEchoesDoNotReplayTheSwipe() {
    var gate = RemoteCursorEchoGate()
    let start = cursorState(sequence: 1, x: 0.10, y: 0.20)
    let mid = cursorState(sequence: 5, x: 0.28, y: 0.34)
    let predicted = cursorState(sequence: 1, x: 0.46, y: 0.48)
    let caughtUp = cursorState(sequence: 9, x: 0.455, y: 0.482)

    #expect(gate.receiveInbound(start) == start)
    gate.beginLocalMotion()
    #expect(gate.receiveInbound(mid) == nil)
    gate.endLocalMotion(predicted: predicted)
    #expect(gate.receiveInbound(mid) == nil)
    #expect(gate.receiveInbound(caughtUp) == caughtUp)
    #expect(gate.receiveInbound(cursorState(sequence: 10, x: 0.46, y: 0.49)) == cursorState(sequence: 10, x: 0.46, y: 0.49))
}

@Test
func hiddenCursorOnAnotherDisplaySeedsOverlayAtTheViewedCenter() {
    let hidden = RemoteCursorState(
        sequence: 8,
        displayId: "display-a",
        normalizedX: 1,
        normalizedY: 0.4,
        logicalWidth: 1_512,
        logicalHeight: 982,
        isVisible: false,
        kind: RemoteCursorKind.ibeam.rawValue
    )
    let pixels = RemoteSize(width: 1_512, height: 982)

    let seeded = RemoteCursorLocalPrediction.takeover(
        current: hidden,
        displayId: "display-a",
        logicalWidth: pixels.width,
        logicalHeight: pixels.height
    )
    let moved = RemoteCursorLocalPrediction.predictRelative(
        current: hidden,
        dx: 151.2,
        dy: 0,
        displayId: "display-a",
        remotePixels: pixels
    )

    #expect(seeded?.normalizedX == 0.5)
    #expect(seeded?.normalizedY == 0.5)
    #expect(seeded?.isVisible == true)
    #expect(seeded?.kind == RemoteCursorKind.arrow.rawValue)
    #expect(moved?.normalizedX == 0.6)
    #expect(moved?.normalizedY == 0.5)
    #expect(moved?.isVisible == true)
}

@Test
func missingOverlayAlsoSeedsAtTheViewedCenter() {
    let pixels = RemoteSize(width: 1_000, height: 800)
    let seeded = RemoteCursorLocalPrediction.takeover(
        current: nil,
        displayId: "display-b",
        logicalWidth: pixels.width,
        logicalHeight: pixels.height
    )

    #expect(seeded?.displayId == "display-b")
    #expect(seeded?.normalizedX == 0.5)
    #expect(seeded?.normalizedY == 0.5)
    #expect(seeded?.isVisible == true)
}

@Test
func visibleOverlayDoesNotJumpToCenterOnTakeover() {
    let live = cursorState(sequence: 3, x: 0.2, y: 0.3)
    #expect(
        RemoteCursorLocalPrediction.takeover(
            current: live,
            displayId: "display-a",
            logicalWidth: live.logicalWidth,
            logicalHeight: live.logicalHeight
        ) == nil
    )
    let moved = RemoteCursorLocalPrediction.predictRelative(
        current: live,
        dx: 151.2,
        dy: 0,
        displayId: "display-a",
        remotePixels: .init(width: 1_512, height: 982)
    )
    #expect(moved?.normalizedX == 0.3)
    #expect(moved?.normalizedY == 0.3)
    #expect(moved?.kind == live.kind)
}

private func cursorState(
    sequence: UInt64,
    x: Double,
    y: Double
) -> RemoteCursorState {
    .init(
        sequence: sequence,
        displayId: "display-a",
        normalizedX: x,
        normalizedY: y,
        logicalWidth: 1_512,
        logicalHeight: 982,
        isVisible: true
    )
}

@Test
func cursorForPendingDisplayIsAppliedOnlyAfterReliableActivation() throws {
    var reconciler = RemoteCursorReconciler()
    let cursor = RemoteCursorState(
        sequence: 1,
        displayId: "display-b",
        normalizedX: 0.25,
        normalizedY: 0.75,
        logicalWidth: 1_920,
        logicalHeight: 1_080,
        isVisible: true
    )

    #expect(
        try reconciler.receive(
            cursor,
            activeDisplayId: "display-a",
            pendingDisplayId: "display-b"
        ) == nil
    )
    #expect(reconciler.activate(displayId: "display-b") == cursor)
    #expect(
        try reconciler.receive(
            cursor,
            activeDisplayId: "display-b",
            pendingDisplayId: nil
        ) == nil
    )
}

@Test
func oldDisplayCursorCannotReplaceDeferredCursorDuringSwitch() throws {
    var reconciler = RemoteCursorReconciler()
    let pending = RemoteCursorState(
        sequence: 10,
        displayId: "display-b",
        normalizedX: 0.25,
        normalizedY: 0.75,
        logicalWidth: 1_920,
        logicalHeight: 1_080,
        isVisible: true
    )
    let lateOldDisplay = RemoteCursorState(
        sequence: 11,
        displayId: "display-a",
        normalizedX: 0.9,
        normalizedY: 0.9,
        logicalWidth: 1_920,
        logicalHeight: 1_080,
        isVisible: true
    )

    #expect(
        try reconciler.receive(
            pending,
            activeDisplayId: "display-a",
            pendingDisplayId: "display-b"
        ) == nil
    )
    #expect(
        try reconciler.receive(
            lateOldDisplay,
            activeDisplayId: "display-a",
            pendingDisplayId: "display-b"
        ) == nil
    )
    #expect(reconciler.activate(displayId: "display-b") == pending)
}

@Test
func unrelatedDisplayCursorCannotFenceValidActiveCursor() throws {
    var reconciler = RemoteCursorReconciler()
    let unrelated = RemoteCursorState(
        sequence: 50,
        displayId: "display-c",
        normalizedX: 0.5,
        normalizedY: 0.5,
        logicalWidth: 1_000,
        logicalHeight: 1_000,
        isVisible: true
    )
    let active = RemoteCursorState(
        sequence: 2,
        displayId: "display-a",
        normalizedX: 0.1,
        normalizedY: 0.2,
        logicalWidth: 1_000,
        logicalHeight: 1_000,
        isVisible: true
    )

    #expect(
        try reconciler.receive(
            unrelated,
            activeDisplayId: "display-a",
            pendingDisplayId: nil
        ) == nil
    )
    #expect(
        try reconciler.receive(
            active,
            activeDisplayId: "display-a",
            pendingDisplayId: nil
        ) == active
    )
}

@Test
func cursorStateRoundTripsAsADisposableHostMessage() throws {
    let state = RemoteCursorState(
        sequence: 42,
        displayId: "display-main",
        normalizedX: 0.25,
        normalizedY: 0.75,
        logicalWidth: 1_440,
        logicalHeight: 900,
        isVisible: true
    )
    let message = RemoteHostMessage.cursor(state)

    #expect(try RemoteHostMessageCodec.decode(RemoteHostMessageCodec.encode(message)) == message)
    #expect(message.isDisposable)
    #expect(RemoteCursorCapability.localV1 == "cursor.local.v1")
    #expect(RemoteCursorCapability.videoV1 == "cursor.video.v1")
    #expect(RemoteCursorCapability.spriteV1 == "cursor.sprite.v1")
}

@Test
func videoCursorBurnsTheSystemPointerAndHidesTheLocalOverlay() {
    #expect(
        RemoteCursorCapturePolicy.burnIntoVideo(
            features: [RemoteCursorCapability.videoV1]
        )
    )
    #expect(
        !RemoteCursorCapturePolicy.drawLocalOverlay(
            features: [RemoteCursorCapability.videoV1]
        )
    )
}

@Test
func localCursorOverlayDoesNotBurnTheSystemPointer() {
    #expect(
        !RemoteCursorCapturePolicy.burnIntoVideo(
            features: [RemoteCursorCapability.localV1]
        )
    )
    #expect(
        RemoteCursorCapturePolicy.drawLocalOverlay(
            features: [RemoteCursorCapability.localV1]
        )
    )
}

@Test
func videoCursorWinsWhenBothFeaturesAreAdvertised() {
    let both = [
        RemoteCursorCapability.localV1,
        RemoteCursorCapability.videoV1,
    ]
    #expect(RemoteCursorCapturePolicy.burnIntoVideo(features: both))
    #expect(!RemoteCursorCapturePolicy.drawLocalOverlay(features: both))
}

@Test
func missingCursorFeaturesBurnsTheSystemPointer() {
    #expect(RemoteCursorCapturePolicy.burnIntoVideo(features: []))
    #expect(!RemoteCursorCapturePolicy.drawLocalOverlay(features: []))
}

@Test
func spriteCursorKeepsThePointerOffTheVideo() {
    #expect(
        !RemoteCursorCapturePolicy.burnIntoVideo(
            features: [RemoteCursorCapability.spriteV1]
        )
    )
    #expect(
        RemoteCursorCapturePolicy.drawLocalOverlay(
            features: [RemoteCursorCapability.spriteV1]
        )
    )
}

@Test
func spriteCursorWinsOverVideoToAvoidGhosting() {
    let both = [
        RemoteCursorCapability.videoV1,
        RemoteCursorCapability.spriteV1,
    ]
    #expect(!RemoteCursorCapturePolicy.burnIntoVideo(features: both))
    #expect(RemoteCursorCapturePolicy.drawLocalOverlay(features: both))
}

@Test
func cursorKindRoundTripsAndDefaultsToArrow() throws {
    let ibeam = RemoteCursorState(
        sequence: 3,
        displayId: "display-a",
        normalizedX: 0.4,
        normalizedY: 0.6,
        logicalWidth: 1_512,
        logicalHeight: 982,
        isVisible: true,
        kind: RemoteCursorKind.ibeam.rawValue
    )
    let data = try RemoteHostMessageCodec.encode(.cursor(ibeam))
    let decoded = try RemoteHostMessageCodec.decode(data)
    #expect(decoded == .cursor(ibeam))

    let legacy = """
        {"type":"cursor","cursor":{"sequence":1,"displayId":"d1","normalizedX":0.2,"normalizedY":0.3,"logicalWidth":100,"logicalHeight":80,"isVisible":true}}
        """.data(using: .utf8)!
    let message = try RemoteHostMessageCodec.decode(legacy)
    guard case .cursor(let state) = message else {
        Issue.record("expected cursor")
        return
    }
    #expect(state.kind == RemoteCursorKind.arrow.rawValue)
}

@Test
func cursorPublishSkipsSubpixelMovesAndSendsKindChanges() {
    let first = RemoteCursorState(
        sequence: 1,
        displayId: "d1",
        normalizedX: 0.5,
        normalizedY: 0.5,
        logicalWidth: 1_000,
        logicalHeight: 1_000,
        isVisible: true,
        kind: RemoteCursorKind.arrow.rawValue
    )
    let tiny = RemoteCursorState(
        sequence: 2,
        displayId: "d1",
        normalizedX: 0.5002,
        normalizedY: 0.5,
        logicalWidth: 1_000,
        logicalHeight: 1_000,
        isVisible: true,
        kind: RemoteCursorKind.arrow.rawValue
    )
    let resized = RemoteCursorState(
        sequence: 3,
        displayId: "d1",
        normalizedX: 0.5002,
        normalizedY: 0.5,
        logicalWidth: 1_000,
        logicalHeight: 1_000,
        isVisible: true,
        kind: RemoteCursorKind.resizeHorizontal.rawValue
    )
    #expect(RemoteCursorSendPolicy.shouldPublish(previous: nil, next: first))
    #expect(!RemoteCursorSendPolicy.shouldPublish(previous: first, next: tiny))
    #expect(RemoteCursorSendPolicy.shouldPublish(previous: first, next: resized))
}

@Test
func cursorStateRejectsUnsafeGeometryAndIdentifiers() {
    let invalidStates = [
        RemoteCursorState(
            sequence: 1,
            displayId: "",
            normalizedX: 0.5,
            normalizedY: 0.5,
            logicalWidth: 1_440,
            logicalHeight: 900,
            isVisible: true
        ),
        RemoteCursorState(
            sequence: 1,
            displayId: "display-main",
            normalizedX: -0.1,
            normalizedY: 0.5,
            logicalWidth: 1_440,
            logicalHeight: 900,
            isVisible: true
        ),
        RemoteCursorState(
            sequence: 1,
            displayId: "display-main",
            normalizedX: 0.5,
            normalizedY: 0.5,
            logicalWidth: .infinity,
            logicalHeight: 900,
            isVisible: true
        ),
    ]

    for state in invalidStates {
        #expect(throws: RemoteWireError.invalidValue) {
            try RemoteHostMessageCodec.encode(.cursor(state))
        }
    }
}

@Test
func cursorSequenceMustBePositive() {
    let state = RemoteCursorState(
        sequence: 0,
        displayId: "display-main",
        normalizedX: 0.5,
        normalizedY: 0.5,
        logicalWidth: 1_440,
        logicalHeight: 900,
        isVisible: true
    )

    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteHostMessageCodec.encode(.cursor(state))
    }
}

@Test
func cursorRemotePointDenormalizesIntoRemotePixels() {
    let cursor = RemoteCursorState(
        sequence: 1,
        displayId: "display-a",
        normalizedX: 0.5,
        normalizedY: 1,
        logicalWidth: 1_280,
        logicalHeight: 720,
        isVisible: true
    )

    #expect(
        cursor.remotePoint(remotePixels: .init(width: 2_560, height: 1_440))
            == .init(x: 1_280, y: 1_440)
    )
}

@Test func cursorReceiptSurvivesWireRoundTripWithoutChangingLegacyCursor() throws {
    let data = Data(#"{"sequence":7,"displayId":"display-a","normalizedX":0.5,"normalizedY":0.5,"logicalWidth":1920,"logicalHeight":1080,"isVisible":true,"inputReceipt":{"sequence":42,"epoch":3}}"#.utf8)
    let cursor = try JSONDecoder().decode(RemoteCursorState.self, from: data)
    try cursor.validate()
    let encoded = try JSONEncoder().encode(cursor.withKind("arrow"))
    let object = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    let receipt = object["inputReceipt"] as? [String: Int]
    #expect(receipt == ["sequence": 42, "epoch": 3])
}
