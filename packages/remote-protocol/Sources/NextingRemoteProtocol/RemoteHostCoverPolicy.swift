import Foundation

public enum RemoteHostCoverEvent: Equatable, Sendable {
    case bound
    case sessionEnded
    case idleTick
}

/// Lock-screen / desktop wallpaper still for All Devices.
/// Never a live screenshot of open windows.
public enum RemoteHostCoverPolicy {
    public static let maxEdge = 1_280
    public static let maxBytes = 96_000
    public static let jpegMagic: [UInt8] = [0xFF, 0xD8, 0xFF]
    /// Online is an independent card overlay, never clipped with the wallpaper.
    public static let statusBadgeOverlaysCard = true
    public static let statusBadgeInset: Double = 20
    public static let listCornerRadius: Double = 12
    /// All Devices Mac card wallpaper height.
    public static let listHeroHeight: Double = 176
    /// Home remote entry uses a leading wallpaper thumb, not a full-bleed hero.
    public static let homeUsesLeadingThumb = true
    public static let homeThumbWidth: Double = 112
    public static let homeThumbHeight: Double = 100
    /// The compact Home row the wallpaper hero replaced (icon + two lines).
    public static let compactRowHeight: Double = 50
    /// Home never uses the red Mac/iPhone glyph as a stand-in for the cover.
    public static let homePlaceholderUsesAccentRed = false

    public static func preferredHomeCoverIndex(connectable: [Bool]) -> Int? {
        guard !connectable.isEmpty else { return nil }
        return connectable.firstIndex(of: true) ?? 0
    }

    public static func shouldFetchCover(
        cachedSha: String?,
        remoteSha: String?
    ) -> Bool {
        guard let remote = remoteSha, !remote.isEmpty else { return false }
        return cachedSha != remote
    }

    public static func shouldCapture(
        event: RemoteHostCoverEvent,
        lastUploadedFingerprint: String?,
        currentFingerprint: String?
    ) -> Bool {
        guard let current = currentFingerprint, !current.isEmpty else {
            return false
        }
        switch event {
        case .sessionEnded:
            return false
        case .bound, .idleTick:
            return lastUploadedFingerprint != current
        }
    }

    public static func isAcceptableJpeg(_ data: Data) -> Bool {
        guard data.count >= 3, data.count <= maxBytes else { return false }
        return data.starts(with: jpegMagic)
    }
}

/// Bounded foreground recovery; cancellation must never fall through to a retry.
public enum RemoteHostCoverRetry {
    public static func load<Value>(
        fetch: () async throws -> Value,
        pause: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) async throws -> Value {
        for delay in [Duration.seconds(1), .seconds(3)] {
            try Task.checkCancellation()
            do { return try await fetch() }
            catch is CancellationError { throw CancellationError() }
            catch {
                try Task.checkCancellation()
                try await pause(delay)
            }
        }
        try Task.checkCancellation()
        return try await fetch()
    }
}
