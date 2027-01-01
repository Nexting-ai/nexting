import Testing
import Network
import NextingRemoteProtocol

@testable import NextingRemoteWebRTC

@Test func mediaDiagnosticExposesMeasuredFramesPerSecond() {
    var parser = WebRTCStatisticsParser()
    let fields = parser.parse([
        .init(id: "out", type: "outbound-rtp", timestampUs: 1_000_000, values: [
            "kind": .string("video"), "framesPerSecond": .number(28),
        ]),
    ]).diagnosticRecord.fields

    #expect(fields["fps"] == "28")
}

@Test func transportReceiptsSeparatePacketArrivalRecoveryAndFeedbackAge() {
    var parser = WebRTCStatisticsParser()
    func reports(_ time: Double, count: Double, outboundID: String = "out") -> [WebRTCStatistic] {
        [
            .init(id: outboundID, type: "outbound-rtp", timestampUs: time, values: [
                "kind": .string("video"), "packetsSent": .number(count),
                "retransmittedPacketsSent": .number(count / 10), "nackCount": .number(count / 20),
            ]),
            .init(id: "in", type: "inbound-rtp", timestampUs: time, values: [
                "kind": .string("video"), "packetsReceived": .number(count),
                "nackCount": .number(count / 20),
            ]),
            .init(id: "rr", type: "remote-inbound-rtp", timestampUs: 900_000, values: [
                "kind": .string("video"), "localId": .string("out"), "roundTripTime": .number(0.45),
            ]),
        ]
    }
    let first = parser.parse(reports(1_000_000, count: 100)).diagnosticRecord.fields
    #expect(first["sentPackets"] == nil)
    let fields = parser.parse(reports(2_000_000, count: 200)).diagnosticRecord.fields
    #expect(fields["sentPackets"] == "100")
    #expect(fields["receivedPackets"] == "100")
    #expect(fields["retransmittedPackets"] == "10")
    #expect(fields["nacksReceived"] == "5")
    #expect(fields["nacksSent"] == "5")
    #expect(fields["receiverReportAgeMs"] == "1100.0")
    #expect(fields["mediaRttMs"] == "450.0")
    let cached = parser.parse(reports(2_000_000, count: 200)).diagnosticRecord.fields
    #expect(cached["receivedPackets"] == nil, "A cached report is not a packet-arrival stall")
    let changed = parser.parse(reports(3_000_000, count: 500, outboundID: "new-out")).diagnosticRecord.fields
    #expect(changed["sentPackets"] == nil)
    #expect(changed["receiverReportAgeMs"] == nil, "Another SSRC's RTCP is not feedback for this sender")
}

@Test func packetSendQueueDelayUsesFreshSameStreamDeltas() {
    var parser = WebRTCStatisticsParser()
    func sample(_ id: String = "out", packets: Double, delay: Double, time: Double) -> WebRTCStatisticsSample {
        parser.parse([.init(id: id, type: "outbound-rtp", timestampUs: time, values: [
            "kind": .string("video"), "packetsSent": .number(packets),
            "totalPacketSendDelay": .number(delay)
        ])])
    }
    #expect(sample(packets: 100, delay: 5, time: 1_000_000).diagnosticRecord.fields["sendQueueMs"] == nil)
    let fresh = sample(packets: 120, delay: 11, time: 2_000_000)
    #expect(fresh.diagnosticRecord.fields["sendQueueMs"] == "300.0")
    #expect(sample(packets: 120, delay: 11, time: 2_000_000).diagnosticRecord.fields["sendQueueMs"] == nil)
    #expect(sample("new", packets: 200, delay: 20, time: 3_000_000).diagnosticRecord.fields["sendQueueMs"] == nil)
    #expect(sample("new", packets: 201, delay: 19, time: 4_000_000).diagnosticRecord.fields["sendQueueMs"] == nil)
}

