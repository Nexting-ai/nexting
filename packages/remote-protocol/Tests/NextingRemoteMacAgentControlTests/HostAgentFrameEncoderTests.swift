import CoreGraphics
import Foundation
import XCTest
@testable import NextingRemoteMac
import NextingRemoteProtocol

final class HostAgentFrameEncoderTests: XCTestCase {
    func testOnlyNextingPanelIsOmittedAndBlockedInAgentFrames() throws {
        let bounds = CGRect(x: -130, y: 48, width: 420, height: 96)
        func window(_ id: Int, _ title: String) -> [String: Any] {
            [kCGWindowName as String: title, kCGWindowOwnerPID as String: NSNumber(value: id),
             kCGWindowNumber as String: NSNumber(value: id), kCGWindowBounds as String: bounds.dictionaryRepresentation]
        }
        let title = "Nexting OpenSkydive"
        let windows = [window(1, title), window(2, "Nexting"), window(3, title)]
        let panels = try XCTUnwrap(HostAgentFrameEncoder.skydivePanels(in: windows) {
            $0 == 3 ? "another.app" : RemoteProductIdentity.desktopBundleIdentifier
        })
        XCTAssertEqual(Array(panels.keys), [1])
        XCTAssertTrue(panels[1]?.contains(x: -10, y: 80) == true)
        XCTAssertNil(HostAgentFrameEncoder.skydivePanels(in: windows) { _ in nil })
        var incomplete = windows[0]
        incomplete.removeValue(forKey: kCGWindowBounds as String)
        XCTAssertNil(HostAgentFrameEncoder.skydivePanels(in: [incomplete]) { _ in RemoteProductIdentity.desktopBundleIdentifier })
    }

    static func noise(_ w: Int, _ h: Int) -> CGImage {
        let ctx = CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        var generator = SystemRandomNumberGenerator()
        for y in stride(from: 0, to: h, by: 4) {
            for x in stride(from: 0, to: w, by: 4) {
                ctx.setFillColor(
                    red: .random(in: 0...1, using: &generator), green: .random(in: 0...1, using: &generator),
                    blue: .random(in: 0...1, using: &generator), alpha: 1)
                ctx.fill(CGRect(x: x, y: y, width: 4, height: 4))
            }
        }
        return ctx.makeImage()!
    }

