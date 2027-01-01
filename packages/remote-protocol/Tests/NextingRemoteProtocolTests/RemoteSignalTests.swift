import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func roomControlFramesRoundTrip() throws {
    let frames: [RemoteSignalMessage] = [
        .roomReady,
        .join(sessionId: "session-a", generation: "generation-1", hostId: "host-a"),
        .join(sessionId: "session-a", generation: "generation-1", hostId: nil),
        .leave(sessionId: "session-a"),
        .sessionOffered(sessionId: "session-a", hostId: "host-a"),
    ]
    for message in frames {
        let encoded = try RemoteSignalCodec.encode(message)
        #expect(try RemoteSignalCodec.decode(encoded) == message)
    }
}

@Test
func signalMessagesRoundTripWithoutWebRTCTypes() throws {
    let candidate = RemoteSignalMessage.candidate(
        .init(
            candidate: "candidate:owned-fixture",
            sdpMid: "0",
            sdpMLineIndex: 0
        )
    )
    let offer = RemoteSignalMessage.description(
        .init(type: .offer, sdp: "v=0\r\na=fingerprint:sha-256 owned")
    )
    let servers = RemoteSignalMessage.iceServers([
        .init(
            urls: ["turns:turn.example.com:443?transport=tcp"],
            username: "short-lived-user",
            credential: "short-lived-secret"
        )
    ])

    for message in [candidate, offer, servers] {
        let encoded = try RemoteSignalCodec.encode(message)
        #expect(try RemoteSignalCodec.decode(encoded) == message)
        #expect(!String(decoding: encoded, as: UTF8.self).contains("LKRTC"))
    }
}

@Test
func signalCodecRejectsUnknownMajorAndOversizedPayloads() throws {
    let encoded = try RemoteSignalCodec.encode(
        .candidate(
            .init(candidate: "candidate:owned-fixture", sdpMid: nil, sdpMLineIndex: nil)
        )
    )
    var object = try #require(
        JSONSerialization.jsonObject(with: encoded) as? [String: Any]
    )
    object["protocolVersion"] = ["major": 2, "minor": 0]
    let future = try JSONSerialization.data(withJSONObject: object)

    #expect(throws: RemoteProtocolError.unsupportedMajor(2)) {
        try RemoteSignalCodec.decode(future)
    }
    #expect(throws: RemoteWireError.messageTooLarge) {
        try RemoteSignalCodec.encode(
            .candidate(
                .init(
                    candidate: String(repeating: "x", count: 16_385),
                    sdpMid: "0",
                    sdpMLineIndex: 0
                )
            )
        )
    }
    #expect(throws: RemoteWireError.messageTooLarge) {
        try RemoteSignalCodec.encode(
            .description(
                .init(
                    type: .offer,
                    sdp: String(repeating: "s", count: 1_048_577)
                )
            )
        )
    }
}

@Test
func signalCodecRejectsMalformedIceConfiguration() {
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteSignalCodec.encode(
            .iceServers([
                .init(
                    urls: ["https://not-an-ice-server.example"],
                    username: nil,
                    credential: nil
                )
            ])
        )
    }
}

@Test
func controlReadyMatchesVersionedWireFixture() throws {
    let message = RemoteSignalMessage.controlReady(inputEpoch: 0)
    let encoded = try RemoteSignalCodec.encode(message)
    let fixtureURL = try #require(
        Bundle.module.url(
            forResource: "control-ready-v1",
            withExtension: "json"
        )
    )
    let fixture = try Data(contentsOf: fixtureURL)
    let encodedObject = try #require(
        JSONSerialization.jsonObject(with: encoded) as? NSDictionary
    )
    let fixtureObject = try #require(
        JSONSerialization.jsonObject(with: fixture) as? NSDictionary
    )

    #expect(encodedObject == fixtureObject)
    #expect(try RemoteSignalCodec.decode(encoded) == message)
    #expect(encoded.count <= RemoteSignalCodec.maximumControlBytes)
}

@Test
func payloadlessControlReadyMapsOnlyToInitialEpoch() throws {
    let legacy = Data(
        #"{"protocolVersion":{"major":1,"minor":0},"type":"controlReady"}"#
            .utf8
    )

    #expect(
        try RemoteSignalCodec.decode(legacy)
            == .controlReady(inputEpoch: 0)
    )
}

