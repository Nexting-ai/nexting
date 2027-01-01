import Foundation
import Testing
import NextingRemoteProtocol

struct RemoteMicWireTests {
    @Test func setupIsVersionedAndBoundToAnExplicitEpoch() throws {
        let request = RemoteMicMessage.setup(requestId: 1, inputEpoch: 7)
        let data = try RemoteMicFrameCodec.encode(request)
        #expect(String(decoding: data.dropFirst(), as: UTF8.self)
            == #"{"inputEpoch":7,"requestId":1,"type":"mic.setup","v":1}"#)
        #expect(try RemoteMicFrameCodec.decode(data) == request)
        let result = RemoteMicMessage.setupResult(requestId: 1, result: .cancelled)
        #expect(try RemoteMicFrameCodec.decode(RemoteMicFrameCodec.encode(result)) == result)
        for json in [
            #"{"type":"mic.setup","v":1,"requestId":1}"#,
            #"{"type":"mic.setup","v":2,"requestId":1,"inputEpoch":7}"#,
            #"{"type":"mic.setup","v":1,"requestId":0,"inputEpoch":7}"#,
            #"{"type":"mic.setup","v":1,"requestId":1,"inputEpoch":9007199254740992}"#
        ] {
            #expect(throws: RemoteWireError.invalidValue) {
                try RemoteMicFrameCodec.decode(Data([1]) + Data(json.utf8))
            }
        }
    }

    @Test func goldenWireVectorsAreByteIdentical() throws {
        // 1. mic.hello (Host -> Controller)
        let hello = RemoteMicMessage.hello(
            RemoteMicHello(
                deviceName: "Nexting Mic",
                driverState: .ready,
                sampleRate: 48_000,
                channels: 1,
                supportsHotkey: true,
                locked: false,
                consumersActive: false
            )
        )
        let helloExpectedJSON =
            #"{"channels":1,"consumersActive":false,"deviceName":"Nexting Mic","driverState":"ready","locked":false,"sampleRate":48000,"supportsHotkey":true,"type":"mic.hello","v":1}"#
        let helloData = try RemoteMicFrameCodec.encode(hello)
        #expect(helloData.first == 0x01)
        #expect(String(decoding: helloData.dropFirst(), as: UTF8.self) == helloExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(helloData) == hello)

        // 2. mic.status muted (explicit null for activeTakeId & reason)
        let statusMuted = RemoteMicMessage.status(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                activeTakeId: nil,
                hotkeyHeld: false,
                locked: false,
                consumersActive: true,
                reason: nil
            )
        )
        let statusMutedExpectedJSON =
            #"{"activeTakeId":null,"consumersActive":true,"driverState":"ready","gateState":"muted","hotkeyHeld":false,"locked":false,"reason":null,"type":"mic.status","v":1}"#
        let statusMutedData = try RemoteMicFrameCodec.encode(statusMuted)
        #expect(statusMutedData.first == 0x01)
        #expect(String(decoding: statusMutedData.dropFirst(), as: UTF8.self) == statusMutedExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(statusMutedData) == statusMuted)

        // 3. mic.status streaming with reason nil
        let statusStreaming = RemoteMicMessage.status(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .streaming,
                activeTakeId: "11111111-2222-4333-8444-555555555555",
                hotkeyHeld: true,
                locked: false,
                consumersActive: true,
                reason: nil
            )
        )
        let statusStreamingExpectedJSON =
            #"{"activeTakeId":"11111111-2222-4333-8444-555555555555","consumersActive":true,"driverState":"ready","gateState":"streaming","hotkeyHeld":true,"locked":false,"reason":null,"type":"mic.status","v":1}"#
        let statusStreamingData = try RemoteMicFrameCodec.encode(statusStreaming)
        #expect(String(decoding: statusStreamingData.dropFirst(), as: UTF8.self) == statusStreamingExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(statusStreamingData) == statusStreaming)

        // 4. mic.status timeout stop reason
        let statusTimeout = RemoteMicMessage.status(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                activeTakeId: nil,
                hotkeyHeld: false,
                locked: false,
                consumersActive: false,
                reason: .keepaliveTimeout
            )
        )
        let statusTimeoutExpectedJSON =
            #"{"activeTakeId":null,"consumersActive":false,"driverState":"ready","gateState":"muted","hotkeyHeld":false,"locked":false,"reason":"keepalive_timeout","type":"mic.status","v":1}"#
        let statusTimeoutData = try RemoteMicFrameCodec.encode(statusTimeout)
        #expect(String(decoding: statusTimeoutData.dropFirst(), as: UTF8.self) == statusTimeoutExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(statusTimeoutData) == statusTimeout)

        // 5. mic.gate open with Right Option (61) hotkey
        let gateOpen = RemoteMicMessage.gate(
            RemoteMicGate(
                takeId: "11111111-2222-4333-8444-555555555555",
                open: true,
                mode: .ptt,
                inputEpoch: 7,
                hotkey: RemoteMicHotkeySpec(
                    keyCode: 61,
                    modifiers: .option,
                    mode: .hold,
                    preDelayMs: 80,
                    postDelayMs: 120
                )
            )
        )
        let gateOpenExpectedJSON =
            #"{"hotkey":{"keyCode":61,"mode":"hold","modifiers":4,"postDelayMs":120,"preDelayMs":80},"inputEpoch":7,"mode":"ptt","open":true,"takeId":"11111111-2222-4333-8444-555555555555","type":"mic.gate","v":1}"#
        let gateOpenData = try RemoteMicFrameCodec.encode(gateOpen)
        #expect(gateOpenData.first == 0x01)
        #expect(String(decoding: gateOpenData.dropFirst(), as: UTF8.self) == gateOpenExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(gateOpenData) == gateOpen)

        // 6. mic.gate close without optional fields
        let gateClose = RemoteMicMessage.gate(
            RemoteMicGate(
                takeId: "11111111-2222-4333-8444-555555555555",
                open: false,
                mode: .ptt
            )
        )
        let gateCloseExpectedJSON =
            #"{"mode":"ptt","open":false,"takeId":"11111111-2222-4333-8444-555555555555","type":"mic.gate","v":1}"#
        let gateCloseData = try RemoteMicFrameCodec.encode(gateClose)
        #expect(String(decoding: gateCloseData.dropFirst(), as: UTF8.self) == gateCloseExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(gateCloseData) == gateClose)

        // 7. mic.keepalive
        let keepalive = RemoteMicMessage.keepalive(
            RemoteMicKeepalive(takeId: "11111111-2222-4333-8444-555555555555", seq: 42)
        )
        let keepaliveExpectedJSON =
            #"{"seq":42,"takeId":"11111111-2222-4333-8444-555555555555","type":"mic.keepalive","v":1}"#
        let keepaliveData = try RemoteMicFrameCodec.encode(keepalive)
        #expect(String(decoding: keepaliveData.dropFirst(), as: UTF8.self) == keepaliveExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(keepaliveData) == keepalive)

        // 8. mic.probe
        let probeData = try RemoteMicFrameCodec.encode(.probe)
        let probeExpectedJSON = #"{"type":"mic.probe","v":1}"#
        #expect(probeData.first == 0x01)
        #expect(String(decoding: probeData.dropFirst(), as: UTF8.self) == probeExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(probeData) == .probe)

        // 9. mic.status host_muted stop reason
        let statusHostMuted = RemoteMicMessage.status(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                activeTakeId: nil,
                hotkeyHeld: false,
                locked: false,
                consumersActive: true,
                reason: .hostMuted
            )
        )
        let statusHostMutedExpectedJSON =
            #"{"activeTakeId":null,"consumersActive":true,"driverState":"ready","gateState":"muted","hotkeyHeld":false,"locked":false,"reason":"host_muted","type":"mic.status","v":1}"#
        let statusHostMutedData = try RemoteMicFrameCodec.encode(statusHostMuted)
        #expect(String(decoding: statusHostMutedData.dropFirst(), as: UTF8.self) == statusHostMutedExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(statusHostMutedData) == statusHostMuted)
    }

    @Test func micOnlyCapabilityAndPublishedPhaseRoundTrip() throws {
        #expect(RemoteMicCapability.micOnlySession == "session.micOnly.v1")
        #expect(!RemoteMicCapability.hostSupportsMicOnlySession(hostFeatures: nil))
        #expect(!RemoteMicCapability.hostSupportsMicOnlySession(hostFeatures: ["mic.input.v1"]))
        #expect(!RemoteMicCapability.hostSupportsMicOnlySession(hostFeatures: ["session.micOnly.v1"]))
        #expect(
            RemoteMicCapability.hostSupportsMicOnlySession(
                hostFeatures: ["session.micOnly.v1", "mic.input.v1"]
            )
        )

        let published = RemoteHostPublishedStatus(
            phase: .remoteMic,
            controllerId: "linux-1",
            controllerName: "Linux PC",
            controlReady: true,
            hostId: "host-1",
            remoteMicActive: true
        )
        let encoded = try RemoteHostStatusFilePolicy.encode(published)
        #expect(String(decoding: encoded, as: UTF8.self).contains(#""phase":"remoteMic""#))
        #expect(try RemoteHostStatusFilePolicy.decode(encoded) == published)
    }

    @Test func reserved0x02AndUnknownTypesAreSafelyIgnored() throws {
        // 0x02 reserved Opus audio frame (even with arbitrary binary bytes)
        let audioFrame = Data([0x02, 0xFF, 0x00, 0x12, 0x34, 0x56])
        #expect(try RemoteMicFrameCodec.decode(audioFrame) == .ignored)

        // Unknown JSON type with 0x01 prefix
        let unknownType = Data([0x01]) + Data(#"{"type":"mic.future.v2","v":2,"extra":true}"#.utf8)
        #expect(try RemoteMicFrameCodec.decode(unknownType) == .ignored)
    }

    @Test func rejectsOversizedOrMalformedFrames() {
        #expect(throws: RemoteWireError.invalidValue) {
            try RemoteMicFrameCodec.decode(Data())
        }
        #expect(throws: RemoteWireError.invalidValue) {
            try RemoteMicFrameCodec.decode(Data([0x03, 0x7B, 0x7D]))
        }

        // > 16 KiB frame rejected
        let bigPayload = Data([0x01]) + Data(repeating: 0x20, count: 16 * 1_024)
        #expect(throws: RemoteWireError.messageTooLarge) {
            try RemoteMicFrameCodec.decode(bigPayload)
        }

        // Wrong protocol version on known type
        let badVersion = Data([0x01]) + Data(#"{"type":"mic.probe","v":2}"#.utf8)
        #expect(throws: RemoteWireError.invalidValue) {
            try RemoteMicFrameCodec.decode(badVersion)
        }

        // Out-of-range keyCode (> 127)
        let badKey =
            Data([0x01])
            + Data(
                #"{"type":"mic.gate","v":1,"takeId":"t1","open":true,"mode":"ptt","hotkey":{"keyCode":200,"modifiers":0,"mode":"hold","preDelayMs":0,"postDelayMs":0}}"#
                    .utf8
            )
        #expect(throws: RemoteWireError.invalidValue) {
            try RemoteMicFrameCodec.decode(badKey)
        }
    }

    @Test func clampsDelaysAndChecksDangerousHotkeys() throws {
        let clamped = RemoteMicHotkeySpec(
            keyCode: 63,
            modifiers: .function,
            mode: .hold,
            preDelayMs: 9_999,
            postDelayMs: -50
        )
        #expect(clamped.preDelayMs == 500)
        #expect(clamped.postDelayMs == 0)
        #expect(clamped.isModifierOnlyKey)
        #expect(!clamped.isDangerous)

        // Over-limit wire delays clamp on decode
        let wire =
            Data([0x01])
            + Data(
                #"{"type":"mic.gate","v":1,"takeId":"t1","open":true,"mode":"ptt","hotkey":{"keyCode":61,"modifiers":4,"mode":"hold","preDelayMs":900,"postDelayMs":1500}}"#
                    .utf8
            )
        let decoded = try RemoteMicFrameCodec.decode(wire)
        guard case .gate(let gate) = decoded, let hotkey = gate.hotkey else {
            Issue.record("Expected gate with hotkey")
            return
        }
        #expect(hotkey.preDelayMs == 500)
        #expect(hotkey.postDelayMs == 800)

        // Dangerous hotkey blocklist: Cmd+Q, Cmd+Shift+Q, Ctrl+Cmd+Q, Cmd+Opt+Esc
        #expect(RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 12, modifiers: [.command]))
        #expect(RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 12, modifiers: [.command, .shift]))
        #expect(RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 12, modifiers: [.control, .command]))
        #expect(RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 53, modifiers: [.command, .option]))

        // Allowed chords: Right Option (61), Fn (63), Opt+Space (49), Ctrl+Q (12 without Cmd), Esc alone (53)
        #expect(!RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 61, modifiers: [.option]))
        #expect(!RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 63, modifiers: [.function]))
        #expect(!RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 49, modifiers: [.option]))
        #expect(!RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 12, modifiers: [.control]))
        #expect(!RemoteMicHotkeySpec.isDangerousHotkey(keyCode: 53, modifiers: [.option]))
    }

    @Test func acceptsOmittedOptionalStatusFields() throws {
        // Decoder tolerates both explicit null and omitted optional fields
        let omittedStatus =
            Data([0x01])
            + Data(
                #"{"type":"mic.status","v":1,"driverState":"ready","gateState":"muted","hotkeyHeld":false,"locked":false,"consumersActive":false}"#
                    .utf8
            )
        let decoded = try RemoteMicFrameCodec.decode(omittedStatus)
        #expect(
            decoded
                == .status(
                    RemoteMicStatus(
                        driverState: .ready,
                        gateState: .muted,
                        activeTakeId: nil,
                        hotkeyHeld: false,
                        locked: false,
                        consumersActive: false,
                        reason: nil
                    )
                )
        )
    }

    @Test func goldenVectorsWithOptionalDefaultInputHintsRoundTrip() throws {
        // 10. mic.hello with optional default-input hints (auto-switched)
        let helloWithHints = RemoteMicMessage.hello(
            RemoteMicHello(
                deviceName: "Nexting Mic",
                driverState: .ready,
                sampleRate: 48_000,
                channels: 1,
                supportsHotkey: true,
                locked: false,
                consumersActive: false,
                defaultInputIsNextingMic: true,
                defaultInputAutoSwitched: true,
                defaultInputBusy: false
            )
        )
        let helloExpectedJSON =
            #"{"channels":1,"consumersActive":false,"defaultInputAutoSwitched":true,"defaultInputBusy":false,"defaultInputIsNextingMic":true,"deviceName":"Nexting Mic","driverState":"ready","locked":false,"sampleRate":48000,"supportsHotkey":true,"type":"mic.hello","v":1}"#
        let helloData = try RemoteMicFrameCodec.encode(helloWithHints)
        #expect(helloData.first == 0x01)
        #expect(String(decoding: helloData.dropFirst(), as: UTF8.self) == helloExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(helloData) == helloWithHints)

        // 11. mic.status with optional default-input hints (busy -> not switched)
        let statusWithHints = RemoteMicMessage.status(
            RemoteMicStatus(
                driverState: .ready,
                gateState: .muted,
                activeTakeId: nil,
                hotkeyHeld: false,
                locked: false,
                consumersActive: false,
                reason: nil,
                defaultInputIsNextingMic: false,
                defaultInputAutoSwitched: false,
                defaultInputBusy: true
            )
        )
        let statusExpectedJSON =
            #"{"activeTakeId":null,"consumersActive":false,"defaultInputAutoSwitched":false,"defaultInputBusy":true,"defaultInputIsNextingMic":false,"driverState":"ready","gateState":"muted","hotkeyHeld":false,"locked":false,"reason":null,"type":"mic.status","v":1}"#
        let statusData = try RemoteMicFrameCodec.encode(statusWithHints)
        #expect(statusData.first == 0x01)
        #expect(String(decoding: statusData.dropFirst(), as: UTF8.self) == statusExpectedJSON)
        #expect(try RemoteMicFrameCodec.decode(statusData) == statusWithHints)
    }
}
