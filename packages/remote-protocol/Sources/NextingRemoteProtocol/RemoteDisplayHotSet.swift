import Foundation

/// Displays the user has opened this session stay "hot": capture stays
/// ready so switching back does not rebuild ScreenCaptureKit.
/// There is no hard cap of two. Evict the coldest only when the measured
/// outgoing bitrate cannot carry that many screen encodes.
public struct RemoteDisplayHotSet: Equatable, Sendable {
    public static let bitratePerHotDisplayBps = 2_000_000

    /// Oldest visit first, current last.
    public private(set) var visited: [String] = []

    public init() {}

    public mutating func visit(_ displayId: String) {
        guard !displayId.isEmpty else { return }
        visited.removeAll { $0 == displayId }
        visited.append(displayId)
    }

    public var current: String? { visited.last }

    /// How many visited displays may stay hot given the current path.
    /// Unknown/zero bitrate keeps every visited display (fail open).
    public static func maxHotCount(availableBps: Int) -> Int {
        guard availableBps > 0 else { return .max }
        return max(1, availableBps / bitratePerHotDisplayBps)
    }

    /// Drops the coldest visited displays until `current` plus the rest
    /// fit in the bitrate budget. Always keeps `current`.
    public mutating func evictIfCongested(
        availableBps: Int
    ) -> [String] {
        guard let current else { return [] }
        let maxHot = Self.maxHotCount(availableBps: availableBps)
        guard visited.count > maxHot else { return [] }
        let keepNewest = Array(visited.suffix(maxHot))
        let keep: [String]
        if keepNewest.contains(current) {
            keep = keepNewest
        } else {
            keep = Array(visited.suffix(maxHot - 1)) + [current]
        }
        let evicted = visited.filter { !keep.contains($0) }
        visited = visited.filter { keep.contains($0) }
        return evicted
    }
}
