import Foundation
import Testing
@testable import NextingRemoteWebRTC

@Test func iceDiagnosticsRetainUnconnectedPairsAndEndpointIdentity() throws {
    let records = WebRTCIceDiagnostics.snapshot([
        .init(id: "local", type: "local-candidate", values: [
            "address": .string("203.0.113.7"), "port": .number(42001),
            "candidateType": .string("srflx"), "protocol": .string("udp"),
            "url": .string("stun:secret@example.invalid"),
        ]),
        .init(id: "remote", type: "remote-candidate", values: [
            "address": .string("2001:db8::8"), "port": .number(52002),
            "candidateType": .string("host"), "protocol": .string("udp"),
        ]),
        .init(id: "pair", type: "candidate-pair", values: [
            "localCandidateId": .string("local"), "remoteCandidateId": .string("remote"),
            "state": .string("in-progress"), "nominated": .bool(false),
            "requestsSent": .number(27), "responsesReceived": .number(0),
            "requestsReceived": .number(0), "responsesSent": .number(0),
        ]),
        .init(id: "video", type: "outbound-rtp", values: ["trackIdentifier": .string("private")]),
    ])
    #expect(records.count == 3)
    let pair = try #require(records.first { $0.fields["id"] == "pair" })
    #expect(pair.fields["state"] == "in-progress")
    #expect(pair.fields["requestsSent"] == "27")
    #expect(pair.fields["responsesReceived"] == "0")
    #expect(pair.fields["localCandidateId"] == "local")
    #expect(records.first { $0.fields["id"] == "local" }?.fields["port"] == "42001")
    #expect(records.first { $0.fields["id"] == "remote" }?.fields["address"] == "2001:db8::8")
    let data = try JSONEncoder().encode(records)
    #expect(!String(decoding: data, as: UTF8.self).contains("secret"))
    #expect(!String(decoding: data, as: UTF8.self).contains("private"))
}

@Test func iceCandidateDiagnosticsDoNotRetainCredentialsOrWholeSDP() throws {
    let record = try #require(WebRTCIceDiagnostics.candidate(
        "candidate:123 1 udp 2122260223 203.0.113.4 41234 typ srflx raddr 10.0.0.8 rport 51234 generation 0 ufrag VERY_SECRET network-id 2",
        direction: "remoteAccepted"
    ))
    #expect(record.fields["address"] == "203.0.113.4")
    #expect(record.fields["port"] == "41234")
    #expect(record.fields["relatedAddress"] == "10.0.0.8")
    #expect(record.fields["relatedPort"] == "51234")
    #expect(record.fields["candidateType"] == "srflx")
    #expect(!String(decoding: try JSONEncoder().encode(record), as: UTF8.self).contains("VERY_SECRET"))
    #expect(WebRTCIceDiagnostics.candidate("not a candidate", direction: "local") == nil)
    #expect(WebRTCIceDiagnostics.candidate("candidate:1 1 udp 1 203.0.113.4 70000 typ host", direction: "local") == nil)
}

@Test func iceDiagnosticsBoundReportsAndRejectInvalidCounters() {
    let records = WebRTCIceDiagnostics.snapshot((0..<1000).map {
        .init(id: "p\($0)", type: "candidate-pair", values: [
            "requestsSent": .number(.infinity), "responsesReceived": .number(-1),
        ])
    })
    #expect(records.count <= 128)
    #expect(records.allSatisfy { $0.fields["requestsSent"] == nil && $0.fields["responsesReceived"] == nil })
}

@Test func publicProbeWindowRequiresBothSidesAndOnlyGrantsOnce() {
    var window = WebRTCIceProbeWindow()
    let publicCandidate = "candidate:1 1 udp 1 203.0.113.4 23241 typ srflx raddr 10.0.0.8 rport 64020"
    let host = "candidate:1 1 udp 1 10.0.0.8 64020 typ host"
    let observed1 = !window.observe(host, direction: .remoteAccepted)
    #expect(observed1)
    let observed2 = !window.observe(publicCandidate, direction: .localSent)
    #expect(observed2)
    let observed3 = !window.observe(publicCandidate, direction: .localSent)
    #expect(observed3)
    let observed4 = window.observe(publicCandidate, direction: .remoteAccepted)
    #expect(observed4)
    let observed5 = !window.observe(publicCandidate, direction: .remoteAccepted)
    #expect(observed5)
    let observed6 = !window.observe(publicCandidate.replacingOccurrences(of: "23241", with: "58091"), direction: .localSent)
    #expect(observed6)
    var reverse = WebRTCIceProbeWindow()
    let observed7 = !reverse.observe(publicCandidate, direction: .remoteAccepted)
    #expect(observed7)
    let observed8 = reverse.observe(publicCandidate, direction: .localSent)
    #expect(observed8)
}

@Test func publicProbeWindowAcceptsRelayUdpCandidates() {
    var window = WebRTCIceProbeWindow()
    let relay = "candidate:1 1 udp 1 192.0.2.52 49152 typ relay raddr 10.0.0.8 rport 64020"
    let observedLocal = !window.observe(relay, direction: .localSent)
    #expect(observedLocal)
    let observedBoth = window.observe(relay, direction: .remoteAccepted)
    #expect(observedBoth)
}

