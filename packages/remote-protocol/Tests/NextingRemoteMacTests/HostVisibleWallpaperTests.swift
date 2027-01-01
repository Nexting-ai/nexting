import CoreGraphics
import CryptoKit
import Foundation
import Testing
@testable import NextingRemoteMac
import NextingRemoteProtocol

@Test @MainActor func selectedWallpaperSwitchReplacesTheThumbnailAndDiscardsStaleRequests() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let viewer = Curve25519.KeyAgreement.PrivateKey()
    func makeWallpaper(_ name: String, color: CGColor) throws -> URL {
        let context = try #require(CGContext(data: nil, width: 16, height: 16, bitsPerComponent: 8,
            bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(color)
        context.fill(CGRect(x: 0, y: 0, width: 16, height: 16))
        let source = directory.appendingPathComponent(name)
        let image = try #require(context.makeImage())
        try #require(HostCoverCapture.encode(image)).write(to: source)
        return source
    }
    let first = try makeWallpaper("red.jpg", color: CGColor(red: 1, green: 0, blue: 0, alpha: 1))
    let second = try makeWallpaper("blue.jpg", color: CGColor(red: 0, green: 0, blue: 1, alpha: 1))
    func query(_ url: URL) -> RemoteWallpaperQuery {
        .init(publicKey: viewer.publicKey.rawRepresentation, version: HostCoverCapture.fingerprint(for: url))
    }
    func read(_ url: URL) async throws -> Data {
        let request = query(url)
        let result = try await HostCoverCapture.wallpaperEnvelope(request, hostID: "host", source: { url })
        return try #require(result).open(using: viewer, hostID: "host", version: request.version)
    }
    let red = try await read(first)
    let blue = try await read(second)
    #expect(red != blue)
    #expect(RemoteHostCoverPolicy.isAcceptableJpeg(blue))
    let obsolete = try await HostCoverCapture.wallpaperEnvelope(query(first), hostID: "host", source: { second })
    #expect(obsolete == nil)
    var reads = 0
    let switchedDuringDecode = try await HostCoverCapture.wallpaperEnvelope(query(first), hostID: "host") {
        reads += 1
        return reads == 1 ? first : second
    }
    #expect(switchedDuringDecode == nil)
}
