import Foundation
import Testing
@testable import NextingRemoteProtocol

struct RemoteGrokSessionIdentityTests {
    @Test func focusedTTYSelectsTheOfficialTUIOnThatTTY() {
        #expect(
            RemoteGrokSessionIdentity.sessionId(
                focusedTTY: "/dev/ttys014",
                records: [
                    .init(sessionId: "s-other", pid: 11),
                    .init(sessionId: "s-current", pid: 22),
                ],
                pidsOnTTY: [22, 220])
            == "s-current")
    }

    @Test func missingTTYOrAmbiguousPidsAreNotAConversation() {
        let records = [
            RemoteGrokSessionIdentity.Record(sessionId: "s-a", pid: 11),
            RemoteGrokSessionIdentity.Record(sessionId: "s-b", pid: 22),
        ]
        #expect(
            RemoteGrokSessionIdentity.sessionId(
                focusedTTY: nil, records: records, pidsOnTTY: [11]) == nil)
        #expect(
            RemoteGrokSessionIdentity.sessionId(
                focusedTTY: "", records: records, pidsOnTTY: [11]) == nil)
        #expect(
            RemoteGrokSessionIdentity.sessionId(
                focusedTTY: "/dev/ttys014", records: records, pidsOnTTY: [11, 22]) == nil)
        #expect(
            RemoteGrokSessionIdentity.sessionId(
                focusedTTY: "/dev/ttys014", records: records, pidsOnTTY: [33]) == nil)
        #expect(
            RemoteGrokSessionIdentity.sessionId(
                focusedTTY: "/dev/ttys014",
                records: [
                    .init(sessionId: "s-a", pid: 11),
                    .init(sessionId: "s-a-child", pid: 12),
                ],
                pidsOnTTY: [11, 12]) == nil)
    }

    @Test func twoPidsForTheSameSessionStillIdentifyIt() {
        #expect(
            RemoteGrokSessionIdentity.sessionId(
                focusedTTY: "/dev/ttys014",
                records: [
                    .init(sessionId: "s-current", pid: 22),
                    .init(sessionId: "s-current", pid: 220),
                ],
                pidsOnTTY: [22, 220])
            == "s-current")
    }

    @Test func jsonRecordsUseOfficialSessionIdAndPid() throws {
        let data = Data("""
            [{"session_id":"s-current","pid":22,"cwd":"/repo","opened_at":"2026-09-16T08:01:11.724415Z"},
             {"sessionId":"s-other","pid":33}]
            """.utf8)
        #expect(
            RemoteGrokSessionIdentity.records(fromJSON: data) == [
                .init(sessionId: "s-current", pid: 22),
                .init(sessionId: "s-other", pid: 33),
            ])
    }

    @Test func titlesAndRecencyNeverSupplyIdentity() {
        #expect(
            RemoteGrokSessionIdentity.sessionId(
                focusedTTY: "/dev/ttys014",
                records: [.init(sessionId: "newest", pid: 99)],
                pidsOnTTY: [11]) == nil)
    }
}
