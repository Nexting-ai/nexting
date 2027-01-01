#if os(macOS)
import CoreMedia
import CoreVideo
import Foundation
import NextingRemoteProtocol
import ScreenCaptureKit
import Testing
@testable import NextingRemoteMac

@Test func replayMarksNoNewContentAndKeepsTheSameBuffer() throws {
    let buffer = try contentEvidencePixelBuffer()
    let display = HostDisplayGeometry(id: "test",
        framePoints: .init(x: 0, y: 0, width: 4, height: 4),
        pixelWidth: 4, pixelHeight: 4)
    let fresh = HostCapturedFrame(pixelBuffer: buffer, timestampNs: 10, display: display)
    #expect(fresh.hasNewContent) // source-compatible for non-SCK capture callers
    let replay = fresh.replayed(timestampNs: 200_000_010)
    #expect(!replay.hasNewContent)
    #expect(replay.pixelBuffer === fresh.pixelBuffer)
    #expect(replay.timestampNs == 200_000_010)
    #expect(replay.display == fresh.display)
    #expect(!replay.replayed(timestampNs: 400_000_010).hasNewContent)
}

@Test func onlyCompleteScreenCaptureStatusIsFreshContentEvidence() throws {
    let buffer = try contentEvidencePixelBuffer()
    var description: CMVideoFormatDescription?
    #expect(CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault,
        imageBuffer: buffer, formatDescriptionOut: &description) == noErr)
    var timing = CMSampleTimingInfo(duration: .invalid,
        presentationTimeStamp: CMTime(value: 1, timescale: 30), decodeTimeStamp: .invalid)
    var output: CMSampleBuffer?
    #expect(CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault,
        imageBuffer: buffer, formatDescription: try #require(description),
        sampleTiming: &timing, sampleBufferOut: &output) == noErr)
    let sample = try #require(output)
    #expect(!HostCaptureContentEvidence.hasNewContent(sample))
    let attachments = try #require(CMSampleBufferGetSampleAttachmentsArray(sample,
        createIfNecessary: true)) as NSArray
    let attachment = try #require(attachments.firstObject as? NSMutableDictionary)
    for status in [SCFrameStatus.complete, .idle, .blank, .suspended, .started, .stopped] {
        attachment[SCStreamFrameInfo.status.rawValue] = status.rawValue
        #expect(HostCaptureContentEvidence.hasNewContent(sample) == (status == .complete))
    }
    attachment[SCStreamFrameInfo.status.rawValue] = "complete"
    #expect(!HostCaptureContentEvidence.hasNewContent(sample))
}

private func contentEvidencePixelBuffer() throws -> CVPixelBuffer {
    var output: CVPixelBuffer?
    #expect(CVPixelBufferCreate(kCFAllocatorDefault, 4, 4,
        kCVPixelFormatType_32BGRA, nil, &output) == kCVReturnSuccess)
    return try #require(output)
}

@Test func idleReplayKeepsTheFinalPictureAndDisplayOfABurst() throws {
    let hold = HostReplayFrameHold()
    for value: UInt8 in [11, 22, 33] {
        let buffer = try contentEvidencePixelBuffer()
        CVPixelBufferLockBaseAddress(buffer, [])
        let address = try #require(CVPixelBufferGetBaseAddress(buffer))
        memset(address, Int32(value), CVPixelBufferGetBytesPerRow(buffer) * 4)
        CVPixelBufferUnlockBaseAddress(buffer, [])
        let display = HostDisplayGeometry(id: String(value),
            framePoints: .init(x: 0, y: 0, width: 4, height: 4),
            pixelWidth: 4, pixelHeight: 4)
        hold.consider(.init(pixelBuffer: buffer, timestampNs: Int64(value), display: display))
        // The capture IOSurface can be reused immediately after the callback.
        CVPixelBufferLockBaseAddress(buffer, [])
        memset(address, 0, CVPixelBufferGetBytesPerRow(buffer) * 4)
        CVPixelBufferUnlockBaseAddress(buffer, [])
    }
    for _ in 0..<3 {
        let replay = try #require(hold.snapshotAndBump(by: 200_000_000))
        #expect(replay.display.id == "33")
        #expect(replay.isReplay && !replay.hasNewContent)
        CVPixelBufferLockBaseAddress(replay.pixelBuffer, .readOnly)
        let address = try #require(CVPixelBufferGetBaseAddress(replay.pixelBuffer))
        #expect(address.load(as: UInt8.self) == 33)
        CVPixelBufferUnlockBaseAddress(replay.pixelBuffer, .readOnly)
    }
    hold.clear()
    #expect(hold.snapshotAndBump(by: 1) == nil)
}
#endif
