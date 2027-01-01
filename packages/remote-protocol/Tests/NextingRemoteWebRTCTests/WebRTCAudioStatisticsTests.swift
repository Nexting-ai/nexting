import Testing

@testable import NextingRemoteWebRTC

private func audioReports(sent: Double, received: Double, samples: Double, concealed: Double,
                          inboundID: String = "in-audio") -> [WebRTCStatistic] {
    [
        .init(id: "out-video", type: "outbound-rtp", values: ["kind": .string("video"), "packetsSent": .number(9_999)]),
        .init(id: "out-audio", type: "outbound-rtp", values: [
            "kind": .string("audio"), "packetsSent": .number(sent), "bytesSent": .number(sent * 100)]),
        .init(id: inboundID, type: "inbound-rtp", values: [
            "kind": .string("audio"), "packetsReceived": .number(received), "bytesReceived": .number(received * 90),
            "totalSamplesReceived": .number(samples), "concealedSamples": .number(concealed), "audioLevel": .number(0.25)]),
    ]
}

@Test func audioStatisticsReportIntervalCountersAndIgnoreVideo() {
    var parser = WebRTCAudioStatisticsParser()
    let first = parser.parse(audioReports(sent: 50, received: 40, samples: 48_000, concealed: 0))
    #expect(first.sentPackets == nil)
    #expect(first.receivedPackets == nil)
    #expect(first.audioLevel == 0.25)
    let second = parser.parse(audioReports(sent: 100, received: 90, samples: 96_000, concealed: 480))
    #expect(second.sentPackets == 50)
    #expect(second.sentBytes == 5_000)
    #expect(second.receivedPackets == 50)
    #expect(second.receivedSamples == 48_000)
    #expect(second.concealedSamples == 480)
}

@Test func replacedAudioReceiverDoesNotDiffAcrossStreams() {
    var parser = WebRTCAudioStatisticsParser()
    _ = parser.parse(audioReports(sent: 100, received: 900, samples: 96_000, concealed: 0))
    let replaced = parser.parse(audioReports(sent: 150, received: 10, samples: 480, concealed: 0, inboundID: "in-audio-2"))
    #expect(replaced.sentPackets == 50)
    #expect(replaced.receivedPackets == nil)
}

@Test func videoOnlyPeerHasNoAudioEvidence() {
    var parser = WebRTCAudioStatisticsParser()
    let video: [WebRTCStatistic] = [.init(id: "v", type: "inbound-rtp", values: ["kind": .string("video"), "packetsReceived": .number(1)])]
    _ = parser.parse(video)
    #expect(parser.parse(video).isEmpty)
}

@Test func audioDiagnosticSeparatesCaptureNetworkAndPlayout() {
    let sample = WebRTCAudioStatisticsSample(sentPackets: 50, receivedPackets: 48, receivedSamples: 48_000, concealedSamples: 0,
                                             capture: .init(frames: 48_000, nonSilentFrames: 9_600),
                                             playout: .init(frames: 48_000, nonSilentFrames: 0))
    let record = sample.diagnosticRecord
    #expect(record.kind == "audio")
    #expect(record.fields["audioSentPackets"] == "50")
    #expect(record.fields["audioCaptureNonSilentFrames"] == "9600")
    #expect(record.fields["audioPlayoutNonSilentFrames"] == "0")
    #expect(record.fields.count <= 32)
    var captureOnly = sample
    captureOnly.playout = nil
    #expect(captureOnly.logSuffix == " audioTx=50pk captured=48000/9600 audioRx=48pk samples=48000 concealed=0 played=?/?")
}

@Test func captureBufferCountsAudibleFramesAcrossResets() {
    let buffer = WebRTCAudioBuffer(capacity: 16)
    let silence = [Float](repeating: 0, count: 8)
    let tone = [Float](repeating: 0.2, count: 8)
    silence.withUnsafeBufferPointer { buffer.write($0) }
    buffer.reset(enabled: true)
    tone.withUnsafeBufferPointer { buffer.write($0) }
    buffer.reset(enabled: false)
    tone.withUnsafeBufferPointer { buffer.write($0) }
    #expect(buffer.evidence == .init(frames: 16, nonSilentFrames: 8))
}
