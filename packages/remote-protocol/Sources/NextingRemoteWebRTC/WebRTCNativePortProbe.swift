import Foundation
import NextingRemoteProtocol

/// Endpoint hypotheses only. Native ICE owns the socket, pacing of STUN
/// requests, authentication, nomination and media. Never advertise these as
/// observed addresses and never infer connectivity from candidate admission.
struct WebRTCNativePortProbe {
    private struct Group: Hashable {
        let address: String
        let relatedAddress: String
        let relatedPort: String
        let mid: String?
        let line: Int?
        let username: String?
    }
    private struct Endpoint: Hashable {
        let address: String
        let port: Int
        let mid: String?
        let line: Int?
    }
    private struct Mapping {
        var ports: Set<Int> = []
        var template: RemoteICECandidate
    }

    private var mappings: [Group: Mapping] = [:]
    private var observed: Set<Endpoint> = []
    private var proposed: Set<Endpoint> = []
    private var pending: [(Endpoint, RemoteICECandidate)] = []
    private(set) var submittedCount = 0
    var hasPending: Bool { !pending.isEmpty }

    mutating func observe(_ candidate: RemoteICECandidate) {
        guard candidate.candidate.utf8.count <= 4096 else { return }
        let words = candidate.candidate.split(whereSeparator: \.isWhitespace).map(String.init)
        guard words.count >= 12, words.count.isMultiple(of: 2),
              words[0].hasPrefix("candidate:"), words[1] == "1", words[2].lowercased() == "udp",
              let priority = UInt32(words[3]), priority > 0,
              Self.isUnicastIPv4(words[4]), let port = Int(words[5]), (1024...65535).contains(port),
              words[6] == "typ", words[7] == "srflx" else { return }
        var extensions: [String: String] = [:]
        for index in stride(from: 8, to: words.count, by: 2) {
            guard extensions[words[index]] == nil else { return }
            extensions[words[index]] = words[index + 1]
        }
        guard let relatedAddress = extensions["raddr"], Self.isUnicastIPv4(relatedAddress),
              let relatedPort = extensions["rport"], let base = UInt16(relatedPort), base > 0 else { return }
        let group = Group(address: words[4], relatedAddress: relatedAddress, relatedPort: String(base),
                          mid: candidate.sdpMid, line: candidate.sdpMLineIndex, username: extensions["ufrag"])
        let endpoint = Endpoint(address: group.address, port: port, mid: group.mid, line: group.line)
        // A real candidate supersedes a queued guess even after sampling caps.
        pending.removeAll { $0.0 == endpoint }
        guard mappings[group] != nil || mappings.count < 4 else { return }
        var mapping = mappings[group] ?? Mapping(template: candidate)
        guard mapping.ports.count < 8, mapping.ports.insert(port).inserted else { return }
        mappings[group] = mapping
        observed.insert(endpoint)
        guard mapping.ports.count >= 2 else { return }

        let ports = mapping.ports.sorted()
        // Response arrival order is not NAT allocation order. Consider both
        // directions; adjacent spacing is a hypothesis, never a NAT verdict.
        var hypotheses: [Int] = []
        for (lower, upper) in zip(ports, ports.dropFirst()) {
            let step = upper - lower
            if step <= 16 {
                for distance in 1...4 {
                    hypotheses += [upper + step * distance, lower - step * distance]
                }
            }
        }
        for mapped in ports {
            for distance in 1...4 { hypotheses += [mapped + distance, mapped - distance] }
        }
        for port in hypotheses {
            guard proposed.count < 32 else { break }
            let endpoint = Endpoint(address: group.address, port: port, mid: group.mid, line: group.line)
            guard (1024...65535).contains(port), !observed.contains(endpoint), proposed.insert(endpoint).inserted else { continue }
            var derived = mapping.template.candidate.split(whereSeparator: \.isWhitespace).map(String.init)
            derived[0] = "candidate:nextingprobe\(proposed.count)"
            derived[3] = String(min(priority - 1, 100_000_000))
            derived[5] = String(port)
            pending.append((endpoint, .init(candidate: derived.joined(separator: " "), sdpMid: group.mid, sdpMLineIndex: group.line)))
        }
    }

    mutating func next() -> RemoteICECandidate? {
        guard !pending.isEmpty else { return nil }
        submittedCount += 1
        return pending.removeFirst().1
    }

    private static func isUnicastIPv4(_ address: String) -> Bool {
        let words = address.split(separator: ".", omittingEmptySubsequences: false)
        guard words.count == 4 else { return false }
        let octets = words.compactMap { UInt8($0) }
        guard octets.count == 4, zip(words, octets).allSatisfy({ String($0.0) == String($0.1) }) else { return false }
        return octets[0] > 0 && octets[0] < 224 && octets[0] != 127
            && !(octets[0] == 169 && octets[1] == 254)
    }
}
