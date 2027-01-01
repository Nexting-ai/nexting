import Foundation
import Testing
@testable import NextingRemoteWebRTC

@Test func mediaActivityDefersBacklogUntilEveryPeerCloses() async throws {
    let activity = RemoteMediaActivity()
    let first = activity.begin()
    var second: RemoteMediaActivity.Lease? = activity.begin()
    let blocked = try await activity.uploadIfIdle { 1 }
    #expect(blocked == nil)
    first.end()
    #expect(try await activity.uploadIfIdle { 2 } == nil)
    second = nil // Abandoned/failed engines release their own lease too.
    #expect(second == nil)
    #expect(try await activity.uploadIfIdle { 3 } == 3)
    first.end() // A late duplicate close cannot release another peer.
    let replacement = activity.begin()
    #expect(try await activity.uploadIfIdle { 4 } == nil)
    replacement.end()
}

@Test func startingMediaCancelsAnAlreadyRunningBulkUpload() async throws {
    let activity = RemoteMediaActivity()
    let started = AsyncStream<Void>.makeStream()
    let upload = Task {
        try await activity.uploadIfIdle {
            started.continuation.yield(())
            try await Task.sleep(for: .seconds(30))
            return 1
        }
    }
    for await _ in started.stream { break }
    let media = activity.begin()
    await #expect(throws: CancellationError.self) { try await upload.value }
    media.end()
    #expect(try await activity.uploadIfIdle { 2 } == 2)
}

@Test func stoppingUploaderCancelsItsBulkOperation() async throws {
    let activity = RemoteMediaActivity()
    let started = AsyncStream<Void>.makeStream()
    let upload = Task {
        try await activity.uploadIfIdle {
            started.continuation.yield(())
            try await Task.sleep(for: .seconds(30))
            return 1
        }
    }
    for await _ in started.stream { break }
    upload.cancel()
    await #expect(throws: CancellationError.self) { try await upload.value }
    #expect(try await activity.uploadIfIdle { 2 } == 2)
}
