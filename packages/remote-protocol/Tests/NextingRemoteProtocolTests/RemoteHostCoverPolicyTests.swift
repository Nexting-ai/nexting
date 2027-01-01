import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func hostCoverUploadsLockWallpaperOnBindOnce() {
    #expect(
        RemoteHostCoverPolicy.shouldCapture(
            event: .bound,
            lastUploadedFingerprint: nil,
            currentFingerprint: "wall-a"
        )
    )
    #expect(
        !RemoteHostCoverPolicy.shouldCapture(
            event: .bound,
            lastUploadedFingerprint: "wall-a",
            currentFingerprint: "wall-a"
        )
    )
}

@Test
func hostCoverIgnoresSessionEndAndIdleUnlessWallpaperChanges() {
    #expect(
        !RemoteHostCoverPolicy.shouldCapture(
            event: .sessionEnded,
            lastUploadedFingerprint: "wall-a",
            currentFingerprint: "wall-a"
        )
    )
    #expect(
        !RemoteHostCoverPolicy.shouldCapture(
            event: .idleTick,
            lastUploadedFingerprint: "wall-a",
            currentFingerprint: "wall-a"
        )
    )
    #expect(
        RemoteHostCoverPolicy.shouldCapture(
            event: .idleTick,
            lastUploadedFingerprint: "wall-a",
            currentFingerprint: "wall-b"
        )
    )
}

@Test
func hostCoverRejectsOversizedJpeg() {
    #expect(RemoteHostCoverPolicy.isAcceptableJpeg(Data([0xFF, 0xD8, 0xFF, 0x00])))
    #expect(!RemoteHostCoverPolicy.isAcceptableJpeg(Data([0x00, 0x01])))
    #expect(
        !RemoteHostCoverPolicy.isAcceptableJpeg(
            Data(repeating: 0xFF, count: RemoteHostCoverPolicy.maxBytes + 1)
        )
    )
}

@Test
func onlineBadgeClearsTheListRowCorner() {
    #expect(RemoteHostCoverPolicy.statusBadgeOverlaysCard)
    #expect(
        RemoteHostCoverPolicy.statusBadgeInset
            > RemoteHostCoverPolicy.listCornerRadius
    )
}

@Test
func homeRemoteEntryUsesALeadingThumbNotAFullBleedHero() {
    #expect(RemoteHostCoverPolicy.homeUsesLeadingThumb)
    #expect(RemoteHostCoverPolicy.homeThumbHeight == 100)
    #expect(
        RemoteHostCoverPolicy.homeThumbHeight
            < RemoteHostCoverPolicy.listHeroHeight / 1.5
    )
    #expect(!RemoteHostCoverPolicy.homePlaceholderUsesAccentRed)
}

@Test
func homeRemoteEntryUsesTheFirstConnectableMacCover() {
    #expect(RemoteHostCoverPolicy.preferredHomeCoverIndex(connectable: []) == nil)
    #expect(
        RemoteHostCoverPolicy.preferredHomeCoverIndex(
            connectable: [false, true]
        ) == 1
    )
    #expect(
        RemoteHostCoverPolicy.preferredHomeCoverIndex(
            connectable: [true, true]
        ) == 0
    )
    #expect(
        RemoteHostCoverPolicy.preferredHomeCoverIndex(
            connectable: [false, false, true]
        ) == 2
    )
    #expect(
        RemoteHostCoverPolicy.preferredHomeCoverIndex(
            connectable: [false, false]
        ) == 0
    )
}

@Test
func homeCoverSkipsNetworkWhenCachedShaMatches() {
    #expect(
        !RemoteHostCoverPolicy.shouldFetchCover(cachedSha: "abc", remoteSha: "abc")
    )
    #expect(
        RemoteHostCoverPolicy.shouldFetchCover(cachedSha: "abc", remoteSha: "def")
    )
    #expect(
        RemoteHostCoverPolicy.shouldFetchCover(cachedSha: nil, remoteSha: "abc")
    )
    #expect(
        !RemoteHostCoverPolicy.shouldFetchCover(cachedSha: "abc", remoteSha: nil)
    )
}

@Test func coverDownloadRetriesTransientFailureThenStopsOnSuccess() async throws {
    var attempts = 0
    var delays: [Duration] = []
    let data = try await RemoteHostCoverRetry.load(fetch: {
        attempts += 1
        if attempts < 3 { throw URLError(.networkConnectionLost) }
        return Data([1, 2, 3])
    }, pause: { delays.append($0) })
    #expect(data == Data([1, 2, 3]))
    #expect(attempts == 3)
    #expect(delays == [.seconds(1), .seconds(3)])
}

@Test func coverDownloadFailureIsBoundedAndCancellationDoesNotRetry() async {
    var attempts = 0
    do {
        let _: Data = try await RemoteHostCoverRetry.load(fetch: {
            attempts += 1
            throw URLError(.timedOut)
        }, pause: { _ in })
        Issue.record("Expected download failure")
    } catch { #expect(attempts == 3) }
    attempts = 0
    do {
        let _: Data = try await RemoteHostCoverRetry.load(fetch: {
            attempts += 1
            throw CancellationError()
        }, pause: { _ in Issue.record("Cancelled downloads must not sleep") })
        Issue.record("Expected cancellation")
    } catch { #expect(attempts == 1) }
}
