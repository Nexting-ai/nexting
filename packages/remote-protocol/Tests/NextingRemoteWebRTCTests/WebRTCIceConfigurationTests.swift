import LiveKitWebRTC
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

@Suite struct WebRTCIceConfigurationTests {
    @Test func keepsTheRemoteDesktopIcePolicy() {
        let c = WebRTCIceConfiguration.make(iceServers: [RemoteICEServer(urls: ["stun:stun.example:3478"], username: nil, credential: nil)], relayOnly: false)
        #expect(c.sdpSemantics == .unifiedPlan)
        #expect(c.iceTransportPolicy == .all)
        #expect(c.continualGatheringPolicy == .gatherContinually)
        #expect(c.bundlePolicy == .maxBundle)
        #expect(c.rtcpMuxPolicy == .require)
        #expect(c.tcpCandidatePolicy == .enabled)
        #expect(c.iceCandidatePoolSize == Int32(WebRTCIcePolicy.candidatePoolSize))
        #expect(c.iceCandidatePoolSize == 1)
        #expect(c.shouldPruneTurnPorts == false)
        #expect(c.shouldPresumeWritableWhenFullyRelayed == false)
        #expect(c.iceConnectionReceivingTimeout == 1500)
        #expect(c.iceUnwritableTimeout?.intValue == 2000)
        #expect(c.iceUnwritableMinChecks?.intValue == 3)
        #expect(c.iceServers.count == 1)
    }

    @Test func relayOnlyIsTheOnlyPolicySwitch() {
        #expect(WebRTCIceConfiguration.make(iceServers: [], relayOnly: true).iceTransportPolicy == .relay)
    }

    @Test func turnWithoutCredentialsIsDroppedLikeTheRemoteDesktopPath() {
        let c = WebRTCIceConfiguration.make(iceServers: [RemoteICEServer(urls: ["stun:s.example:3478", "turn:t.example:3478"], username: nil, credential: nil)], relayOnly: false)
        #expect(c.iceServers.flatMap(\.urlStrings).allSatisfy { !$0.hasPrefix("turn:") })
    }
}
