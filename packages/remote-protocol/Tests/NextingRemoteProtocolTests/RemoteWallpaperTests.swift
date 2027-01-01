import Foundation
import NextingRemoteProtocol
import Testing

@Test func RemoteWallpaperRoundTripsOrderedChunks() {
    let version = String(repeating: "a", count: 64)
    let jpeg = Data([0xff, 0xd8, 0xff]) + Data(repeating: 42, count: 40_000)
    let frames = RemoteWallpaper.frames(version: version, jpeg: jpeg)
    #expect(frames.count == 3)
    var receiver = RemoteWallpaper.Receiver()
    #expect(receiver.receive(frames[1]) == nil)
    #expect(receiver.receive(frames[0]) == nil)
    #expect(receiver.receive(frames[1]) == nil)
    let result = receiver.receive(frames[2])
    #expect(result?.0 == version)
    #expect(result?.1 == jpeg)
    #expect(receiver.receive(frames[2]) == nil)
}

@Test func RemoteWallpaperRejectsInvalidOrOversizedJpeg() {
    let version = String(repeating: "a", count: 64)
    #expect(RemoteWallpaper.frames(version: "bad", jpeg: Data([0xff, 0xd8, 0xff])).isEmpty)
    #expect(RemoteWallpaper.frames(version: version, jpeg: Data([0, 0, 0])).isEmpty)
    #expect(RemoteWallpaper.frames(version: version, jpeg: Data([0xff, 0xd8, 0xff]) + Data(count: 96_000)).isEmpty)
}

@Test func RemoteWallpaperMaximumJpegFitsTransportFrames() {
    let version = String(repeating: "a", count: 64)
    let data = Data([0xff, 0xd8, 0xff]) + Data(repeating: 0xff, count: RemoteHostCoverPolicy.maxBytes - 3)
    let frames = RemoteWallpaper.frames(version: version, jpeg: data)
    #expect(frames.count == 6)
    var receiver = RemoteWallpaper.Receiver()
    #expect(frames.compactMap { receiver.receive($0)?.1 } == [data])
}
