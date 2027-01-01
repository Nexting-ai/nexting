import Foundation
import Testing
@testable import NextingRemoteProtocol

struct RemoteAgentResolveRequestTests {
    private func event(_ text: String, isDown: Bool? = true) -> RemoteInputEvent {
        RemoteInputEvent(kind: .agentResolve, sequence: 0, generation: "recognition-test",
            deltaX: nil, deltaY: nil, positionX: nil, positionY: nil, button: nil,
            isDown: isDown, pressedKeys: [], pressedButtons: [], text: text,
            displayId: "1", inputEpoch: 0)
    }

    @Test func structuredRequestSurvivesTheActualWireCodec() throws {
        let request = RemoteAgentResolveRequest(requestId: UUID().uuidString, engine: .codex,
            surfaceId: "app-123", sourceDeviceId: "mac-a")
        let input = event(try #require(request.encoded()))
        let decoded = try RemoteInputCodec.decode(RemoteInputCodec.encode(input))
        #expect(decoded == input)
        #expect(RemoteAgentResolveRequest.decode(decoded.text) == request)
    }

    @Test func legacyRequestsAndCancellationStillRoundTrip() throws {
        for isDown: Bool? in [nil, true, false] {
            let input = event(UUID().uuidString, isDown: isDown)
            #expect(try RemoteInputCodec.decode(RemoteInputCodec.encode(input)) == input)
        }
    }

    @Test func malformedStructuredIdentityIsRejectedByBothWireBoundaries() throws {
        let id = UUID().uuidString
        let invalid = [
            "not-an-id", "{}",
            "{\"requestId\":\"bad\",\"engine\":\"codex\"}",
            "{\"requestId\":\"\(id)\",\"engine\":\"unknown\"}",
            "{\"requestId\":\"\(id)\",\"engine\":\"codex\",\"surfaceId\":\"app-0\"}",
            "{\"requestId\":\"\(id)\",\"engine\":\"codex\",\"sourceDeviceId\":\"\"}",
            String(repeating: " ", count: 1025) + "{\"requestId\":\"\(id)\",\"engine\":\"codex\"}",
        ]
        for text in invalid {
            let input = event(text)
            #expect(throws: RemoteWireError.self) { try RemoteInputCodec.encode(input) }
            // Bypass encode validation to exercise the receiver independently.
            let bytes = try JSONEncoder().encode(input)
            #expect(throws: RemoteWireError.self) { try RemoteInputCodec.decode(bytes) }
        }
    }

    @Test func selectedEngineTravelsWithTheRequestId() throws {
        let id = UUID().uuidString
        let request = RemoteAgentResolveRequest(requestId: id, engine: .grok)
        let encoded = try #require(request.encoded())
        #expect(RemoteAgentResolveRequest.decode(encoded) == request)
        #expect(RemoteAgentResolveRequest.requestId(in: encoded) == id)
        #expect(RemoteAgentResolveRequest.requestId(in: id) == id)
        #expect(RemoteAgentResolveRequest.decode(id) == nil)
        #expect(RemoteAgentResolveRequest.requestId(in: "not-a-uuid") == nil)
        #expect(RemoteAgentResolveRequest(requestId: "x", engine: .claude).encoded() == nil)
    }

    @Test func observedCodexWindowTravelsWithTheRequest() throws {
        let id = UUID().uuidString
        let request = RemoteAgentResolveRequest(
            requestId: id, engine: .codex, surfaceId: "app-2313", sourceDeviceId: "mac")
        let encoded = try #require(request.encoded())
        #expect(RemoteAgentResolveRequest.decode(encoded) == request)
        #expect(RemoteAgentResolveRequest.decode(encoded)?.surfaceId == "app-2313")
        #expect(RemoteAgentResolveRequest.decode(encoded)?.sourceDeviceId == "mac")
        let legacy = try #require(RemoteAgentResolveRequest(requestId: id, engine: .codex).encoded())
        #expect(RemoteAgentResolveRequest.decode(legacy)?.surfaceId == nil)
        #expect(RemoteAgentResolveRequest(
            requestId: id, engine: .codex, surfaceId: "terminal-app-12", sourceDeviceId: "mac"
        ).encoded() == nil)
        #expect(RemoteAgentResolveRequest(
            requestId: id, engine: .codex, surfaceId: "app-0", sourceDeviceId: "mac"
        ).encoded() == nil)
    }

    @Test func observedCursorGrokAndClaudeSurfacesTravelWithTheRequest() throws {
        let id = UUID().uuidString
        let cursor = RemoteAgentResolveRequest(
            requestId: id, engine: .cursor, surfaceId: "app-4400", sourceDeviceId: "mac")
        #expect(RemoteAgentResolveRequest.decode(try #require(cursor.encoded())) == cursor)
        let pane = "E78A4CEB-832B-44AE-9B5E-A8390AE05C15"
        let grok = RemoteAgentResolveRequest(
            requestId: id, engine: .grok, surfaceId: pane, sourceDeviceId: "mac")
        #expect(RemoteAgentResolveRequest.decode(try #require(grok.encoded()))?.surfaceId == pane)
        let tty = RemoteAgentResolveRequest(
            requestId: id, engine: .claude, surfaceId: "/dev/ttys012", sourceDeviceId: "mac")
        #expect(RemoteAgentResolveRequest.decode(try #require(tty.encoded()))?.surfaceId == "/dev/ttys012")
        #expect(RemoteAgentResolveRequest(
            requestId: id, engine: .grok, surfaceId: "app-4400", sourceDeviceId: "mac"
        ).encoded() == nil)
        #expect(RemoteAgentResolveRequest(
            requestId: id, engine: .cursor, surfaceId: pane, sourceDeviceId: "mac"
        ).encoded() == nil)
    }

    @Test func pickingACandidateClearsTerminalCandidateSoIdentityCanRun() throws {
        let original = RemoteAgentContext(
            engine: .claude, sourceDeviceId: "mac", displayId: "1",
            surfaceId: UUID().uuidString, candidateEngines: [.claude, .grok])
        #expect(original.isTerminalCandidate)
        let grok = try #require(original.selectingCandidate(.grok))
        #expect(grok.engine == .grok)
        #expect(!grok.isTerminalCandidate)
        #expect(grok.sessionId == nil)
    }
}