@Test
func remoteLossRequiresAFreshReceiverReport() {
    var parser = WebRTCStatisticsParser()
    func receiver(_ timestamp: Double, loss: Double, id: String = "rr") -> WebRTCStatistic {
        .init(id: id, type: "remote-inbound-rtp", timestampUs: timestamp, values: [
            "kind": .string("video"), "fractionLost": .number(loss),
        ])
    }
    #expect(parser.parse([receiver(1_000_000, loss: 0.2)]).packetLossFraction == 0.2)
    for _ in 0..<30 {
        #expect(parser.parse([receiver(1_000_000, loss: 0.2)]).packetLossFraction == nil)
    }
    #expect(parser.parse([receiver(2_000_000, loss: 0)]).packetLossFraction == 0)
    #expect(parser.parse([receiver(500_000, loss: 0.1, id: "new-ssrc")]).packetLossFraction == 0.1)
}

@Test
func changingSSRCDoesNotSubtractAnotherStreamsCounters() {
    var parser = WebRTCStatisticsParser()
    func stream(_ id: String, frames: Double, timestamp: Double) -> WebRTCStatistic {
        .init(id: id, type: "inbound-rtp", timestampUs: timestamp, values: [
            "kind": .string("video"), "framesDecoded": .number(frames),
            "totalDecodeTime": .number(frames * 0.001),
        ])
    }
    _ = parser.parse([stream("old", frames: 10, timestamp: 1_000_000)])
    let first = parser.parse([stream("new", frames: 100, timestamp: 2_000_000)])
    #expect(first.framesDecodedDelta == nil)
    #expect(first.sampleIntervalSeconds == nil)
    let next = parser.parse([stream("new", frames: 130, timestamp: 3_000_000)])
    #expect(next.framesDecodedDelta == 30)
    #expect(next.sampleIntervalSeconds == 1)
}

@Test
func statisticsPublishTheSelectedPathBeforeFullNetworkMetricsExist() {
    var parser = WebRTCStatisticsParser()
    let sample = parser.parse([
        .init(id: "pair", type: "candidate-pair", values: [
            "selected": .bool(true),
            "state": .string("succeeded"),
            "localCandidateId": .string("local"),
            "remoteCandidateId": .string("remote"),
        ]),
        .init(id: "local", type: "local-candidate", values: [
            "candidateType": .string("host"),
        ]),
        .init(id: "remote", type: "remote-candidate", values: [
            "candidateType": .string("host"),
        ]),
    ])
    #expect(sample.networkSnapshot == nil)
    var mapper = WebRTCStatisticsEventMapper()
    let generation = RemoteConnectionGeneration(rawValue: "first")
    let events = mapper.events(for: sample, generation: generation)
    #expect(events.count == 2)
    if case .pathChanged(let reportedGeneration, let path) = events.first {
        #expect(reportedGeneration == generation)
        #expect(path == .lan)
    } else {
        Issue.record("Native statistics discarded the negotiated path")
    }
    #expect(mapper.events(for: sample, generation: generation).count == 1)
    #expect(mapper.events(
        for: sample, generation: .init(rawValue: "next-session")
    ).count == 2)
}

