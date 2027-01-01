import Foundation
import NextingRemoteProtocol

/// Read the installed Electron command bundle by ASAR index. Scanning every
/// byte of app.asar consumed the entire identity deadline on a cold host.
/// Format: https://github.com/electron/asar#excluding-multiple-resources-from-being-packed
/// nil is an interrupted/unreadable probe and must not poison the route cache.
enum HostCodexCopyCatalog {
    private struct Entry: Decodable {
        let size: Int?
        let offset: String?
        let unpacked: Bool?
        let link: String?
    }

    private struct Index: Decodable {
        let entries: [String: Entry]
        private enum Key: String, CodingKey { case files, vite = ".vite", build }
        init(from decoder: Decoder) throws {
            let root = try decoder.container(keyedBy: Key.self)
            let files = try root.nestedContainer(keyedBy: Key.self, forKey: .files)
            let vite = try files.nestedContainer(keyedBy: Key.self, forKey: .vite)
            let children = try vite.nestedContainer(keyedBy: Key.self, forKey: .files)
            let build = try children.nestedContainer(keyedBy: Key.self, forKey: .build)
            entries = try build.decode([String: Entry].self, forKey: .files)
        }
    }

    static func supportsCopy(
        fileSize: UInt64,
        isCurrent: () -> Bool = { true },
        read: (UInt64, Int) -> Data?
    ) -> Bool? {
        // Bound both native reads and CPU work, checking cancellation between
        // chunks. Never walk node_modules, renderer assets or archive padding.
        var remaining = 24 * 1024 * 1024
        func bytes(at offset: UInt64, count: Int) -> Data? {
            guard count >= 0, count <= remaining, offset <= fileSize,
                  UInt64(count) <= fileSize - offset else { return nil }
            remaining -= count
            var data = Data()
            var position = offset
            while data.count < count {
                guard isCurrent() else { return nil }
                let length = min(65_536, count - data.count)
                guard let chunk = read(position, length), chunk.count == length else { return nil }
                data.append(chunk)
                position += UInt64(length)
            }
            return isCurrent() ? data : nil
        }
        guard fileSize >= 16 else { return false }
        guard let prefix = bytes(at: 0, count: 16) else { return nil }
        func word(_ index: Int) -> Int {
            (0..<4).reduce(0) { $0 | Int(prefix[index + $1]) << ($1 * 8) }
        }
        let headerSize = word(4), jsonSize = word(12)
        guard word(0) == 4, headerSize >= 8, headerSize <= 8 * 1024 * 1024,
              word(8) == headerSize - 4, jsonSize > 0,
              jsonSize <= headerSize - 8, headerSize - 8 - jsonSize < 4,
              UInt64(headerSize) <= fileSize - 8 else { return false }
        guard let header = bytes(at: 16, count: jsonSize) else { return nil }
        guard let index = try? JSONDecoder().decode(Index.self, from: header),
              index.entries.count <= 128 else { return false }
        guard isCurrent() else { return nil }
        let payload = UInt64(headerSize) + 8
        let candidates = index.entries.filter { name, entry in
            name.hasSuffix(".js") && !name.contains("/") && entry.unpacked != true && entry.link == nil
                && (entry.size ?? 0) > 0 && (entry.size ?? Int.max) <= 4 * 1024 * 1024
        }.sorted { ($0.value.size ?? 0, $0.key) < ($1.value.size ?? 0, $1.key) }
        for (_, entry) in candidates {
            guard isCurrent() else { return nil }
            guard let size = entry.size, let raw = entry.offset,
                  !raw.isEmpty, raw.utf8.allSatisfy({ $0 >= 48 && $0 <= 57 }),
                  let offset = UInt64(raw), offset <= fileSize - payload,
                  UInt64(size) <= fileSize - payload - offset else { return false }
            guard let data = bytes(at: payload + offset, count: size) else { return nil }
            let supported = RemoteCodexCopyPolicy.supportsDefaultCopyDeeplink(in: data)
            guard isCurrent() else { return nil }
            if supported { return true }
        }
        return false
    }
}
