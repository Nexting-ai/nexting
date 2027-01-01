#if os(macOS)
import Foundation
import Testing
@testable import NextingRemoteMac

struct TerminalHostSignalingTests {
    @Test func signalGenerationMatchesCloudTransportID() throws {
        let transportID = "2cc148c2-5aec-4ab4-8cba-d913620635e7"
        let base = try #require(URL(string: "https://example.test"))
        let url = try TerminalHostTransport.signalURL(base: base, transportID: transportID)
        let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))

        #expect(components.scheme == "wss")
        #expect(components.path == "/api/v1/remote/signal")
        #expect(components.queryItems == [
            URLQueryItem(name: "sessionId", value: transportID),
            URLQueryItem(name: "role", value: "host"),
            URLQueryItem(name: "generation", value: transportID),
        ])
    }
}
#endif
