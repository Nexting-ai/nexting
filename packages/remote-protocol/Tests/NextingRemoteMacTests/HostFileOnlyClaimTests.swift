#if os(macOS)
import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

/// `session.fileOnly.v1`: a claim whose scopes are exactly `["file"]` is
/// served without `view`; anything else without `view` is still rejected.
@Test(arguments: ["file", "file-odd-caps", "view-file", "input", "file-input", "file-no-ice"])
func hostClaimAcceptsOnlyExactFileOnlyScopesWithoutView(_ mode: String) async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [FileOnlyClaimURLProtocol.self]
    let client = HostControlPlaneClient(baseURL: URL(string: "https://\(mode).test")!,
                                        session: URLSession(configuration: configuration))
    let claim = { try await client.claimSession(
        proof: .init(challengeId: "test-challenge", signature: Data([1])),
        waitMilliseconds: 0, features: [RemoteFileTransferCapability.fileOnlySession]) }
    switch mode {
    case "file", "file-odd-caps":
        guard case .session(let session) = try await claim() else {
            Issue.record("Expected file-only claim"); return
        }
        #expect(session.isFileOnly)
        #expect(session.scopes == ["file"])
    case "view-file":
        guard case .session(let session) = try await claim() else {
            Issue.record("Expected media claim"); return
        }
        #expect(!session.isFileOnly)
    default:
        await #expect(throws: HostControlPlaneError.invalidResponse) { _ = try await claim() }
    }
}

@Test func presenceBodyCarriesHostFeaturesOnlyWhenPresent() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [PresenceBodyURLProtocol.self]
    let client = HostControlPlaneClient(baseURL: URL(string: "https://presence.test")!,
                                        session: URLSession(configuration: configuration),
                                        machineIdProvider: { nil })
    let proof = HostAuthenticationProof(challengeId: "test-challenge", signature: Data([1]))
    let digest = try HostCapabilityProfile.digest()
    _ = try await client.publishPresence(
        proof: proof, appVersion: "1.0", capabilityDigest: digest, connectionGeneration: "g1",
        sessionReady: true, availability: .init(state: .ready), hardwareName: nil,
        hardwareModel: nil, osVersion: nil, features: [RemoteFileTransferCapability.fileOnlySession])
    _ = try await client.publishPresence(
        proof: proof, appVersion: "1.0", capabilityDigest: digest, connectionGeneration: "g2",
        sessionReady: true, availability: .init(state: .ready))
    let bodies = PresenceBodyURLProtocol.bodies.withLock { $0 }
    #expect(bodies.count == 2)
    #expect(bodies.first?["features"] as? [String] == ["session.fileOnly.v1"])
    #expect(bodies.last?["features"] == nil, "legacy entry point omits the field")
}

    /// `session.micOnly.v1`: claims with scopes `["mic"]` or `["mic", "input"]`
    /// are accepted without `view` or video capabilities; invalid view-less mixes
    /// remain rejected.
    @Test(arguments: [
        "mic", "mic-input", "input-mic", "mic-odd-caps", "view-mic",
        "mic-file", "mic-audio", "mic-dup", "mic-no-ice",
    ])
    func hostClaimAcceptsOnlyValidMicOnlyScopesWithoutView(_ mode: String) async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MicOnlyClaimURLProtocol.self]
        let client = HostControlPlaneClient(
            baseURL: URL(string: "https://\(mode).test")!,
            session: URLSession(configuration: configuration)
        )
        let claim = {
            try await client.claimSession(
                proof: .init(challengeId: "test-challenge", signature: Data([1])),
                waitMilliseconds: 0,
                features: [RemoteMicCapability.v1, RemoteMicCapability.micOnlySession]
            )
        }
        switch mode {
        case "mic", "mic-input", "input-mic", "mic-odd-caps":
            guard case .session(let session) = try await claim() else {
                Issue.record("Expected mic-only claim for \(mode)")
                return
            }
            #expect(session.isMicOnly)
            #expect(!session.isFileOnly)
        case "view-mic":
            guard case .session(let session) = try await claim() else {
                Issue.record("Expected screen+mic claim")
                return
            }
            #expect(!session.isMicOnly)
            #expect(!session.isFileOnly)
        default:
            await #expect(throws: HostControlPlaneError.invalidResponse) {
                _ = try await claim()
            }
        }
    }

    @Test func pendingApprovalAcceptsMicScopesAndFeatureCapStaysWithin16() throws {
        let features = HostControlPlaneCoordinator.presenceFeatures
        #expect(features.contains(RemoteMicCapability.v1))
        #expect(features.contains(RemoteMicCapability.hotkeyV1))
        #expect(features.contains(RemoteMicCapability.micOnlySession))
        // Max presence features: presenceFeatures + agent(1) + localPrivacyRelease(1)
        // + localPrivacyActive(1) + nearbyPrivacy(1) <= 16.
        #expect(features.count + 4 <= 16)
        // Max claim features: 5 claim-only features + presenceFeatures + agent(1) <= 16.
        #expect(features.count + 6 <= 16)

        let approvalBody: [String: Any] = [
            "pendingApprovals": [
                [
                    "id": "apr-mic",
                    "hostId": "host",
                    "controllerDeviceId": "linux-1",
                    "scopes": ["mic", "input"],
                    "expiresAt": "2026-12-16T16:00:00Z",
                ],
                [
                    "id": "apr-all6",
                    "hostId": "host",
                    "controllerDeviceId": "linux-2",
                    "scopes": ["view", "input", "audio", "clipboard", "file", "mic"],
                    "expiresAt": "2026-12-16T16:00:00Z",
                ],
            ]
        ]
        let data = try JSONSerialization.data(withJSONObject: approvalBody)
        let decoded = try HostControlPlaneClient.decodeClaim(data)
        guard case .approvals(let list) = decoded else {
            Issue.record("Expected pending approvals")
            return
        }
        #expect(list.count == 2)
        #expect(list[0].scopes == ["mic", "input"])
        #expect(list[1].scopes.count == 6)
    }

