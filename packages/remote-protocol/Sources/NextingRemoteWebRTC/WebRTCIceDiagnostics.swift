import Foundation

struct WebRTCIceDiagnosticRecord: Codable, Equatable, Sendable {
    let kind: String
    let fields: [String: String]
}

enum WebRTCIceDiagnostics {
    static func summary(_ statistics: [WebRTCStatistic]) -> WebRTCIceDiagnosticRecord {
        var fields: [String: String] = [:]
        // maxBundle normally yields one transport. Never assign a DTLS state
        // from an arbitrary transport when an older peer exposes several.
        let transports = statistics.filter { $0.type == "transport" }
        if transports.count == 1, case .string(let state) = transports[0].values["dtlsState"],
           ["new", "connecting", "connected", "closed", "failed"].contains(state) {
            fields["dtlsState"] = state
        }
        for (kind, key) in [("local-candidate", "localCandidates"), ("remote-candidate", "remoteCandidates"), ("candidate-pair", "candidatePairs")] {
            fields[key] = String(statistics.filter { $0.type == kind }.count)
        }
        for (kind, prefix) in [("local-candidate", "local"), ("remote-candidate", "remote")] {
            for type in ["host", "srflx", "relay"] {
                fields[prefix + type.capitalized] = String(statistics.filter { $0.type == kind && $0.values["candidateType"] == .string(type) }.count)
            }
        }
        let pairs = statistics.filter { $0.type == "candidate-pair" }
        fields["succeededPairs"] = String(pairs.filter { $0.values["state"] == .string("succeeded") }.count)
        fields["selectedPairs"] = String(selectedPairIDs(statistics).count)
        for key in ["requestsSent", "responsesReceived", "requestsReceived", "responsesSent"] {
            let values = pairs.compactMap { pair -> Double? in
                guard case .number(let n) = pair.values[key], n.isFinite, n >= 0 else { return nil }
                return n
            }
            // An absent counter is unknown, including on an empty pair table.
            if !values.isEmpty { fields[key] = String(values.reduce(0, +)) }
        }
        let selected = Set(selectedPairIDs(statistics))
        if let pair = pairs.first(where: { selected.contains($0.id) }),
           case .string(let id) = pair.values["localCandidateId"],
           let local = statistics.first(where: { $0.type == "local-candidate" && $0.id == id }) {
            for key in ["protocol", "relayProtocol", "candidateType"] {
                if case .string(let value) = local.values[key] { fields[key] = value }
            }
        }
        return .init(kind: "iceSummary", fields: fields)
    }

    static func selectedPairIDs(_ statistics: [WebRTCStatistic]) -> [String] {
        Array(Set(statistics.compactMap { statistic -> String? in
            guard statistic.type == "transport",
                case .string(let id) = statistic.values["selectedCandidatePairId"],
                !id.isEmpty, id.utf8.count <= 256 else { return nil }
            return id
        })).sorted()
    }

    // Local support evidence only. Never persist SDP, ICE passwords, server credentials,
    // certificates or media statistics. A failed, non-nominated pair matters too.
    static func snapshot(_ statistics: [WebRTCStatistic]) -> [WebRTCIceDiagnosticRecord] {
        let candidateFields: Set<String> = [
            "address", "ip", "port", "protocol", "candidateType", "networkType",
            "relatedAddress", "relatedPort", "relayProtocol",
        ]
        let pairFields: Set<String> = [
            "localCandidateId", "remoteCandidateId", "state", "nominated",
            "requestsSent", "requestsReceived", "responsesSent", "responsesReceived",
            "consentRequestsSent", "bytesSent", "bytesReceived",
        ]
        let selected = Set(selectedPairIDs(statistics))
        var important = selected
        for pair in statistics where pair.type == "candidate-pair" {
            guard selected.contains(pair.id) || pair.values["nominated"] == .bool(true) else { continue }
            important.insert(pair.id)
            for key in ["localCandidateId", "remoteCandidateId"] {
                if case .string(let id) = pair.values[key] { important.insert(id) }
            }
        }
        return statistics.filter {
            ["local-candidate", "remote-candidate", "candidate-pair"].contains($0.type)
        }.sorted {
            let left = important.contains($0.id), right = important.contains($1.id)
            return left == right ? $0.id < $1.id : left
        }.prefix(128).map { statistic in
            let allowed = statistic.type == "candidate-pair" ? pairFields : candidateFields
            var fields = ["id": String(statistic.id.prefix(256))]
            for key in allowed {
                switch statistic.values[key] {
                case .string(let value) where value.utf8.count <= 256:
                    fields[key] = value
                case .number(let value) where value.isFinite && value >= 0 && value < Double(Int64.max):
                    fields[key] = String(Int64(value))
                case .bool(let value): fields[key] = value ? "true" : "false"
                default: break
                }
            }
            return .init(kind: statistic.type, fields: fields)
        }
    }

