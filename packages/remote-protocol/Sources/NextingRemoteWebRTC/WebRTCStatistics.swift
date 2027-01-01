import Foundation
import NextingRemoteProtocol

public enum WebRTCStatisticValue: Equatable, Sendable {
    case number(Double)
    case string(String)
    case bool(Bool)
}

public struct WebRTCStatistic: Equatable, Sendable {
    public let id: String
    public let type: String
    public let timestampUs: Double
    public let values: [String: WebRTCStatisticValue]

    public init(
        id: String,
        type: String,
        timestampUs: Double = 0,
        values: [String: WebRTCStatisticValue]
    ) {
        self.id = id
        self.type = type
        self.timestampUs = timestampUs
        self.values = values
    }

    func number(_ key: String) -> Double? {
        guard case .number(let value) = values[key], value.isFinite else {
            return nil
        }
        return value
    }

    func string(_ key: String) -> String? {
        guard case .string(let value) = values[key] else { return nil }
        return value
    }

    fileprivate func bool(_ key: String) -> Bool? {
        guard case .bool(let value) = values[key] else { return nil }
        return value
    }
}

public enum WebRTCQualityLimitationReason: String, Equatable, Sendable {
    case none
    case cpu
    case bandwidth
    case other
    case unknown

    fileprivate init(statisticsValue: String?) {
        self = Self(rawValue: statisticsValue ?? "") ?? .unknown
    }
}

public struct WebRTCStatisticsSample: Equatable, Sendable {
    public let sampleIntervalSeconds: Double?
    public let roundTripTimeMs: Double?
    public let packetLossFraction: Double?
    public let availableOutgoingBitrateBps: Int?
    public let bytesSentDelta: Int?
    public let bytesReceivedDelta: Int?
    public let averageEncodeTimeMs: Double?
    public let averageDecodeTimeMs: Double?
    public let averageJitterBufferDelayMs: Double?
    public let framesPerSecond: Int?
    public let frameWidth: Int?
    public let frameHeight: Int?
    public let framesSentDelta: Int?
    public let framesEncodedDelta: Int?
    public let framesDecodedDelta: Int?
    public let framesRenderedDelta: Int?
    public let framesDroppedDelta: Int?
    public let averageProcessingDelayMs: Double?
    public let qualityLimitationReason: WebRTCQualityLimitationReason
    public let icePath: RemoteTransportPath?
    /// Selected host↔host pair whose addresses are both on a shared private link.
    public var privateHostPair = false
    /// Complete assembled video frames, independent of bytes and decoding.
    public var framesReceivedDelta: Int? = nil
    /// Per-packet local send queue delay, not path RTT or one-way transit time.
    public var averagePacketSendDelayMs: Double? = nil
    public var packetsSentDelta: Int? = nil
    public var packetsReceivedDelta: Int? = nil
    public var retransmittedPacketsSentDelta: Int? = nil
    public var nacksReceivedDelta: Int? = nil
    public var nacksSentDelta: Int? = nil
    /// Age of the matching RTCP receiver report, not transport-wide feedback.
    public var receiverReportAgeMs: Double? = nil
    public var mediaRoundTripTimeMs: Double? = nil
    /// Codec of the video RTP stream this peer is sending or receiving now
    /// (`codecId` → codec report `mimeType`). Nil when not yet reported or not
    /// H.264/H.265.
    public var videoCodec: RemoteVideoCodec? = nil
    /// Receiver jitter-buffer goal and its floor per emitted frame. With
    /// `jitterMs` these separate network jitter from a held playout floor.
    public var averageJitterBufferTargetDelayMs: Double? = nil
    public var averageJitterBufferMinimumDelayMs: Double? = nil
    /// Receiver video freezes (W3C definition) started in this interval and
    /// their total duration; nil when the native build omits the counters.
    public var freezeCountDelta: Int? = nil
    /// Every byte this peer received on its transports (RTP, RTCP, SCTP):
    /// zero across a valid interval means the path delivered nothing at all.
    public var transportBytesReceivedDelta: Int? = nil
    public var freezeDurationMsDelta: Double? = nil
    /// This peer's physical link class (`RemoteNetworkPathClass`), set by the
    /// engine; the parser has no network-path input.
    public var networkPathClass: String? = nil

