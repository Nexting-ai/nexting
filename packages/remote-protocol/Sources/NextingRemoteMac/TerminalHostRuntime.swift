#if os(macOS)
import Foundation
import NextingRemoteProtocol
import NextingRemoteWebRTC
import OSLog

/// Independent terminal registry: screen/file slots and media permissions are not consulted.
public actor TerminalHostRuntime {
    private static let log = Logger(subsystem: "ai.nexting.mac", category: "terminal-host")
    private let accountID: String
    private let hostID: String
    private let manager: TerminalManagerIPC
    private let cloud: TerminalHostControlPlane
    private let session: URLSession
    private let endpoints: RemoteControlPlaneEndpoints
    private var epoch: String?
    private var transports: [String: TerminalHostTransport] = [:]
    private var policyTask: Task<Void, Never>?
    private var observationTask: Task<Void, Never>?
    private var claimTask: Task<Void, Never>?
    private var observation: TerminalOSObservation?
    private var observationRevision: UInt64 = 0
    private var stopped = false
    private var credentialsRevoked = false
    private var sleeping = false
    private var onState: (@Sendable (String) async -> Void)?
    public init(accountID: String, hostID: String, manager: TerminalManagerIPC = .init(), cloud: TerminalHostControlPlane,
                session: URLSession, endpoints: RemoteControlPlaneEndpoints = .shared) {
        self.accountID = accountID; self.hostID = hostID; self.manager = manager; self.cloud = cloud; self.session = session; self.endpoints = endpoints
    }
    public func start(socketPath: String, nonce: String, onState: @escaping @Sendable (String) async -> Void) async throws {
        guard epoch == nil, !stopped else { throw TerminalWireError.closed }
        self.onState = onState
        await cloud.setCredentialsRejectedHandler { [weak self] in await self?.revokeCredentials() }
        try await manager.connect(path: socketPath, nonce: nonce) { [weak self] event in await self?.managerEvent(event) }
        let response = try await manager.request(["kind": .string("identity")])
        guard let identity = response.object?["identity"]?.object, identity["accountId"] == .string(accountID), identity["hostId"] == .string(hostID), let epoch = identity["managerEpoch"]?.string else { throw TerminalWireError.contextMismatch }
        self.epoch = epoch
        try await observe()
        try await refreshPolicy()
        policyTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                do { try await self?.refreshPolicy() } catch { await self?.policyFailure(error) }
            }
        }
        observationTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                do { try await self?.observe() }
                catch {
                    await self?.close(.osObservationFailed, managerError: error as? TerminalManagerIPCError)
                    return
                }
            }
        }
        claimTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await self?.claim() } catch { await self?.policyFailure(error) }
                try? await Task.sleep(for: .seconds(1))
            }
        }
        await onState("ready")
    }
    public func enable() async throws {
        guard !stopped, !credentialsRevoked else { throw TerminalWireError.closed }
        _ = try await cloud.enable()
        try await refreshPolicy() // authoritative manager epoch MUST precede a controller start
    }
    public func localList(cursor: String? = nil) async throws -> TerminalJSON {
        var fields: [String: TerminalJSON] = ["kind": .string("localList")]
        if let cursor { fields["cursor"] = .string(cursor) }
        return try await manager.request(fields)
    }
    public func localStop(ptyID: String, stopID: String) async throws -> TerminalJSON {
        try await manager.request(["kind": .string("localStop"), "ptyId": .string(ptyID), "stopId": .string(stopID)])
    }
    /// Caller has already obtained local quit/disable confirmation. Never infer success from IPC acceptance.
    public func stopAll() async throws -> TerminalJSON {
        try await manager.request(["kind": .string("stopAll")])
    }
    public func close() async { await close(.hostStopped) }
    private func close(_ reason: TerminalHostTransport.CloseReason, managerError: TerminalManagerIPCError? = nil) async {
        guard !stopped else { return }; stopped = true
        Self.log.notice("Remote terminal host stopping reason=\(reason.rawValue, privacy: .public) managerError=\(managerError?.rawValue ?? "none", privacy: .public)")
        policyTask?.cancel(); observationTask?.cancel(); claimTask?.cancel()
        let active = transports; transports = [:]
        for transport in active.values { await transport.close(reason) }
        await manager.close()
        await onState?("closed")
    }
    public func invalidateOSObservation() async {
        guard !stopped else { return }
        observationRevision = max(observationRevision + 1, UInt64(ProcessInfo.processInfo.systemUptime * 1_000_000))
        let old = observation ?? TerminalOSObserver.current()
        _ = try? await manager.request(["kind": .string("osObservation"), "osOwner": .string(old.owner), "osSession": .string(old.session), "available": .bool(old.available), "lock": .string("unknown"), "transition": .bool(true), "revision": .string(String(observationRevision)), "sourceAgeMs": .number(0)])
        observation = TerminalOSObservation(owner: old.owner, session: old.session, lock: .unknown, available: old.available, observedAt: ProcessInfo.processInfo.systemUptime)
    }
    public func setSleeping(_ sleeping: Bool) async {
        self.sleeping = sleeping
        await invalidateOSObservation()
    }
    private func policyFailure(_ error: Error) async {
        guard !stopped, !credentialsRevoked else { return }
        if case TerminalHostCloudError.credentialsRejected = error { await revokeCredentials() }
        else { await onState?("policy_unavailable") }
    }
    private func revokeCredentials() async {
        // Mark before suspension. Re-entrant 401s from state/close requests
        // cannot repeat stopAll or await the operation that is closing them.
        guard !stopped, !credentialsRevoked else { return }
        credentialsRevoked = true
        policyTask?.cancel(); claimTask?.cancel(); observationTask?.cancel()
        let active = transports; transports = [:]
        // Submit STOP first: it closes the manager admission/input gate before
        // waiting on backend cleanup. Detach native output concurrently.
        async let result = try? stopAll()
        await withTaskGroup(of: Void.self) { group in
            for transport in active.values { group.addTask { await transport.close(.credentialsRevoked) } }
        }
        let reply = await result
        let confirmed: Bool
        if case .array(let receipts) = reply?.object?["receipts"] { confirmed = receipts.allSatisfy { $0.object?["confirmed"] == .bool(true) } }
        else { confirmed = false }
        if confirmed { await close() }
        await onState?(confirmed ? "credentials_revoked_stopped" : "credentials_revoked_stop_unconfirmed")
    }
    private func observe() async throws {
        guard !stopped else { return }
        let actual = TerminalOSObserver.current()
        let stable = observation ?? actual
        let current = sleeping ? TerminalOSObservation(owner: stable.owner, session: stable.session, lock: .unknown, available: stable.available, observedAt: actual.observedAt) : actual
        let changed = observation.map { $0.owner != current.owner || $0.session != current.session || $0.lock != current.lock || current.observedAt-$0.observedAt >= 1 } ?? true
        observationRevision = max(observationRevision + 1, UInt64(ProcessInfo.processInfo.systemUptime * 1_000_000))
        let revision = observationRevision
        _ = try await manager.request(["kind": .string("osObservation"), "osOwner": .string(current.owner), "osSession": .string(current.session), "available": .bool(current.available), "lock": .string(current.lock.rawValue), "transition": .bool(changed), "revision": .string(String(observationRevision)), "sourceAgeMs": .number(max(0, (ProcessInfo.processInfo.systemUptime-current.observedAt)*1000))])
        if observationRevision == revision { observation = current }
    }
    private func refreshPolicy() async throws {
        guard !stopped, !credentialsRevoked, let epoch else { return }
        let result = try await cloud.policy(managerEpoch: epoch)
        guard let policy = result.object?["policy"] else { throw TerminalWireError.invalidHeader }
        try await applyPolicy(policy)

    }
    private func applyPolicy(_ value: TerminalJSON) async throws {
        guard !stopped, !credentialsRevoked, let policy = value.object, policy["managerEpoch"] == epoch.map(TerminalJSON.string),
              let version = policy["policyVersion"], let generation = policy["stopGeneration"], let enabled = policy["enabled"], case .bool(let newSessionsAllowed) = policy["newSessionsAllowed"],
              case .array(let pending) = policy["pendingStops"] else { throw TerminalWireError.contextMismatch }
        guard case .number(let received) = policy["_nativeReceivedAt"], case .number(let sourceAge) = policy["_nativeSourceAgeMs"] else { throw TerminalWireError.contextMismatch }
        let stops = pending.map { value -> TerminalJSON in
            .object(value.object?.filter { ["stopId", "managerEpoch", "ptyId", "stopGeneration"].contains($0.key) } ?? [:])
        }
        let reply = try await manager.request(["kind": .string("policy"), "version": version, "stopGeneration": generation, "enabled": enabled, "newSessionsAllowed": .bool(newSessionsAllowed),
                                               "sourceAgeMs": .number(sourceAge + max(0, (ProcessInfo.processInfo.systemUptime-received)*1000)), "pendingStops": .array(stops)])
        guard case .array(let receipts) = reply.object?["stopReceipts"] else { return }
        for receipt in receipts {
            guard let object = receipt.object, object["confirmed"] == .bool(true), object["status"] == .string("terminated"), object["managerEpoch"] == epoch.map(TerminalJSON.string) else { continue }
            let tuple = object.filter { ["stopId", "managerEpoch", "ptyId", "stopGeneration", "status"].contains($0.key) }
            _ = try await cloud.acknowledgeStop(tuple)
        }
    }
    private func claim() async throws {
        guard !stopped, !credentialsRevoked, let epoch else { return }
        let result = try await cloud.claim()
        guard !stopped, !credentialsRevoked, let body = result.object else { return }
        guard let claimed = body["session"]?.object else { return }
        guard let transportID = claimed["id"]?.string, claimed["hostId"] == .string(hostID), claimed["scopes"] == .array([.string("terminal")]),
              let controllerID = claimed["controllerDeviceId"]?.string, let token = body["signalToken"]?.string, let rawICE = body["iceServers"] else { throw TerminalWireError.contextMismatch }
        guard transports[transportID] == nil else { return }
        if let policy = body["policy"] { try await applyPolicy(policy) }
        let servers = try JSONDecoder().decode([RemoteICEServer].self, from: JSONEncoder().encode(rawICE))
        let transport = TerminalHostTransport(accountID: accountID, hostID: hostID, controllerID: controllerID, transportID: transportID, managerEpoch: epoch,
                                              manager: manager, cloud: cloud, session: session, endpoints: endpoints,
                                              applyPolicy: { [weak self] policy in guard let self else { throw TerminalWireError.closed }; try await self.applyPolicy(policy) },
                                              onClosed: { [weak self] id in await self?.removeTransport(id) })
        transports[transportID] = transport
        do { try await transport.start(signalToken: token, iceServers: servers) }
        catch { await transport.close(.startupFailed); throw error }
    }
    private func removeTransport(_ id: String) { transports.removeValue(forKey: id) }
    private func managerEvent(_ event: TerminalJSON) async {
        guard !stopped, !credentialsRevoked, let object = event.object, object["kind"] == .string("frame"),
              let id = object["transportId"]?.string, let channel = object["channel"]?.string,
              let base64 = object["bytes"]?.string, base64.count <= 24000, let bytes = Data(base64Encoded: base64), let transport = transports[id] else { return }
        do { await transport.managerFrame(try TerminalWireCodec.decode(bytes, channel: channel)) }
        catch { await transport.close(.managerOutputRejected) }
    }
}
#endif
