#if os(macOS)
    import AppKit
    import CoreGraphics
    import CryptoKit
    import Foundation
    import ImageIO
    import NextingRemoteProtocol
    import UniformTypeIdentifiers

    public struct HostCoverSnapshot: Sendable {
        public let jpeg: Data
        public let fingerprint: String

        public init(jpeg: Data, fingerprint: String) {
            self.jpeg = jpeg
            self.fingerprint = fingerprint
        }
    }

    public enum HostCoverCapture {
        public static func snapshot() -> HostCoverSnapshot? {
            autoreleasepool {
                guard let source = wallpaperURL(),
                    let image = loadImage(source)
                else {
                    return nil
                }
                guard let jpeg = encode(image) else { return nil }
                return .init(jpeg: jpeg, fingerprint: fingerprint(for: source))
            }
        }

        public static func wallpaperURL(allowDefaultFallback: Bool = true) -> URL? {
            if let screen = NSScreen.main,
                let url = NSWorkspace.shared.desktopImageURL(for: screen),
                FileManager.default.fileExists(atPath: url.path)
            {
                return url
            }
            guard allowDefaultFallback else { return nil }
            let fallback = URL(
                fileURLWithPath:
                    "/System/Library/CoreServices/DefaultDesktop.heic"
            )
            return FileManager.default.fileExists(atPath: fallback.path)
                ? fallback
                : nil
        }

        /// Sample the selected source twice so a decode that straddles a wallpaper switch is discarded.
        static func wallpaperEnvelope(_ query: RemoteWallpaperQuery, hostID: String,
                                     source: @MainActor @Sendable () -> URL? = { wallpaperURL(allowDefaultFallback: false) }) async throws -> RemoteWallpaperEnvelope? {
            guard let url = await source(), fingerprint(for: url) == query.version,
                  !Task.isCancelled, let image = loadImage(url), let jpeg = encode(image),
                  await source() == url, fingerprint(for: url) == query.version else { return nil }
            return try RemoteWallpaperEnvelope(jpeg: jpeg, recipient: query.publicKey, hostID: hostID, version: query.version)
        }

        public static func fingerprint(for url: URL) -> String {
            let values = try? url.resourceValues(
                forKeys: [.fileSizeKey, .contentModificationDateKey]
            )
            let size = values?.fileSize ?? 0
            let modified = values?.contentModificationDate?.timeIntervalSince1970
                ?? 0
            let raw = "\(url.standardizedFileURL.path)|\(size)|\(modified)"
            let digest = SHA256.hash(data: Data(raw.utf8))
            return digest.map { String(format: "%02x", $0) }.joined()
        }

        public static func loadImage(_ url: URL) -> CGImage? {
            let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
            guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions)
            else {
                return nil
            }
            let thumbnailOptions = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: RemoteHostCoverPolicy.maxEdge,
                kCGImageSourceShouldCache: false,
                kCGImageSourceShouldCacheImmediately: false,
            ] as CFDictionary
            return CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions)
        }

        public static func encode(_ image: CGImage) -> Data? {
            let maxEdge = CGFloat(RemoteHostCoverPolicy.maxEdge)
            let longest = CGFloat(max(image.width, image.height))
            let scale = longest > 0 ? min(1, maxEdge / longest) : 1
            let width = max(1, Int((CGFloat(image.width) * scale).rounded()))
            let height = max(1, Int((CGFloat(image.height) * scale).rounded()))
            guard let context = CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
            ) else {
                return nil
            }
            context.interpolationQuality = .high
            context.draw(
                image,
                in: CGRect(x: 0, y: 0, width: width, height: height)
            )
            guard let scaled = context.makeImage() else { return nil }
            for quality in [0.72, 0.56, 0.4] as [CGFloat] {
                let data = NSMutableData()
                guard let destination = CGImageDestinationCreateWithData(
                    data,
                    UTType.jpeg.identifier as CFString,
                    1,
                    nil
                ) else {
                    return nil
                }
                CGImageDestinationAddImage(
                    destination,
                    scaled,
                    [kCGImageDestinationLossyCompressionQuality: quality]
                        as CFDictionary
                )
                guard CGImageDestinationFinalize(destination) else {
                    continue
                }
                let jpeg = data as Data
                if RemoteHostCoverPolicy.isAcceptableJpeg(jpeg) {
                    return jpeg
                }
            }
            return nil
        }
    }
#endif