    /// One bounded local record per existing statistics tick, on both iOS
    /// and macOS. Numeric transport/codec timings only; never screen content,
    /// input, SDP, credentials, or server URLs.
    var diagnosticRecord: WebRTCIceDiagnosticRecord {
        var fields = ["path": icePath?.rawValue ?? "unknown",
                      "limited": qualityLimitationReason.rawValue]
        if let videoCodec { fields["videoCodec"] = videoCodec.rawValue }
        if let networkPathClass { fields["networkPathClass"] = networkPathClass }
        let timings: [(String, Double?)] = [
            ("intervalSeconds", sampleIntervalSeconds), ("rttMs", roundTripTimeMs),
            ("loss", packetLossFraction), ("encodeMs", averageEncodeTimeMs),
            ("decodeMs", averageDecodeTimeMs), ("jitterMs", averageJitterBufferDelayMs),
            ("processingMs", averageProcessingDelayMs), ("sendQueueMs", averagePacketSendDelayMs),
            ("receiverReportAgeMs", receiverReportAgeMs), ("mediaRttMs", mediaRoundTripTimeMs),
            ("jitterTargetMs", averageJitterBufferTargetDelayMs),
            ("jitterMinimumMs", averageJitterBufferMinimumDelayMs), ("freezeMs", freezeDurationMsDelta)
        ]
        for (key, value) in timings {
            if let value, value.isFinite { fields[key] = String(value) }
        }
        let counters: [(String, Int?)] = [
            ("availableBps", availableOutgoingBitrateBps), ("bytesSent", bytesSentDelta),
            ("bytesReceived", bytesReceivedDelta), ("encoded", framesEncodedDelta),
            ("decoded", framesDecodedDelta), ("receivedFrames", framesReceivedDelta), ("rendered", framesRenderedDelta),
            ("dropped", framesDroppedDelta), ("width", frameWidth), ("height", frameHeight),
            ("fps", framesPerSecond), ("sentFrames", framesSentDelta), ("sentPackets", packetsSentDelta),
            ("receivedPackets", packetsReceivedDelta), ("retransmittedPackets", retransmittedPacketsSentDelta),
            ("nacksReceived", nacksReceivedDelta), ("nacksSent", nacksSentDelta),
            ("freezes", freezeCountDelta), ("transportBytesReceived", transportBytesReceivedDelta)
        ]
        for (key, value) in counters {
            if let value { fields[key] = String(value) }
        }
        return .init(kind: "media", fields: fields)
    }

    public var networkSnapshot: RemoteNetworkSnapshot? {
        guard
            let roundTripTimeMs,
            let packetLossFraction,
            let availableOutgoingBitrateBps
        else {
            return nil
        }
        return .init(
            roundTripTimeMs: roundTripTimeMs,
            packetLossFraction: packetLossFraction,
            availableOutgoingBitrateBps: availableOutgoingBitrateBps,
            // Decode and render are latest-wins, so there is no application
            // frame queue to report here. Jitter delay and dropped-frame
            // deltas remain available on this richer sample.
            decoderQueueDepth: 0
        )
    }

    public var connectionStatistics: RemoteConnectionStatistics {
        let bitrate: Double?
        if let interval = sampleIntervalSeconds, interval.isFinite, interval > 0,
            let bytes = bytesReceivedDelta, bytes >= 0 {
            bitrate = Double(bytes) * 8 / interval
        } else { bitrate = nil }
        return .init(roundTripTimeMs: roundTripTimeMs, packetLossFraction: packetLossFraction,
                     receivedVideoBitrateBps: bitrate)
    }
}

/// The selected ICE path is useful before loss/bitrate counters are complete.
/// Keep it independent from the optional network snapshot, and emit only a
/// change (or a new session) so the host ledger is not written every second.
struct WebRTCStatisticsEventMapper {
    private var generation: RemoteConnectionGeneration?
    private var lastPath: RemoteTransportPath?

