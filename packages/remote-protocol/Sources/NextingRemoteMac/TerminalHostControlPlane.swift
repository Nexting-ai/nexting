#if os(macOS)
import Foundation
import NextingRemoteProtocol
import NextingRemoteWebRTC

public enum TerminalHostCloudError: Error, Sendable { case credentialsRejected, unavailable }

/// Every terminal operation obtains a fresh terminal-purpose enrolled-key proof.
/// This client must be given the application's origin-pinned URLSession.
public actor TerminalHostControlPlane {
    private let identity: HostIdentityStore
    private let account: HostIdentityAccountContext
    private let hostID: String
    private let endpoints: RemoteControlPlaneEndpoints
    private let session: URLSession
    private var onCredentialsRejected: (@Sendable () async -> Void)?
    public init(identity: HostIdentityStore, account: HostIdentityAccountContext, hostID: String,
                session: URLSession, endpoints: RemoteControlPlaneEndpoints = .shared) {
        self.identity = identity; self.account = account; self.hostID = hostID; self.session = session; self.endpoints = endpoints
    }
    /// Installed by the host runtime before any signed maintenance operation.
    /// Report at the authenticated HTTP boundary, including auth/start failures,
    /// so a transport-local catch cannot hide known host credential revocation.
    func setCredentialsRejectedHandler(_ handler: @escaping @Sendable () async -> Void) {
        onCredentialsRejected = handler
    }
    public func policy(managerEpoch: String) async throws -> TerminalJSON {
        try await authenticated("/api/v1/remote-host/terminal/policy", ["managerEpoch": .string(managerEpoch), "features": .array(TerminalWireCodec.capabilities.prefix(3).map(TerminalJSON.string))])
    }
    public func heartbeat(transportID: String) async throws {
        guard UUID(uuidString: transportID) != nil else { throw TerminalWireError.invalidHeader }
        _ = try await authenticated("/api/v1/remote-host/terminal/heartbeat", ["sessionId": .string(transportID)])
    }
    public func enable() async throws -> TerminalJSON { try await authenticated("/api/v1/remote-host/terminal/policy/enable", [:]) }
    public func claim() async throws -> TerminalJSON {
        try await authenticated("/api/v1/remote-host/sessions/claim", ["purpose": .string("terminal"), "features": .array(TerminalWireCodec.capabilities.prefix(3).map(TerminalJSON.string)), "waitMs": .number(1000)])
    }
    public func consume(ticket: String) async throws -> TerminalJSON {
        try await authenticated("/api/v1/remote-host/sessions/ticket/consume", ["ticket": .string(ticket)])
    }
    public func acknowledgeStop(_ stop: [String: TerminalJSON]) async throws -> TerminalJSON {
        guard Set(stop.keys) == ["stopId", "managerEpoch", "ptyId", "stopGeneration", "status"], stop["status"] == .string("terminated") else { throw TerminalWireError.invalidHeader }
        return try await authenticated("/api/v1/remote-host/terminal/stops/ack", stop)
    }
    public func setState(transportID: String, state: String) async throws {
        guard UUID(uuidString: transportID) != nil, ["connected", "closed"].contains(state) else { throw TerminalWireError.invalidHeader }
        _ = try await authenticated("/api/v1/remote-host/sessions/state", ["sessionId": .string(transportID), "state": .string(state)])
    }
    private func authenticated(_ path: String, _ body: [String: TerminalJSON]) async throws -> TerminalJSON {
        guard let credential = try await identity.credential(context: account), credential.hostId == hostID else { throw HostIdentityError.accountChanged }
        var start: [String: TerminalJSON] = ["hostId": .string(hostID), "credentialVersion": .number(Double(credential.credentialVersion)), "purpose": .string("terminal")]
        if let machine = HostMachineIdentity.hashedId() { start["machineId"] = .string(machine) }
        let response = try await post("/api/v1/remote-host/auth/start", start)
        guard let c = response.object, let id = c["id"]?.string, let challenge = c["challenge"]?.string,
              case .number(let expiry) = c["expiresAt"], expiry.isFinite, expiry.rounded() == expiry, expiry < 9007199254740991,
              expiry > Date().timeIntervalSince1970 * 1000, (16...64).contains(id.count), (1...256).contains(challenge.count) else { throw HostControlPlaneError.invalidResponse }
        let payload = ["nexting-remote-host-auth-v1", id, challenge, String(Int64(expiry))].joined(separator: "\0")
        let signature = try await identity.sign(Data(payload.utf8), context: account)
        var request = body
        request["challengeId"] = .string(id)
        request["signature"] = .string(signature.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: ""))
        try Task.checkCancellation()
        let result = try await post(path, request)
        guard try await identity.credential(context: account)?.hostId == hostID else { throw HostIdentityError.accountChanged }
        return result
    }
    private func post(_ path: String, _ body: [String: TerminalJSON]) async throws -> TerminalJSON {
        guard let url = URL(string: path, relativeTo: endpoints.baseURL) else { throw HostControlPlaneError.invalidInput }
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 10
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(TerminalJSON.object(body))
        let (data, response) = try await endpoints.data(for: request, using: session)
        guard data.count <= 1048576, let http = response as? HTTPURLResponse else { throw HostControlPlaneError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            // A ticket/proof can fail with 401 without revoking the enrolled
            // host. Only explicit current-host credential rejection is fatal.
            let code = (try? TerminalWireCodec.strictJSON(data))?.object?["error"]?.string
            if (http.statusCode == 401 || http.statusCode == 403),
               ["invalid_host_credential", "remote_host_revoked", "host_machine_mismatch"].contains(code ?? "") {
                await onCredentialsRejected?()
                throw TerminalHostCloudError.credentialsRejected
            }
            throw TerminalHostCloudError.unavailable
        }
        let receivedAt = ProcessInfo.processInfo.systemUptime
        let decoded = try TerminalWireCodec.strictJSON(data)
        if var body = decoded.object, var policy = body["policy"]?.object {
            guard policy["purpose"] == .string("terminal"), case .number(let validUntil) = policy["policyValidUntil"] else { throw HostControlPlaneError.invalidResponse }
            policy["_nativeSourceAgeMs"] = .number(try Self.sourceAge(validUntil: validUntil, wallNow: Date().timeIntervalSince1970 * 1000))
            policy["_nativeReceivedAt"] = .number(receivedAt)
            body["policy"] = .object(policy)
            return .object(body)
        }
        return decoded
    }
    /// Network delay must consume the server's 15s policy lease; receiving a
    /// delayed response is not a new authorization timestamp.
    static func sourceAge(validUntil: Double, wallNow: Double) throws -> Double {
        guard validUntil.isFinite, validUntil.rounded() == validUntil, abs(validUntil) < 9007199254740991 else { throw HostControlPlaneError.invalidResponse }
        return max(0, 15000 - (validUntil - wallNow))
    }
}
#endif
