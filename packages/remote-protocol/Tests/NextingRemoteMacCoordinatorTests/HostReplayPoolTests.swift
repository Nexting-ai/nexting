#if os(macOS)
import CoreVideo
import Foundation
import Testing
@testable import NextingRemoteMac

private func replaySource(_ value: UInt32, width: Int = 32, height: Int = 16) throws -> CVPixelBuffer {
    var buffer: CVPixelBuffer?
    try #require(CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA,
        [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer) == kCVReturnSuccess)
    let result = try #require(buffer)
    CVPixelBufferLockBaseAddress(result, [])
    CVPixelBufferGetBaseAddress(result)?.storeBytes(of: value, as: UInt32.self)
    CVPixelBufferUnlockBaseAddress(result, [])
    return result
}
private func firstPixel(_ buffer: CVPixelBuffer) -> UInt32? {
    CVPixelBufferLockBaseAddress(buffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
    return CVPixelBufferGetBaseAddress(buffer)?.load(as: UInt32.self)
}

@Test func replayPoolBoundsOutstandingPicturesAndResumesAfterRelease() throws {
    let pool = HostReplayBufferPool(capacity: 3)
    let source = try replaySource(0x11223344)
    var held: [CVPixelBuffer] = []
    for _ in 0..<3 { held.append(try #require(pool.copy(source))) }
    #expect(pool.copy(source) == nil, "A consumer holding old pictures must not cause unlimited allocations")
    #expect(held.allSatisfy { firstPixel($0) == 0x11223344 })
    held.removeAll()
    #expect(pool.copy(source) != nil)
}

@Test func replayPoolDoesNotOverwriteAnEncoderOwnedPicture() throws {
    let pool = HostReplayBufferPool(capacity: 3)
    let old = try #require(pool.copy(replaySource(0x11223344)))
    for _ in 0..<30 {
        let fresh = try #require(pool.copy(replaySource(0x55667788)))
        #expect(firstPixel(fresh) == 0x55667788)
        #expect(firstPixel(old) == 0x11223344)
    }
    let resized = try #require(pool.copy(replaySource(0x99AABBCC, width: 64)))
    #expect(CVPixelBufferGetWidth(resized) == 64)
    #expect(firstPixel(old) == 0x11223344)
}

@Test func captureActivityRejectsAnOldStreamAfterReset() {
    let activity = HostCaptureActivity()
    let old = activity.begin()
    activity.record(epoch: old)
    activity.recordPreparation(milliseconds: 250, epoch: old)
    #expect(activity.snapshot.preparationMaxMs == 250)
    #expect(activity.snapshot.frames == 1)
    let next = activity.begin()
    #expect(activity.snapshot.lastFrameAt != nil, "A silent replacement must have a liveness deadline")
    activity.record(epoch: old)
    activity.recordPreparation(milliseconds: 999, epoch: old)
    #expect(activity.snapshot.preparationSamples == 0)
    #expect(activity.snapshot.frames == 0)
    activity.record(epoch: next)
    #expect(activity.snapshot.frames == 1)
    activity.clear()
    activity.record(epoch: next)
    #expect(activity.snapshot.lastFrameAt == nil)
}

@Test func replayHoldDoesNotRewindAfterPoolPressure() throws {
    let hold = HostReplayFrameHold()
    let display = HostDisplayGeometry(id: "test", framePoints: .init(x: 0, y: 0, width: 32, height: 16), pixelWidth: 32, pixelHeight: 16)
    var inFlight: [HostCapturedFrame] = []
    for value: UInt32 in 1...4 {
        hold.consider(.init(pixelBuffer: try replaySource(value), timestampNs: Int64(value), display: display))
        inFlight.append(try #require(hold.snapshotAndBump(by: 1)))
    }
    hold.consider(.init(pixelBuffer: try replaySource(5), timestampNs: 5, display: display))
    #expect(hold.snapshotAndBump(by: 1) == nil)
    #expect(inFlight.map { firstPixel($0.pixelBuffer) } == [1, 2, 3, 4])
    inFlight.removeAll()
    hold.consider(.init(pixelBuffer: try replaySource(6), timestampNs: 6, display: display))
    #expect(firstPixel(try #require(hold.snapshotAndBump(by: 1)).pixelBuffer) == 6)
}

@Test func retiredCaptureCannotRefillReplayAfterClear() throws {
    let hold = HostReplayFrameHold()
    let display = HostDisplayGeometry(id: "test", framePoints: .init(x: 0, y: 0, width: 32, height: 16), pixelWidth: 32, pixelHeight: 16)
    hold.clear()
    hold.consider(.init(pixelBuffer: try replaySource(1), timestampNs: 1, display: display), isCurrent: { false })
    #expect(hold.snapshotAndBump(by: 1) == nil)
}
#endif