    mutating func events(
        for sample: WebRTCStatisticsSample,
        generation: RemoteConnectionGeneration
    ) -> [WebRTCPeerEngineEvent] {
        if self.generation != generation {
            self.generation = generation
            lastPath = nil
        }
        var events: [WebRTCPeerEngineEvent] = []
        if let path = sample.icePath, path != lastPath {
            lastPath = path
            events.append(.pathChanged(generation: generation, path: path))
        }
        if let snapshot = sample.networkSnapshot {
            events.append(.metrics(generation: generation, snapshot: snapshot))
        }
        events.append(.connectionStatistics(generation: generation, snapshot: sample.connectionStatistics))
        return events
    }
}

public struct WebRTCStatisticsParser: Sendable {
    private struct Counters: Sendable {
        var outboundID: String?
        var inboundID: String?
        var lossReportID: String?
        var remoteReportTimestampUs: Double?
        var sampleTimestampUs: Double?
        var packets: Double?
        var packetsLost: Double?
        var outboundPackets: Double?
        var inboundPackets: Double?
        var retransmittedPackets: Double?
        var nacksReceived: Double?
        var nacksSent: Double?
        var totalPacketSendDelay: Double?
        var bytesSent: Double?
        var bytesReceived: Double?
        var transportBytesReceived: Double?
        var framesEncoded: Double?
        var totalEncodeTime: Double?
        var framesSent: Double?
        var framesReceived: Double?
        var framesDecoded: Double?
        var framesRendered: Double?
        var totalDecodeTime: Double?
        var totalProcessingDelay: Double?
        var jitterBufferDelay: Double?
        var jitterBufferFrames: Double?
        var jitterBufferTargetDelay: Double?
        var jitterBufferMinimumDelay: Double?
        var freezeCount: Double?
        var totalFreezesDuration: Double?
        var framesDropped: Double?
    }

    private var previous = Counters()

    public init() {}