@Test func connectionDetailsUseReceivedVideoBytesAndIndependentMetrics() {
    var parser = WebRTCStatisticsParser()
    func reports(time: Double, bytes: Double, packets: Double, lost: Double, id: String = "video") -> [WebRTCStatistic] {
        [
            .init(id: "pair", type: "candidate-pair", values: [
                "selected": .bool(true), "state": .string("succeeded"), "currentRoundTripTime": .number(0.045),
            ]),
            .init(id: id, type: "inbound-rtp", timestampUs: time, values: [
                "kind": .string("video"), "bytesReceived": .number(bytes),
                "packetsReceived": .number(packets), "packetsLost": .number(lost),
            ]),
            .init(id: "audio", type: "inbound-rtp", timestampUs: time, values: [
                "kind": .string("audio"), "bytesReceived": .number(bytes * 10),
            ]),
        ]
    }
    let first = parser.parse(reports(time: 1_000_000, bytes: 100, packets: 10, lost: 0))
    #expect(first.connectionStatistics.roundTripTimeMs == 45)
    #expect(first.connectionStatistics.receivedVideoBitrateBps == nil)
    #expect(first.connectionStatistics.packetLossFraction == nil)
    let next = parser.parse(reports(time: 3_000_000, bytes: 800_100, packets: 109, lost: 1))
    #expect(next.networkSnapshot == nil, "Display metrics do not require an outgoing bandwidth estimate")
    #expect(next.connectionStatistics.receivedVideoBitrateBps == 3_200_000)
    #expect(next.connectionStatistics.packetLossFraction == 0.01)
    var mapper = WebRTCStatisticsEventMapper()
    let generation = RemoteConnectionGeneration(rawValue: "details")
    guard case .connectionStatistics(let actualGeneration, let snapshot) = mapper.events(for: next, generation: generation).last else {
        Issue.record("Partial metrics must reach the controller"); return
    }
    #expect(actualGeneration == generation)
    #expect(snapshot == next.connectionStatistics)
    let idle = parser.parse(reports(time: 4_000_000, bytes: 800_100, packets: 109, lost: 1))
    #expect(idle.connectionStatistics.receivedVideoBitrateBps == 0)
    #expect(idle.connectionStatistics.packetLossFraction == nil)
    let repeated = parser.parse(reports(time: 4_000_000, bytes: 800_100, packets: 109, lost: 1))
    #expect(repeated.connectionStatistics.receivedVideoBitrateBps == nil)
    let replaced = parser.parse(reports(time: 5_000_000, bytes: 2_000_000, packets: 200, lost: 1, id: "new"))
    #expect(replaced.connectionStatistics.receivedVideoBitrateBps == nil)
    let invalid = RemoteConnectionStatistics(roundTripTimeMs: .nan, packetLossFraction: 2, receivedVideoBitrateBps: -.infinity)
    #expect(invalid.roundTripTimeMs == nil && invalid.packetLossFraction == nil && invalid.receivedVideoBitrateBps == nil)
}

@Test
func statisticsExtractNetworkAndVideoDeltas() throws {
    var parser = WebRTCStatisticsParser()
    _ = parser.parse([
        candidate(rtt: 0.042, availableBitrate: 8_000_000),
        outbound(
            frames: 100,
            totalTime: 0.50,
            reason: "none"
        ),
        inbound(
            packets: 900,
            lost: 10,
            frames: 96,
            decodeTime: 0.44,
            jitterDelay: 1.00,
            jitterFrames: 300,
            dropped: 2
        ),
    ])

    let sample = parser.parse([
        candidate(rtt: 0.048, availableBitrate: 7_500_000),
        outbound(
            frames: 160,
            totalTime: 0.86,
            reason: "bandwidth"
        ),
        inbound(
            packets: 960,
            lost: 12,
            frames: 156,
            decodeTime: 0.80,
            jitterDelay: 1.22,
            jitterFrames: 360,
            dropped: 4
        ),
    ])

    #expect(sample.roundTripTimeMs == 48)
    #expect(sample.availableOutgoingBitrateBps == 7_500_000)
    #expect(abs((sample.packetLossFraction ?? 0) - (2.0 / 62.0)) < 0.000_001)
    #expect(abs((sample.averageEncodeTimeMs ?? 0) - 6) < 0.000_001)
    #expect(abs((sample.averageDecodeTimeMs ?? 0) - 6) < 0.000_001)
    #expect(
        abs((sample.averageJitterBufferDelayMs ?? 0) - (220.0 / 60.0))
            < 0.000_001
    )
    #expect(sample.framesPerSecond == 60)
    #expect(sample.frameWidth == 1_920)
    #expect(sample.frameHeight == 1_080)
    #expect(sample.framesSentDelta == 60)
    #expect(sample.framesEncodedDelta == 60)
    #expect(sample.framesDecodedDelta == 60)
    #expect(sample.framesRenderedDelta == 60)
    #expect(sample.framesDroppedDelta == 2)
    #expect(abs((sample.averageProcessingDelayMs ?? 0) - 5) < 0.000_001)
    #expect(sample.qualityLimitationReason == .bandwidth)
    #expect(sample.icePath == nil)
}

