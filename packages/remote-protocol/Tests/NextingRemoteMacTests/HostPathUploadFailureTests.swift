import Foundation
import Testing
@testable import NextingRemoteMac
@testable import NextingRemoteWebRTC

@Test(arguments: [400, 401, 403, 429, 503])
func hostPathUploadPreservesHTTPFailure(_ status: Int) async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [PathFailureURLProtocol.self]
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let client = HostControlPlaneClient(baseURL: URL(string: "https://status-\(status).test")!, session: session)
    let sid = UUID().uuidString
    let chunk = RemotePathChunk(schema: 1, sessionID: sid, epoch: UUID().uuidString, role: "host", index: 0,
        createdAt: Date().timeIntervalSince1970, sdk: "144.7559.11", events: [], dropped: 0,
        writeFailures: 0, terminal: true, packetEventsAvailable: false)
    do {
        _ = try await client.uploadPathArtifact(proof: .init(challengeId: "fixture", signature: Data([1])),
            sessionId: sid, chunk: chunk)
        Issue.record("HTTP rejection must not produce an upload receipt")
    } catch let failure as RemoteDiagnosticUploadFailure {
        #expect(failure.statusCode == status)
        #expect(failure.retryAfterSeconds == 120)
    }
}

private final class PathFailureURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let status = Int(request.url!.host!.split(separator: "-")[1].split(separator: ".")[0])!
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
            headerFields: ["Retry-After": "120"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        // The status must survive even when an upstream proxy returns non-JSON.
        client?.urlProtocol(self, didLoad: Data("<html>upstream rejection</html>".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
