import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test func freshTurnLeaseSurvivesSignalCredentialRefresh() {
    let old = RemoteICEServer(urls: ["turn:relay.example:3478?transport=udp"],
                              username: "1600:session", credential: "old")
    let newer = RemoteICEServer(urls: old.urls, username: "1700:session", credential: "new")
    #expect(RemoteIceServerPolicy.refreshedServers(current: [old], proposed: [newer],
        now: Date(timeIntervalSince1970: 1000)) == [old])
    #expect(RemoteIceServerPolicy.refreshedServers(current: [old], proposed: [newer],
        now: Date(timeIntervalSince1970: 1490)) == [newer])
    // Checking/failed ICE supplies no reusable lease, even if its timestamp is valid.
    #expect(RemoteIceServerPolicy.refreshedServers(current: [], proposed: [newer],
        now: Date(timeIntervalSince1970: 1000)) == [newer])
    for replacement in [
        RemoteICEServer(urls: old.urls, username: "1700:other-session", credential: "new"),
        RemoteICEServer(urls: old.urls, username: old.username, credential: "rotated-secret"),
        RemoteICEServer(urls: ["turn:other.example:3478"], username: "1700:session", credential: "new"),
        RemoteICEServer(urls: old.urls, username: "static-user", credential: "new"),
        RemoteICEServer(urls: old.urls, username: "1500:session", credential: "shorter-lease")
    ] {
        #expect(RemoteIceServerPolicy.refreshedServers(current: [old], proposed: [replacement],
            now: Date(timeIntervalSince1970: 1000)) == [replacement])
    }
    #expect(RemoteIceServerPolicy.refreshedServers(current: [old], proposed: [],
        now: Date(timeIntervalSince1970: 1000)).isEmpty)
}
