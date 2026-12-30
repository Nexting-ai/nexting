import Foundation
import Testing
@testable import NextingRemoteProtocol

struct RemoteComputerFocusTests {
    let id = "019ef7f4-7978-7d51-9e5a-b54e6c6081cc"
    func ctx(_ engine: RemoteAgentEngine, _ session: String?, source: String = "computer-a", candidates: [RemoteAgentEngine]? = nil) -> RemoteAgentContext {
        .init(engine: engine, sourceDeviceId: source, displayId: "1", surfaceId: "/dev/ttys001", sessionId: session, candidateEngines: candidates)
    }

    @Test func codexWaitsOnlyForAnInputInProgress() {
        #expect(RemoteComputerFocusPolicy.engines(for: ctx(.codex, nil), idleSeconds: 0.1).isEmpty)
        #expect(RemoteComputerFocusPolicy.engines(for: ctx(.codex, nil), idleSeconds: 2) == [.codex])
        #expect(RemoteComputerFocusPolicy.engines(for: ctx(.codex, nil), idleSeconds: nil).isEmpty)
        #expect(RemoteComputerFocusPolicy.engines(for: ctx(.codex, nil), idleSeconds: 10) == [.codex])
        #expect(!RemoteComputerFocusPolicy.allowsSideEffects(idleSeconds: 0.4))
        #expect(RemoteComputerFocusPolicy.allowsSideEffects(idleSeconds: 0.5))
        #expect(RemoteComputerFocusPolicy.engines(for: ctx(.claude, nil, candidates: [.codex, .grok, .claude]), idleSeconds: 0) == [.claude, .grok])
        #expect(RemoteComputerFocusPolicy.engines(for: ctx(.cursor, nil), idleSeconds: 0) == [.cursor])
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.codex, id)], sourceDeviceId: "computer-a", idleSeconds: 12, observedAt: 5)?.engine == .codex)
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.codex, "not-a-uuid")], sourceDeviceId: "computer-a", idleSeconds: 12, observedAt: 5) == nil)
        let failed = RemoteAgentContext(engine: .codex, sourceDeviceId: "computer-a", displayId: "1", surfaceId: "app-9", resolutionFailure: .busy)
        #expect(RemoteComputerFocusPolicy.focus(from: [failed], sourceDeviceId: "computer-a", idleSeconds: 12, observedAt: 5) == nil)
    }

    @Test func exactlyOneSessionOfThisComputerIsAFocus() {
        let one = RemoteComputerFocusPolicy.focus(from: [ctx(.claude, id), nil], sourceDeviceId: "computer-a", idleSeconds: 2.5, observedAt: 9)
        #expect(one == .init(engine: .claude, sessionId: id, sourceDeviceId: "computer-a", idleSeconds: 2.5, observedAt: 9))
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.claude, id), ctx(.grok, "g-1")], sourceDeviceId: "computer-a", idleSeconds: nil, observedAt: 9) == nil)
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.claude, id), ctx(.claude, id)], sourceDeviceId: "computer-a", idleSeconds: nil, observedAt: 9) != nil)
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.claude, id, source: "computer-b")], sourceDeviceId: "computer-a", idleSeconds: nil, observedAt: 9) == nil)
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.claude, nil)], sourceDeviceId: "computer-a", idleSeconds: nil, observedAt: 9) == nil)
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.claude, id, candidates: [.claude, .grok])], sourceDeviceId: "computer-a", idleSeconds: nil, observedAt: 9) == nil)
    }

    @Test func malformedIdentityOrIdleIsDropped() {
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.grok, "new")], sourceDeviceId: "computer-a", idleSeconds: nil, observedAt: 9) == nil)
        #expect(RemoteComputerFocusPolicy.focus(from: [ctx(.grok, "a b")], sourceDeviceId: "computer-a", idleSeconds: nil, observedAt: 9) == nil)
        #expect(RemoteComputerFocusPolicy.isValidSessionId("desktop:computer-a:\(String(repeating: "f", count: 64))"))
        let negative = RemoteComputerFocusPolicy.focus(from: [ctx(.claude, id)], sourceDeviceId: "computer-a", idleSeconds: -1, observedAt: 9)
        #expect(negative?.idleSeconds == nil)
    }
}
