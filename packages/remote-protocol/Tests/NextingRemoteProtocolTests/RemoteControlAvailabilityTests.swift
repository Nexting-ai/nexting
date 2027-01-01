import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test
func controlUnavailableUsesReliableBoundedWireFormat() throws {
    let message = RemoteHostMessage.controlUnavailable(
        inputEpoch: 12, reason: "accessibility_revoked"
    )
    #expect(!message.isDisposable)
    let ready = RemoteHostMessage.controlReady(inputEpoch: 13)
    #expect(!ready.isDisposable)
    #expect(try RemoteHostMessageCodec.decode(RemoteHostMessageCodec.encode(ready)) == ready)
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteHostMessageCodec.encode(.controlReady(inputEpoch: RemoteInputEpoch.maximumSafeInteger + 1))
    }
    #expect(try RemoteHostMessageCodec.decode(RemoteHostMessageCodec.encode(message)) == message)
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteHostMessageCodec.encode(.controlUnavailable(
            inputEpoch: RemoteInputEpoch.maximumSafeInteger + 1,
            reason: "accessibility_revoked"
        ))
    }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteHostMessageCodec.encode(.controlUnavailable(inputEpoch: 0, reason: ""))
    }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteHostMessageCodec.encode(.controlUnavailable(inputEpoch: 0, reason: String(repeating: "x", count: 65)))
    }
}

@Test
func permissionRevocationGatesInputUntilStrictlyNewerHostReadiness() throws {
    var epoch = RemoteControllerInputEpochState()
    var machine = RemoteControllerStateMachine(initial: .controlling)
    let accepted1 = epoch.acceptControlReady(inputEpoch: 4)
    #expect(accepted1)
    let accepted2 = epoch.acceptControlUnavailable(inputEpoch: 5)
    #expect(accepted2)
    try machine.apply(.controlUnavailable)
    #expect(machine.state == .viewing)
    #expect(epoch.stamp(.pointerMove(sequence: 1, dx: 1, dy: 2)) == nil)
    let accepted3 = !epoch.acceptControlReady(inputEpoch: 4)
    #expect(accepted3)
    let accepted4 = !epoch.acceptControlReady(inputEpoch: 5)
    #expect(accepted4)
    epoch.markTransportRecovered()
    #expect(epoch.activeInputEpoch == nil)
    let accepted5 = epoch.acceptControlReady(inputEpoch: 6)
    #expect(accepted5)
    try machine.apply(.controlReady)
    #expect(machine.state == .controlling)
    #expect(epoch.activeInputEpoch == 6)
    let accepted6 = !epoch.acceptControlUnavailable(inputEpoch: 5)
    #expect(accepted6)
    #expect(epoch.activeInputEpoch == 6)
}

@Test
func duplicatePermissionLossAndNetworkFlapsCannotReopenRevokedEpoch() {
    var epoch = RemoteControllerInputEpochState()
    let accepted7 = epoch.acceptControlReady(inputEpoch: 0)
    #expect(accepted7)
    let accepted8 = epoch.acceptControlUnavailable(inputEpoch: 1)
    #expect(accepted8)
    let accepted9 = !epoch.acceptControlUnavailable(inputEpoch: 1)
    #expect(accepted9)
    #expect(epoch.expectedInputEpoch == 2)
    epoch.markConnectionLost()
    epoch.markConnectionLost()
    epoch.markTransportRecovered()
    #expect(epoch.activeInputEpoch == nil)
    let accepted10 = !epoch.acceptControlReady(inputEpoch: 1)
    #expect(accepted10)
    let accepted11 = epoch.acceptControlReady(inputEpoch: 3)
    #expect(accepted11)
    #expect(epoch.activeInputEpoch == 3)
}

@Test
func permissionEpochExhaustionFailsClosedAndLegacyCloseIsTerminal() {
    var epoch = RemoteControllerInputEpochState()
    let accepted12 = epoch.acceptControlUnavailable(inputEpoch: RemoteInputEpoch.maximumSafeInteger)
    #expect(accepted12)
    let accepted13 = !epoch.acceptControlReady(inputEpoch: RemoteInputEpoch.maximumSafeInteger)
    #expect(accepted13)
    epoch.markTransportRecovered()
    #expect(epoch.activeInputEpoch == nil)
    #expect(!RemoteSessionLifecyclePolicy().shouldReconnect(afterCloseReason: "accessibility_revoked"))
}

