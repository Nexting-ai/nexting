import NextingRemoteProtocol
import Testing

@testable import NextingRemoteWebRTC

@Test(arguments: [150.0, 300.0, 350.0, 499.0])
func relayBaselineRoundTripsAreNotDelayLimited(_ rtt: Double) {
    #expect(!WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: rtt, path: .relay))
    #expect(!WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: rtt, path: .tcpFallback))
}

@Test(arguments: [501.0, 900.0, 1732.0])
func relayHighRoundTripIsRecordedWithoutClaimingQueueGrowth(_ rtt: Double) {
    #expect(WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: rtt, path: .relay))
    #expect(WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: rtt, path: .tcpFallback))
}

@Test
func directPathsKeepTheTighterThreshold() {
    for path in [RemoteTransportPath.lan, .p2p] {
        #expect(!WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: 250, path: path))
        #expect(WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: 350, path: path))
    }
}

@Test
func unknownOrBrokenRoundTripIsLimited() {
    #expect(WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: nil, path: .relay))
    #expect(WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: .nan, path: .relay))
    #expect(WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: -1, path: .p2p))
    // An unclassified path is not granted relay headroom.
    #expect(WebRTCNetworkDelayPolicy.isLimited(roundTripTimeMs: 350, path: nil))
}
