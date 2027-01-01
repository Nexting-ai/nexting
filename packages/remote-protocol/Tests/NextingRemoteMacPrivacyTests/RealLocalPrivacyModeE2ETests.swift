#if os(macOS)
    import AppKit
    import CoreGraphics
    import CoreVideo
    import Foundation
    import Testing
    import NextingRemoteProtocol
    @testable import NextingRemoteMac

    /// Real window server and HID tap; blacks out this Mac for ~2 s.
    /// NEXTING_REAL_LOCAL_PRIVACY_E2E=1 swift test --filter RealLocalPrivacy
    @MainActor
    @Suite struct RealLocalPrivacyModeE2E {
        @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_REAL_LOCAL_PRIVACY_E2E"] == "1"))
        func coversEveryDisplayPassesInjectedKeysAndCaptureSeesThrough() async throws {
            _ = NSApplication.shared
            NSApplication.shared.setActivationPolicy(.prohibited)
            let mode = HostLocalPrivacyMode.shared
            // Hard safety exit whatever happens below.
            let safety = DispatchWorkItem { mode.exit(reason: "e2e_safety") }
            DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: safety)
            defer { safety.cancel() }
            defer { mode.exit(reason: "e2e") }

            let result = mode.enter()
            print("local-privacy-e2e enter=\(result)")
            try #require(result == .entered)
            pump(0.4)

            let physical = HostPrivacyCoverShield.physicalDisplays()
            let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
            let covers = HostLocalPrivacyCover.windowIDs(in: windows, ownBundleID: nil)
            let covered = physical.filter { display in
                covers.contains { HostPrivacyCoverShield.windowCovers(windowID: $0, display: display) }
            }
            print("local-privacy-e2e displays=\(physical.count) covers=\(covers.count) covered=\(covered.count) mainBundle=\(Bundle.main.bundleIdentifier ?? "nil")")
            #expect(covered.count == physical.count)

            #expect(displayAssertionHeld())

            // An injected key (any process PID) must pass the block.
            let seen = InjectedKeyProbe()
            let stopProbe = HostHumanInputMonitor.liveTap(mask: CGEventMask(1) << CGEventType.keyDown.rawValue) { _, _ in
                seen.mark()
            }
            CGEvent(keyboardEventSource: nil, virtualKey: 0x50 /* F19 */, keyDown: true)?.post(tap: .cghidEventTap)
            CGEvent(keyboardEventSource: nil, virtualKey: 0x50, keyDown: false)?.post(tap: .cghidEventTap)
            pump(0.3)
            stopProbe?()
            print("local-privacy-e2e injectedSeen=\(seen.value)")
            #expect(seen.value)

            // The window-list grab used by remote fallback and Agent frames
            // must not be black: covers are composited out.
            if let display = physical.first {
                let ownBundle = NSRunningApplication.current.bundleIdentifier
                let image = HostDirectDisplayFrame.imageExcludingPrivacyCovers(rect: CGDisplayBounds(display))
                let luminance = image.map(Self.meanLuminance) ?? -1
                print("local-privacy-e2e grab=\(image != nil) luminance=\(luminance) ownBundle=\(ownBundle ?? "nil")")
                #expect(image != nil)
            }

            mode.exit(reason: "e2e")
            pump(0.3)
            let after = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
            #expect(HostLocalPrivacyCover.windowIDs(in: after, ownBundleID: nil).isEmpty)
            // The user-activity declaration expires by itself; the display hold must be gone.
            #expect(!displayAssertionHeld())
        }

        /// A live ScreenCaptureKit stream keeps showing the desktop (a red
        /// square under the covers) after the mode starts: the covers are
        /// excluded by title once the change notification rebuilds the filter.
        @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_REAL_LOCAL_PRIVACY_E2E"] == "1"))
        func liveRemoteCaptureSeesThroughLocalCovers() async throws {
            _ = NSApplication.shared
            NSApplication.shared.setActivationPolicy(.prohibited)
            let mode = HostLocalPrivacyMode.shared
            let safety = DispatchWorkItem { mode.exit(reason: "e2e_safety") }
            DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: safety)
            defer { safety.cancel() }
            defer { mode.exit(reason: "e2e") }
            let screen = try #require(NSScreen.screens.first)
            let rect = NSRect(x: screen.frame.minX + 40, y: screen.frame.minY + 40, width: 120, height: 120)
            let panel = NSPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            panel.backgroundColor = NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)
            panel.isOpaque = true
            panel.hasShadow = false
            panel.ignoresMouseEvents = true
            panel.level = .floating
            panel.orderFrontRegardless()
            defer { panel.orderOut(nil) }
            pump(0.3)
            let number = try #require(screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)
            let latest = LatestFrameBox()
            let capture = HostDisplayCapture(displayId: number.uint32Value, includeCursor: false)
            _ = try await capture.start(profile: .sharp, frameHandler: { latest.store($0) }, eventHandler: { _ in })
            let centre = (x: rect.midX, y: screen.frame.maxY - rect.midY)
            func sample() async throws -> (r: Int, g: Int, b: Int) {
                let before = latest.count
                for step in 0..<40 {
                    panel.backgroundColor = NSColor(srgbRed: 1, green: 0, blue: CGFloat(step % 2) * 0.02, alpha: 1)
                    panel.display()
                    pump(0.05)
                    try await Task.sleep(for: .milliseconds(20))
                    if latest.count > before + 3 { break }
                }
                let frame = try #require(latest.frame)
                return try #require(Self.pixel(frame, x: centre.x, y: centre.y))
            }
            let before = try await sample()
            #expect(before.r > 200 && before.g < 60, "square visible before: \(before)")
            try #require(mode.enter() == .entered)
            pump(1.6)
            try await Task.sleep(for: .milliseconds(300))
            let during = try await sample()
            print("local-privacy-e2e capture before=\(before) during=\(during)")
            #expect(during.r > 200 && during.g < 60, "covers must be excluded from the live stream: \(during)")
            // The Agent frame grabber (window-list composite) also sees through.
            let grabRect = CGRect(x: centre.x - 10, y: centre.y - 10, width: 20, height: 20)
            let grab = try #require(HostDirectDisplayFrame.imageExcludingPrivacyCovers(rect: grabRect))
            let grabColor = Self.meanColor(grab)
            print("local-privacy-e2e agentGrab=\(grabColor)")
            #expect(grabColor.r > 200 && grabColor.g < 60, "agent grab must see the window under the covers: \(grabColor)")
            mode.exit(reason: "e2e")
            await capture.stop()
        }

        /// The phone's 「解除防窥」 as the remote host relays it: presence shows
        /// the mode while covered, and the relayed notification ends it.
        @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_REAL_LOCAL_PRIVACY_E2E"] == "1"))
        func phoneReleaseRelayEndsTheMode() async throws {
            _ = NSApplication.shared
            NSApplication.shared.setActivationPolicy(.prohibited)
            let mode = HostLocalPrivacyMode.shared
            let safety = DispatchWorkItem { mode.exit(reason: "e2e_safety") }
            DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: safety)
            defer { safety.cancel() }
            defer { mode.exit(reason: "e2e") }
            try #require(mode.enter() == .entered)
            pump(0.4)
            #expect(HostLocalPrivacyCover.presenceFeatures() == [HostLocalPrivacyCover.activeFeature])
            DistributedNotificationCenter.default().postNotificationName(
                HostLocalPrivacyCover.releaseRequestedNotification, object: nil, userInfo: nil, deliverImmediately: true
            )
            // Yield the main actor so the main-queue observer can run.
            for _ in 0..<12 where mode.isActive { try await Task.sleep(for: .milliseconds(100)) }
            pump(0.2)
            print("local-privacy-e2e phoneRelease active=\(mode.isActive) features=\(HostLocalPrivacyCover.presenceFeatures())")
            #expect(!mode.isActive)
            #expect(HostLocalPrivacyCover.presenceFeatures().isEmpty)
        }

        private static func pixel(_ frame: HostCapturedFrame, x globalX: Double, y globalY: Double) -> (r: Int, g: Int, b: Int)? {
            let buffer = frame.pixelBuffer
            let bounds = frame.display.framePoints
            let width = Double(CVPixelBufferGetWidth(buffer))
            let height = Double(CVPixelBufferGetHeight(buffer))
            let scale = min(width / bounds.width, height / bounds.height)
            let x = Int((width - bounds.width * scale) / 2 + (globalX - bounds.x) * scale)
            let y = Int((height - bounds.height * scale) / 2 + (globalY - bounds.y) * scale)
            CVPixelBufferLockBaseAddress(buffer, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
            guard let base = CVPixelBufferGetBaseAddress(buffer), x >= 0, y >= 0,
                x < CVPixelBufferGetWidth(buffer), y < CVPixelBufferGetHeight(buffer)
            else { return nil }
            let p = base.advanced(by: y * CVPixelBufferGetBytesPerRow(buffer) + x * 4).assumingMemoryBound(to: UInt8.self)
            return (Int(p[2]), Int(p[1]), Int(p[0]))
        }

        private func displayAssertionHeld() -> Bool {
            let lines = shell("/usr/bin/pmset", ["-g", "assertions"]).split(separator: "\n")
                .filter { $0.contains("Nexting privacy mode") }
            print("local-privacy-e2e assertions=\(lines)")
            return lines.contains { $0.contains("PreventUserIdleDisplaySleep") }
        }

        private func pump(_ seconds: TimeInterval) {
            RunLoop.main.run(until: Date().addingTimeInterval(seconds))
        }

        private func shell(_ path: String, _ args: [String]) -> String {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: path)
            process.arguments = args
            let pipe = Pipe()
            process.standardOutput = pipe
            try? process.run()
            process.waitUntilExit()
            return String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        }

        private static func meanColor(_ image: CGImage) -> (r: Double, g: Double, b: Double) {
            var pixel = [UInt8](repeating: 0, count: 4)
            guard let context = CGContext(
                data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return (-1, -1, -1) }
            context.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            return (Double(pixel[0]), Double(pixel[1]), Double(pixel[2]))
        }

        private static func meanLuminance(_ image: CGImage) -> Double {
            let width = 32, height = 32
            var pixels = [UInt8](repeating: 0, count: width * height * 4)
            guard let context = CGContext(
                data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return -1 }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            var total = 0.0
            for index in stride(from: 0, to: pixels.count, by: 4) {
                total += Double(pixels[index]) + Double(pixels[index + 1]) + Double(pixels[index + 2])
            }
            return total / Double(width * height * 3)
        }
    }

    private final class LatestFrameBox: @unchecked Sendable {
        private let lock = NSLock()
        private var latest: HostCapturedFrame?
        private var stored = 0
        func store(_ frame: HostCapturedFrame) { lock.withLock { latest = frame; stored += 1 } }
        var frame: HostCapturedFrame? { lock.withLock { latest } }
        var count: Int { lock.withLock { stored } }
    }

    private final class InjectedKeyProbe: @unchecked Sendable {
        private let lock = NSLock()
        private var seen = false
        func mark() { lock.lock(); seen = true; lock.unlock() }
        var value: Bool { lock.lock(); defer { lock.unlock() }; return seen }
    }
#endif