    public mutating func parse(
        _ reports: [WebRTCStatistic]
    ) -> WebRTCStatisticsSample {
        let outbound = reports.first(where: {
            $0.type == "outbound-rtp" && Self.isVideo($0)
        })
        let inbound = reports.first(where: {
            $0.type == "inbound-rtp" && Self.isVideo($0)
        })
        let candidate = Self.selectedCandidatePair(
            reports, transportID: outbound?.string("transportId") ?? inbound?.string("transportId")
        )
        let remoteInboundReports = reports.filter {
            $0.type == "remote-inbound-rtp" && Self.isVideo($0)
        }
        let remoteInbound = remoteInboundReports.first {
            $0.string("localId") == outbound?.id
        } ?? remoteInboundReports.first
        let lossReport = inbound ?? remoteInbound
        let current = Counters(
            outboundID: outbound?.id,
            inboundID: inbound?.id,
            lossReportID: lossReport?.id,
            remoteReportTimestampUs: remoteInbound?.timestampUs,
            sampleTimestampUs: (outbound ?? inbound)?.timestampUs,
            packets: lossReport?.number("packetsReceived")
                ?? lossReport?.number("packetsSent"),
            packetsLost: lossReport?.number("packetsLost"),
            outboundPackets: outbound?.number("packetsSent"),
            inboundPackets: inbound?.number("packetsReceived"),
            retransmittedPackets: outbound?.number("retransmittedPacketsSent"),
            nacksReceived: outbound?.number("nackCount"),
            nacksSent: inbound?.number("nackCount"),
            totalPacketSendDelay: outbound?.number("totalPacketSendDelay"),
            bytesSent: outbound?.number("bytesSent"),
            bytesReceived: inbound?.number("bytesReceived"),
            transportBytesReceived: Self.transportBytesReceived(reports),
            framesEncoded: outbound?.number("framesEncoded"),
            totalEncodeTime: outbound?.number("totalEncodeTime"),
            framesSent: outbound?.number("framesSent"),
            framesReceived: inbound?.number("framesReceived"),
            framesDecoded: inbound?.number("framesDecoded"),
            framesRendered: inbound?.number("framesRendered"),
            totalDecodeTime: inbound?.number("totalDecodeTime"),
            totalProcessingDelay: inbound?.number("totalProcessingDelay"),
            jitterBufferDelay: inbound?.number("jitterBufferDelay"),
            jitterBufferFrames: inbound?.number(
                "jitterBufferEmittedCount"
            ),
            jitterBufferTargetDelay: inbound?.number("jitterBufferTargetDelay"),
            jitterBufferMinimumDelay: inbound?.number("jitterBufferMinimumDelay"),
            freezeCount: inbound?.number("freezeCount"),
            totalFreezesDuration: inbound?.number("totalFreezesDuration"),
            framesDropped: inbound?.number("framesDropped")
        )

        // Counters from different SSRCs must never be subtracted, even if the
        // new stream starts above the old stream's last counter value.
        let old = previous.outboundID == current.outboundID
            && previous.inboundID == current.inboundID ? previous : Counters()
        let oldLoss = old.lossReportID == current.lossReportID ? old : Counters()
        let packetsDelta = Self.delta(current.packets, oldLoss.packets)
        let lostDelta = Self.delta(
            current.packetsLost,
            oldLoss.packetsLost
        )
        // remote-inbound timestamp is the RTCP RR reception time, not the
        // getStats polling time. Re-reading one RR is not new loss evidence.
        let freshRemoteReport = (remoteInbound?.timestampUs ?? 0) > 0
            && (oldLoss.remoteReportTimestampUs == nil
                || remoteInbound!.timestampUs > oldLoss.remoteReportTimestampUs!)
        let directLoss = (inbound == nil && freshRemoteReport ? remoteInbound : nil)?.number("fractionLost").flatMap {
            (0...1).contains($0) ? $0 : nil
        }
        let calculatedLoss: Double? = {
            guard let packetsDelta, let lostDelta else { return nil }
            let total = packetsDelta + lostDelta
            return total > 0 ? lostDelta / total : nil
        }()

        let encodedDelta = Self.delta(
            current.framesEncoded,
            old.framesEncoded
        )
        let encodeTimeDelta = Self.delta(
            current.totalEncodeTime,
            old.totalEncodeTime
        )
        let decodedDelta = Self.delta(
            current.framesDecoded,
            old.framesDecoded
        )
        let decodeTimeDelta = Self.delta(
            current.totalDecodeTime,
            old.totalDecodeTime
        )
        let processingTimeDelta = Self.delta(
            current.totalProcessingDelay,
            old.totalProcessingDelay
        )
        let jitterFramesDelta = Self.delta(
            current.jitterBufferFrames,
            old.jitterBufferFrames
        )
        let jitterDelayDelta = Self.delta(
            current.jitterBufferDelay,
            old.jitterBufferDelay
        )
        previous = current
        let freezeDurationDelta = Self.delta(current.totalFreezesDuration, old.totalFreezesDuration)

        let availableBitrate = candidate?
            .number("availableOutgoingBitrate")
            .flatMap(Self.positiveInt)
        let localId = candidate?.string("localCandidateId")
        let remoteId = candidate?.string("remoteCandidateId")
        let localCandidate = reports.first { $0.id == localId }
        let remoteCandidate = reports.first { $0.id == remoteId }
        let interval = Self.delta(current.sampleTimestampUs, old.sampleTimestampUs)
            .flatMap { $0 > 0 && $0 <= 10_000_000 ? $0 / 1_000_000 : nil }
        // Cached or restarted reports cannot manufacture a no-packet interval.
        let transportOld = interval == nil ? Counters() : old
        let matchingReceiverReport = outbound != nil && remoteInbound?.string("localId") == outbound?.id
            ? remoteInbound : nil
        let receiverReportAgeMs = Self.delta(current.sampleTimestampUs, matchingReceiverReport?.timestampUs)
            .map { $0 / 1_000 }
        var sample = WebRTCStatisticsSample(
            sampleIntervalSeconds: interval,
            roundTripTimeMs: candidate?
                .number("currentRoundTripTime")
                .flatMap { $0 >= 0 ? $0 * 1_000 : nil },
            packetLossFraction: directLoss ?? calculatedLoss,
            availableOutgoingBitrateBps: availableBitrate,
            bytesSentDelta: Self.delta(
                current.bytesSent,
                previousValue: old.bytesSent
            ),
            bytesReceivedDelta: Self.delta(
                current.bytesReceived,
                previousValue: old.bytesReceived
            ),
            averageEncodeTimeMs: Self.averageMilliseconds(
                totalDelta: encodeTimeDelta,
                countDelta: encodedDelta
            ),
            averageDecodeTimeMs: Self.averageMilliseconds(
                totalDelta: decodeTimeDelta,
                countDelta: decodedDelta
            ),
            averageJitterBufferDelayMs: Self.averageMilliseconds(
                totalDelta: jitterDelayDelta,
                countDelta: jitterFramesDelta
            ),
            framesPerSecond: Self.positiveInt(
                outbound?.number("framesPerSecond")
                    ?? inbound?.number("framesPerSecond")
            ),
            frameWidth: Self.positiveInt(
                outbound?.number("frameWidth")
                    ?? inbound?.number("frameWidth")
            ),
            frameHeight: Self.positiveInt(
                outbound?.number("frameHeight")
                    ?? inbound?.number("frameHeight")
            ),
            framesSentDelta: Self.delta(
                current.framesSent,
                previousValue: old.framesSent
            ),
            framesEncodedDelta: encodedDelta.flatMap(Self.positiveOrZeroInt),
            framesDecodedDelta: Self.delta(
                current.framesDecoded,
                previousValue: old.framesDecoded
            ),
            framesRenderedDelta: Self.delta(
                current.framesRendered,
                previousValue: old.framesRendered
            ),
            framesDroppedDelta: Self.delta(
                current.framesDropped,
                previousValue: old.framesDropped
            ),
            averageProcessingDelayMs: Self.averageMilliseconds(
                totalDelta: processingTimeDelta,
                countDelta: decodedDelta
            ),
            qualityLimitationReason: .init(
                statisticsValue: outbound?.string("qualityLimitationReason")
            ),
            icePath: RemoteIcePathPolicy.path(
                localCandidateType: localCandidate?.string("candidateType"),
                remoteCandidateType: remoteCandidate?.string("candidateType"),
                localRelayProtocol: localCandidate?.string("relayProtocol") ?? localCandidate?.string("protocol"),
                remoteRelayProtocol: remoteCandidate?.string("relayProtocol") ?? remoteCandidate?.string("protocol")
            ),
            privateHostPair: RemoteIcePathPolicy.isPrivateHostPair(
                localAddress: localCandidate?.string("address") ?? localCandidate?.string("ip"),
                remoteAddress: remoteCandidate?.string("address") ?? remoteCandidate?.string("ip")
            ),
            framesReceivedDelta: Self.delta(current.framesReceived, previousValue: old.framesReceived),
            averagePacketSendDelayMs: Self.averageMilliseconds(
                totalDelta: Self.delta(current.totalPacketSendDelay, old.totalPacketSendDelay),
                countDelta: Self.delta(current.outboundPackets, old.outboundPackets)
            ),
            packetsSentDelta: Self.delta(current.outboundPackets, previousValue: transportOld.outboundPackets),
            packetsReceivedDelta: Self.delta(current.inboundPackets, previousValue: transportOld.inboundPackets),
            retransmittedPacketsSentDelta: Self.delta(current.retransmittedPackets, previousValue: transportOld.retransmittedPackets),
            nacksReceivedDelta: Self.delta(current.nacksReceived, previousValue: transportOld.nacksReceived),
            nacksSentDelta: Self.delta(current.nacksSent, previousValue: transportOld.nacksSent),
            receiverReportAgeMs: receiverReportAgeMs,
            mediaRoundTripTimeMs: receiverReportAgeMs == nil ? nil
                : matchingReceiverReport?.number("roundTripTime").flatMap { $0 >= 0 ? $0 * 1_000 : nil },
            videoCodec: Self.videoCodec(of: outbound ?? inbound, in: reports)
        )
        sample.averageJitterBufferTargetDelayMs = Self.averageMilliseconds(
            totalDelta: Self.delta(current.jitterBufferTargetDelay, old.jitterBufferTargetDelay),
            countDelta: jitterFramesDelta)
        sample.averageJitterBufferMinimumDelayMs = Self.averageMilliseconds(
            totalDelta: Self.delta(current.jitterBufferMinimumDelay, old.jitterBufferMinimumDelay),
            countDelta: jitterFramesDelta)
        sample.freezeCountDelta = Self.delta(current.freezeCount, previousValue: old.freezeCount)
        sample.transportBytesReceivedDelta = Self.delta(
            current.transportBytesReceived, previousValue: transportOld.transportBytesReceived)
        sample.freezeDurationMsDelta = freezeDurationDelta.map { $0 * 1_000 }
        return sample
    }

