import CoreVideo
import XCTest
@testable import NextingRemoteMac

final class HostRealtimeWindowTests: XCTestCase {
    private let display = HostDisplayGeometry(id: "test", framePoints: HostRect(x: -500, y: 40, width: 200, height: 100),
                                              pixelWidth: 100, pixelHeight: 50)

    private func frame(_ ns: Int64, _ blue: UInt8, fresh: Bool = true, replay: Bool = false) throws -> HostCapturedFrame {
        var value: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(nil, 100, 50, kCVPixelFormatType_32BGRA, nil, &value), kCVReturnSuccess)
        let buffer = try XCTUnwrap(value)
        CVPixelBufferLockBaseAddress(buffer, [])
        let ptr = try XCTUnwrap(CVPixelBufferGetBaseAddress(buffer))
        memset(ptr, 0, CVPixelBufferGetDataSize(buffer))
        ptr.storeBytes(of: blue, toByteOffset: CVPixelBufferGetBytesPerRow(buffer) * 49 + 396, as: UInt8.self)
        CVPixelBufferUnlockBaseAddress(buffer, [])
        return HostCapturedFrame(pixelBuffer: buffer, timestampNs: ns, display: display, hasNewContent: fresh, isReplay: replay)
    }

    func testOnlyNewPixelsInvalidateCurrentRevision() throws {
        let box = RealtimePictures()
        box.publish(try frame(10, 4, fresh: false))
        box.publish(try frame(11, 0, replay: true))
        XCTAssertNil(try box.snapshot())
        box.publish(try frame(12, 3))
        let first = try XCTUnwrap(box.snapshot()).0
        box.publish(try frame(14, 3))
        box.publish(try frame(13, 1))
        XCTAssertEqual(try box.snapshot()?.1.timestampNs, 14)
        var calls = 0
        try box.deliver(first) { calls += 1 }
        box.publish(try frame(15, 4))
        box.publish(try frame(16, 3))
        XCTAssertThrowsError(try box.deliver(first) { calls += 1 })
        XCTAssertEqual(calls, 1)
    }

    func testHumanStopIsTerminalIncludingLateCallbacks() throws {
        let box = RealtimePictures()
        box.publish(try frame(1, 1))
        let revision = try XCTUnwrap(box.snapshot()).0
        box.stop(.interrupted)
        box.publish(try frame(2, 2))
        box.stop(.captureFailed)
        XCTAssertThrowsError(try box.snapshot()) { XCTAssertEqual($0 as? RealtimeWindowError, .interrupted) }
        XCTAssertThrowsError(try box.deliver(revision) { XCTFail("posted after takeover") })
    }

    func testPointUsesWindowOriginAndScaleAndRejectsStaleOrOutside() throws {
        let now = ContinuousClock.now
        let t = RealtimeClickTicket(id: UUID(), revision: 1, geometry: display, expires: now + .milliseconds(250))
        XCTAssertEqual(try t.point(id: t.id, x: 99, y: 49, now: now), CGPoint(x: -301, y: 139))
        for (x,y) in [(-1,0),(0,-1),(100,0),(0,50)] {
            XCTAssertThrowsError(try t.point(id: t.id, x: x, y: y, now: now))
        }
        XCTAssertThrowsError(try t.point(id: UUID(), x: 0, y: 0, now: now))
        XCTAssertThrowsError(try t.point(id: t.id, x: 0, y: 0, now: t.expires))
    }
}
