import Foundation
import NextingRemoteProtocol

// MARK: - HTTP

public struct NetworkHTTPResponse: Sendable {
    public let status: Int
    public let body: Data
    public init(status: Int, body: Data) { self.status = status; self.body = body }
}

public protocol NetworkHTTP: Sendable {
    func send(method: String, url: URL, bearer: String?, json: Data?) async throws -> NetworkHTTPResponse
}

/// 15-second timeout, no cache, no cookies. Tokens and bodies are never logged.
public struct URLSessionNetworkHTTP: NetworkHTTP {
    private let session: URLSession

    public init(session: URLSession? = nil) {
        if let session { self.session = session; return }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 15
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        self.session = URLSession(configuration: configuration)
    }

    public func send(method: String, url: URL, bearer: String?, json: Data?) async throws -> NetworkHTTPResponse {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        if let json {
            request.httpBody = json
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await session.data(for: request)
        return NetworkHTTPResponse(status: (response as? HTTPURLResponse)?.statusCode ?? 0, body: data)
    }
}

// MARK: - Types

public struct NetworkPeerInfo: Codable, Equatable, Sendable {
    public let deviceId: String
    public let name: String?
    public let keyId: String
    public let publicKey: String
    public let keyKind: String

    public init(deviceId: String, name: String?, keyId: String, publicKey: String, keyKind: String) {
        self.deviceId = deviceId
        self.name = name
        self.keyId = keyId
        self.publicKey = publicKey
        self.keyKind = keyKind
    }

    init?(json: Any?, deviceId fallback: String? = nil) {
        guard let object = json as? [String: Any],
              let deviceId = (object["deviceId"] as? String) ?? fallback, !deviceId.isEmpty,
              let keyId = object["keyId"] as? String, let publicKey = object["publicKey"] as? String,
              let keyKind = object["keyKind"] as? String else { return nil }
        self.init(deviceId: deviceId, name: object["name"] as? String, keyId: keyId, publicKey: publicKey, keyKind: keyKind)
    }
}

public struct NetworkSessionGrant: Equatable, Sendable {
    public let sessionId: String
    public let iceServers: [RemoteICEServer]
    public let target: NetworkPeerInfo

    public init(sessionId: String, iceServers: [RemoteICEServer], target: NetworkPeerInfo) {
        self.sessionId = sessionId
        self.iceServers = iceServers
        self.target = target
    }
}

public enum NetworkCloudError: Error, Equatable {
    /// A 4xx/5xx with its `error` code kept as is.
    case refused(code: String, retryAfterSeconds: Int?)
    /// 404 without a business code: this Cloud has no network routes.
    case unsupported
    /// 503 `network_disabled`.
    case disabled
    /// 401.
    case unauthorized
    /// No HTTP answer (offline, DNS, TLS, timeout).
    case transport
}

// MARK: - Agent WebSocket frames

public enum NetworkAgentFrame: Equatable, Sendable {
    case policy(access: String, revision: Int, leaseMs: Int)
    /// `sessionIds == nil` means "all".
    case revoke(sessionIds: [String]?, reason: String, revision: Int)
    case sessionOffered(sessionId: String, source: NetworkPeerInfo, iceServers: [RemoteICEServer])
    case signal(sessionId: String, frame: RemoteSignalMessage)
    case sessionClosed(sessionId: String, reason: String)
    case directoryChanged
    case error(code: String, sessionId: String?)
}

public enum NetworkAgentOutbound: Equatable, Sendable {
    case renew, revokedAck(revision: Int)
    case signal(sessionId: String, frame: RemoteSignalMessage)
    case sessionReport(sessionId: String, state: String, path: NetworkPath?, relay: Bool?, bytesSent: Int64?, bytesReceived: Int64?, streams: Int?, endReason: String?)
    case closeSession(sessionId: String, reason: String)
}

public enum NetworkAgentFrameCodec {
    /// Unknown or malformed frames decode to nil and are ignored.
    public static func decode(_ text: String) -> NetworkAgentFrame? {
        guard text.utf8.count <= 1_048_576 + 4_096,
              let object = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
              let type = object["type"] as? String else { return nil }
        if let v = object["v"] as? Int, v != 1 { return nil }
        switch type {
        case "policy":
            guard let access = object["access"] as? String, let revision = object["revision"] as? Int else { return nil }
            return .policy(access: access, revision: revision, leaseMs: object["leaseMs"] as? Int ?? 30_000)
        case "revoke":
            guard let reason = object["reason"] as? String, let revision = object["revision"] as? Int else { return nil }
            if object["sessionIds"] as? String == "all" { return .revoke(sessionIds: nil, reason: reason, revision: revision) }
            guard let ids = object["sessionIds"] as? [String] else { return nil }
            return .revoke(sessionIds: ids, reason: reason, revision: revision)
        case "session_offered":
            guard let sessionId = object["sessionId"] as? String,
                  let source = NetworkPeerInfo(json: object["source"]) else { return nil }
            return .sessionOffered(sessionId: sessionId, source: source, iceServers: iceServers(object["iceServers"]))
        case "signal":
            guard let sessionId = object["sessionId"] as? String, let frame = object["frame"] as? [String: Any],
                  let data = try? JSONSerialization.data(withJSONObject: frame),
                  let message = try? RemoteSignalCodec.decode(data), message != .ignored else { return nil }
            return .signal(sessionId: sessionId, frame: message)
        case "session_closed":
            guard let sessionId = object["sessionId"] as? String else { return nil }
            return .sessionClosed(sessionId: sessionId, reason: object["reason"] as? String ?? "source_closed")
        case "directory_changed":
            return .directoryChanged
        case "error":
            guard let code = object["code"] as? String else { return nil }
            return .error(code: code, sessionId: object["sessionId"] as? String)
        default:
            return nil
        }
    }

