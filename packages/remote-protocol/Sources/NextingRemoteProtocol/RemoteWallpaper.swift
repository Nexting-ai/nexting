import Foundation

public enum RemoteWallpaper {
    public static let chunkBytes = 16_384

    public struct Request: Codable, Sendable {
        public let known: String
        public init(known: String) { self.known = known }
    }

    public struct Chunk: Codable, Sendable {
        public let version: String
        public let index: Int
        public let total: Int
        public let bytes: Data
    }

    public static func isVersion(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    public static func frames(version: String, jpeg: Data) -> [Data] {
        guard isVersion(version), RemoteHostCoverPolicy.isAcceptableJpeg(jpeg) else { return [] }
        let total = (jpeg.count + chunkBytes - 1) / chunkBytes
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        return (0..<total).compactMap { index in
            let start = jpeg.startIndex + index * chunkBytes
            let end = min(jpeg.endIndex, start + chunkBytes)
            return try? encoder.encode(Chunk(version: version, index: index, total: total, bytes: jpeg.subdata(in: start..<end)))
        }
    }

    public struct Receiver: Sendable {
        private var version: String?
        private var total = 0
        private var next = 0
        private var jpeg = Data()
        public init() {}

        public mutating func receive(_ frame: Data) -> (String, Data)? {
            guard frame.count <= 24_000,
                let chunk = try? JSONDecoder().decode(Chunk.self, from: frame),
                RemoteWallpaper.isVersion(chunk.version), (1...6).contains(chunk.total),
                (0..<chunk.total).contains(chunk.index), !chunk.bytes.isEmpty,
                chunk.bytes.count <= RemoteWallpaper.chunkBytes,
                chunk.index == chunk.total - 1 || chunk.bytes.count == RemoteWallpaper.chunkBytes
            else { self = .init(); return nil }
            if chunk.index == 0 {
                self = .init()
                version = chunk.version
                total = chunk.total
            }
            guard version == chunk.version, total == chunk.total, next == chunk.index,
                jpeg.count + chunk.bytes.count <= RemoteHostCoverPolicy.maxBytes
            else { self = .init(); return nil }
            jpeg.append(chunk.bytes)
            next += 1
            guard next == total else { return nil }
            let complete = jpeg
            self = .init()
            guard RemoteHostCoverPolicy.isAcceptableJpeg(complete) else { return nil }
            return (chunk.version, complete)
        }
    }
}