@Test
func firstAndRecoveryFrameRejectEveryStalePresentationOwner() {
    let generation = RemoteConnectionGeneration(rawValue: "current")
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    let context = RemoteFramePresentationContext(generation: generation, connectionAttempt: attempt)
    let operation = RemotePresentedFrameOperation(version: 20, frameMarkerToken: nil, presentationContext: context)
    #expect(operation.belongsToConnection(currentPresentationContext: context, currentGeneration: generation, currentAttempt: attempt))
    #expect(!operation.belongsToConnection(currentPresentationContext: context, currentGeneration: .init(rawValue: "old"), currentAttempt: attempt))
    #expect(!operation.belongsToConnection(currentPresentationContext: context, currentGeneration: generation, currentAttempt: attempts.begin()))
    #expect(!operation.belongsToConnection(currentPresentationContext: .init(generation: generation, connectionAttempt: attempt), currentGeneration: generation, currentAttempt: attempt))
}

@Test
func permissionRevocationAheadOfDisconnectConsumesTheHostOutageAdvance() throws {
    for readyOutranDisconnect in [false, true] {
        var epoch = RemoteControllerInputEpochState()
        let initial = epoch.acceptControlReady(inputEpoch: 0)
        #expect(initial)
        if readyOutranDisconnect {
            let forwardReady = epoch.acceptControlReady(inputEpoch: 1)
            #expect(forwardReady)
        }
        // The host has already counted network loss (1) and permission loss
        // (2), but its reliable availability message beats native disconnect.
        let unavailable = try RemoteHostMessageCodec.decode(
            RemoteHostMessageCodec.encode(.controlUnavailable(
                inputEpoch: 2, reason: "accessibility_revoked"
            ))
        )
        guard case .controlUnavailable(let revokedEpoch, _) = unavailable else {
            Issue.record("Expected a revocation message")
            return
        }
        let revoked = epoch.acceptControlUnavailable(inputEpoch: revokedEpoch)
        #expect(revoked)
        #expect(epoch.expectedInputEpoch == 3)
        let disconnected = epoch.markConnectionLost()
        let duplicateDisconnected = epoch.markConnectionLost()
        #expect(disconnected == 3)
        #expect(duplicateDisconnected == 3)
        epoch.markTransportRecovered()
        #expect(epoch.activeInputEpoch == nil)
        let staleReady = epoch.acceptControlReady(inputEpoch: 2)
        #expect(!staleReady)
        let restored = epoch.acceptControlReady(inputEpoch: 3)
        #expect(restored)
        #expect(epoch.activeInputEpoch == 3)
        let staleUnavailable = epoch.acceptControlUnavailable(inputEpoch: 2)
        #expect(!staleUnavailable)
        #expect(epoch.activeInputEpoch == 3)
    }
}

@Test
func permissionOnlyCycleDoesNotConsumeALaterIndependentNetworkOutage() {
    var epoch = RemoteControllerInputEpochState()
    let initial = epoch.acceptControlReady(inputEpoch: 0)
    let revoked = epoch.acceptControlUnavailable(inputEpoch: 1)
    let restored = epoch.acceptControlReady(inputEpoch: 2)
    #expect(initial && revoked && restored)
    let disconnected = epoch.markConnectionLost()
    let duplicateDisconnected = epoch.markConnectionLost()
    #expect(disconnected == 3)
    #expect(duplicateDisconnected == 3)
    epoch.markTransportRecovered()
    #expect(epoch.activeInputEpoch == nil)
    let staleReady = epoch.acceptControlReady(inputEpoch: 2)
    #expect(!staleReady)
    let recovered = epoch.acceptControlReady(inputEpoch: 3)
    #expect(recovered)
    #expect(epoch.activeInputEpoch == 3)
}
