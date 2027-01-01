import AVFoundation
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private actor RemoteMicMockEngine: WebRTCPeerEngine {
    private(set) var addedVideoTransceivers = 0
    private(set) var addedAudioTransceivers = 0
    private(set) var addedRemoteMicTransceiver = 0
    private(set) var openedChannels: [WebRTCDataChannelPolicy] = []
    private(set) var sentFrames: [(channel: String, data: Data)] = []
    private(set) var closedChannels: [String] = []
    private(set) var remoteMicActiveStates: [Bool] = []
    private var failRemoteMicTransceiver = false
    private var failMicDataChannel = false
    private var failRemoteMicActivate = false

    func setFailures(transceiver: Bool = false, channel: Bool = false, activate: Bool = false) {
        failRemoteMicTransceiver = transceiver
        failMicDataChannel = channel
        failRemoteMicActivate = activate
    }

    func setEventHandler(_ handler: @escaping WebRTCPeerEngineEventHandler) async {}
    func configure(iceServers: [RemoteICEServer], generation: RemoteConnectionGeneration) async throws {}
    func addVideoTransceiver(direction: WebRTCVideoDirection) async throws {
        addedVideoTransceivers += 1
    }
    func addAudioTransceiver(direction: WebRTCVideoDirection) async throws {
        addedAudioTransceivers += 1
    }
    func addRemoteMicTransceiver() async throws {
        if failRemoteMicTransceiver {
            throw RemoteTransportError.adapterUnavailable
        }
        addedRemoteMicTransceiver += 1
    }
    func setRemoteMicActive(_ active: Bool) async throws {
        if active && failRemoteMicActivate {
            throw RemoteTransportError.adapterUnavailable
        }
        remoteMicActiveStates.append(active)
    }
    func openDataChannel(_ policy: WebRTCDataChannelPolicy) async throws {
        if failMicDataChannel && policy.label == WebRTCPeer.micChannelLabel {
            throw RemoteTransportError.adapterUnavailable
        }
        openedChannels.append(policy)
    }
    func makeDescription(type: RemoteSDPType) async throws -> RemoteSessionDescription {
        .init(type: type, sdp: "v=0\r\na=fingerprint:sha-256 owned")
    }
    func setRemoteDescription(_ description: RemoteSessionDescription) async throws {}
    func addRemoteCandidate(_ candidate: RemoteICECandidate) async throws {}
    func restartIce() async throws {}
    func send(_ data: Data, channel: String) async throws {
        sentFrames.append((channel, data))
    }
    func closeDataChannel(_ label: String) async {
        closedChannels.append(label)
    }
    func close() async {}
}

private actor MicEventRecorder {
    private(set) var events: [RemoteTransportEvent] = []
    func record(_ event: RemoteTransportEvent) { events.append(event) }
}

@Suite(.serialized)
struct WebRTCRemoteMicPeerTests {
    @Test func hostAddsRemoteMicTransceiverAndReliableOrderedChannelWhenConfigured() async throws {
        let generation = RemoteConnectionGeneration(rawValue: "mic-gen-1")
        let engine = RemoteMicMockEngine()
        let recorder = MicEventRecorder()
        let peer = WebRTCPeer(engine: engine) { await recorder.record($0) }

        try await peer.connect(
            RemoteTransportConfiguration(
                sessionId: "sess-1",
                role: .host,
                generation: generation,
                iceServers: [],
                opensFileChannel: false,
                sendsMedia: true,
                opensMicChannel: true,
                receivesRemoteMic: true
            )
        )

        #expect(await engine.addedRemoteMicTransceiver == 1)
        let channels = await engine.openedChannels
        let micPolicy = try #require(channels.first { $0.label == RemoteMicCapability.channelLabel })
        #expect(micPolicy.ordered == true)
        #expect(micPolicy.maximumRetransmits == nil)

        // Before channel opens, sendMicFrame fails closed
        let probe = try RemoteMicFrameCodec.encode(.probe)
        await #expect(throws: RemoteTransportError.closed) {
            try await peer.sendMicFrame(probe)
        }

        // Opening remote-mic emits micChannelOpened and enables sendMicFrame + micFrame delivery
        _ = await peer.handle(
            .dataChannelState(generation: generation, label: WebRTCPeer.micChannelLabel, isOpen: true))
        try await peer.sendMicFrame(probe)
        #expect(await engine.sentFrames.last?.channel == WebRTCPeer.micChannelLabel)
        #expect(await engine.sentFrames.last?.data == probe)

        _ = await peer.handle(.receivedInput(generation: generation, data: probe, channel: WebRTCPeer.micChannelLabel))
        // Closing remote-mic emits micChannelClosed without terminating peer
        _ = await peer.handle(
            .dataChannelState(generation: generation, label: WebRTCPeer.micChannelLabel, isOpen: false))

