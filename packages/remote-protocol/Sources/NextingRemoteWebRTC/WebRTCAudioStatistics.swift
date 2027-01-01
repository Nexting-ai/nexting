import Foundation

/// Cumulative frame counters from a PCM tap: total and audible (non-silent).
/// One threshold for capture and playout so their evidence stays comparable.
struct WebRTCAudioEvidence: Equatable, Sendable {
    var frames = 0
    var nonSilentFrames = 0

    static func isAudible(_ samples: UnsafeBufferPointer<Float>) -> Bool {
        samples.contains { abs($0) > 0.001 }
    }

    mutating func record(frames count: Int, audible: Bool) {
        frames += count
        if audible { nonSilentFrames += count }
    }
}

/// Per-tick system-audio evidence, separate from the video sample so neither
/// record approaches the 32-field export limit. Metadata only: counters and
/// levels, never samples. Locates the break between host capture, encoder,
/// network, decoder and controller playout.
struct WebRTCAudioStatisticsSample: Equatable, Sendable {
    var sentPackets: Int?
    var sentBytes: Int?
    var receivedPackets: Int?
    var receivedBytes: Int?
    var receivedSamples: Int?
    var concealedSamples: Int?
    var audioLevel: Double?
    /// Host capture tap; nil without a sending system-audio track.
    var capture: WebRTCAudioEvidence?
    /// Controller playout tap; nil without a remote audio track.
    var playout: WebRTCAudioEvidence?

    var isEmpty: Bool { self == .init() }

    var diagnosticRecord: WebRTCIceDiagnosticRecord {
        var fields: [String: String] = [:]
        let counters: [(String, Int?)] = [
            ("audioSentPackets", sentPackets), ("audioSentBytes", sentBytes),
            ("audioReceivedPackets", receivedPackets), ("audioReceivedBytes", receivedBytes),
            ("audioReceivedSamples", receivedSamples), ("audioConcealedSamples", concealedSamples),
            ("audioCaptureFrames", capture?.frames), ("audioCaptureNonSilentFrames", capture?.nonSilentFrames),
            ("audioPlayoutFrames", playout?.frames), ("audioPlayoutNonSilentFrames", playout?.nonSilentFrames)
        ]
        for (key, value) in counters {
            if let value { fields[key] = String(value) }
        }
        if let audioLevel, audioLevel.isFinite { fields["audioLevel"] = String(audioLevel) }
        return .init(kind: "audio", fields: fields)
    }

    /// Compact suffix for the per-second trace line.
    var logSuffix: String {
        func text(_ value: Int?) -> String { value.map(String.init) ?? "?" }
        var parts: [String] = []
        if sentPackets != nil || capture != nil {
            parts.append("audioTx=\(text(sentPackets))pk captured=\(text(capture?.frames))/\(text(capture?.nonSilentFrames))")
        }
        if receivedPackets != nil || playout != nil {
            parts.append("audioRx=\(text(receivedPackets))pk samples=\(text(receivedSamples)) concealed=\(text(concealedSamples)) played=\(text(playout?.frames))/\(text(playout?.nonSilentFrames))")
        }
        return parts.isEmpty ? "" : " " + parts.joined(separator: " ")
    }
}

struct WebRTCAudioStatisticsParser: Sendable {
    private var previousOutbound: WebRTCStatistic?
    private var previousInbound: WebRTCStatistic?

    mutating func parse(_ reports: [WebRTCStatistic], capture: WebRTCAudioEvidence? = nil,
                        playout: WebRTCAudioEvidence? = nil) -> WebRTCAudioStatisticsSample {
        let outbound = reports.first { $0.type == "outbound-rtp" && WebRTCStatisticsParser.isKind($0, "audio") }
        let inbound = reports.first { $0.type == "inbound-rtp" && WebRTCStatisticsParser.isKind($0, "audio") }
        // A replaced stream restarts its counters; never diff across report IDs.
        let sent = previousOutbound?.id == outbound?.id ? previousOutbound : nil
        let received = previousInbound?.id == inbound?.id ? previousInbound : nil
        previousOutbound = outbound
        previousInbound = inbound
        func delta(_ report: WebRTCStatistic?, _ old: WebRTCStatistic?, _ key: String) -> Int? {
            WebRTCStatisticsParser.delta(report?.number(key), previousValue: old?.number(key))
        }
        return .init(
            sentPackets: delta(outbound, sent, "packetsSent"),
            sentBytes: delta(outbound, sent, "bytesSent"),
            receivedPackets: delta(inbound, received, "packetsReceived"),
            receivedBytes: delta(inbound, received, "bytesReceived"),
            receivedSamples: delta(inbound, received, "totalSamplesReceived"),
            concealedSamples: delta(inbound, received, "concealedSamples"),
            audioLevel: inbound?.number("audioLevel"),
            capture: capture, playout: playout)
    }
}
