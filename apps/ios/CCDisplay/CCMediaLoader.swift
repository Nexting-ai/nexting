import Foundation

/// Transcript images for the Claude Code paper.
///
/// Production reads images from Nexting's media service. The open-source app
/// has no such service: the paired computer seals the bytes with the
/// session key and stores them on the person's own server, and the app's
/// session protocol (`SessionTransport.readImage`) downloads and opens them.
/// This type only caches the opened bytes on disk under Caches, keyed by the
/// media reference, so scrolling never repeats a download.
final class CCMediaLoader: @unchecked Sendable {
    static let shared = CCMediaLoader()

    /// Installed by the app for the open conversation. Returns the opened
    /// image bytes, or nil when the computer's server no longer has them.
    var fetch: (@Sendable (_ media: CCTranscriptMedia, _ address: String) async -> Data?)?

    private let lock = NSLock()
    private var inflight: [String: Task<String?, Never>] = [:]
    private lazy var directory: URL? = {
        guard let root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
        let dir = root.appendingPathComponent("cc-media", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    private func fileURL(_ mediaId: String) -> URL? {
        let safe = mediaId.unicodeScalars.map { CharacterSet.alphanumerics.contains($0) ? String($0) : "_" }.joined()
        return directory?.appendingPathComponent(String(safe.suffix(120)))
    }

    func localPath(for mediaId: String) -> String? {
        guard let url = fileURL(mediaId), FileManager.default.fileExists(atPath: url.path) else { return nil }
        return url.path
    }

    func deleteFile(mediaId: String) {
        guard let url = fileURL(mediaId) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// An address the server has stated it will no longer serve.
    func isExpired(mediaId: String, url: String?, expiresAt: String? = nil) -> Bool {
        guard let expiresAt, let date = ISO8601DateFormatter().date(from: expiresAt) else { return false }
        return date < Date() && localPath(for: mediaId) == nil
    }

    func localPathOrDownload(mediaId: String, url: String?, media: CCTranscriptMedia) async -> String? {
        if let path = localPath(for: mediaId) { return path }
        guard let address = url, !address.isEmpty, let fetch, let destination = fileURL(mediaId) else { return nil }
        let task: Task<String?, Never> = lock.withLock {
            if let running = inflight[mediaId] { return running }
            let created = Task<String?, Never> {
                guard let data = await fetch(media, address), !data.isEmpty else { return nil }
                do { try data.write(to: destination, options: .atomic) } catch { return nil }
                return destination.path
            }
            inflight[mediaId] = created
            return created
        }
        let path = await task.value
        lock.withLock { inflight[mediaId] = nil }
        return path
    }
}
