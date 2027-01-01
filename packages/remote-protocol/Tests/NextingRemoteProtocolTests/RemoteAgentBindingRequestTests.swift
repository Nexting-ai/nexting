import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test func explicitTerminalBindingIsBoundedAndRejectsUnsupportedIdentities() throws {
    let request = RemoteAgentBindingRequest(requestId: UUID().uuidString, sourceDeviceId: "mac",
        surfaceId: UUID().uuidString, engine: .grok, sessionId: UUID().uuidString)
    #expect(RemoteAgentBindingRequest.decode(request.encoded()) == request)
    #expect(RemoteAgentBindingRequest.decode(String(repeating: "x", count: 1025)) == nil)
    #expect(RemoteAgentBindingRequest.decode("{}") == nil)
    for engine in [RemoteAgentEngine.codex, .cursor] {
        #expect(RemoteAgentBindingRequest(requestId: request.requestId, sourceDeviceId: "mac",
            surfaceId: request.surfaceId, engine: engine, sessionId: request.sessionId).encoded() == nil)
    }
    #expect(RemoteAgentBindingRequest(requestId: request.requestId, sourceDeviceId: "mac",
        surfaceId: "terminal-app-1", engine: .grok, sessionId: request.sessionId).encoded() == nil)
    let event = RemoteInputEvent(kind: .agentBind, sequence: 0, generation: "generation",
        deltaX: nil, deltaY: nil, positionX: nil, positionY: nil, button: nil, isDown: true,
        pressedKeys: [], pressedButtons: [], text: request.encoded(), displayId: "1", inputEpoch: 1)
    try event.validate()
    #expect(event.isReliable)
    #expect(try JSONDecoder().decode(RemoteInputEvent.self, from: JSONEncoder().encode(event)) == event)
}

@Test func selectingAShortcutPreservesBindingSupportWithoutInventingASession() throws {
    let original = RemoteAgentContext(engine: .claude, sourceDeviceId: "mac", displayId: "1",
        surfaceId: UUID().uuidString, candidateEngines: [.claude, .grok], canBindSession: true)
    let chosen = try #require(original.selectingCandidate(.grok))
    #expect(chosen.engine == .grok)
    #expect(chosen.canBindSession == true)
    #expect(chosen.sessionId == nil)
    #expect(original.selectingCandidate(.cursor) == nil)
    #expect(original.withCandidates([.grok])?.canBindSession == true)
    let oldHost = RemoteAgentContext(engine: .claude, sourceDeviceId: "mac", displayId: "1", surfaceId: "pane")
    #expect(oldHost.canBindSession == nil)
    #expect(try JSONDecoder().decode(RemoteAgentContext.self, from: JSONEncoder().encode(original)) == original)
}

@Test func explicitBindingAfterCatalogLookupRemainsRateLimited() {
    #expect(RemoteAgentResolutionPolicy.cooldownWait(sinceLastAttempt: .milliseconds(999), binding: true) == .milliseconds(1))
    #expect(RemoteAgentResolutionPolicy.cooldownWait(sinceLastAttempt: .milliseconds(1500), binding: true) == .zero)
    #expect(RemoteAgentResolutionPolicy.cooldownWait(sinceLastAttempt: .milliseconds(1500)) == .milliseconds(500))
}