    static func videoCodec(of stream: WebRTCStatistic?, in reports: [WebRTCStatistic]) -> RemoteVideoCodec? {
        guard let codecID = stream?.string("codecId"),
              let mimeType = reports.first(where: { $0.id == codecID && $0.type == "codec" })?.string("mimeType")
        else { return nil }
        return RemoteVideoCodec(codecName: mimeType)
    }

    /// A nominated pair can survive an ICE path change. Only the transport's
    /// selectedCandidatePairId identifies the pair carrying this video now.
    /// Legacy reports may omit transport IDs; ambiguity is unknown, never the
    /// first element of the statistics dictionary.
    private static func selectedCandidatePair(
        _ reports: [WebRTCStatistic], transportID: String?
    ) -> WebRTCStatistic? {
        let pairs = reports.filter { $0.type == "candidate-pair" }
        let transports = reports.filter { $0.type == "transport" }
        if let transportID {
            guard let transport = transports.first(where: { $0.id == transportID }),
                  let pairID = transport.string("selectedCandidatePairId") else { return nil }
            return pairs.first { $0.id == pairID }
        }
        let selectedIDs = Set(transports.compactMap { $0.string("selectedCandidatePairId") })
        if !selectedIDs.isEmpty {
            guard selectedIDs.count == 1, let pairID = selectedIDs.first else { return nil }
            return pairs.first { $0.id == pairID }
        }
        let selected = pairs.filter { $0.bool("selected") == true }
        if !selected.isEmpty { return selected.count == 1 ? selected.first : nil }
        let nominated = pairs.filter(Self.isNominatedCandidatePair)
        return nominated.count == 1 ? nominated.first : nil
    }

