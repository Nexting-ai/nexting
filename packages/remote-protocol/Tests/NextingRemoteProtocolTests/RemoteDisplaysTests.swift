import Foundation
import Testing
@testable import NextingRemoteProtocol

private let sampleDisplays: [RemoteDisplayInfo] = [
    .init(
        id: "1",
        frameX: 0,
        frameY: 0,
        frameWidth: 1_440,
        frameHeight: 900,
        pixelWidth: 2_880,
        pixelHeight: 1_800,
        isMain: true
    ),
    .init(
        id: "2",
        frameX: 1_440,
        frameY: -200,
        frameWidth: 1_280,
        frameHeight: 720,
        pixelWidth: 2_560,
        pixelHeight: 1_440,
        isMain: false
    ),
]

@Test
func displayListRoundTripsThroughTheCodec() throws {
    let message = RemoteHostMessage.displayList(
        displays: sampleDisplays,
        activeId: "2"
    )
    let data = try RemoteHostMessageCodec.encode(message)
    #expect(try RemoteHostMessageCodec.decode(data) == message)
}

@Test
func displayActiveRoundTripsThePixelMarkerToken() throws {
    let message = RemoteHostMessage.displayActive(
        displayId: "1",
        frameMarkerToken: 4_200
    )
    let data = try RemoteHostMessageCodec.encode(message)
    #expect(try RemoteHostMessageCodec.decode(data) == message)
}

@Test
func autoUnlockResultRoundTrips() throws {
    for outcome in [
        RemoteAutoUnlockOutcome.started,
        .unlocked,
        .credentialRejected,
        .unavailable,
        .timedOut,
        .rateLimited,
    ] {
        let message = RemoteHostMessage.autoUnlockResult(
            requestId: 42,
            outcome: outcome
        )
        #expect(try RemoteHostMessageCodec.decode(RemoteHostMessageCodec.encode(message)) == message)
    }
}

@Test
func screenLockStateRoundTripsThroughTheCodec() throws {
    let message = RemoteHostMessage.screenLockState(
        .init(locked: true, canUnlock: true, rateLimited: false)
    )
    let data = try RemoteHostMessageCodec.encode(message)
    #expect(try RemoteHostMessageCodec.decode(data) == message)

    let limited = RemoteHostMessage.screenLockState(
        .init(locked: true, canUnlock: true, rateLimited: true)
    )
    #expect(try RemoteHostMessageCodec.decode(RemoteHostMessageCodec.encode(limited)) == limited)
}

@Test
func legacyDisplayActiveWithoutFrameMarkerStillDecodesSafely() throws {
    let legacyPayloads = [
        #"{"type":"displayActive","displayId":"1","minimumCaptureTimestampNs":4200}"#,
        #"{"type":"displayActive","displayId":"1","minimumRtpTimestamp":4200}"#,
    ]
    for payload in legacyPayloads {
        #expect(
            try RemoteHostMessageCodec.decode(Data(payload.utf8))
                == .displayActive(
                    displayId: "1",
                    frameMarkerToken: nil
                )
        )
    }
}

@Test
func displayActiveRejectsFrameMarkerOutsideUInt32() {
    let data = Data(
        #"{"type":"displayActive","displayId":"1","frameMarkerToken":4294967296}"#.utf8
    )
    #expect(throws: DecodingError.self) {
        try RemoteHostMessageCodec.decode(data)
    }
}

@Test
func displayPresentedInputRoundTripsTheSameMarkerToken() throws {
    let event = RemoteInputEvent.displayPresented(
        sequence: 9,
        frameMarkerToken: 4_200
    )
    let data = try RemoteInputCodec.encode(event)
    #expect(try RemoteInputCodec.decode(data) == event)
}

@Test
func displayListRejectsInconsistentOrOversizedPayloads() throws {
    // Empty list.
    #expect(
        throws: RemoteWireError.invalidValue
    ) {
        try RemoteHostMessageCodec.encode(.displayList(displays: [], activeId: "1"))
    }
    // activeId not a member of the list.
    #expect(
        throws: RemoteWireError.invalidValue
    ) {
        try RemoteHostMessageCodec.encode(
            .displayList(displays: sampleDisplays, activeId: "missing")
        )
    }
    // Too many displays.
    let many = (0...RemoteHostMessageCodec.maximumDisplays).map { index in
        RemoteDisplayInfo(
            id: "d\(index)",
            frameX: 0,
            frameY: 0,
            frameWidth: 100,
            frameHeight: 100,
            pixelWidth: 100,
            pixelHeight: 100,
            isMain: index == 0
        )
    }
    #expect(
        throws: RemoteWireError.invalidValue
    ) {
        try RemoteHostMessageCodec.encode(
            .displayList(displays: many, activeId: "d0")
        )
    }
    // Degenerate geometry.
    let broken = RemoteDisplayInfo(
        id: "1",
        frameX: 0,
        frameY: 0,
        frameWidth: 0,
        frameHeight: 100,
        pixelWidth: 100,
        pixelHeight: 100,
        isMain: true
    )
    #expect(
        throws: RemoteWireError.invalidValue
    ) {
        try RemoteHostMessageCodec.encode(
            .displayList(displays: [broken], activeId: "1")
        )
    }
}

@Test
func displayActiveRejectsEmptyOrOversizedIds() throws {
    #expect(
        throws: RemoteWireError.invalidValue
    ) {
        try RemoteHostMessageCodec.encode(.displayActive(displayId: ""))
    }
    #expect(
        throws: RemoteWireError.invalidValue
    ) {
        try RemoteHostMessageCodec.encode(
            .displayActive(displayId: String(repeating: "x", count: 65))
        )
    }
}

@Test
func decodeRejectsGarbageAndOversizedFrames() throws {
    #expect(
        throws: (any Error).self
    ) {
        try RemoteHostMessageCodec.decode(Data("not json".utf8))
    }
    #expect(
        throws: RemoteWireError.messageTooLarge
    ) {
        try RemoteHostMessageCodec.decode(
            Data(repeating: 0x20, count: RemoteHostMessageCodec.maximumBytes + 1)
        )
    }
}

@Test
func noInputEventEncodingDecodesAsAHostMessage() throws {
    // The controller fast-path on the control channel tries host-message
    // decode first and falls through to input decode; that is only safe
    // because the two encodings are disjoint (input has `kind`, host
    // messages have `type`). Guard the property in both directions'
    // payloads — especially selectDisplay, which also carries displayId.
    let events: [RemoteInputEvent] = [
        .pointerMove(sequence: 1, dx: 4, dy: -2),
        .pointerAbsolute(sequence: 2, x: 100, y: 200),
        .button(sequence: 3, button: .left, isDown: true),
        .button(
            sequence: 4,
            button: .right,
            isDown: false,
            positionX: 10,
            positionY: 20
        ),
        .keyboard(sequence: 5, keyCode: 0, isDown: true),
        .text(sequence: 6, text: "displayActive"),
        .scroll(sequence: 7, dx: 0, dy: -120),
        .selectDisplay(sequence: 8, displayId: "2"),
        .displayPresented(sequence: 9, frameMarkerToken: 4_200),
        .releasedStateSnapshot(sequence: 10, generation: "gen"),
        .unlockCredential(sequence: 11, generation: "gen", credential: "displayActive"),
    ]
    for event in events {
        let data = try RemoteInputCodec.encode(event)
        #expect(
            throws: (any Error).self,
            "input kind \(event.kind.rawValue) must not decode as a host message"
        ) {
            try RemoteHostMessageCodec.decode(data)
        }
    }
}