@Test
func hostHostCandidatePairIsLan() {
    var parser = WebRTCStatisticsParser()
    let sample = parser.parse([
        .init(
            id: "pair",
            type: "candidate-pair",
            values: [
                "state": .string("succeeded"),
                "nominated": .bool(true),
                "selected": .bool(true),
                "currentRoundTripTime": .number(0.01),
                "availableOutgoingBitrate": .number(8_000_000),
                "localCandidateId": .string("local"),
                "remoteCandidateId": .string("remote"),
            ]
        ),
        .init(
            id: "local",
            type: "local-candidate",
            values: ["candidateType": .string("host")]
        ),
        .init(
            id: "remote",
            type: "remote-candidate",
            values: ["candidateType": .string("host")]
        ),
    ])
    #expect(sample.icePath == .lan)
}

@Test
func missingOrZeroAvailableBitrateIsUnknown() {
    var parser = WebRTCStatisticsParser()
    let missing = parser.parse([candidate(rtt: 0.01, availableBitrate: nil)])
    let zero = parser.parse([candidate(rtt: 0.01, availableBitrate: 0)])

    #expect(missing.availableOutgoingBitrateBps == nil)
    #expect(zero.availableOutgoingBitrateBps == nil)
    #expect(zero.networkSnapshot == nil)
}

@Test
func explicitlySelectedCandidatePairWinsOverOlderNominatedPair() {
    var parser = WebRTCStatisticsParser()
    let old = candidate(rtt: 0.200, availableBitrate: 1_000_000)
    let selected = WebRTCStatistic(
        id: "selected-pair",
        type: "candidate-pair",
        values: [
            "state": .string("succeeded"),
            "selected": .bool(true),
            "currentRoundTripTime": .number(0.025),
            "availableOutgoingBitrate": .number(9_000_000),
        ]
    )

    let sample = parser.parse([old, selected])

    #expect(sample.roundTripTimeMs == 25)
    #expect(sample.availableOutgoingBitrateBps == 9_000_000)
}

@Test
func counterResetNeverProducesNegativeDeltas() {
    var parser = WebRTCStatisticsParser()
    _ = parser.parse([
        outbound(frames: 100, totalTime: 1, reason: "none"),
        inbound(
            packets: 100,
            lost: 10,
            frames: 100,
            decodeTime: 1,
            jitterDelay: 1,
            jitterFrames: 100,
            dropped: 10
        ),
    ])
    let reset = parser.parse([
        outbound(frames: 2, totalTime: 0.01, reason: "none"),
        inbound(
            packets: 2,
            lost: 0,
            frames: 2,
            decodeTime: 0.01,
            jitterDelay: 0.01,
            jitterFrames: 2,
            dropped: 0
        ),
    ])

    #expect(reset.packetLossFraction == nil)
    #expect(reset.averageEncodeTimeMs == nil)
    #expect(reset.averageDecodeTimeMs == nil)
    #expect(reset.averageProcessingDelayMs == nil)
    #expect(reset.averageJitterBufferDelayMs == nil)
    #expect(reset.framesSentDelta == nil)
    #expect(reset.framesDecodedDelta == nil)
    #expect(reset.framesRenderedDelta == nil)
    #expect(reset.framesDroppedDelta == nil)
}

private func candidate(
    rtt: Double,
    availableBitrate: Double?
) -> WebRTCStatistic {
    var values: [String: WebRTCStatisticValue] = [
        "state": .string("succeeded"),
        "nominated": .bool(true),
        "currentRoundTripTime": .number(rtt),
    ]
    if let availableBitrate {
        values["availableOutgoingBitrate"] = .number(availableBitrate)
    }
    return .init(id: "pair", type: "candidate-pair", values: values)
}

private func outbound(
    frames: Double,
    totalTime: Double,
    reason: String
) -> WebRTCStatistic {
    .init(
        id: "outbound-video",
        type: "outbound-rtp",
        values: [
            "kind": .string("video"),
            "framesEncoded": .number(frames),
            "framesSent": .number(frames),
            "totalEncodeTime": .number(totalTime),
            "framesPerSecond": .number(60),
            "frameWidth": .number(1_920),
            "frameHeight": .number(1_080),
            "qualityLimitationReason": .string(reason),
        ]
    )
}