    private static func transportBytesReceived(_ reports: [WebRTCStatistic]) -> Double? {
        let values = reports.filter { $0.type == "transport" }.compactMap { $0.number("bytesReceived") }
        return values.isEmpty ? nil : values.reduce(0, +)
    }

    private static func isNominatedCandidatePair(
        _ report: WebRTCStatistic
    ) -> Bool {
        report.bool("nominated") == true
            && report.string("state") == "succeeded"
    }

    private static func isVideo(_ report: WebRTCStatistic) -> Bool {
        isKind(report, "video")
    }

    static func isKind(_ report: WebRTCStatistic, _ kind: String) -> Bool {
        report.string("kind") == kind || report.string("mediaType") == kind
    }

    private static func delta(
        _ current: Double?,
        _ previous: Double?
    ) -> Double? {
        guard let current, let previous, current >= previous else {
            return nil
        }
        return current - previous
    }

    static func delta(
        _ current: Double?,
        previousValue: Double?
    ) -> Int? {
        return delta(current, previousValue).flatMap(positiveOrZeroInt)
    }

    private static func averageMilliseconds(
        totalDelta: Double?,
        countDelta: Double?
    ) -> Double? {
        guard let totalDelta, let countDelta, countDelta > 0 else {
            return nil
        }
        return totalDelta * 1_000 / countDelta
    }

    private static func positiveInt(_ value: Double?) -> Int? {
        guard let value, value > 0, value <= Double(Int.max) else {
            return nil
        }
        return Int(value.rounded())
    }

    private static func positiveOrZeroInt(_ value: Double) -> Int? {
        guard value >= 0, value <= Double(Int.max) else { return nil }
        return Int(value.rounded())
    }
}
