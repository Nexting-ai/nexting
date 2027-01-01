import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol

/// The one ICE policy shared by the remote-desktop peer and the Nexting
/// Network data-only peer. A TURN or timeout fix made here reaches both.
/// Only the transport policy (relay-only) differs per caller; VPN adapter
/// eligibility is a factory option and stays owned by each engine.
enum WebRTCIceConfiguration {
    static func make(iceServers: [RemoteICEServer], relayOnly: Bool) -> LKRTCConfiguration {
        let configuration = LKRTCConfiguration()
        configuration.sdpSemantics = .unifiedPlan
        configuration.iceTransportPolicy = relayOnly ? .relay : .all
        configuration.continualGatheringPolicy = .gatherContinually
        configuration.bundlePolicy = .maxBundle
        configuration.rtcpMuxPolicy = .require
        configuration.tcpCandidatePolicy = .enabled
        configuration.iceCandidatePoolSize = Int32(
            WebRTCIcePolicy.candidatePoolSize
        )
        configuration.shouldPruneTurnPorts = WebRTCIcePolicy.pruneTurnPorts
        configuration.shouldPresumeWritableWhenFullyRelayed =
            WebRTCIcePolicy.presumeWritableWhenFullyRelayed
        configuration.enableDscp = WebRTCIcePolicy.enableDscp
        configuration.enableIceGatheringOnAnyAddressPorts = true
        configuration.iceConnectionReceivingTimeout = WebRTCIcePolicy.receivingTimeoutMilliseconds
        configuration.iceUnwritableTimeout = NSNumber(value: WebRTCIcePolicy.unwritableTimeoutMilliseconds)
        configuration.iceUnwritableMinChecks = NSNumber(value: WebRTCIcePolicy.unwritableMinimumChecks)
        configuration.iceServers = RemoteIceServerPolicy.connectionServers(iceServers).map {
            LKRTCIceServer(
                urlStrings: $0.urls,
                username: $0.username,
                credential: $0.credential
            )
        }
        return configuration
    }
}