    public static func encode(_ message: NetworkAgentOutbound) throws -> String {
        var object: [String: Any] = ["v": 1]
        switch message {
        case .renew:
            object["type"] = "renew"
        case .revokedAck(let revision):
            object["type"] = "revoked_ack"; object["revision"] = revision
        case .signal(let sessionId, let frame):
            object["type"] = "signal"; object["sessionId"] = sessionId
            object["frame"] = try JSONSerialization.jsonObject(with: RemoteSignalCodec.encode(frame))
        case .sessionReport(let sessionId, let state, let path, let relay, let sent, let received, let streams, let endReason):
            object["type"] = "session_report"; object["sessionId"] = sessionId; object["state"] = state
            if let path { object["path"] = path.rawValue }
            if let relay { object["relay"] = relay }
            if let sent { object["bytesSent"] = sent }
            if let received { object["bytesReceived"] = received }
            if let streams { object["streams"] = streams }
            if let endReason { object["endReason"] = endReason }
        case .closeSession(let sessionId, let reason):
            object["type"] = "close_session"; object["sessionId"] = sessionId; object["reason"] = reason
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), as: UTF8.self)
    }

    static func iceServers(_ value: Any?) -> [RemoteICEServer] {
        guard let list = value as? [[String: Any]] else { return [] }
        return list.prefix(16).compactMap { entry in
            let urls = (entry["urls"] as? [String]) ?? (entry["urls"] as? String).map { [$0] } ?? []
            guard !urls.isEmpty else { return nil }
            return RemoteICEServer(urls: urls, username: entry["username"] as? String, credential: entry["credential"] as? String)
        }
    }
}

// MARK: - Client

