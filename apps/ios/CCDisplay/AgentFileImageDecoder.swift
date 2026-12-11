import Foundation
import ImageIO
import UIKit

enum AgentFileImageDecoder {
    private static let keptPNGChunks: Set<String> = [
        "IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "pHYs",
        "bKGD", "sBIT", "iCCP",
    ]

    static func image(at url: URL, maxPixelSize: Int = 4_096) -> UIImage? {
        let data = (try? Data(contentsOf: url)) ?? Data()
        if let image = image(from: previewData(from: data), maxPixelSize: maxPixelSize) {
            return image
        }
        if !data.isEmpty, let image = image(from: data, maxPixelSize: maxPixelSize) {
            return image
        }
        return UIImage(contentsOfFile: url.path)
    }

    static func animatedImage(
        at url: URL,
        maxPixelSize: Int = 2_048,
        maxFrameCount: Int = 200,
        maxDecodedBytes: Int64 = 80 * 1024 * 1024
    ) -> UIImage? {
        guard let data = try? Data(contentsOf: url),
              let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            return image(at: url, maxPixelSize: maxPixelSize)
        }
        let count = CGImageSourceGetCount(source)
        guard count > 0 else { return image(at: url, maxPixelSize: maxPixelSize) }
        var frames: [UIImage] = []
        var duration: TimeInterval = 0
        var decodedBytes: Int64 = 0
        if count <= maxFrameCount {
            for index in 0..<count {
                guard let cgImage = thumbnail(
                    source: source, index: index, maxPixelSize: maxPixelSize)
                else {
                    frames.removeAll()
                    break
                }
                decodedBytes += Int64(cgImage.width) * Int64(cgImage.height) * 4
                guard decodedBytes <= maxDecodedBytes else {
                    frames.removeAll()
                    break
                }
                frames.append(UIImage(cgImage: cgImage))
                duration += gifFrameDuration(source: source, index: index)
            }
        }
        if !frames.isEmpty,
           let animated = UIImage.animatedImage(
                with: frames, duration: max(duration, 0.1)) {
            return animated
        }
        return image(at: url, maxPixelSize: 4_096)
    }

    static func previewData(from data: Data) -> Data {
        stripPNGAncillaryChunks(data) ?? data
    }

    static func image(from data: Data, maxPixelSize: Int) -> UIImage? {
        guard !data.isEmpty,
              let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            return UIImage(data: data)
        }
        if let cgImage = thumbnail(
            source: source, index: 0, maxPixelSize: maxPixelSize) {
            return UIImage(cgImage: cgImage)
        }
        if let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) {
            return UIImage(cgImage: cgImage)
        }
        return UIImage(data: data)
    }

    private static func thumbnail(
        source: CGImageSource,
        index: Int,
        maxPixelSize: Int
    ) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailFromImageIfAbsent: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(
            source, index, options as CFDictionary)
    }

    private static func gifFrameDuration(
        source: CGImageSource,
        index: Int
    ) -> TimeInterval {
        guard let properties = CGImageSourceCopyPropertiesAtIndex(
            source, index, nil) as? [CFString: Any],
              let gif = properties[kCGImagePropertyGIFDictionary]
                as? [CFString: Any] else { return 0.1 }
        let unclamped = gif[kCGImagePropertyGIFUnclampedDelayTime] as? NSNumber
        let clamped = gif[kCGImagePropertyGIFDelayTime] as? NSNumber
        return max(0.02, unclamped?.doubleValue ?? clamped?.doubleValue ?? 0.1)
    }

    static func stripPNGAncillaryChunks(_ data: Data) -> Data? {
        guard data.count >= 24,
              data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]) else {
            return nil
        }
        var output = Data(data.prefix(8))
        var offset = 8
        var sawIDAT = false
        var sawIEND = false
        while offset + 12 <= data.count {
            let length = pngLength(data, at: offset)
            guard length >= 0, offset + 12 + length <= data.count else { return nil }
            let typeStart = offset + 4
            let type = String(bytes: data[typeStart..<(typeStart + 4)], encoding: .ascii) ?? ""
            let next = offset + 12 + length
            if keptPNGChunks.contains(type) {
                output.append(data[offset..<next])
            }
            if type == "IDAT" { sawIDAT = true }
            if type == "IEND" {
                sawIEND = true
                break
            }
            offset = next
        }
        guard sawIDAT, sawIEND else { return nil }
        return output
    }

    private static func pngLength(_ data: Data, at offset: Int) -> Int {
        Int(data[offset]) << 24
            | Int(data[offset + 1]) << 16
            | Int(data[offset + 2]) << 8
            | Int(data[offset + 3])
    }
}