private final class FileOnlyClaimURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let host = request.url?.host ?? ""
        let mode = host.replacingOccurrences(of: ".test", with: "")
        var capabilities: [String: Any] = ["width": 1, "height": 1, "fps": 1, "codecs": ["h264"]]
        let scopes: [String]
        switch mode {
        case "file", "file-no-ice": scopes = ["file"]
        case "file-odd-caps":
            scopes = ["file"]
            capabilities = ["width": 0, "height": 0, "fps": 0, "codecs": []]
        case "view-file":
            scopes = ["view", "file"]
            capabilities = ["width": 2560, "height": 1440, "fps": 30, "codecs": ["h264"]]
        case "input": scopes = ["input"]
        default: scopes = ["file", "input"]
        }
        var body: [String: Any] = [
            "session": ["id": "session", "hostId": "host", "controllerDeviceId": "controller",
                        "state": "signaling", "scopes": scopes, "requestedCapabilities": capabilities],
            "signalToken": String(repeating: "a", count: 43), "signalTokenExpiresAt": 123456,
        ]
        if mode != "file-no-ice" { body["iceServers"] = [["urls": ["stun:example.test:3478"]]] }
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class PresenceBodyURLProtocol: URLProtocol, @unchecked Sendable {
    static let bodies = FileOnlyTestBox<[[String: Any]]>([])
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        if let data = Self.readBody(request),
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            Self.bodies.withLock { $0.append(json) }
        }
        let body: [String: Any] = ["online": true, "hostId": "host", "credentialVersion": 1, "expiresAt": 1]
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}

    private static func readBody(_ request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open(); defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(buffer, count: count)
        }
        return data
    }
}

private final class FileOnlyTestBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value
    init(_ value: Value) { self.value = value }
    func withLock<T>(_ body: (inout Value) -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return body(&value)
    }
}

    private final class MicOnlyClaimURLProtocol: URLProtocol, @unchecked Sendable {
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            let host = request.url?.host ?? ""
            let mode = host.replacingOccurrences(of: ".test", with: "")
            var capabilities: [String: Any] = ["width": 1, "height": 1, "fps": 1, "codecs": ["h264"]]
            let scopes: [String]
            switch mode {
            case "mic", "mic-no-ice":
                scopes = ["mic"]
            case "mic-input":
                scopes = ["mic", "input"]
            case "input-mic":
                scopes = ["input", "mic"]
            case "mic-odd-caps":
                scopes = ["mic", "input"]
                capabilities = ["width": 0, "height": 0, "fps": 0, "codecs": []]
            case "view-mic":
                scopes = ["view", "mic"]
                capabilities = ["width": 1920, "height": 1080, "fps": 30, "codecs": ["h264"]]
            case "mic-file":
                scopes = ["mic", "file"]
            case "mic-audio":
                scopes = ["mic", "audio"]
            default:
                scopes = ["mic", "mic"]
            }
            var body: [String: Any] = [
                "session": [
                    "id": "session", "hostId": "host", "controllerDeviceId": "controller",
                    "state": "signaling", "scopes": scopes, "requestedCapabilities": capabilities,
                ],
                "signalToken": String(repeating: "a", count: 43), "signalTokenExpiresAt": 123_456,
            ]
            if mode != "mic-no-ice" { body["iceServers"] = [["urls": ["stun:example.test:3478"]]] }
            let response = HTTPURLResponse(
                url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            if let payload = try? JSONSerialization.data(withJSONObject: body) {
                client?.urlProtocol(self, didLoad: payload)
            }
            client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }
#endif
