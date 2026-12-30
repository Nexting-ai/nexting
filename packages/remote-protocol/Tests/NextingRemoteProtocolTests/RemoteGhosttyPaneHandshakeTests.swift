import Foundation
import Testing
@testable import NextingRemoteProtocol

struct RemoteGhosttyPaneHandshakeTests {
    @Test func sequenceIsLocalhostOSC7WithEncodedPath() {
        let data = RemoteGhosttyPaneHandshake.sequence(path: "/Users/a b/项目")
        #expect(data == Data("\u{1b}]7;file://localhost/Users/a%20b/%E9%A1%B9%E7%9B%AE\u{07}".utf8))
    }

    @Test func sequenceRejectsRelativeOrControlCharacterPaths() {
        #expect(RemoteGhosttyPaneHandshake.sequence(path: "tmp/x") == nil)
        #expect(RemoteGhosttyPaneHandshake.sequence(path: "/tmp/x\u{07}y") == nil)
        #expect(RemoteGhosttyPaneHandshake.sequence(path: "/tmp/x\u{1b}]2;t") == nil)
        #expect(RemoteGhosttyPaneHandshake.sequence(path: "/" + String(repeating: "a", count: 1024)) == nil)
    }

    @Test func probePathNeverUsesTheBridgeInjectTarget() {
        #expect(!RemoteGhosttyPaneHandshake.probePath(nonce: "abc").hasPrefix("/tmp/nexting-cc-"))
    }

    @Test func onlyAnExactUniqueReportNamesTheTTY() {
        let probes = ["/dev/ttys001": "/tmp/.nexting-pane-a", "/dev/ttys002": "/tmp/.nexting-pane-b"]
        #expect(RemoteGhosttyPaneHandshake.tty(
            reportedWorkingDirectory: "/tmp/.nexting-pane-b", probes: probes) == "/dev/ttys002")
        // The pane's ordinary directory is not identity.
        #expect(RemoteGhosttyPaneHandshake.tty(
            reportedWorkingDirectory: "/Users/sample/project", probes: probes) == nil)
        #expect(RemoteGhosttyPaneHandshake.tty(reportedWorkingDirectory: nil, probes: probes) == nil)
        #expect(RemoteGhosttyPaneHandshake.tty(
            reportedWorkingDirectory: "/tmp/.nexting-pane-a",
            probes: ["/dev/ttys001": "/tmp/.nexting-pane-a", "/dev/ttys009": "/tmp/.nexting-pane-a"]) == nil)
    }
}
