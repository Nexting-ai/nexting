#if os(macOS)
    import AppKit
    import QuartzCore
    import CoreVideo
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    private final class LatestFrame: @unchecked Sendable {
        private let lock = NSLock()
        private var frame: HostCapturedFrame?
        private var count = 0

        func store(_ frame: HostCapturedFrame) {
            lock.withLock {
                self.frame = frame
                count += 1
            }
        }

        var snapshot: (frame: HostCapturedFrame?, count: Int) {
            lock.withLock { (frame, count) }
        }
    }

    /// Lets AppKit draw and commit the test window from the test's main actor.
    @MainActor
    private func pumpMainRunLoop(_ seconds: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    /// BGRA pixel at a display point (top-left global coordinates).
    private func pixel(
        _ frame: HostCapturedFrame, globalX: Double, globalY: Double
    ) -> (r: Int, g: Int, b: Int)? {
        let buffer = frame.pixelBuffer
        let bounds = frame.display.framePoints
        // The session output size can be larger than this display's aspect;
        // ScreenCaptureKit aspect-fits the display and centres it.
        let width = Double(CVPixelBufferGetWidth(buffer))
        let height = Double(CVPixelBufferGetHeight(buffer))
        let scale = min(width / bounds.width, height / bounds.height)
        let offsetX = (width - bounds.width * scale) / 2
        let offsetY = (height - bounds.height * scale) / 2
        let x = Int(offsetX + (globalX - bounds.x) * scale)
        let y = Int(offsetY + (globalY - bounds.y) * scale)
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer),
            x >= 0, y >= 0,
            x < CVPixelBufferGetWidth(buffer), y < CVPixelBufferGetHeight(buffer)
        else { return nil }
        let row = base.advanced(by: y * CVPixelBufferGetBytesPerRow(buffer))
        let p = row.advanced(by: x * 4).assumingMemoryBound(to: UInt8.self)
        return (Int(p[2]), Int(p[1]), Int(p[0]))
    }

    /// Real windows + real ScreenCaptureKit through the shipping
    /// `HostDisplayCapture`: a shield-level window is in the picture until
    /// `applyPrivacyExclusion` updates the live filter, then it is not.
    /// Shows a small red square for ~2s; opt-in, needs Screen Recording.
    @MainActor
    @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_REAL_PRIVACY_E2E"] == "1"))
    func realCaptureExcludesPrivacyWindowFromLiveStream() async throws {
        _ = NSApplication.shared
        NSApplication.shared.setActivationPolicy(.prohibited)
        let screen = try #require(NSScreen.screens.first)
        let mainHeight = screen.frame.maxY
        let rect = NSRect(x: screen.frame.minX + 40, y: screen.frame.minY + 40, width: 120, height: 120)
        let panel = NSPanel(
            contentRect: rect, styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered, defer: false
        )
        panel.backgroundColor = NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)
        panel.isOpaque = true
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.level = HostPrivacyCoverShield.windowLevel
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.orderFrontRegardless()
        panel.display()
        CATransaction.flush()
        pumpMainRunLoop(0.3)
        defer { panel.orderOut(nil) }
        let windowID = UInt32(panel.windowNumber)
        let screenNumber = try #require(
            screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        )

        let latest = LatestFrame()
        let capture = HostDisplayCapture(displayId: screenNumber.uint32Value, includeCursor: false)
        _ = try await capture.start(
            profile: .sharp,
            frameHandler: { latest.store($0) },
            eventHandler: { _ in }
        )
        // Global top-left coordinates of the panel centre.
        let centreX = rect.midX
        let centreY = mainHeight - rect.midY
        func sampleAfterNewFrames() async throws -> (r: Int, g: Int, b: Int) {
            let before = latest.snapshot.count
            // Nudge the panel so ScreenCaptureKit emits a fresh frame.
            for step in 0..<40 {
                panel.backgroundColor = NSColor(
                    srgbRed: 1, green: 0, blue: CGFloat(step % 2) * 0.02, alpha: 1
                )
                panel.display()
                CATransaction.flush()
                pumpMainRunLoop(0.05)
                try await Task.sleep(for: .milliseconds(20))
                if latest.snapshot.count > before + 3 { break }
            }
            let frame = try #require(latest.snapshot.frame)
            let reference = pixel(frame, globalX: centreX + 200, globalY: centreY)
            print("privacy-e2e frames=\(latest.snapshot.count) display=\(frame.display.framePoints) size=\(CVPixelBufferGetWidth(frame.pixelBuffer))x\(CVPixelBufferGetHeight(frame.pixelBuffer)) reference=\(String(describing: reference))")
            return try #require(pixel(frame, globalX: centreX, globalY: centreY))
        }

        let visible = try await sampleAfterNewFrames()
        #expect(visible.r > 200 && visible.g < 60, "window should be captured before exclusion: \(visible)")

        let result = await capture.applyPrivacyExclusion(windowIDs: [windowID])
        #expect(result == .applied)
        try await Task.sleep(for: .milliseconds(300))
        let excluded = try await sampleAfterNewFrames()
        print("privacy-e2e before=\(visible) after=\(excluded) result=\(result)")
        #expect(!(excluded.r > 200 && excluded.g < 60), "window must be absent after exclusion: \(excluded)")

        await capture.clearPrivacyExclusion()
        await capture.stop()
    }

    /// Real window server, invisible covers (never revealed): a cover just
    /// ordered front may not be listed yet, but every physical display is
    /// confirmed covered shortly after, and a foreign same-level window
    /// above a cover is detected until the cover is re-fronted.
    @MainActor
    @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_REAL_PRIVACY_E2E"] == "1"))
    func realCoversAreConfirmedOnEveryDisplayAndLevelIntrudersAreSeen() async throws {
        _ = NSApplication.shared
        NSApplication.shared.setActivationPolicy(.prohibited)
        let shield = HostPrivacyCoverShield(onScreensChanged: {}) {
            HostPrivacyCoverCopy.hint(for: .defaultRelease, chinese: true)
        }
        defer { shield.invalidate() }
        let physical = HostPrivacyCoverShield.physicalDisplays().count
        let immediate = shield.stage()
        print("privacy-e2e immediate covered=\(immediate.coveredDisplays) uncovered=\(immediate.uncoveredDisplays)")
        var settled = immediate
        for _ in 0..<20 where settled.uncoveredDisplays > 0 {
            pumpMainRunLoop(0.05)
            settled = shield.stage()
        }
        print("privacy-e2e settled covered=\(settled.coveredDisplays) uncovered=\(settled.uncoveredDisplays) physical=\(physical)")
        #expect(settled.coveredDisplays == physical)
        #expect(settled.uncoveredDisplays == 0)
        let coverID = try #require(settled.windowIDs.first)

        let screen = try #require(NSScreen.screens.first)
        let intruder = NSPanel(
            contentRect: NSRect(x: screen.frame.minX + 40, y: screen.frame.minY + 40, width: 80, height: 80),
            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false
        )
        intruder.alphaValue = 0
        intruder.ignoresMouseEvents = true
        intruder.level = HostPrivacyCoverShield.windowLevel
        intruder.collectionBehavior = [.canJoinAllSpaces, .stationary]
        intruder.orderFrontRegardless()
        defer { intruder.orderOut(nil) }
        pumpMainRunLoop(0.2)
        let covers = settled.windowIDs
        let coverOnMain = try #require(covers.first { id in
            HostPrivacyCoverShield.sameLevelWindowAbove(windowID: id, level: HostPrivacyCoverShield.windowLevel.rawValue, ignoring: covers)
        }, "an intruder above a cover must be seen (cover \(coverID))")
        _ = shield.stage() // re-fronts every cover
        pumpMainRunLoop(0.2)
        #expect(!HostPrivacyCoverShield.sameLevelWindowAbove(
            windowID: coverOnMain, level: HostPrivacyCoverShield.windowLevel.rawValue, ignoring: covers
        ))
    }
#endif
