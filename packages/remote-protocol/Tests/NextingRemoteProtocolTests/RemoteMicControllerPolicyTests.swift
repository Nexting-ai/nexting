import Foundation
import NextingRemoteProtocol
import Testing

struct RemoteMicControllerPolicyTests {
    private func makeHello(
        driverState: RemoteMicDriverState = .ready,
        locked: Bool = false,
        consumersActive: Bool = false,
        defaultInputIsNextingMic: Bool? = nil,
        defaultInputAutoSwitched: Bool? = nil,
        defaultInputBusy: Bool? = nil
    ) -> RemoteMicHello {
        RemoteMicHello(
            driverState: driverState,
            supportsHotkey: true,
            locked: locked,
            consumersActive: consumersActive,
            defaultInputIsNextingMic: defaultInputIsNextingMic,
            defaultInputAutoSwitched: defaultInputAutoSwitched,
            defaultInputBusy: defaultInputBusy
        )
    }

    @Test func startsMutedAndRequiresChannelPlusReadyHelloBeforeSpeaking() {
        var policy = RemoteMicControllerPolicy()
        #expect(!policy.isReadyToSpeak)
        #expect(policy.phase == .unavailable)
        #expect(policy.beginSpeaking(mode: .ptt, takeId: "take-1").isEmpty)

        #expect(policy.channelOpened().isEmpty)
        #expect(!policy.isReadyToSpeak)
        #expect(policy.beginSpeaking(mode: .ptt, takeId: "take-1").isEmpty)

        #expect(policy.receiveHello(makeHello()).isEmpty)
        #expect(policy.isReadyToSpeak)
        #expect(policy.phase == .readyMuted)
        #expect(policy.defaultInputBanner == .none)
    }

    @Test func prADefaultInputBannerPrecedenceMatchesDesktopAndHidesWhenConsumersActive() {
        var policy = RemoteMicControllerPolicy()
        policy.channelOpened()

        // Auto-switched takes precedence when Nexting Mic is default.
        policy.receiveHello(
            makeHello(
                defaultInputIsNextingMic: true,
                defaultInputAutoSwitched: true,
                defaultInputBusy: false
            )
        )
        #expect(policy.defaultInputBanner == .autoSwitched)

        // Busy takes precedence over generic notDefault when idle.
        policy.receiveStatus(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                consumersActive: false,
                defaultInputIsNextingMic: false,
                defaultInputAutoSwitched: false,
                defaultInputBusy: true
            )
        )
        #expect(policy.defaultInputBanner == .busy)