@Test func publicProbeWindowRejectsIncompatibleAndMalformedCandidates() {
    var window = WebRTCIceProbeWindow()
    let v4 = "candidate:1 1 udp 1 203.0.113.4 23241 typ srflx"
    let v6 = "candidate:2 1 udp 1 2001:db8::4 23241 typ srflx"
    let observed9 = !window.observe(v4, direction: .localSent)
    #expect(observed9)
    let observed10 = !window.observe(v6, direction: .remoteAccepted)
    #expect(observed10)
    let observed11 = !window.observe(v4.replacingOccurrences(of: "udp", with: "tcp"), direction: .remoteAccepted)
    #expect(observed11)
    let observed12 = !window.observe("broken", direction: .remoteAccepted)
    #expect(observed12)
    let observed13 = window.observe(v4, direction: .remoteAccepted)
    #expect(observed13)
}

@Test func iceServerDiagnosticsKeepOnlyEndpointAndNeverCredentials() throws {
    let candidate = "candidate:1 1 udp 1 203.0.113.4 23241 typ srflx"
    let record = try #require(WebRTCIceDiagnostics.candidate(candidate, direction: "localGenerated", serverURL: "stun:probe.example:3478?transport=udp"))
    #expect(record.fields["serverEndpoint"] == "stun:probe.example:3478")
    #expect(WebRTCIceDiagnostics.serverEndpoint("turn:user:SECRET@example.com?token=PRIVATE") == nil)
    #expect(WebRTCIceDiagnostics.serverEndpoint("https://example.com/private") == nil)
    #expect(WebRTCIceDiagnostics.serverEndpoint("stun:[2001:db8::1]:3478") == "stun:[2001:db8::1]:3478")
    #expect(WebRTCIceDiagnostics.serverEndpoint("stun:probe.example:70000") == nil)
}

@Test func iceServerDiagnosticsRejectEmptyAndCredentialBearingEndpoints() {
    for endpoint in ["stun:", "stun:?secret", "stun://user:password@host", "stun:host/path", "stun:%40secret", "stun:host\n"] {
        #expect(WebRTCIceDiagnostics.serverEndpoint(endpoint) == nil)
    }
}

@Test func iceDiagnosticsKeepSelectedPairEndpointsWhenCandidateListExceedsBudget() {
    var statistics = (0..<140).map { WebRTCStatistic(id: "pair-\($0)", type: "candidate-pair", values: [:]) }
    statistics += [
        .init(id: "transport", type: "transport", values: ["selectedCandidatePairId": .string("selected")]),
        .init(id: "selected", type: "candidate-pair", values: ["localCandidateId": .string("z-local"), "remoteCandidateId": .string("z-remote"), "nominated": .bool(true)]),
        .init(id: "z-local", type: "local-candidate", values: ["candidateType": .string("relay")]),
        .init(id: "z-remote", type: "remote-candidate", values: ["candidateType": .string("prflx")])
    ]
    let records = WebRTCIceDiagnostics.snapshot(statistics)
    #expect(records.count <= 128)
    #expect(records.contains { $0.fields["id"] == "selected" })
    #expect(records.contains { $0.fields["id"] == "z-local" })
    #expect(records.contains { $0.fields["id"] == "z-remote" })
}

@Test func iceSummaryDistinguishesSampledZeroFromMissingCounters() throws {
    let empty = WebRTCIceDiagnostics.summary([])
    #expect(empty.fields["localCandidates"] == "0")
    #expect(empty.fields["remoteCandidates"] == "0")
    #expect(empty.fields["candidatePairs"] == "0")
    #expect(empty.fields["requestsSent"] == nil)
    let sample = WebRTCIceDiagnostics.summary([
        .init(id: "local", type: "local-candidate", values: ["candidateType": .string("host"), "address": .string("SECRET")]),
        .init(id: "remote", type: "remote-candidate", values: ["candidateType": .string("relay")]),
        .init(id: "pair", type: "candidate-pair", values: ["state": .string("in-progress"), "requestsSent": .number(4), "responsesReceived": .number(0)]),
    ])
    #expect(sample.fields["localHost"] == "1")
    #expect(sample.fields["remoteRelay"] == "1")
    #expect(sample.fields["responsesReceived"] == "0.0")
    #expect(!String(decoding: try JSONEncoder().encode(sample), as: UTF8.self).contains("SECRET"))
}

@Test func iceSummarySeparatesDTLSFromICEConnectivity() {
    let transport = WebRTCStatistic(id: "t", type: "transport", values: ["dtlsState": .string("connecting")])
    #expect(WebRTCIceDiagnostics.summary([transport]).fields["dtlsState"] == "connecting")
    let other = WebRTCStatistic(id: "other", type: "transport", values: ["dtlsState": .string("connected")])
    #expect(WebRTCIceDiagnostics.summary([transport, other]).fields["dtlsState"] == nil)
    #expect(WebRTCIceDiagnostics.summary([]).fields["dtlsState"] == nil)
}