private func inbound(
    packets: Double,
    lost: Double,
    frames: Double,
    decodeTime: Double,
    jitterDelay: Double,
    jitterFrames: Double,
    dropped: Double
) -> WebRTCStatistic {
    .init(
        id: "inbound-video",
        type: "inbound-rtp",
        values: [
            "kind": .string("video"),
            "packetsReceived": .number(packets),
            "packetsLost": .number(lost),
            "framesDecoded": .number(frames),
            "framesRendered": .number(frames),
            "totalDecodeTime": .number(decodeTime),
            "totalProcessingDelay": .number(frames * 0.005),
            "jitterBufferDelay": .number(jitterDelay),
            "jitterBufferEmittedCount": .number(jitterFrames),
            "framesDropped": .number(dropped),
        ]
    )
}

@Test func transportSelectedPairWinsOverStaleNominatedCandidates() {
    let old = WebRTCStatistic(id: "old", type: "candidate-pair", values: [
        "nominated": .bool(true), "state": .string("succeeded"),
        "currentRoundTripTime": .number(5.544),
    ])
    let active = WebRTCStatistic(id: "active", type: "candidate-pair", values: [
        "nominated": .bool(true), "state": .string("succeeded"),
        "currentRoundTripTime": .number(0.143), "availableOutgoingBitrate": .number(2_700_000),
    ])
    let transport = WebRTCStatistic(id: "video-transport", type: "transport", values: [
        "selectedCandidatePairId": .string("active"),
    ])
    for pairs in [[old, active], [active, old]] {
        var parser = WebRTCStatisticsParser()
        let sample = parser.parse(pairs + [transport])
        #expect(sample.roundTripTimeMs == 143)
        #expect(sample.availableOutgoingBitrateBps == 2_700_000)
    }
}

@Test func ambiguousNominationsDoNotInventNetworkQuality() {
    var parser = WebRTCStatisticsParser()
    let pair = candidate(rtt: 5.544, availableBitrate: nil)
    let second = WebRTCStatistic(id: "second", type: "candidate-pair", values: [
        "nominated": .bool(true), "state": .string("succeeded"),
        "currentRoundTripTime": .number(0.143),
    ])
    #expect(parser.parse([pair, second]).roundTripTimeMs == nil)
}

@Test func videoTransportReferenceDoesNotBorrowAnAudioOrMissingCandidatePair() {
    var parser = WebRTCStatisticsParser()
    let reports: [WebRTCStatistic] = [
        .init(id: "video", type: "outbound-rtp", values: [
            "kind": .string("video"), "transportId": .string("video-transport"),
        ]),
        .init(id: "audio-transport", type: "transport", values: [
            "selectedCandidatePairId": .string("audio-pair"),
        ]),
        .init(id: "video-transport", type: "transport", values: [
            "selectedCandidatePairId": .string("video-pair"),
        ]),
        .init(id: "audio-pair", type: "candidate-pair", values: [
            "selected": .bool(true), "currentRoundTripTime": .number(5.5),
        ]),
        .init(id: "video-pair", type: "candidate-pair", values: [
            "currentRoundTripTime": .number(0.125), "availableOutgoingBitrate": .number(3_000_000),
        ]),
    ]
    #expect(parser.parse(reports).roundTripTimeMs == 125)
    #expect(parser.parse(Array(reports.dropLast())).roundTripTimeMs == nil)
}

@Test func selectedUdpRelayReportsItsActualTcpClientHop() {
    var parser = WebRTCStatisticsParser()
    let sample = parser.parse([
        .init(id: "pair", type: "candidate-pair", values: [
            "selected": .bool(true), "state": .string("succeeded"),
            "localCandidateId": .string("local"), "remoteCandidateId": .string("remote")]),
        .init(id: "local", type: "local-candidate", values: [
            "candidateType": .string("relay"), "protocol": .string("udp"), "relayProtocol": .string("tcp")]),
        .init(id: "remote", type: "remote-candidate", values: ["candidateType": .string("prflx")])
    ])
    #expect(sample.icePath == .tcpFallback)
}