    /// Screen-like content (flat areas) that fits without shrinking.
    static func flat(_ w: Int, _ h: Int) -> CGImage {
        let ctx = CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.setFillColor(red: 0.9, green: 0.9, blue: 0.92, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.setFillColor(red: 0.2, green: 0.4, blue: 0.8, alpha: 1)
        ctx.fill(CGRect(x: w / 4, y: h / 4, width: w / 2, height: h / 3))
        return ctx.makeImage()!
    }

    func testLongEdgeIsCappedAndAspectKept() {
        let size = HostAgentFrameBudget.plan(width: 3024, height: 1964, maxEdge: 1440)
        XCTAssertEqual(size.width, 1440)
        XCTAssertEqual(size.height, 935)
        XCTAssertEqual(HostAgentFrameBudget.plan(width: 1200, height: 800, maxEdge: 1440).width, 1200)
        let portrait = HostAgentFrameBudget.plan(width: 1000, height: 2000, maxEdge: 800)
        XCTAssertEqual(portrait.width, 400)
        XCTAssertEqual(portrait.height, 800)
    }

    func testMaxEdgeIsClampedToTheContract() {
        XCTAssertEqual(HostAgentFrameBudget.clampedMaxEdge(nil), 1440)
        XCTAssertEqual(HostAgentFrameBudget.clampedMaxEdge(100), 800)
        XCTAssertEqual(HostAgentFrameBudget.clampedMaxEdge(4000), 1600)
    }

    func testNoisyRetinaFrameFitsTheBudget() throws {
        let encoded = try HostAgentFrameBudget.encode(
            Self.noise(3024, 1964), maxEdge: 1600, encoder: HostAgentFrameBudget.imageIOJPEG)
        XCTAssertLessThanOrEqual(encoded.jpeg.count, HostAgentFrameBudget.maxBytes)
        XCTAssertLessThanOrEqual(encoded.width, 1600)
        XCTAssertEqual(encoded.jpeg.prefix(2), Data([0xFF, 0xD8]))
    }

    func testQualityLadderBeforeShrinking() throws {
        let qualities = QualityLog()
        let encoded = try HostAgentFrameBudget.encode(Self.noise(400, 200), maxEdge: 800) { _, quality in
            qualities.append(quality)
            return qualities.count < 3 ? Data(count: 300_000) : Data(count: 10)
        }
        XCTAssertEqual(qualities.values.count, 3)
        XCTAssertEqual(qualities.values[0], 0.72, accuracy: 0.0001)
        XCTAssertEqual(qualities.values[1], 0.576, accuracy: 0.0001)
        XCTAssertEqual(encoded.width, 400)
    }

    func testGivesUpAfterSixRounds() {
        XCTAssertThrowsError(
            try HostAgentFrameBudget.encode(Self.noise(800, 600), maxEdge: 800, encoder: { _, _ in Data(count: 300_000) })
        ) { XCTAssertEqual($0 as? HostAgentFrameError, .frameTooLarge) }
    }

    func testPointsPerPixelMapsBackToTheDisplay() throws {
        let enc = HostAgentFrameEncoder(
            grab: { _ in Self.flat(2880, 1800) },
            geometry: { _ in .init(id: "1", framePoints: .init(x: 0, y: 0, width: 1440, height: 900), pixelWidth: 2880, pixelHeight: 1800) },
            pointer: { .init(x: 720, y: 450) })
        let f = try enc.capture(displayId: 1, epoch: 2, maxEdge: 1440, blocked: [], secureInput: false, now: 5)
        XCTAssertEqual(f.width, 1440)
        XCTAssertEqual(f.height, 900)
        XCTAssertEqual(f.pointsPerPixel, 1.0, accuracy: 0.0001)
        XCTAssertEqual(f.epoch, 2)
        XCTAssertEqual(f.capturedAt, 5)
        XCTAssertEqual(f.displayId, "1")
        XCTAssertTrue(f.frameId.hasPrefix("f_"))
        XCTAssertEqual(f.cursor, .init(x: 720, y: 450))
        let next = try enc.capture(displayId: 1, epoch: 2, maxEdge: 1440, blocked: [], secureInput: false, now: 6)
        XCTAssertNotEqual(next.frameId, f.frameId)
    }

    func testBlockedRectsAreInFramePixelsAndClipped() throws {
        let enc = HostAgentFrameEncoder(
            grab: { _ in Self.flat(1440, 900) },
            geometry: { _ in .init(id: "2", framePoints: .init(x: 1440, y: 0, width: 1440, height: 900), pixelWidth: 1440, pixelHeight: 900) },
            pointer: { .init(x: 0, y: 0) })
        let f = try enc.capture(
            displayId: 2, epoch: 1, maxEdge: 720,
            blocked: [.init(x: 1440 + 440, y: 8, width: 560, height: 40), .init(x: 0, y: 0, width: 100, height: 100)],
            secureInput: true, now: 1)
        XCTAssertEqual(f.pointsPerPixel, 2.0, accuracy: 0.0001)
        XCTAssertEqual(f.blockedRects, [.init(x: 220, y: 4, width: 280, height: 20)])
        XCTAssertNil(f.cursor, "a pointer on another display is not on this frame")
        XCTAssertTrue(f.secureInput)
    }

    func testMissingDisplayOrPictureFails() {
        let noDisplay = HostAgentFrameEncoder(grab: { _ in Self.noise(10, 10) }, geometry: { _ in nil }, pointer: { nil })
        XCTAssertThrowsError(try noDisplay.capture(displayId: 9, epoch: 1, maxEdge: 800, blocked: [], secureInput: false, now: 1)) {
            XCTAssertEqual($0 as? HostAgentFrameError, .displayLost)
        }
        let noPicture = HostAgentFrameEncoder(
            grab: { _ in nil },
            geometry: { _ in .init(id: "1", framePoints: .init(x: 0, y: 0, width: 10, height: 10), pixelWidth: 10, pixelHeight: 10) },
            pointer: { nil })
        XCTAssertThrowsError(try noPicture.capture(displayId: 1, epoch: 1, maxEdge: 800, blocked: [], secureInput: false, now: 1)) {
            XCTAssertEqual($0 as? HostAgentFrameError, .captureFailed)
        }
    }
}

private final class QualityLog: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [Double] = []
    func append(_ value: Double) { lock.lock(); stored.append(value); lock.unlock() }
    var values: [Double] { lock.lock(); defer { lock.unlock() }; return stored }
    var count: Int { values.count }
}