        // Generic notDefault when neither busy nor consumersActive.
        policy.receiveStatus(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                consumersActive: false,
                defaultInputIsNextingMic: false,
                defaultInputAutoSwitched: false,
                defaultInputBusy: false
            )
        )
        #expect(policy.defaultInputBanner == .notDefault)

        // Active app consumers hide both busy and notDefault warnings.
        policy.receiveStatus(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                consumersActive: true,
                defaultInputIsNextingMic: false,
                defaultInputAutoSwitched: false,
                defaultInputBusy: true
            )
        )
        #expect(policy.defaultInputBanner == .none)

        // Driver blocked or host locked suppresses default-input banner.
        policy.receiveStatus(
            RemoteMicStatus(
                driverState: .notInstalled,
                gateState: .muted,
                consumersActive: false,
                defaultInputIsNextingMic: false,
                defaultInputAutoSwitched: false,
                defaultInputBusy: false
            )
        )
        #expect(policy.defaultInputBanner == .none)
    }

    @Test func pttAndLatchEmitCaptureGateKeepaliveAndCleanRelease() {
        var policy = RemoteMicControllerPolicy()
        policy.channelOpened()
        policy.receiveHello(makeHello())

        let startActions = policy.beginSpeaking(mode: .ptt, takeId: "take-ptt")
        #expect(policy.phase == .streaming(mode: .ptt, takeId: "take-ptt"))
        #expect(
            startActions == [
                .startCapture,
                .sendGate(RemoteMicGate(takeId: "take-ptt", open: true, mode: .ptt)),
                .startKeepalive(takeId: "take-ptt"),
            ]
        )

        #expect(policy.nextKeepalive(for: "take-ptt") == RemoteMicKeepalive(takeId: "take-ptt", seq: 1))
        #expect(policy.nextKeepalive(for: "take-ptt") == RemoteMicKeepalive(takeId: "take-ptt", seq: 2))
        #expect(policy.nextKeepalive(for: "stale-take") == nil)

        let stopActions = policy.stopSpeaking(reason: .userReleased)
        #expect(policy.phase == .readyMuted)
        #expect(
            stopActions == [
                .stopKeepalive,
                .sendGate(RemoteMicGate(takeId: "take-ptt", open: false, mode: .ptt)),
                .stopCapture,
            ]
        )
        #expect(policy.nextKeepalive(for: "take-ptt") == nil)
    }

    @Test func ignoresStaleMutedEchoFromReplacedTakeButHonorsCurrentTakeStopAndHostLock() {
        var policy = RemoteMicControllerPolicy()
        policy.channelOpened()
        policy.receiveHello(makeHello())

        policy.beginSpeaking(mode: .ptt, takeId: "take-1")
        policy.stopSpeaking(reason: .userReleased)
        policy.beginSpeaking(mode: .latch, takeId: "take-2")

        // Stale mute confirmation for take-1 must NOT kill take-2.
        let staleActions = policy.receiveStatus(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                activeTakeId: "take-1",
                reason: .hostMuted
            )
        )
        #expect(staleActions.isEmpty)
        #expect(policy.phase == .streaming(mode: .latch, takeId: "take-2"))

        // Screen lock fails closed immediately regardless of activeTakeId and NEVER auto-reopens on unlock.
        let lockActions = policy.receiveStatus(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                activeTakeId: "take-1",
                locked: true,
                reason: .screenLocked
            )
        )
        #expect(policy.phase == .unavailable)
        #expect(
            lockActions == [
                .stopKeepalive,
                .stopCapture,
                .emitNotice(.hostStopped(.screenLocked)),
            ]
        )

        let unlockActions = policy.receiveStatus(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                locked: false
            )
        )
        #expect(unlockActions.isEmpty)
        #expect(policy.phase == .readyMuted)
    }

    @Test func failsClosedOnBackgroundInterruptionHeadsetUnplugVoiceTypingAndChannelClose() {
        let cases: [(RemoteMicControllerStopReason, RemoteMicControllerNotice?, Bool)] = [
            (.appBackgrounded, .appBackgrounded, true),
            (.appInactive, .appBackgrounded, true),
            (.audioInterrupted, .audioInterrupted, true),
            (.mediaServicesReset, .audioInterrupted, true),
            (.headsetDisconnected, .headsetDisconnected, true),
            (.voiceTypingStarted, nil, true),
            (.captureFailed, .captureFailed, true),
            (.sessionClosed, nil, false),
        ]

        for (reason, expectedNotice, shouldSendGateClose) in cases {
            var policy = RemoteMicControllerPolicy()
            policy.channelOpened()
            policy.receiveHello(makeHello())
            policy.beginSpeaking(mode: .latch, takeId: "take-x")

            let actions = policy.stopSpeaking(reason: reason)
            #expect(policy.phase == .readyMuted)
            #expect(actions.contains(.stopKeepalive))
            #expect(actions.contains(.stopCapture))
            let sentClose = actions.contains(
                .sendGate(RemoteMicGate(takeId: "take-x", open: false, mode: .latch))
            )
            #expect(sentClose == shouldSendGateClose)
            if let expectedNotice {
                #expect(actions.contains(.emitNotice(expectedNotice)))
            } else {
                #expect(
                    !actions.contains {
                        if case .emitNotice = $0 { return true }
                        return false
                    })
            }
        }

        // Channel closure fails closed without trying to write to a closed DC.
        var policy = RemoteMicControllerPolicy()
        policy.channelOpened()
        policy.receiveHello(makeHello())
        policy.beginSpeaking(mode: .latch, takeId: "take-drop")
        let closeActions = policy.channelClosed()
        #expect(policy.phase == .unavailable)
        #expect(closeActions == [.stopKeepalive, .stopCapture, .emitNotice(.connectionLost)])
    }

    @Test func prADefaultInputWireFieldsRoundTripAndOmitWhenNil() throws {
        let helloWithHints = RemoteMicHello(
            driverState: .ready,
            supportsHotkey: false,
            locked: false,
            consumersActive: false,
            defaultInputIsNextingMic: true,
            defaultInputAutoSwitched: true,
            defaultInputBusy: false
        )
        let encoded = try RemoteMicFrameCodec.encode(.hello(helloWithHints))
        #expect(encoded.first == RemoteMicCapability.controlFrameTag)
        let decoded = try RemoteMicFrameCodec.decode(encoded)
        #expect(decoded == .hello(helloWithHints))

        let statusWithoutHints = RemoteMicStatus(driverState: .ready, gateState: .muted)
        let encodedBare = try RemoteMicFrameCodec.encode(.status(statusWithoutHints))
        let jsonString = String(decoding: encodedBare.dropFirst(), as: UTF8.self)
        #expect(!jsonString.contains("defaultInputIsNextingMic"))
        #expect(!jsonString.contains("defaultInputAutoSwitched"))
        #expect(!jsonString.contains("defaultInputBusy"))
        #expect(try RemoteMicFrameCodec.decode(encodedBare) == .status(statusWithoutHints))

        // Reserved 0x02 frame stays safely ignored.
        var reserved = Data([RemoteMicCapability.reservedAudioTag])
        reserved.append(contentsOf: [0x01, 0x02, 0x03])
        #expect(try RemoteMicFrameCodec.decode(reserved) == .ignored)
    }
}