        let events = await recorder.events
        #expect(events.contains { $0.kind == .micChannelOpened })
        #expect(events.contains { $0.kind == .micFrame && $0.micFrame == probe })
        #expect(events.contains { $0.kind == .micChannelClosed })
        #expect(!events.contains { $0.kind == .error })

        await peer.close()
        #expect(await engine.closedChannels.contains(WebRTCPeer.micChannelLabel))
    }

    @Test func remoteMicSetupFailuresNeverBlockVideoOrControlConnect() async throws {
        let generation = RemoteConnectionGeneration(rawValue: "mic-gen-failopen")
        let engine = RemoteMicMockEngine()
        await engine.setFailures(transceiver: true, channel: true)
        let recorder = MicEventRecorder()
        let peer = WebRTCPeer(engine: engine) { await recorder.record($0) }

        try await peer.connect(
            RemoteTransportConfiguration(
                sessionId: "sess-2",
                role: .host,
                generation: generation,
                iceServers: [],
                opensFileChannel: false,
                sendsMedia: true,
                opensMicChannel: true,
                receivesRemoteMic: true
            )
        )

        let events = await recorder.events
        #expect(events.contains { $0.kind == .localDescription && $0.description?.type == .offer })
        #expect(!events.contains { $0.kind == .error })
        await peer.close()
    }

    @Test func recvOnlyAudioMidParserIsolatesRemoteMicFromSystemAudio() {
        let sdp = [
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96",
            "a=mid:0",
            "a=sendonly",
            "m=audio 9 UDP/TLS/RTP/SAVPF 111",
            "a=mid:1",
            "a=sendonly",
            "m=audio 9 UDP/TLS/RTP/SAVPF 111",
            "a=mid:2",
            "a=recvonly",
            "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
            "a=mid:3",
        ].joined(separator: "\r\n")

        #expect(NativeWebRTCEngine.recvOnlyAudioMids(in: sdp) == ["2"])
    }

    @Test func micOnlyPeerSkipsVideoAndSystemAudioWhileOpeningMicChannelAndRecvOnlyTransceiver() async throws {
        let generation = RemoteConnectionGeneration(rawValue: "mic-only-gen-1")
        let engine = RemoteMicMockEngine()
        let recorder = MicEventRecorder()
        let peer = WebRTCPeer(engine: engine) { await recorder.record($0) }

        try await peer.connect(
            RemoteTransportConfiguration(
                sessionId: "sess-mic-only",
                role: .host,
                generation: generation,
                iceServers: [],
                opensFileChannel: false,
                sendsMedia: false,
                opensMicChannel: true,
                receivesRemoteMic: true
            )
        )

        #expect(await engine.addedVideoTransceivers == 0)
        #expect(await engine.addedAudioTransceivers == 0)
        #expect(await engine.addedRemoteMicTransceiver == 1)

        let labels = Set(await engine.openedChannels.map(\.label))
        #expect(labels == [WebRTCPeer.controlChannelLabel, WebRTCPeer.motionChannelLabel, WebRTCPeer.micChannelLabel])
        #expect(!labels.contains(WebRTCPeer.agentChannelLabel))
        #expect(!labels.contains(WebRTCPeer.wallpaperChannelLabel))
        #expect(!labels.contains(WebRTCPeer.clipboardChannelLabel))
        #expect(!labels.contains(WebRTCPeer.fileChannelLabel))

        let events = await recorder.events
        #expect(events.contains { $0.kind == .localDescription && $0.description?.type == .offer })
        await peer.close()
    }

    @Test func micOnlyControllerSkipsMediaTransceiversTracksMicCaptureAndForwardsInterruptions() async throws {
        let generation = RemoteConnectionGeneration(rawValue: "mic-only-ctrl-1")
        let engine = RemoteMicMockEngine()
        let recorder = MicEventRecorder()
        let peer = WebRTCPeer(engine: engine) { await recorder.record($0) }

        try await peer.connect(
            RemoteTransportConfiguration(
                sessionId: "sess-mic-ctrl",
                role: .controller,
                generation: generation,
                iceServers: [],
                opensFileChannel: false,
                sendsMedia: false,
                opensMicChannel: false,
                receivesRemoteMic: false,
                sendsRemoteMic: true
            )
        )

        #expect(await engine.addedVideoTransceivers == 0)
        #expect(await engine.addedAudioTransceivers == 0)

        try await peer.setRemoteMicActive(true)
        #expect(await engine.remoteMicActiveStates == [true])

        _ = await peer.handle(.remoteMicInterrupted(generation: generation, reason: "headset_disconnected"))
        let events = await recorder.events
        #expect(
            events.contains {
                $0.kind == .micCaptureInterrupted && $0.errorCode == "headset_disconnected"
            }
        )

        // Closing peer unconditionally deactivates remote mic capture.
        await peer.close()
        #expect(await engine.remoteMicActiveStates == [true, false])
    }

    @Test func nativeControllerWithSendsRemoteMicAnswersRecvOnlyAsSendOnlyWithNilTrack() async throws {
        let hostGen = RemoteConnectionGeneration(rawValue: "native-mic-host-1")
        let ctrlGen = RemoteConnectionGeneration(rawValue: "native-mic-ctrl-1")
        let hostEngine = NativeWebRTCEngine(sendsSystemAudio: false, receivesRemoteMic: true)
        let ctrlEngine = NativeWebRTCEngine(sendsRemoteMic: true)
        defer {
            Task {
                await hostEngine.close()
                await ctrlEngine.close()
            }
        }

        try await hostEngine.configure(iceServers: [], generation: hostGen)
        try await hostEngine.addRemoteMicTransceiver()
        try await hostEngine.openDataChannel(
            .init(label: WebRTCPeer.controlChannelLabel, ordered: true, maximumRetransmits: nil)
        )
        try await hostEngine.openDataChannel(
            .init(label: WebRTCPeer.micChannelLabel, ordered: true, maximumRetransmits: nil)
        )
        let offer = try await hostEngine.makeDescription(type: .offer)
        let recvOnlyMids = NativeWebRTCEngine.recvOnlyAudioMids(in: offer.sdp)
        #expect(recvOnlyMids.count == 1)

        try await ctrlEngine.configure(iceServers: [], generation: ctrlGen)
        try await ctrlEngine.setRemoteDescription(offer)
        let answer = try await ctrlEngine.makeDescription(type: .answer)

        // Controller answers the host's recvonly audio m-line as sendonly (zero renegotiation needed
        // later when PTT attaches a live mic track) while leaving capture inactive while muted.
        #expect(answer.sdp.contains("m=audio "))
        #expect(answer.sdp.contains("a=sendonly"))
        #expect(!answer.sdp.contains("a=recvonly"))

        // Deactivating while already muted is a clean no-op.
        try await ctrlEngine.setRemoteMicActive(false)
        await hostEngine.close()
        await ctrlEngine.close()
    }

    @Test func micOnlyEngineConnectsWithRemoteMicChannelOnlyAndDeliversDeferredMultiTakeAudio() async throws {
        let hostGen = RemoteConnectionGeneration(rawValue: "mic-deferred-host-1")
        let ctrlGen = RemoteConnectionGeneration(rawValue: "mic-deferred-ctrl-1")
        let hostEngine = NativeWebRTCEngine(
            sendsSystemAudio: false,
            receivesRemoteMic: true,
            requiredDataChannels: [WebRTCPeer.micChannelLabel]
        )
        let ctrlEngine = NativeWebRTCEngine(
            sendsRemoteMic: true,
            manualRemoteMicForTesting: true,
            requiredDataChannels: [WebRTCPeer.micChannelLabel],
            diagnosticJournal: WebRTCIceDiagnosticJournal()
        )
        actor StateBox {
            var ctrlConnected = false
            var ctrlMicOpen = false
            func markConnected() { ctrlConnected = true }
            func markMicOpen() { ctrlMicOpen = true }
        }
        let state = StateBox()
        await hostEngine.setEventHandler { event in
            if case .localCandidate(_, let candidate) = event {
                try? await ctrlEngine.addRemoteCandidate(candidate)
            }
        }
        await ctrlEngine.setEventHandler { event in
            switch event {
            case .localCandidate(_, let candidate):
                try? await hostEngine.addRemoteCandidate(candidate)
            case .connected:
                await state.markConnected()
            case .dataChannelState(_, let label, let isOpen)
            where label == WebRTCPeer.micChannelLabel && isOpen:
                await state.markMicOpen()
            default:
                break
            }
        }

        let toneTask = Task.detached {
            #if os(macOS)
                guard let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1),
                    let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480),
                    let samples = pcm.floatChannelData?[0]
                else { return }
                pcm.frameLength = 480
                var phase = 0.0
                while !Task.isCancelled {
                    for index in 0..<480 {
                        samples[index] = Float(0.08 * sin(phase))
                        phase += 2 * .pi * 440.0 / 48_000.0
                    }
                    ctrlEngine.systemAudioSource.push(pcm)
                    try? await Task.sleep(for: .milliseconds(10))
                }
            #endif
        }
        defer { toneTask.cancel() }

        do {
            try await hostEngine.configure(iceServers: [], generation: hostGen)
            try await hostEngine.addRemoteMicTransceiver()
            // Standalone micOnly host opens ONLY `remote-mic` (no `control` or `motion`).
            try await hostEngine.openDataChannel(
                .init(label: WebRTCPeer.micChannelLabel, ordered: true, maximumRetransmits: nil)
            )
            let offer = try await hostEngine.makeDescription(type: .offer)

            try await ctrlEngine.configure(iceServers: [], generation: ctrlGen)
            try await ctrlEngine.setRemoteDescription(offer)
            let answer = try await ctrlEngine.makeDescription(type: .answer)
            try await hostEngine.setRemoteDescription(answer)

            var connected = false
            for _ in 0..<250 {
                let isConnected = await state.ctrlConnected
                let isMicOpen = await state.ctrlMicOpen
                if isConnected && isMicOpen {
                    connected = true
                    break
                }
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(connected, "micOnly engine must emit .connected with only remote-mic channel open")

            // Take #1: deferred track attach after track==nil SDP answer must start recording and deliver PCM.
            try await ctrlEngine.setRemoteMicActive(true)
            #expect(await ctrlEngine.isAudioRecordingActive)
            var take1Delivered = false
            for _ in 0..<200 {
                if hostEngine.remoteMicSink.stats.nonSilentCallbacks >= 10 {
                    take1Delivered = true
                    break
                }
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(take1Delivered, "Take #1 must deliver non-silent PCM after deferred track attach")

            // Mute: must stop recording cleanly.
            try await ctrlEngine.setRemoteMicActive(false)
            #expect(await !ctrlEngine.isAudioRecordingActive)
            try await Task.sleep(for: .milliseconds(120))
            let baselineAfterMute = hostEngine.remoteMicSink.stats.nonSilentCallbacks

            // Take #2: re-activating after stopRecording() must restart recording and deliver PCM again.
            try await ctrlEngine.setRemoteMicActive(true)
            #expect(await ctrlEngine.isAudioRecordingActive)
            var take2Delivered = false
            for _ in 0..<200 {
                if hostEngine.remoteMicSink.stats.nonSilentCallbacks >= baselineAfterMute + 10 {
                    take2Delivered = true
                    break
                }
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(take2Delivered, "Take #2 after stopRecording() must deliver non-silent PCM")

            try await ctrlEngine.setRemoteMicActive(false)
            #expect(await !ctrlEngine.isAudioRecordingActive)
            toneTask.cancel()
            await hostEngine.close()
            await ctrlEngine.close()
        } catch {
            toneTask.cancel()
            await hostEngine.close()
            await ctrlEngine.close()
            throw error
        }
    }

    @Test func screenEngineRequiresControlAndMotionChannelsForConnected() async throws {
        let hostGen = RemoteConnectionGeneration(rawValue: "screen-strict-host-1")
        let ctrlGen = RemoteConnectionGeneration(rawValue: "screen-strict-ctrl-1")
        let hostEngine = NativeWebRTCEngine(
            sendsSystemAudio: false,
            receivesRemoteMic: true,
            requiredDataChannels: [WebRTCPeer.micChannelLabel]
        )
        // Default requiredDataChannels for .screen stays ["control", "motion"].
        let ctrlEngine = NativeWebRTCEngine(sendsRemoteMic: true)
        actor StateBox {
            var ctrlConnected = false
            var ctrlMicOpen = false
            func markConnected() { ctrlConnected = true }
            func markMicOpen() { ctrlMicOpen = true }
        }
        let state = StateBox()
        await hostEngine.setEventHandler { event in
            if case .localCandidate(_, let candidate) = event {
                try? await ctrlEngine.addRemoteCandidate(candidate)
            }
        }
        await ctrlEngine.setEventHandler { event in
            switch event {
            case .localCandidate(_, let candidate):
                try? await hostEngine.addRemoteCandidate(candidate)
            case .connected:
                await state.markConnected()
            case .dataChannelState(_, let label, let isOpen)
            where label == WebRTCPeer.micChannelLabel && isOpen:
                await state.markMicOpen()
            default:
                break
            }
        }

        do {
            try await hostEngine.configure(iceServers: [], generation: hostGen)
            try await hostEngine.addRemoteMicTransceiver()
            try await hostEngine.openDataChannel(
                .init(label: WebRTCPeer.micChannelLabel, ordered: true, maximumRetransmits: nil)
            )
            let offer = try await hostEngine.makeDescription(type: .offer)
            try await ctrlEngine.configure(iceServers: [], generation: ctrlGen)
            try await ctrlEngine.setRemoteDescription(offer)
            let answer = try await ctrlEngine.makeDescription(type: .answer)
            try await hostEngine.setRemoteDescription(answer)

            var micOpened = false
            for _ in 0..<250 {
                if await state.ctrlMicOpen {
                    micOpened = true
                    break
                }
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(micOpened)
            try await Task.sleep(for: .milliseconds(250))
            #expect(await !state.ctrlConnected, ".screen engine must still require control+motion for .connected")
            await hostEngine.close()
            await ctrlEngine.close()
        } catch {
            await hostEngine.close()
            await ctrlEngine.close()
            throw error
        }
    }
}