    static func serverEndpoint(_ value: String?) -> String? {
        guard let value, value.utf8.count <= 1024,
              let colon = value.firstIndex(of: ":") else { return nil }
        let scheme = value[..<colon].lowercased()
        guard ["stun", "stuns", "turn", "turns"].contains(scheme) else { return nil }
        let authority = String(value[value.index(after: colon)...].prefix(while: { $0 != "?" }))
        guard !authority.isEmpty,
              authority.unicodeScalars.allSatisfy({ CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-:[]").contains($0) }),
              let components = URLComponents(string: "\(scheme)://\(authority)"),
              let host = components.host, !host.isEmpty,
              components.port.map({ $0 > 0 && $0 <= 65535 }) ?? true else { return nil }
        return "\(scheme):\(authority.lowercased())"
    }

    static func candidate(_ sdp: String, direction: String, serverURL: String? = nil) -> WebRTCIceDiagnosticRecord? {
        guard sdp.utf8.count <= 4096 else { return nil }
        let parts = sdp.split(whereSeparator: \.isWhitespace).map(String.init)
        guard parts.count >= 8, parts[0].hasPrefix("candidate:"),
              ["udp", "tcp"].contains(parts[2].lowercased()),
              let port = UInt16(parts[5]), port > 0, parts[6] == "typ",
              ["host", "srflx", "prflx", "relay"].contains(parts[7]),
              parts[4].utf8.count <= 253 else { return nil }
        var fields = [
            "direction": direction, "component": parts[1],
            "protocol": parts[2].lowercased(), "address": parts[4],
            "port": String(port), "candidateType": parts[7],
        ]
        // Extensions are key/value pairs. Only the related endpoint is needed;
        // notably, ufrag must never be copied into a diagnostic record.
        for index in stride(from: 8, to: parts.count - 1, by: 2) {
            if parts[index] == "raddr", parts[index + 1].utf8.count <= 253 {
                fields["relatedAddress"] = parts[index + 1]
            } else if parts[index] == "rport", let relatedPort = UInt16(parts[index + 1]) {
                fields["relatedPort"] = String(relatedPort)
            }
        }
        if let endpoint = serverEndpoint(serverURL) { fields["serverEndpoint"] = endpoint }
        return .init(kind: "candidate", fields: fields)
    }
}

/// One progress-based grace window per attempt. It does not extend the owner's
/// overall foreground deadline, and duplicate or incompatible candidates cannot
/// repeatedly replenish it. Observe only after signaling send / ICE acceptance.
public struct WebRTCIceProbeWindow: Sendable {
    public enum Direction: Sendable { case localSent, remoteAccepted }
    private var localFamilies: Set<Bool> = []
    private var remoteFamilies: Set<Bool> = []
    private var granted = false

    public init() {}

    public mutating func observe(_ candidate: String, direction: Direction) -> Bool {
        guard !granted,
              let fields = WebRTCIceDiagnostics.candidate(candidate, direction: "probe")?.fields,
              (fields["candidateType"] == "srflx" || fields["candidateType"] == "relay"),
              fields["protocol"] == "udp",
              fields["component"] == "1", let address = fields["address"] else { return false }
        let ipv6 = address.contains(":")
        switch direction {
        case .localSent: localFamilies.insert(ipv6)
        case .remoteAccepted: remoteFamilies.insert(ipv6)
        }
        guard !localFamilies.isDisjoint(with: remoteFamilies) else { return false }
        granted = true
        return true
    }
}
