import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test func missingGhosttyEnvironmentOffersCandidatesWithoutInventingCurrentAgent() throws {
    let result = RemoteTerminalAgentPolicy.resolve(
        surfaceId: "focused", terminalCount: 3,
        processes: [process(.grok, surface: nil, session: "g1"), process(.claude, surface: nil, session: "c1")])
    #expect(result?.sessionId == nil)
    #expect(result?.candidateEngines == [.claude, .grok])
}

@Test func singleTerminalMustBelongToTheActualApplicationAndForegroundJob() {
    let matching = process(.grok, surface: nil, session: "g1")
    #expect(RemoteTerminalAgentPolicy.resolve(surfaceId: "focused", terminalCount: 1,
        processes: [matching])?.sessionId == "g1")
    #expect(RemoteTerminalAgentPolicy.resolve(surfaceId: "focused", terminalCount: 1,
        processes: [process(.grok, surface: nil, session: "g1", owned: false)]) == nil)
    #expect(RemoteTerminalAgentPolicy.resolve(surfaceId: "focused", terminalCount: 1,
        processes: [process(.grok, surface: nil, session: "g1", foreground: false)]) == nil)
}

@Test func multipleSurfacesRequireExactBindingAndNeverUseOtherTabs() {
    let exact = process(.grok, surface: "focused", session: "g1")
    let other = process(.claude, surface: "other", session: "c1")
    let result = RemoteTerminalAgentPolicy.resolve(surfaceId: "focused", terminalCount: 2, processes: [exact, other])
    #expect(result?.engine == .grok)
    #expect(result?.candidateEngines == nil)
    #expect(result?.sessionId == "g1")
    #expect(RemoteTerminalAgentPolicy.resolve(surfaceId: "focused", terminalCount: 1,
        processes: [other])?.sessionId == nil)
}

@Test func staleOrAmbiguousRegistrationsKeepModeButDoNotRecommendAConversation() {
    let rows = [process(.grok, surface: "focused", session: "g1"), process(.grok, surface: "focused", session: "g2")]
    let result = RemoteTerminalAgentPolicy.resolve(surfaceId: "focused", terminalCount: 2, processes: rows)
    #expect(result?.engine == .grok)
    #expect(result?.candidateEngines == nil)
    #expect(result?.sessionId == nil)
}

@Test func terminalCandidatesCannotCarryAnExactSessionOrBeResolvedAsCurrent() throws {
    let context = RemoteAgentContext(engine: .grok, sourceDeviceId: "mac", displayId: "1", surfaceId: "terminal",
        candidateEngines: [.grok])
    #expect(context.isTerminalCandidate)
    #expect(try RemoteHostMessageCodec.decode(RemoteHostMessageCodec.encode(.agentContext(context))) == .agentContext(context))
    let invalid = RemoteAgentContext(engine: .grok, sourceDeviceId: "mac", displayId: "1", surfaceId: "terminal",
        sessionId: "g1", candidateEngines: [.grok])
    #expect(throws: (any Error).self) { try invalid.validate() }
    #expect(!RemoteCurrentSessionMatch.accepts(invalid, target: context, requestId: "request"))
    let selected = context.selectingCandidate(.grok)
    #expect(selected?.sessionId == nil)
    #expect(selected?.isTerminalCandidate == false)
    #expect(context.selectingCandidate(.claude) == nil)
}

@Test func oldPhonesNeverReceiveTerminalCandidatesButKeepExactRecognition() throws {
    let candidate = RemoteAgentContext(engine: .grok, sourceDeviceId: "mac", displayId: "1", surfaceId: "terminal",
        candidateEngines: [.grok])
    #expect(candidate.forClient(supportsTerminalCandidates: false) == nil)
    #expect(candidate.forClient(supportsTerminalCandidates: true) == candidate)
    let exact = RemoteAgentContext(engine: .grok, sourceDeviceId: "mac", displayId: "1", surfaceId: "terminal", sessionId: "g1")
    #expect(exact.forClient(supportsTerminalCandidates: false) == exact)
    #expect(candidate.withCandidates([.claude]) == nil)
    #expect(candidate.withCandidates([]) == nil)
}

@Test func wrappedCLIsRemainCandidatesAndChildAgentsCannotReplaceTheirParent() {
    let child = RemoteTerminalAgentProcess(engine: .claude, surfaceId: "focused", sessionId: "child",
        belongsToApplication: true, isForeground: true, isJobLeader: false)
    let wrapped = RemoteTerminalAgentPolicy.resolve(surfaceId: "focused", terminalCount: 1, processes: [child])
    #expect(wrapped?.candidateEngines == [.claude])
    #expect(wrapped?.sessionId == nil)
    let parent = process(.grok, surface: "focused", session: "parent")
    let result = RemoteTerminalAgentPolicy.resolve(surfaceId: "focused", terminalCount: 1, processes: [parent, child])
    #expect(result?.engine == .grok)
    #expect(result?.sessionId == "parent")
}

private func process(_ engine: RemoteAgentEngine, surface: String?, session: String?, owned: Bool = true,
                     foreground: Bool = true) -> RemoteTerminalAgentProcess {
    .init(engine: engine, surfaceId: surface, sessionId: session, belongsToApplication: owned, isForeground: foreground)
}
