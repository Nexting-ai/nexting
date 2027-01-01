#if os(macOS)
import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

@Test(arguments: ["missing", "legacy", "capable", "unknown"])
func hostClaimOnlyEnablesAdaptivePixelsForTheExplicitCapability(_ mode: String) async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [AdaptiveClaimURLProtocol.self]
    let client = HostControlPlaneClient(baseURL: URL(string: "https://\(mode).test")!,
                                        session: URLSession(configuration: configuration))
    let claim = try await client.claimSession(
        proof: .init(challengeId: "test-challenge", signature: Data([1])),
        waitMilliseconds: 0,
        features: [RemoteIceRestartCapability.restartRequestV1])
    guard case .session(let session) = claim else {
        Issue.record("Expected host claim"); return
    }
    #expect(session.supportsAdaptiveInput == (mode == "capable"))
}

private final class AdaptiveClaimURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var capabilities: [String: Any] = ["width": 2560, "height": 1440, "fps": 30, "codecs": ["h264"]]
        switch request.url?.host {
        case "legacy.test": capabilities["features"] = [RemoteCursorCapability.localV1, RemoteCursorCapability.spriteV1]
        case "capable.test": capabilities["features"] = [RemoteVideoCapability.adaptiveInputV1]
        case "unknown.test": capabilities["features"] = ["video.adaptive-input.v2"]
        default: break
        }
        let body: [String: Any] = [
            "session": ["id": "session", "hostId": "host", "controllerDeviceId": "controller",
                        "state": "signaling", "scopes": ["view", "control"], "requestedCapabilities": capabilities],
            "signalToken": String(repeating: "a", count: 43), "signalTokenExpiresAt": 123456,
            "iceServers": [["urls": ["stun:example.test:3478"]]],
        ]
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
#endif
