import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteVoiceInput")
struct RemoteVoiceInputTests {
    @Test
    func finalTextInjectsExactlyOnceForTheOwningGeneration() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "generation-1")
        #expect(began)
        machine.release()

        #expect(
            machine.resolveFinal(
                "  hello   world  ",
                currentGeneration: "generation-1",
                canInject: true
            ) == .inject("hello world")
        )
        #expect(machine.finalInjected)
        #expect(
            machine.resolveFinal(
                "hello world",
                currentGeneration: "generation-1",
                canInject: true
            ) == .none
        )
    }

    @Test
    func finalTextNeverCreatesAKeyboardOrReturnAction() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "generation-1")
        #expect(began)
        machine.release()

        let action = machine.resolveFinal(
            "run tests",
            currentGeneration: "generation-1",
            canInject: true
        )

        #expect(action == .inject("run tests"))
    }

    @Test
    func emptyFinalBecomesNoSpeech() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "generation-1")
        #expect(began)
        machine.release()

        #expect(
            machine.resolveFinal(
                "  \n ",
                currentGeneration: "generation-1",
                canInject: true
            ) == .noSpeech
        )
        #expect(machine.phase == .failed)
    }

    @Test
    func staleOrUnavailableControlRetainsTextWithoutInjecting() {
        var stale = RemoteVoiceInputStateMachine()
        let staleBegan = stale.begin(generation: "generation-1")
        #expect(staleBegan)
        stale.release()
        #expect(
            stale.resolveFinal(
                "keep me",
                currentGeneration: "generation-2",
                canInject: true
            ) == .connectionLost("keep me")
        )
        #expect(!stale.finalInjected)

        var unavailable = RemoteVoiceInputStateMachine()
        let unavailableBegan = unavailable.begin(generation: "generation-1")
        #expect(unavailableBegan)
        unavailable.release()
        #expect(
            unavailable.resolveFinal(
                "keep me too",
                currentGeneration: "generation-1",
                canInject: false
            ) == .connectionLost("keep me too")
        )
        #expect(!unavailable.finalInjected)
    }

    @Test
    func cancellationRejectsLateFinalAndNewRecordingGetsNewOwnership() {
        var machine = RemoteVoiceInputStateMachine()
        let firstBegan = machine.begin(generation: "generation-1")
        #expect(firstBegan)
        machine.cancel()
        #expect(
            machine.resolveFinal(
                "late",
                currentGeneration: "generation-1",
                canInject: true
            ) == .none
        )

        let secondBegan = machine.begin(generation: "generation-2")
        let duplicateBegan = machine.begin(generation: "generation-2")
        #expect(secondBegan)
        #expect(!duplicateBegan)
        machine.release()
        #expect(
            machine.resolveFinal(
                "new",
                currentGeneration: "generation-2",
                canInject: true
            ) == .inject("new")
        )
    }

    @Test
    func blankGenerationCannotOwnVoiceInput() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "  ")
        #expect(!began)
        #expect(machine.phase == .idle)
    }

    @Test
    func listeningPartialDoesNotTypeIntoTheComputer() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "generation-1")
        #expect(began)

        #expect(
            machine.resolvePartial(
                "你好我",
                currentGeneration: "generation-1",
                canInject: true
            ) == .none
        )
        #expect(
            machine.resolvePartial(
                "你好我想问",
                currentGeneration: "generation-1",
                canInject: true
            ) == .none
        )
        #expect(machine.injectedText.isEmpty)
        #expect(machine.phase == .listening)
        #expect(!machine.finalInjected)
    }

    @Test
    func rewrittenHypothesisTypesTheFinalSentenceOnce() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "generation-1")
        #expect(began)
        #expect(
            machine.resolvePartial(
                "你好我希望",
                currentGeneration: "generation-1",
                canInject: true
            ) == .none
        )
        #expect(
            machine.resolvePartial(
                "你好我想要",
                currentGeneration: "generation-1",
                canInject: true
            ) == .none
        )

        machine.release()
        #expect(
            machine.resolveFinal(
                "你好我想要这个功能",
                currentGeneration: "generation-1",
                canInject: true
            ) == .inject("你好我想要这个功能")
        )
        #expect(machine.phase == .idle)
        #expect(machine.finalInjected)
    }

    @Test
    func finalInjectsTheRecognizedSentenceAfterHold() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "generation-1")
        #expect(began)
        #expect(
            machine.resolvePartial(
                "hello",
                currentGeneration: "generation-1",
                canInject: true
            ) == .none
        )
        machine.release()
        #expect(
            machine.resolveFinal(
                "hello world",
                currentGeneration: "generation-1",
                canInject: true
            ) == .inject("hello world")
        )
        #expect(machine.phase == .idle)
    }

    @Test
    func emptyFinalAfterLiveOverlayIsNoSpeech() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "generation-1")
        #expect(began)
        #expect(
            machine.resolvePartial(
                "已经上字",
                currentGeneration: "generation-1",
                canInject: true
            ) == .none
        )
        machine.release()
        #expect(
            machine.resolveFinal(
                "  \n ",
                currentGeneration: "generation-1",
                canInject: true
            ) == .noSpeech
        )
        #expect(machine.phase == .failed)
        #expect(!machine.finalInjected)
    }

    @Test
    func stalePartialDoesNotStreamAndDoesNotFailTheHold() {
        var machine = RemoteVoiceInputStateMachine()
        let began = machine.begin(generation: "generation-1")
        #expect(began)
        #expect(
            machine.resolvePartial(
                "hello",
                currentGeneration: "generation-2",
                canInject: true
            ) == .none
        )
        #expect(machine.phase == .listening)
        #expect(
            machine.resolvePartial(
                "hello",
                currentGeneration: "generation-1",
                canInject: false
            ) == .none
        )
        #expect(machine.phase == .listening)
    }
}
