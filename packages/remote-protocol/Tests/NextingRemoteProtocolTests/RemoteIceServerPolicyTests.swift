import Testing

@testable import NextingRemoteProtocol

@Test
func directIceServersKeepStunAndDropTurn() {
    let mixed = [
        RemoteICEServer(
            urls: [
                "stun:stun.cloudflare.com:3478",
                "turn:turn.example.test:3478?transport=udp",
            ],
            username: "u",
            credential: "c"
        ),
        RemoteICEServer(
            urls: ["turns:turn.example.test:443?transport=tcp"],
            username: "u",
            credential: "c"
        ),
        RemoteICEServer(
            urls: ["stuns:stun.example.com:443"],
            username: nil,
            credential: nil
        ),
    ]
    let direct = RemoteIceServerPolicy.directOnly(mixed)
    #expect(direct.count == 2)
    #expect(direct[0].urls == ["stun:stun.cloudflare.com:3478"])
    #expect(direct[0].username == nil)
    #expect(direct[0].credential == nil)
    #expect(direct[1].urls == ["stuns:stun.example.com:443"])
}

@Test
func hostHostCandidatesAreLanAndRelayIsReportedHonestly() {
    #expect(
        RemoteIcePathPolicy.path(
            localCandidateType: "host",
            remoteCandidateType: "host"
        ) == .lan
    )
    #expect(
        RemoteIcePathPolicy.path(
            localCandidateType: "host",
            remoteCandidateType: "srflx"
        ) == .p2p
    )
    #expect(
        RemoteIcePathPolicy.path(
            localCandidateType: "prflx",
            remoteCandidateType: "srflx"
        ) == .p2p
    )
    #expect(
        RemoteIcePathPolicy.path(
            localCandidateType: "relay",
            remoteCandidateType: "srflx"
        ) == .relay
    )
}

@Test
func connectionServersKeepAuthenticatedRelayFallback() throws {
    let servers = RemoteIceServerPolicy.connectionServers([
        .init(urls: ["stun:stun.example.com:3478", "turn:turn.example.com:3478?transport=udp"], username: "ephemeral", credential: "secret"),
        .init(urls: ["turns:turn.example.com:443?transport=tcp"], username: "ephemeral", credential: "secret"),
        .init(urls: ["turn:unauthenticated.example.com:3478"], username: nil, credential: nil),
        .init(urls: ["https://example.com"], username: "u", credential: "c"),
    ])
    try #require(servers.count == 3)
    #expect(servers[0].urls == ["stun:stun.example.com:3478"])
    #expect(servers[0].username == nil)
    #expect(servers[1].username == "ephemeral")
    #expect(servers[1].credential == "secret")
    #expect(servers[2].urls == ["turns:turn.example.com:443?transport=tcp"])

}

@Test func turnClientTransportIsSeparateFromCandidateTransport() {
    #expect(RemoteIcePathPolicy.path(localCandidateType: "relay", remoteCandidateType: "prflx",
        localRelayProtocol: "tcp") == .tcpFallback)
    #expect(RemoteIcePathPolicy.path(localCandidateType: "host", remoteCandidateType: "relay",
        remoteRelayProtocol: "tls") == .tcpFallback)
    #expect(RemoteIcePathPolicy.path(localCandidateType: "relay", remoteCandidateType: "relay",
        localRelayProtocol: "udp") == .relay)
    #expect(RemoteIcePathPolicy.path(localCandidateType: "host", remoteCandidateType: "host",
        localRelayProtocol: "tcp") == .lan)
}

@Test func connectionServersDropIncompleteRelayCredentials() {
    for credentials: (String?, String?) in [(nil, nil), ("", "c"), ("u", ""), ("u", nil)] {
        let servers = RemoteIceServerPolicy.connectionServers([
            .init(urls: ["turn:example.com:3478"], username: credentials.0, credential: credentials.1)
        ])
        #expect(servers.isEmpty)
    }
}

@Test
func onlyPrivateOrLinkLocalHostPairsCountAsASharedLan() {
    #expect(RemoteIcePathPolicy.isPrivateHostPair(localAddress: "192.168.1.20", remoteAddress: "192.168.1.31"))
    #expect(RemoteIcePathPolicy.isPrivateHostPair(localAddress: "10.0.0.2", remoteAddress: "fe80::1c2b:3aff:fe11:2233"))
    #expect(RemoteIcePathPolicy.isPrivateHostPair(localAddress: "fd12:3456::9", remoteAddress: "5f1c-mdns.local"))
    // Two public IPv6 hosts on different broadband links are host↔host but not a LAN.
    #expect(!RemoteIcePathPolicy.isPrivateHostPair(localAddress: "240e:3b7:1::5", remoteAddress: "2409:8a55::7"))
    #expect(!RemoteIcePathPolicy.isPrivateHostPair(localAddress: "192.168.1.20", remoteAddress: "203.0.113.9"))
    #expect(!RemoteIcePathPolicy.isPrivateHostPair(localAddress: nil, remoteAddress: "192.168.1.31"))
}
