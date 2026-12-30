import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test func agentContextRequiresExactIdentityAndBounds() throws {
    let context = RemoteAgentContext(
        engine: .claude, sourceDeviceId: "computer-one", displayId: "1", surfaceId: "pane-one",
        sessionId: "session-one")
    let message = RemoteHostMessage.agentContext(context)
    #expect(try RemoteHostMessageCodec.decode(RemoteHostMessageCodec.encode(message)) == message)
    #expect(throws: (any Error).self) {
        try RemoteHostMessageCodec.encode(
            .agentContext(.init(engine: .grok, sourceDeviceId: "", displayId: "1", surfaceId: "pane")))
    }
    #expect(
        try RemoteHostMessageCodec.decode(RemoteHostMessageCodec.encode(.agentContext(nil)))
            == .agentContext(nil))
}

@Test func agentResolutionNeverGuessesByTitleOrDirectory() {
    #expect(RemoteAgentEngine.application(bundleId: "com.openai.codex") == .codex)
    #expect(RemoteAgentEngine.application(bundleId: "com.todesktop.230313mzl4w4u92") == .cursor)
    #expect(RemoteAgentEngine.application(bundleId: "com.apple.Terminal") == nil)
    #expect(RemoteAgentEngine.command(executable: "/opt/bin/claude") == .claude)
    #expect(RemoteAgentEngine.command(executable: "/bin/zsh") == nil)
    #expect(RemoteAgentEngine.command(executable: "/tmp/my-claude-script") == nil)
}

@Test func observationCannotOutlivePhoneOrAcceptStaleGeneration() {
    let now = ContinuousClock.now
    var lease = RemoteAgentObservationLease()
    func event(_ sequence: UInt64, enabled: Bool = true, generation: String = "current", epoch: UInt64 = 2)
        -> RemoteInputEvent
    {
        .init(
            kind: .agentObserve, sequence: sequence, generation: generation,
            deltaX: nil, deltaY: nil, positionX: nil, positionY: nil,
            button: nil, isDown: enabled, pressedKeys: [], pressedButtons: [], inputEpoch: epoch)
    }
    let accepted1 = lease.receive(
        event(100, generation: "old"), generation: "current", inputEpoch: 2, now: now)
    #expect(!accepted1)
    let accepted2 = lease.receive(event(100, epoch: 1), generation: "current", inputEpoch: 2, now: now)
    #expect(!accepted2)
    #expect(!lease.isActive(now: now))
    let accepted3 = lease.receive(event(1), generation: "current", inputEpoch: 2, now: now)
    #expect(accepted3)
    #expect(lease.isActive(now: now.advanced(by: .seconds(7))))
    #expect(!lease.isActive(now: now.advanced(by: .seconds(8))))
    let accepted4 = lease.receive(event(2, enabled: false), generation: "current", inputEpoch: 2, now: now)
    #expect(accepted4)
    #expect(!lease.isActive(now: now))
    let accepted5 = lease.receive(event(1), generation: "current", inputEpoch: 2, now: now)
    #expect(!accepted5)
    #expect(!lease.isActive(now: now))
}

@Test func staleRegistrationCannotRecommendPreviousProcessSession() {
    #expect(RemoteAgentSessionEvidence.matchesProcess(registeredAt: 102, processStartedAt: 100))
    #expect(!RemoteAgentSessionEvidence.matchesProcess(registeredAt: 102, processStartedAt: 103))
    #expect(!RemoteAgentSessionEvidence.matchesProcess(registeredAt: nil, processStartedAt: 100))
    #expect(!RemoteAgentSessionEvidence.matchesProcess(registeredAt: .nan, processStartedAt: 100))
}

@Test func optionalEntryDoesNotCoverDockedWheelOrMoveControls() {
    for side in [32.0, 40, 48] {
        let portraitRight = RemoteAgentEntryLayout.horizontalOffset(side: side, landscape: false) + side
        #expect(portraitRight == -12)
        let landscapeRight = RemoteAgentEntryLayout.horizontalOffset(side: side, landscape: true) + side
        let wheelLeft = -RemoteScrollWheelPolicy.wheelWidth - RemoteScrollWheelPolicy.dockGap
        #expect(landscapeRight == wheelLeft - 12)
    }
}
