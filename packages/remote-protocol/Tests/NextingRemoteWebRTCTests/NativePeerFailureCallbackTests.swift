import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

/// Replay the installed native callback sequence, including the restart that
/// reports peer=connecting but never reports ICE=checking again.
@Test
func nativeFailedRoundsRemainObservableWithoutAnotherIceCheckingCallback() async throws {
    LKRTCInitializeSSL()
    let relay = NativeEventRelay()
    let (events, continuation) = AsyncStream<WebRTCPeerEngineEvent>.makeStream()
    relay.setHandler { continuation.yield($0) }
    let generation = RemoteConnectionGeneration(rawValue: "failed-round-regression")
    let delegate = NativePeerDelegate(
        relay: relay, frameSink: WebRTCFrameSink { _ in }, generation: generation,
        connectionStateHandler: { _, _ in }, diagnosticHandler: { _ in }
    )
    let factory = LKRTCPeerConnectionFactory()
    let connection = try #require(factory.peerConnection(
        with: LKRTCConfiguration(), constraints: LKRTCMediaConstraints(
            mandatoryConstraints: nil, optionalConstraints: nil), delegate: nil
    ))
    defer { connection.close(); continuation.finish() }

    delegate.peerConnection(connection, didChange: LKRTCIceConnectionState.checking)
    delegate.peerConnection(connection, didChange: LKRTCIceConnectionState.failed)
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.failed)
    // A transient state is not a new attempt and must not re-arm failure.
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.disconnected)
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.failed)

    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.connecting)
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.failed)
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.failed)

    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.connecting)
    delegate.peerConnection(connection, didChange: LKRTCIceConnectionState.checking)
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.failed)
    delegate.peerConnection(connection, didChange: LKRTCIceConnectionState.failed)
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.closed)

    // Closed is an ordered relay barrier: no sleep and no time-based success.
    var failures = 0
    for await event in events {
        switch event {
        case .recoveryRequired(let eventGeneration, let code):
            #expect(eventGeneration == generation)
            #expect(code == "webrtc_peer_failed")
            failures += 1
        case .peerFailure(_, let code):
            #expect(code == "webrtc_peer_closed")
            #expect(failures == 3)
            return
        default:
            Issue.record("Failure callback replay unexpectedly published readiness")
        }
    }
    Issue.record("Missing terminal callback")
}

@Test
func cellularCandidateAdvertisementsFollowCurrentInterface() async throws {
    LKRTCInitializeSSL()
    let relay = NativeEventRelay()
    let cellular = RemoteCellularNetworkState()
    cellular.update(usesCellular: true)
    let (events, continuation) = AsyncStream<WebRTCPeerEngineEvent>.makeStream()
    relay.setHandler { continuation.yield($0) }
    let generation = RemoteConnectionGeneration(rawValue: "cellular-candidates")
    let delegate = NativePeerDelegate(
        relay: relay, frameSink: WebRTCFrameSink { _ in }, generation: generation,
        cellularNetworkState: cellular,
        connectionStateHandler: { _, _ in }, diagnosticHandler: { _ in }
    )
    let factory = LKRTCPeerConnectionFactory()
    let connection = try #require(factory.peerConnection(
        with: LKRTCConfiguration(), constraints: LKRTCMediaConstraints(
            mandatoryConstraints: nil, optionalConstraints: nil), delegate: nil
    ))
    defer { connection.close(); continuation.finish() }
    let direct = "candidate:1 1 udp 1 192.0.2.1 50000 typ srflx raddr 10.0.0.1 rport 50000"
    let relayed = "candidate:2 1 udp 1 192.0.2.2 50001 typ relay raddr 10.0.0.1 rport 50000"
    delegate.peerConnection(connection, didGenerate: .init(sdp: direct, sdpMLineIndex: 0, sdpMid: "0"))
    delegate.peerConnection(connection, didGenerate: .init(sdp: relayed, sdpMLineIndex: 0, sdpMid: "0"))
    cellular.update(usesCellular: false)
    delegate.peerConnection(connection, didGenerate: .init(sdp: direct, sdpMLineIndex: 0, sdpMid: "0"))
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.closed)
    var advertised: [String] = []
    for await event in events {
        if case .localCandidate(_, let candidate) = event { advertised.append(candidate.candidate) }
        if case .peerFailure = event { break }
    }
    #expect(advertised == [relayed, direct])
}

@Test
func cellularGatheringSummaryCountsOnlyAdmittedRelayCandidatesAndPooledSdpLines() async throws {
    LKRTCInitializeSSL()
    let relay = NativeEventRelay()
    let cellular = RemoteCellularNetworkState()
    cellular.update(usesCellular: true)
    let (events, continuation) = AsyncStream<WebRTCPeerEngineEvent>.makeStream()
    relay.setHandler { continuation.yield($0) }
    let generation = RemoteConnectionGeneration(rawValue: "cellular-gathering-summary")
    let delegate = NativePeerDelegate(
        relay: relay, frameSink: WebRTCFrameSink { _ in }, generation: generation,
        cellularNetworkState: cellular, configuredRelayServers: true,
        connectionStateHandler: { _, _ in }, diagnosticHandler: { _ in }
    )
    let factory = LKRTCPeerConnectionFactory()
    let connection = try #require(factory.peerConnection(
        with: LKRTCConfiguration(), constraints: LKRTCMediaConstraints(
            mandatoryConstraints: nil, optionalConstraints: nil), delegate: nil
    ))
    defer { delegate.closeAll(); connection.close(); continuation.finish() }

    // Direct srflx candidate is filtered out on cellular; localAdmittedCount remains 0.
    let direct = "candidate:1 1 udp 1 192.0.2.1 50000 typ srflx raddr 10.0.0.1 rport 50000"
    delegate.peerConnection(connection, didGenerate: .init(sdp: direct, sdpMLineIndex: 0, sdpMid: "0"))
    delegate.peerConnection(connection, didChange: LKRTCIceGatheringState.complete)

    // After ICE restart, a pooled relay candidate embedded in SDP is counted.
    delegate.resetGatheringRound()
    delegate.noteLocalDescriptionSDP(
        "v=0\r\na=candidate:2 1 udp 1 198.51.100.9 54000 typ relay raddr 10.0.0.1 rport 50000\r\n"
    )
    delegate.peerConnection(connection, didChange: LKRTCIceGatheringState.complete)
    delegate.peerConnection(connection, didChange: LKRTCPeerConnectionState.closed)

    var summaries: [RemoteIceGatheringSummary] = []
    for await event in events {
        if case .iceGatheringSummary(_, let summary) = event { summaries.append(summary) }
        if case .peerFailure = event { break }
    }
    #expect(summaries.count == 2)
    #expect(summaries[0] == .init(
        relayOnly: true,
        configuredRelayServers: true,
        gatheringComplete: true,
        localAdmittedCount: 0,
        localRelayCount: 0,
        candidateErrorCount: 0,
        elapsedSeconds: 0
    ))
    #expect(summaries[1].localAdmittedCount == 1)
    #expect(summaries[1].localRelayCount == 1)
}
