import Foundation
import NextingRemoteProtocol

#if os(macOS)
import Darwin
/// Owns leases for one native peer, not a process-wide set of once-seen ports.
actor RemoteNatPmpClient {
    typealias Exchange = @Sendable (Data, String) async throws -> Data?
    typealias Publish = @Sendable (RemoteICECandidate) -> Void
    private struct Lease {
        let id: UUID
        let gateway: String
        var candidate: RemoteICECandidate
        var mapping: RemoteNatPmpMapping?
        var publicAddress: String?
        var retiring = false
        var publish: Publish
        var lastPublished: RemoteICECandidate?
        var task: Task<Void, Never>?
    }
    private let exchange: Exchange
    private let gateway: @Sendable (String) -> String?
    private let sleep: @Sendable (Duration) async throws -> Void
    private var leases: [UInt16: Lease] = [:]
    private var stopped = false

    init(exchange: @escaping Exchange = RemoteNatPmpClient.exchangeWithGateway,
         gateway: @escaping @Sendable (String) -> String? = RemoteNatPmpClient.defaultGateway,
         sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.exchange = exchange
        self.gateway = gateway
        self.sleep = sleep
    }

    func mapHostCandidate(_ candidate: RemoteICECandidate, publish: @escaping Publish) {
        guard !stopped,
              let f = WebRTCIceDiagnostics.candidate(candidate.candidate, direction: "natMap")?.fields,
              RemoteNatPortMapPolicy.shouldMap(address: f["address"] ?? "", protocolName: f["protocol"] ?? "", candidateType: f["candidateType"] ?? ""),
              let port = UInt16(f["port"] ?? ""), port > 0 else { return }
        if leases[port] != nil {
            leases[port]?.candidate = candidate // Current ICE ufrag wins on reuse.
            if let lease = leases[port], !lease.retiring, let mapping = lease.mapping, let address = lease.publicAddress,
                let mapped = Self.mappedCandidate(candidate, address: address, mapping: mapping),
                mapped != lease.lastPublished {
                leases[port]?.lastPublished = mapped
                publish(mapped)
            }
            return
        }
        guard leases.count < 16, let gateway = gateway(f["address"] ?? "") else { return }
        let id = UUID()
        leases[port] = Lease(id: id, gateway: gateway, candidate: candidate, publish: publish)
        leases[port]?.task = Task { [weak self] in
            await self?.maintain(port: port, id: id, publish: publish)
        }
    }

    private func maintain(port: UInt16, id: UUID, publish: @escaping Publish) async {
        var failures = 0
        while !Task.isCancelled, !stopped, let lease = leases[port], lease.id == id {
            do {
                let publicReply = try await exchange(RemoteNatPmp.publicAddressRequest, lease.gateway)
                try Task.checkCancellation()
                guard !stopped, leases[port]?.id == id else { return }
                guard let publicReply, let address = RemoteNatPmp.parsePublicAddressResponse(publicReply) else {
                    throw MappingError.unavailable
                }
                let request = RemoteNatPmp.mapRequest(internalPort: port, lifetimeSeconds: 120,
                    externalPort: lease.mapping?.externalPort)
                let reply = try await exchange(request, lease.gateway)
                guard let reply, let mapping = RemoteNatPmp.parseMapResponse(reply), mapping.internalPort == port else {
                    throw MappingError.unavailable
                }
                // Retain the lease before testing cancellation so teardown can
                // delete a mapping whose reply raced cancellation.
                guard leases[port]?.id == id else { return }
                leases[port]?.mapping = mapping
                leases[port]?.publicAddress = address
                try Task.checkCancellation()
                guard !stopped, let current = leases[port], current.id == id else { return }
                if let mapped = Self.mappedCandidate(current.candidate, address: address, mapping: mapping) {
                    if current.lastPublished != mapped {
                        leases[port]?.lastPublished = mapped
                        publish(mapped)
                    }
                    record(port: port, phase: "candidatePublished", externalPort: mapping.externalPort)
                }
                failures = 0
                try await sleep(.seconds(max(1, min(60, Int(mapping.lifetimeSeconds / 2)))))
            } catch is CancellationError { return }
            catch {
                guard !Task.isCancelled, !stopped, leases[port]?.id == id else { return }
                record(port: port, phase: "unavailable")
                failures = min(failures + 1, 3)
                do { try await sleep(.seconds([5, 15, 30, 60][failures])) } catch { return }
            }
        }
    }

    func removeHostCandidate(_ candidate: RemoteICECandidate) async {
        guard !stopped,
            let fields = WebRTCIceDiagnostics.candidate(candidate.candidate, direction: "natMap")?.fields,
            let port = UInt16(fields["port"] ?? ""),
            let lease = leases[port], lease.candidate == candidate else { return }
        leases[port]?.retiring = true
        lease.task?.cancel()
        await lease.task?.value
        guard !stopped, let current = leases[port], current.id == lease.id else { return }
        if current.candidate != candidate {
            // A new ICE round reused this socket while cancellation completed.
            resumeLease(port: port, lease: current)
            return
        }
        // Keep the retiring entry until deletion finishes: a new candidate
        // must not allocate the same port while an old deletion is in flight.
        if let mapping = current.mapping {
            _ = try? await exchange(RemoteNatPmp.mapRequest(internalPort: port,
                lifetimeSeconds: 0, externalPort: mapping.externalPort), current.gateway)
        }
        guard !stopped, let latest = leases[port], latest.id == lease.id else { return }
        if latest.candidate != candidate {
            leases[port]?.mapping = nil
            leases[port]?.lastPublished = nil
            resumeLease(port: port, lease: latest)
        } else {
            leases.removeValue(forKey: port)
        }
    }

    private func resumeLease(port: UInt16, lease: Lease) {
        leases[port]?.retiring = false
        leases[port]?.task = Task { [weak self] in
            await self?.maintain(port: port, id: lease.id, publish: lease.publish)
        }
    }

    func stop() async {
        stopped = true
        let pending = Array(leases.values)
        for lease in pending { lease.task?.cancel() }
        for lease in pending { await lease.task?.value }
        let owned = Array(leases.values)
        leases.removeAll()
        for lease in owned {
            guard let mapping = lease.mapping else { continue }
            _ = try? await exchange(RemoteNatPmp.mapRequest(internalPort: mapping.internalPort,
                lifetimeSeconds: 0, externalPort: mapping.externalPort), lease.gateway)
        }
    }

    static func mappedCandidate(_ original: RemoteICECandidate, address: String,
                                mapping: RemoteNatPmpMapping) -> RemoteICECandidate? {
        guard RemoteNatPortMapPolicy.isPublicIPv4(address),
              let fields = WebRTCIceDiagnostics.candidate(original.candidate, direction: "natMap")?.fields,
              fields["port"] == String(mapping.internalPort), let internalAddress = fields["address"],
              RemoteNatPortMapPolicy.shouldMap(address: fields["address"] ?? "", protocolName: fields["protocol"] ?? "", candidateType: fields["candidateType"] ?? "") else { return nil }
        let parts = original.candidate.split(whereSeparator: \.isWhitespace)
        var extensionFields = ""
        if let index = parts.firstIndex(of: "ufrag"), index + 1 < parts.count {
            extensionFields = " ufrag \(parts[index + 1])"
        }
        let sdp = "candidate:natpmp\(mapping.internalPort) 1 udp 1694498815 \(address) \(mapping.externalPort) typ srflx raddr \(internalAddress) rport \(mapping.internalPort)\(extensionFields)"
        return .init(candidate: sdp, sdpMid: original.sdpMid, sdpMLineIndex: original.sdpMLineIndex)
    }

    private func record(port: UInt16, phase: String, externalPort: UInt16? = nil) {
        var fields = ["internalPort": String(port), "phase": phase]
        if let externalPort { fields["externalPort"] = String(externalPort) }
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "natMap", fields: fields), peer: "host", generation: "nat-pmp")
    }

    private enum MappingError: Error { case unavailable }

    static func exchangeWithGateway(_ data: Data, gateway: String) async throws -> Data? {
        try await Task.detached(priority: .utility) {
            let socket = try RemoteUdpSocket.bind()
            defer { socket.close() }
            for _ in 0..<3 {
                try socket.send(data, host: gateway, port: 5351)
                if let incoming = try socket.receive(timeoutMs: 300), incoming.1 == gateway, incoming.2 == 5351 {
                    return incoming.0
                }
            }
            return nil
        }.value
    }

    static func defaultGateway(for candidateAddress: String) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/sbin/route")
        process.arguments = ["-n", "get", "default"]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return nil }
        process.waitUntilExit()
        let text = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        let lines = text.split(separator: "\n")
        func field(_ key: String) -> String? {
            lines.first { $0.trimmingCharacters(in: .whitespaces).hasPrefix(key + ":") }?
                .split(whereSeparator: \.isWhitespace).last.map(String.init)
        }
        guard let interface = field("interface"), let gateway = field("gateway") else { return nil }
        var addresses: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&addresses) == 0 else { return nil }
        defer { freeifaddrs(addresses) }
        var item = addresses
        while let current = item {
            defer { item = current.pointee.ifa_next }
            guard String(cString: current.pointee.ifa_name) == interface,
                let address = current.pointee.ifa_addr, address.pointee.sa_family == UInt8(AF_INET) else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0,
                String(cString: host) == candidateAddress { return gateway }
        }
        return nil
    }
}
#endif
