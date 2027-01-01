import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

#if os(macOS)
private func credentials() -> HostSessionSignalCredentials {
    .init(signalToken: "fixture", signalTokenExpiresAt: 2_000_000_000_000, iceServers: [])
}

@Test func stalledCredentialRefreshLeavesTimeForIceRestart() async {
    let start = ContinuousClock.now
    await #expect(throws: HostIceCredentialRefresh.Failure.timedOut) {
        try await HostIceCredentialRefresh.run(timeout: .milliseconds(30)) {
            try await Task.sleep(for: .seconds(1))
            return credentials()
        }
    }
    #expect(start.duration(to: .now) < .milliseconds(500))
}

@Test func credentialRefreshReturnsFreshCredentials() async throws {
    let result = try await HostIceCredentialRefresh.run { credentials() }
    #expect(result == credentials())
}

@Test func credentialRefreshPreservesTerminalRejection() async {
    await #expect(throws: HostControlPlaneError.rejected) {
        try await HostIceCredentialRefresh.run { throw HostControlPlaneError.rejected }
    }
}

@Test func cancelledCredentialRefreshDoesNotReturnLateCredentials() async {
    let (started, continuation) = AsyncStream<Void>.makeStream()
    defer { continuation.finish() }
    let task = Task {
        try await HostIceCredentialRefresh.run {
            continuation.yield(())
            try await Task.sleep(for: .seconds(10))
            return credentials()
        }
    }
    var events = started.makeAsyncIterator()
    await events.next()
    task.cancel()
    await #expect(throws: CancellationError.self) { try await task.value }
}
#endif

#if os(macOS)
@Test func restartSkipsTheCloudRefreshOnlyWhileTurnCredentialsStayValid() {
    let servers = [
        RemoteICEServer(urls: ["stun:stun.example"], username: nil, credential: nil),
        RemoteICEServer(urls: ["turn:turn.example?transport=udp"], username: "1000:scope", credential: "x"),
        RemoteICEServer(urls: ["turns:turn.example"], username: "900:scope", credential: "x"),
    ]
    let expiry = HostIceCredentialRefresh.turnCredentialsExpireAt(servers)
    #expect(expiry == 900, "The earliest TURN expiry bounds the configuration")
    #expect(!HostIceCredentialRefresh.shouldRefreshBeforeRestart(expiresAt: expiry, now: 700))
    #expect(HostIceCredentialRefresh.shouldRefreshBeforeRestart(expiresAt: expiry, now: 860), "Inside the margin")
    #expect(HostIceCredentialRefresh.shouldRefreshBeforeRestart(expiresAt: expiry, now: 1_000), "Expired")
    let unknown = HostIceCredentialRefresh.turnCredentialsExpireAt([servers[0]])
    #expect(unknown == nil)
    #expect(HostIceCredentialRefresh.shouldRefreshBeforeRestart(expiresAt: unknown, now: 0), "Unknown refreshes")
}
#endif