@Test func completeReceivedFramesAreIndependentFromPacketBytesAndDecode() {
    var parser = WebRTCStatisticsParser()
    func sample(_ id: String, time: Double, frames: Double?) -> WebRTCStatisticsSample {
        var values: [String: WebRTCStatisticValue] = ["kind": .string("video"),
            "bytesReceived": .number(time * 20_000), "framesDecoded": .number(0)]
        if let frames { values["framesReceived"] = .number(frames) }
        return parser.parse([.init(id: id, type: "inbound-rtp", timestampUs: time * 1_000_000, values: values)])
    }
    #expect(sample("a", time: 1, frames: 10).framesReceivedDelta == nil)
    let fragments = sample("a", time: 2, frames: 10)
    #expect(fragments.bytesReceivedDelta == 20_000)
    #expect(fragments.framesReceivedDelta == 0)
    #expect(fragments.diagnosticRecord.fields["receivedFrames"] == "0")
    let assembled = sample("a", time: 3, frames: 12)
    #expect(assembled.framesReceivedDelta == 2)
    #expect(assembled.framesDecodedDelta == 0)
    #expect(sample("b", time: 4, frames: 50).framesReceivedDelta == nil)
    #expect(sample("b", time: 5, frames: 1).framesReceivedDelta == nil)
    #expect(sample("b", time: 6, frames: nil).framesReceivedDelta == nil)
}

@Test func jitterTargetFloorAndFreezesUseSameStreamDeltas() {
    func report(emitted: Double, target: Double, minimum: Double, freezes: Double, freezeSeconds: Double) -> WebRTCStatistic {
        .init(id: "inbound-video", type: "inbound-rtp", values: [
            "kind": .string("video"), "jitterBufferEmittedCount": .number(emitted),
            "jitterBufferDelay": .number(emitted * 0.08), "jitterBufferTargetDelay": .number(target),
            "jitterBufferMinimumDelay": .number(minimum), "freezeCount": .number(freezes),
            "totalFreezesDuration": .number(freezeSeconds),
        ])
    }
    var parser = WebRTCStatisticsParser()
    _ = parser.parse([report(emitted: 100, target: 7, minimum: 1, freezes: 2, freezeSeconds: 0.5)])
    var sample = parser.parse([report(emitted: 130, target: 9.4, minimum: 1.3, freezes: 3, freezeSeconds: 0.9)])
    sample.networkPathClass = "wifi"
    #expect(abs((sample.averageJitterBufferTargetDelayMs ?? 0) - 80) < 0.001)
    #expect(abs((sample.averageJitterBufferMinimumDelayMs ?? 0) - 10) < 0.001)
    #expect(sample.freezeCountDelta == 1)
    #expect(abs((sample.freezeDurationMsDelta ?? 0) - 400) < 0.001)
    let fields = sample.diagnosticRecord.fields
    #expect(fields["jitterTargetMs"] != nil && fields["jitterMinimumMs"] != nil)
    #expect(fields["freezes"] == "1" && fields["freezeMs"] != nil)
    #expect(fields["networkPathClass"] == "wifi")
}

@Test func networkPathClassSkipsTunnelForThePhysicalLink() {
    #expect(RemoteNetworkPathClass.classify(satisfied: true, interfaceTypes: [.other, .wifi]) == "wifi")
    #expect(RemoteNetworkPathClass.classify(satisfied: true, interfaceTypes: [.wiredEthernet, .wifi]) == "wired")
    #expect(RemoteNetworkPathClass.classify(satisfied: true, interfaceTypes: [.cellular]) == "cellular")
    #expect(RemoteNetworkPathClass.classify(satisfied: true, interfaceTypes: [.other]) == "other")
    #expect(RemoteNetworkPathClass.classify(satisfied: false, interfaceTypes: [.wifi]) == "unavailable")
}

