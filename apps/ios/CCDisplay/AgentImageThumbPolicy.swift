import Foundation

/// Inline CC/Codex paper thumbs. Composer 40pt chips may crop; the paper
/// must show the whole picture, and a missing URL is "not ready", not broken.
enum AgentImageThumbPolicy {
    static let maxInlinePixelSize = 1024

    enum Phase: Equatable {
        /// Hydration still in flight — no public URL yet.
        case placeholder
        /// URL exists, bytes are still downloading or decoding.
        case loading
        case ready
        /// Download or decode finished without a picture.
        case failed
        /// The stored object was deleted after retention (「图片已过期」):
        /// quiet and not tappable, since no retry can bring it back.
        case expired
    }

    static func phase(
        hasRenderableURL: Bool,
        downloadFinished: Bool,
        decoded: Bool,
        expired: Bool = false
    ) -> Phase {
        if decoded { return .ready }
        if expired { return .expired }
        if !hasRenderableURL { return .placeholder }
        if !downloadFinished { return .loading }
        return .failed
    }

    /// Only a pending or failed thumb offers a retry tap.
    static func retryable(_ phase: Phase) -> Bool {
        phase == .placeholder || phase == .failed
    }

    /// Paper footprint of an inline image row. Only decodable bytes earn the
    /// fitted picture frame; an image that is not here yet (no URL, still
    /// downloading, or undecodable) is a compact status card, never an empty
    /// picture-sized slab. The row grows once real bytes decode.
    enum Frame: Equatable {
        case picture
        case compact
    }

    /// Compact status card: about one thumbnail tall, hugging its text.
    static let compactMinHeight: Double = 64
    static let compactMinWidth: Double = 180
    static let compactMaxWidth: Double = 300

    static func frame(pictureAvailable: Bool) -> Frame {
        pictureAvailable ? .picture : .compact
    }

    /// Phone cache keys for every variant of one image (inline thumb, display,
    /// progressive thumbnail). A preview upgrading to its display variant keeps
    /// the picture frame while the larger file downloads.
    static func cacheIds(variants: [String?], encrypted: Bool) -> [String] {
        var seen = Set<String>()
        var ids: [String] = []
        for case let variant? in variants where !variant.isEmpty {
            let id = encrypted ? "\(variant)-e2e-v1" : variant
            if seen.insert(id).inserted { ids.append(id) }
        }
        return ids
    }
}

/// Launch-scoped proof of which inline image bytes decode on this phone.
/// Layout (sizing templates included) asks the same ledger the visible cell
/// updates, so a measured row and its rendered frame always agree. A disk-cached
/// file counts as available until it fails to decode; cache lookups never touch
/// the network.
@MainActor
final class AgentImagePictureLedger {
    static let shared = AgentImagePictureLedger()

    private var decoded = Set<String>()
    private var undecodable = Set<String>()
    private let capacity: Int

    init(capacity: Int = 1024) {
        self.capacity = capacity
    }

    func hasPicture(_ ids: [String], cached: (String) -> Bool) -> Bool {
        for id in ids where !undecodable.contains(id) {
            if decoded.contains(id) || cached(id) { return true }
        }
        return false
    }

    func recordDecoded(_ id: String) {
        if decoded.count >= capacity { decoded.removeAll(keepingCapacity: true) }
        undecodable.remove(id)
        decoded.insert(id)
    }

    func recordUndecodable(_ id: String) {
        if undecodable.count >= capacity { undecodable.removeAll(keepingCapacity: true) }
        decoded.remove(id)
        undecodable.insert(id)
    }

    /// An explicit retry gives the bytes a fresh chance.
    func forget(_ ids: [String]) {
        for id in ids {
            decoded.remove(id)
            undecodable.remove(id)
        }
    }
}
