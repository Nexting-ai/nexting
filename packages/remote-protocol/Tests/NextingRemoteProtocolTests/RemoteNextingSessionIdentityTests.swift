import Foundation
import Testing
@testable import NextingRemoteProtocol

struct RemoteNextingSessionIdentityTests {
    @Test func exactAppIdentityAndWireCompatibility() throws {
        #expect(RemoteAgentEngine.application(bundleId: RemoteProductIdentity.desktopBundleIdentifier) == .computer)
        #expect(RemoteAgentEngine.application(bundleId: RemoteProductIdentity.hostLabel) == nil)
        #expect(RemoteAgentEngine.command(executable: "/tmp/Nexting") == nil)
        let context = RemoteAgentContext(engine: .computer, sourceDeviceId: "computer-a",
            displayId: "1", surfaceId: "app-42", sessionId: "nc-123-abc")
        try context.validate()
        #expect(try JSONDecoder().decode(RemoteAgentContext.self, from: JSONEncoder().encode(context)) == context)
        #expect(context.forClient(supportsTerminalCandidates: true) == nil)
        #expect(context.forClient(supportsTerminalCandidates: false, supportsComputer: true) == context)
        #expect(RemoteAgentIdentityPolicy.explicitContext(requestedEngine: .computer,
            requestedSurfaceId: "app-42", sourceDeviceId: "computer-a", displayId: "1", probed: nil)?.surfaceId == "app-42")
    }

    @Test func identityIsExactAndDeviceBound() throws {
        let first = RemoteNextingSessionIdentity(sourceDeviceId: "computer-a", sessionId: "nc-first")
        let second = RemoteNextingSessionIdentity(sourceDeviceId: "computer-a", sessionId: "nc-second")
        #expect(RemoteNextingSessionIdentity.read(first.windowIdentifier, sourceDeviceId: "computer-a") == first)
        #expect(RemoteNextingSessionIdentity.read(second.windowIdentifier, sourceDeviceId: "computer-a") == second)
        #expect(RemoteNextingSessionIdentity.read(first.windowIdentifier, sourceDeviceId: "computer-b") == nil)
        #expect(RemoteNextingSessionIdentity.read("A similar conversation title", sourceDeviceId: "computer-a") == nil)
        #expect(RemoteNextingSessionIdentity.read(RemoteNextingSessionIdentity.prefix + "invalid", sourceDeviceId: "computer-a") == nil)
        #expect(RemoteNextingSessionIdentity.read(String(repeating: "x", count: 2049), sourceDeviceId: "computer-a") == nil)
    }

    @Test func draftMalformedAndForeignEngineIdentitiesAreRejected() {
        for id in ["", "new", "draft", "nc-", "codex-thread", "nc-line\nbreak", "nc-" + String(repeating: "a", count: 257)] {
            #expect(RemoteNextingSessionIdentity(sourceDeviceId: "computer-a", sessionId: id).windowIdentifier == nil)
        }
        #expect(RemoteNextingSessionIdentity(sourceDeviceId: "", sessionId: "nc-session").windowIdentifier == nil)
    }
}
