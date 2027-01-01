#if os(macOS)
import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

/// Mixed versions: the codec list stays ["h264"] (older hosts reject anything
/// else); HEVC is a feature, and only a capable controller plus a capable host
/// selects it.
@Test(arguments: [
    ("legacy", false, RemoteVideoCodec.h264, RemoteVideoCodec.h264),
    ("adaptive", false, .h264, .h264),
    ("hevc-only", true, .h264, .h264),
    ("capable", true, .h265, .h264),
])
func hostClaimSelectsHEVCOnlyForCapableControllers(
    _ mode: String, _ advertised: Bool, _ withHostHEVC: RemoteVideoCodec, _ withoutHostHEVC: RemoteVideoCodec
) async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CodecClaimURLProtocol.self]
    let client = HostControlPlaneClient(baseURL: URL(string: "https://\(mode).test")!,
                                        session: URLSession(configuration: configuration))
    let claim = try await client.claimSession(
        proof: .init(challengeId: "test-challenge", signature: Data([1])),
        waitMilliseconds: 0,
        features: [RemoteIceRestartCapability.restartRequestV1])
    guard case .session(let session) = claim else {
        Issue.record("Expected host claim"); return
    }
    #expect(session.supportsHEVC == advertised)
    #expect(session.videoCodec(hostEncodesHEVC: true) == withHostHEVC)
    #expect(session.videoCodec(hostEncodesHEVC: false) == withoutHostHEVC)
}

private final class CodecClaimURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var capabilities: [String: Any] = ["width": 2560, "height": 1440, "fps": 30, "codecs": ["h264"]]
        switch request.url?.host {
        case "adaptive.test": capabilities["features"] = [RemoteVideoCapability.adaptiveInputV1]
        case "hevc-only.test": capabilities["features"] = [RemoteVideoCapability.hevcV1]
        case "capable.test": capabilities["features"] = [RemoteVideoCapability.adaptiveInputV1, RemoteVideoCapability.hevcV1]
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
