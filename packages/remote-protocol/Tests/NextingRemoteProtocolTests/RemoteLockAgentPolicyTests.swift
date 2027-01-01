import Testing

@testable import NextingRemoteProtocol

@Test
func lockAgentRecognizesItsLaunchArgument() {
    #expect(
        RemoteLockAgentPolicy.isAgentProcess(
            arguments: ["Nexting", "--remote-agent"]
        )
    )
    #expect(
        !RemoteLockAgentPolicy.isAgentProcess(
            arguments: ["Nexting"]
        )
    )
}

@Test
func lockAgentYieldsWhenTheGuiIsAlreadyRunning() {
    #expect(
        RemoteLockAgentPolicy.shouldYieldToGui(
            isAgent: true,
            guiRunning: true
        )
    )
    #expect(
        !RemoteLockAgentPolicy.shouldYieldToGui(
            isAgent: true,
            guiRunning: false
        )
    )
    #expect(
        !RemoteLockAgentPolicy.shouldYieldToGui(
            isAgent: false,
            guiRunning: true
        )
    )
}

@Test
func lockAgentServesOnlyWhenTheGuiIsGone() {
    #expect(RemoteLockAgentPolicy.shouldServe(guiRunning: false))
    #expect(!RemoteLockAgentPolicy.shouldServe(guiRunning: true))
}

@Test
func lockAgentIgnoresAgentPidsInUniqueness() {
    #expect(
        RemoteLockAgentPolicy.shouldIgnoreProcess(
            isCurrentAgent: false,
            otherIsAgent: true
        )
    )
    #expect(
        !RemoteLockAgentPolicy.shouldIgnoreProcess(
            isCurrentAgent: false,
            otherIsAgent: false
        )
    )
}
