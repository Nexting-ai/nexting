#if os(macOS)
    import CoreGraphics
    import CoreVideo
    import Foundation
    import Testing

    @testable import NextingRemoteMac
    @testable import NextingRemoteProtocol

    @Test
    func directDisplayFrameBuildsAPixelBufferFromACGImage() {
        let width = 2
        let height = 2
        var pixel: [UInt8] = [0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255]
        let space = CGColorSpaceCreateDeviceRGB()
        guard
            let context = CGContext(
                data: &pixel,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: space,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ),
            let image = context.makeImage()
        else {
            Issue.record("could not build a test CGImage")
            return
        }
        let buffer = HostDirectDisplayFrame.pixelBuffer(from: image)
        #expect(buffer != nil)
        #expect(CVPixelBufferGetWidth(buffer!) == 2)
        #expect(CVPixelBufferGetHeight(buffer!) == 2)
    }

    @Test
    func directDisplayFallbackCapsFrameRate() {
        #expect(
            HostDirectDisplayFrame.frameInterval(profile: .sharp)
                == .milliseconds(1_000 / 15)
        )
        #expect(
            HostDirectDisplayFrame.frameInterval(profile: .responsive)
                == .milliseconds(1_000 / 15)
        )
    }

    @Test
    func windowListCaptureRectUsesDisplayBounds() {
        let main = CGRect(x: 0, y: 0, width: 1_920, height: 1_080)
        #expect(
            HostDirectDisplayFrame.windowListCaptureRect(
                displayBounds: main
            ) == main
        )
        let right = CGRect(x: 1_920, y: -360, width: 2_560, height: 1_440)
        #expect(
            HostDirectDisplayFrame.windowListCaptureRect(
                displayBounds: right
            ) == right
        )
    }

    @Test
    func directCaptureRespectsTheNegotiatedPointerOnBothSidesOfUnlock() {
        let level = CGWindowLevelForKey(.cursorWindow)
        func window(_ id: UInt32, _ name: String?, layer: Int32 = 0) -> [String: Any] {
            var row: [String: Any] = [
                kCGWindowNumber as String: id,
                kCGWindowLayer as String: layer
            ]
            if let name { row[kCGWindowName as String] = name }
            return row
        }
        let windows = [
            window(1, "Cursor", layer: level), window(2, "StatusIndicator", layer: level),
            window(3, "Cursor"), window(4, nil, layer: level),
            window(5, "LoginWindow"), window(6, "Cover"), window(7, "Cursor", layer: level)
        ]
        for locked in [true, false] {
            for features in [["cursor.local.v1"], ["cursor.sprite.v1"], ["cursor.video.v1"], []] {
                let video = RemoteCursorCapturePolicy.burnIntoVideo(features: features)
                let excluded = HostDirectDisplayFrame.exclusions(
                    in: windows, locked: locked, includeCursor: video, registered: [6]
                )
                var expected: Set<UInt32> = locked ? [] : [6]
                if !video { expected.formUnion([1, 4, 7]) }
                #expect(excluded == expected)
            }
        }
    }

    @Test
    func localPointerNeverRetriesWithAnUnfilteredDisplayImage() {
        var unfiltered = false
        let result = HostDirectDisplayFrame.captureImage(
            includeCursor: false, filtered: { nil }, unfiltered: { unfiltered = true; return nil }
        )
        #expect(result == nil)
        #expect(!unfiltered)
        _ = HostDirectDisplayFrame.captureImage(
            includeCursor: true, filtered: { nil }, unfiltered: { unfiltered = true; return nil }
        )
        #expect(unfiltered)
    }

    @Test
    func lockScreenGrabCompositesOnScreenWindowsBeforeDisplayImage() throws {
        let tests = URL(fileURLWithPath: #filePath)
        let source = tests
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent(
                "Sources/NextingRemoteMac/HostDirectDisplayFrame.swift"
            )
        let text = try String(contentsOf: source, encoding: .utf8)
        #expect(text.contains("CGWindowListCreateImage"))
        #expect(text.contains("optionOnScreenOnly"))
        guard let windowList = text.range(of: "CGWindowListCreateImage"),
            let displayImage = text.range(of: "CGDisplayCreateImage")
        else {
            Issue.record("lock-screen grab must try window-list then display")
            return
        }
        #expect(windowList.lowerBound < displayImage.lowerBound)
    }
#endif
