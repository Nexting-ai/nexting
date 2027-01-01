import Testing
@testable import NextingRemoteProtocol

@Test
func activeCannotSkipDirectlyToClosed() throws {
    var machine = RemoteSessionMachine(initial: .authorized)
    try machine.apply(.signalConnected)
    try machine.apply(.mediaStarted)

    #expect(throws: RemoteSessionStateError.invalidTransition) {
        try machine.apply(.closed(reason: .normal))
    }
}

@Test
func reconnectReturnsThroughConnectedBeforeStreaming() throws {
    var machine = RemoteSessionMachine(initial: .authorized)
    try machine.apply(.signalConnected)
    try machine.apply(.mediaStarted)
    try machine.apply(.connectionLost)

    #expect(machine.state == .reconnecting)

    try machine.apply(.signalConnected)
    #expect(machine.state == .connected)

    try machine.apply(.mediaStarted)
    #expect(machine.state == .streaming)
}

@Test
func closeIsExplicitAndTerminal() throws {
    var machine = RemoteSessionMachine(initial: .authorized)
    try machine.apply(.closeRequested)
    try machine.apply(.closed(reason: .revoked))

    #expect(machine.state == .closed)
    #expect(machine.closeReason == .revoked)
    #expect(throws: RemoteSessionStateError.invalidTransition) {
        try machine.apply(.signalConnected)
    }
}

@Test
func controllerJourneyCannotSkipFromRequestingToControlling() throws {
    var machine = RemoteControllerStateMachine()
    try machine.apply(.request)

    #expect(machine.state == .requesting)
    #expect(throws: RemoteControllerStateError.invalidTransition) {
        try machine.apply(.controlReady)
    }

    try machine.apply(.authorizationRequired)
    try machine.apply(.beginSignaling)
    try machine.apply(.transportConnecting)
    try machine.apply(.mediaVisible)
    try machine.apply(.controlReady)

    #expect(machine.state == .controlling)
    #expect(machine.state.allowsInput)
    #expect(!machine.state.showsProgress)
}

@Test
func controllerReconnectMustRestoreMediaBeforeControl() throws {
    var machine = RemoteControllerStateMachine(initial: .controlling)

    try machine.apply(.connectionLost)
    #expect(machine.state == .reconnecting)
    try machine.apply(.beginSignaling)
    try machine.apply(.transportConnecting)
    #expect(throws: RemoteControllerStateError.invalidTransition) {
        try machine.apply(.controlReady)
    }
    try machine.apply(.mediaVisible)
    try machine.apply(.controlReady)

    #expect(machine.state == .controlling)
}

@Test
func controllerTransportRecoveryRequiresFreshControlReadiness() throws {
    var machine = RemoteControllerStateMachine(initial: .controlling)

    try machine.apply(.connectionLost)
    #expect(machine.state == .reconnecting)
    #expect(!machine.state.allowsInput)

    try machine.apply(.transportRecovered)
    #expect(machine.state == .viewing)
    #expect(!machine.state.allowsInput)

    try machine.apply(.controlReady)
    #expect(machine.state == .controlling)
    #expect(machine.state.allowsInput)
}

@Test
func streamingTransportRecoveryReturnsWithoutRestartingMedia() throws {
    var machine = RemoteSessionMachine(initial: .streaming)

    try machine.apply(.connectionLost)
    try machine.apply(.transportRecovered)

    #expect(machine.state == .streaming)
}

@Test
func controllerRequestFailureCanEnterReconnectFlow() throws {
    var machine = RemoteControllerStateMachine()
    try machine.apply(.request)
    try machine.apply(.authorizationRequired)
    try machine.apply(.connectionLost)

    #expect(machine.state == .reconnecting)
    try machine.apply(.beginSignaling)
    #expect(machine.state == .signaling)
}

@Test
func controllerFailureIsTerminalUntilExplicitRetry() throws {
    var machine = RemoteControllerStateMachine(initial: .connecting)

    try machine.apply(.fail(reasonCode: "remote_timeout"))
    #expect(machine.state == .failed(reasonCode: "remote_timeout"))
    #expect(!machine.state.showsProgress)
    #expect(!machine.state.allowsInput)

    try machine.apply(.retry)
    #expect(machine.state == .requesting)
    #expect(machine.state.showsProgress)
}

@Test
func controllerEndingIsExplicit() throws {
    var machine = RemoteControllerStateMachine(initial: .controlling)

    try machine.apply(.end)
    #expect(machine.state == .ending)
    try machine.apply(.didEnd)
    #expect(machine.state == .ended)
    #expect(throws: RemoteControllerStateError.invalidTransition) {
        try machine.apply(.controlReady)
    }
}

@Test
func waitingForVideoIsProgressNotFailure() {
    #expect(RemoteControllerState.connecting.statusKind == .progress)
    #expect(RemoteControllerState.connecting.showsProgress)
    #expect(RemoteControllerState.controlling.statusKind == .live)
    #expect(
        RemoteControllerState.failed(reasonCode: "x").statusKind == .failed
    )
}