@Test
func controlReadyRejectsInvalidInputEpochs() {
    let invalidPayloads = [
        #"{"protocolVersion":{"major":1,"minor":0},"type":"controlReady","inputEpoch":-1}"#,
        #"{"protocolVersion":{"major":1,"minor":0},"type":"controlReady","inputEpoch":0.5}"#,
        #"{"protocolVersion":{"major":1,"minor":0},"type":"controlReady","inputEpoch":9007199254740992}"#,
    ]

    for payload in invalidPayloads {
        #expect(throws: (any Error).self) {
            try RemoteSignalCodec.decode(Data(payload.utf8))
        }
    }
}

@Test
func natPunchSignalRoundTrips() throws {
    let message = RemoteSignalMessage.natPunch(
        .init(
            generation: "gen-1",
            profile: .init(
                kind: .randomSymmetric,
                mappedAddress: "203.0.113.10",
                mappedPorts: [27171, 51122],
                localPort: 59107
            ),
            extraMappedPorts: [28000],
            token: String(repeating: "ab", count: 16)
        )
    )
    let encoded = try RemoteSignalCodec.encode(message)
    #expect(try RemoteSignalCodec.decode(encoded) == message)
    #expect(encoded.count <= RemoteSignalCodec.maximumControlBytes)
}

@Test
func unknownSignalTypeIsIgnoredSoMixedClientsKeepICE() throws {
    let payload = Data(
        #"{"protocolVersion":{"major":1,"minor":0},"type":"futureSignal"}"#
            .utf8
    )
    #expect(try RemoteSignalCodec.decode(payload) == .ignored)
}

@Test
func signalDiagnosticKindAndIdentityExcludePayloads() throws {
    let id = UUID()
    let signal = RemoteSignalMessage.description(.init(type: .answer, sdp: String(repeating: "secret", count: 10000)))
    let wire = try RemoteSignalDelivery.description(RemoteSignalCodec.encode(signal), deliveryID: id)
    #expect(RemoteSignalDelivery.kind(signal) == "description.answer")
    #expect(RemoteSignalDelivery.identifier(wire) == id)
    #expect(RemoteSignalDelivery.identifier(try RemoteSignalCodec.encode(signal)) == nil)
    #expect(RemoteSignalDelivery.identifier(Data(#"{"type":"description","deliveryId":"secret"}"#.utf8)) == nil)
    #expect(RemoteSignalDelivery.kind(.description(.init(type: .init(rawValue: "secret"), sdp: ""))) == "unsupported")
}


@Test func signalingDeliveryMetadataIsBackwardCompatibleAndReceiptsAreStrict() throws {
    let answer = RemoteSignalMessage.description(.init(type: .answer, sdp: "v=0"))
    let id = UUID()
    let wrapped = try RemoteSignalDelivery.description(RemoteSignalCodec.encode(answer), deliveryID: id)
    #expect(try RemoteSignalCodec.decode(wrapped) == answer)
    #expect(RemoteSignalDelivery.receipt(Data(#"{"type":"signalDeliveryReady","protocolVersion":{"major":1,"minor":0}}"#.utf8)) == .ready)
    #expect(RemoteSignalDelivery.receipt(Data("{\"type\":\"signalDeliveryReceipt\",\"deliveryId\":\"\(id.uuidString)\",\"protocolVersion\":{\"major\":1,\"minor\":0}}".utf8)) == .accepted(id))
    #expect(RemoteSignalDelivery.receipt(Data(#"{"type":"signalDeliveryReceipt","deliveryId":"unknown","protocolVersion":{"major":1,"minor":0}}"#.utf8)) == nil)
    #expect(RemoteSignalDelivery.receipt(Data(#"{"type":"signalDeliveryReady","protocolVersion":{"major":2,"minor":0}}"#.utf8)) == nil)
    #expect(RemoteSignalDelivery.receipt(Data(repeating: 0, count: 513)) == nil)
}

@Test func receiptPreservesIngressTimingsWithoutTransportSecrets() throws {
    let data = Data(#"{"type":"signalDeliveryReceipt","deliveryId":"00000000-0000-4000-8000-000000000002","protocolVersion":{"major":1,"minor":0},"serverQueueMs":5000,"serverSocketReceivedAtMs":12345,"serverPendingMessages":3,"serverPendingBytes":1000,"serverProcessingMs":0.2,"token":"secret"}"#.utf8)
    let fields = RemoteSignalDelivery.observation(data)
    #expect(fields["serverQueueMs"] == "5000")
    #expect(fields["serverSocketReceivedAtMs"] == "12345")
    #expect(fields["serverPendingMessages"] == "3")
    #expect(fields["token"] == nil)
}
