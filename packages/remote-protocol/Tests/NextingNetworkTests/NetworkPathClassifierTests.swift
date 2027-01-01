import Testing
@testable import NextingNetwork

@Suite struct NetworkPathClassifierTests {
    private func pair(_ lt: String, _ rt: String, _ la: String?, _ ra: String?) -> NetworkCandidatePair {
        NetworkCandidatePair(localType: lt, remoteType: rt, localAddress: la, remoteAddress: ra)
    }
    @Test func relayWinsOverEverything() {
        #expect(NetworkPathClassifier.path(pair("relay", "host", "203.0.113.5", "192.168.1.2")) == .turn)
        #expect(NetworkPathClassifier.path(pair("host", "relay", "100.101.1.2", "203.0.113.9")) == .turn)
    }
    @Test func tailnetIsDecidedByTheLocalAddress() {
        #expect(NetworkPathClassifier.path(pair("host", "host", "100.101.1.2", "100.90.3.4")) == .tailnet)
        #expect(NetworkPathClassifier.path(pair("host", "prflx", "fd7a:115c:a1e0::12", "fd7a:115c:a1e0::34")) == .tailnet)
        #expect(!NetworkPathClassifier.isTailnet("100.128.0.1"), "outside 100.64/10")
        #expect(!NetworkPathClassifier.isTailnet("100.63.255.255"))
        #expect(NetworkPathClassifier.isTailnet("100.127.255.255"))
        #expect(!NetworkPathClassifier.isTailnet("100.64.1"))
    }
    @Test func lanNeedsTwoOnLinkHosts() {
        #expect(NetworkPathClassifier.path(pair("host", "host", "192.168.1.5", "192.168.1.9")) == .lan)
        #expect(NetworkPathClassifier.path(pair("host", "host", "2001:db8::1", "2001:db8::2")) == .direct, "two public IPv6 hosts are not a shared LAN")
        #expect(NetworkPathClassifier.path(pair("srflx", "host", "198.51.100.3", "192.168.1.9")) == .direct)
    }
    @Test func unknownTypesAreUnknown() {
        #expect(NetworkPathClassifier.path(pair("", "", nil, nil)) == nil)
    }
}