public actor NetworkControlClient {
    private let base: URL
    private let deviceId: String
    private let signer: NetworkSigner
    private let http: NetworkHTTP
    private let now: @Sendable () -> Date
    private var cached: (token: String, expiresAt: Int64)?
    static let refreshMarginMs: Int64 = 120_000

    public init(base: URL, deviceId: String, signer: NetworkSigner, http: NetworkHTTP, now: @escaping @Sendable () -> Date = Date.init) {
        self.base = base
        self.deviceId = deviceId
        self.signer = signer
        self.http = http
        self.now = now
    }

    private var nowMs: Int64 { Int64((now().timeIntervalSince1970 * 1000).rounded()) }

    /// Cached until two minutes before it expires; then a new device-key challenge.
    public func token() async throws -> String {
        if let cached, cached.expiresAt - nowMs >= Self.refreshMarginMs { return cached.token }
        let challenge = try object(try await call("POST", "/api/v1/network/agent/challenge", bearer: nil,
                                                  json: ["deviceId": deviceId, "keyId": signer.keyId]))
        guard let challengeId = challenge["challengeId"] as? String, let value = challenge["challenge"] as? String,
              let expiresAt = int64(challenge["expiresAt"]) else { throw NetworkCloudError.refused(code: "invalid_response", retryAfterSeconds: nil) }
        let signature = try signer.sign(NetworkIdentityProof.agentAuthMessage(challengeId: challengeId, challenge: value, expiresAt: expiresAt))
        let grant = try object(try await call("POST", "/api/v1/network/agent/token", bearer: nil,
                                              json: ["challengeId": challengeId, "signature": signature]))
        guard let token = grant["token"] as? String, token.hasPrefix("nt_"), let tokenExpiry = int64(grant["expiresAt"]) else {
            throw NetworkCloudError.refused(code: "invalid_response", retryAfterSeconds: nil)
        }
        cached = (token, tokenExpiry)
        return token
    }

    /// After a 4401 close or a revoked key: the next call challenges again.
    public func invalidateToken() { cached = nil }

    public func directory() async throws -> [NetworkPeerInfo] {
        let body = try object(try await authorized("GET", "/api/v1/network/devices", json: nil))
        return (body["devices"] as? [Any] ?? []).compactMap { NetworkPeerInfo(json: $0) }
    }

    public func createSession(target: String) async throws -> NetworkSessionGrant {
        let body = try object(try await authorized("POST", "/api/v1/network/sessions",
                                                   json: ["targetDeviceId": target, "services": ["device"], "via": [String]()]))
        guard let sessionId = body["sessionId"] as? String,
              let peer = NetworkPeerInfo(json: body["target"], deviceId: target) else {
            throw NetworkCloudError.refused(code: "invalid_response", retryAfterSeconds: nil)
        }
        return NetworkSessionGrant(sessionId: sessionId, iceServers: NetworkAgentFrameCodec.iceServers(body["iceServers"]), target: peer)
    }

    public func relay(sessionId: String) async throws -> [RemoteICEServer] {
        guard let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "_-"))) else {
            throw NetworkCloudError.refused(code: "invalid_session", retryAfterSeconds: nil)
        }
        let body = try object(try await authorized("POST", "/api/v1/network/sessions/\(encoded)/relay", json: [:]))
        return NetworkAgentFrameCodec.iceServers(body["iceServers"])
    }

    /// `wss://…/api/v1/network/agent` with the network token as a bearer header.
    public func agentSocketRequest() async throws -> URLRequest {
        let token = try await token()
        guard var components = URLComponents(url: base.appendingPathComponent("api/v1/network/agent"), resolvingAgainstBaseURL: false) else {
            throw NetworkCloudError.transport
        }
        components.scheme = components.scheme == "http" ? "ws" : "wss"
        guard let url = components.url else { throw NetworkCloudError.transport }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    // MARK: Private

    private func authorized(_ method: String, _ path: String, json: [String: Any]?) async throws -> Data {
        let token = try await token()
        do {
            return try await call(method, path, bearer: token, json: json)
        } catch NetworkCloudError.unauthorized {
            cached = nil
            throw NetworkCloudError.unauthorized
        }
    }

    private func call(_ method: String, _ path: String, bearer: String?, json: [String: Any]?) async throws -> Data {
        let body = try json.map { try JSONSerialization.data(withJSONObject: $0) }
        let response: NetworkHTTPResponse
        do {
            response = try await http.send(method: method, url: base.appendingPathComponent(String(path.dropFirst())), bearer: bearer, json: body)
        } catch {
            throw NetworkCloudError.transport
        }
        if (200..<300).contains(response.status) { return response.body }
        let object = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
        let code = object?["error"] as? String
        let retry = object?["retryAfterSeconds"] as? Int
        switch response.status {
        case 401: throw NetworkCloudError.unauthorized
        case 404 where code == nil || code == "not_found" || code == "Not Found": throw NetworkCloudError.unsupported
        case 503 where code == "network_disabled": throw NetworkCloudError.disabled
        case 0: throw NetworkCloudError.transport
        default: throw NetworkCloudError.refused(code: code ?? "http_\(response.status)", retryAfterSeconds: retry)
        }
    }

    private func object(_ data: Data) throws -> [String: Any] {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw NetworkCloudError.refused(code: "invalid_response", retryAfterSeconds: nil)
        }
        return object
    }

    private func int64(_ value: Any?) -> Int64? {
        if let n = value as? NSNumber { return n.int64Value }
        return nil
    }
}