/// Wi-Fi with the cellular fallback also listed (VPN on, or both radios up)
/// must not select the cellular relay-only ICE policy.
@Test func cellularPolicyFollowsThePrimaryLinkNotAnAvailableFallback() {
    let state = RemoteCellularNetworkState()
    state.update(satisfied: true, interfaceTypes: [.wifi, .cellular])
    #expect(!state.usesCellular)
    state.update(satisfied: true, interfaceTypes: [.other, .wifi, .cellular])
    #expect(!state.usesCellular)
    state.update(satisfied: true, interfaceTypes: [.cellular])
    #expect(state.usesCellular)
    state.update(satisfied: true, interfaceTypes: [.other, .cellular])
    #expect(state.usesCellular, "a VPN over cellular is still cellular")
    state.update(satisfied: true, interfaceTypes: [.cellular, .wifi])
    #expect(state.usesCellular, "the system prefers cellular over a Wi-Fi without internet")
    state.update(satisfied: false, interfaceTypes: [.cellular])
    #expect(!state.usesCellular)
}

/// The uploader drops a whole event above 32 fields; a fully populated
/// receiver media record must stay within that cap with room to spare.
@Test func fullyPopulatedReceiverMediaRecordStaysUnderTheUploadFieldCap() {
    func receiver(_ scale: Double) -> [WebRTCStatistic] {
        [candidate(rtt: 0.01, availableBitrate: 300_000),
         .init(id: "inbound-video", type: "inbound-rtp", values: [
            "kind": .string("video"), "timestamp": .number(scale * 1_000_000),
            "packetsReceived": .number(scale * 40), "packetsLost": .number(0), "nackCount": .number(scale),
            "bytesReceived": .number(scale * 40_000), "framesReceived": .number(scale * 30),
            "framesDecoded": .number(scale * 30), "framesRendered": .number(scale * 30),
            "framesDropped": .number(0), "totalDecodeTime": .number(scale * 0.05),
            "totalProcessingDelay": .number(scale * 2.4), "jitterBufferDelay": .number(scale * 2.4),
            "jitterBufferEmittedCount": .number(scale * 30), "jitterBufferTargetDelay": .number(scale * 2.3),
            "jitterBufferMinimumDelay": .number(scale * 0.3), "freezeCount": .number(scale),
            "totalFreezesDuration": .number(scale * 0.2), "framesPerSecond": .number(30),
            "frameWidth": .number(1_920), "frameHeight": .number(1_080),
         ])]
    }
    var parser = WebRTCStatisticsParser()
    _ = parser.parse(receiver(1))
    var sample = parser.parse(receiver(2))
    sample.networkPathClass = "wifi"
    let fields = sample.diagnosticRecord.fields
    #expect(fields["jitterTargetMs"] != nil && fields["freezes"] != nil)
    #expect(fields.count <= 30, "receiver media record has \(fields.count) fields")
}

@Test func transportBytesReceivedCountsEveryTransportAndNeedsAFreshInterval() {
    var parser = WebRTCStatisticsParser()
    func sample(_ time: Double, bytes: Double) -> WebRTCStatisticsSample {
        parser.parse([
            .init(id: "out", type: "outbound-rtp", timestampUs: time, values: ["kind": .string("video")]),
            .init(id: "t1", type: "transport", timestampUs: time, values: ["bytesReceived": .number(bytes)]),
            .init(id: "t2", type: "transport", timestampUs: time, values: ["bytesReceived": .number(10)]),
        ])
    }
    #expect(sample(1_000_000, bytes: 100).transportBytesReceivedDelta == nil)
    #expect(sample(2_000_000, bytes: 400).transportBytesReceivedDelta == 300)
    #expect(sample(3_000_000, bytes: 400).transportBytesReceivedDelta == 0)
    #expect(sample(3_000_000, bytes: 400).transportBytesReceivedDelta == nil, "A cached report is not silence")
}

@Test func inboundSilenceStartsRecoveryOnceAfterTwoSilentSeconds() {
    var policy = WebRTCInboundSilencePolicy()
    // (bytes, interval): any byte proves the path alive; an unknown interval
    // resets instead of accumulating; one recovery per silence run.
    let samples: [(Int?, Double?)] = [
        (0, 1), (50, 1), (0, 1), (0, nil), (0, 1), (0, 1), (0, 1), (10, 1), (0, 1), (0, 1.2),
    ]
    let starts = samples.map { policy.consume(transportBytesReceived: $0.0, interval: $0.1) }
    #expect(starts == [false, false, false, false, false, true, false, false, false, true])
}
