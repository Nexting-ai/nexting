#if os(macOS)
    import CoreGraphics
    import CoreVideo
    import Foundation
    import NextingRemoteProtocol

    /// ScreenCaptureKit does not include the loginwindow lock shield.
    /// UU Remote composites on-screen windows with CGWindowListCreateImage;
    /// CGDisplayCreateImage is the LoginWindow-session fallback.
    enum HostDirectDisplayFrame {
        static let fallbackFramesPerSecond = 15

        static func windowListCaptureRect(displayBounds: CGRect) -> CGRect {
            displayBounds
        }

        static func geometry(
            displayId: CGDirectDisplayID
        ) -> HostDisplayGeometry? {
            let pixelWidth = CGDisplayPixelsWide(displayId)
            let pixelHeight = CGDisplayPixelsHigh(displayId)
            let bounds = CGDisplayBounds(displayId)
            guard pixelWidth > 0, pixelHeight > 0,
                bounds.width > 0, bounds.height > 0
            else {
                return nil
            }
            return HostDisplayGeometry(
                id: String(displayId),
                framePoints: HostRect(
                    x: bounds.origin.x,
                    y: bounds.origin.y,
                    width: bounds.size.width,
                    height: bounds.size.height
                ),
                pixelWidth: pixelWidth,
                pixelHeight: pixelHeight
            )
        }

        static func pixelBuffer(from image: CGImage) -> CVPixelBuffer? {
            let width = image.width
            let height = image.height
            guard width > 0, height > 0 else { return nil }
            var buffer: CVPixelBuffer?
            let status = CVPixelBufferCreate(
                kCFAllocatorDefault,
                width,
                height,
                kCVPixelFormatType_32BGRA,
                [
                    kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary
                ] as CFDictionary,
                &buffer
            )
            guard status == kCVReturnSuccess, let buffer else {
                return nil
            }
            CVPixelBufferLockBaseAddress(buffer, [])
            defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
            guard
                let context = CGContext(
                    data: CVPixelBufferGetBaseAddress(buffer),
                    width: width,
                    height: height,
                    bitsPerComponent: 8,
                    bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                    space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue
                        | CGImageAlphaInfo.premultipliedFirst.rawValue
                )
            else {
                return nil
            }
            context.draw(
                image,
                in: CGRect(x: 0, y: 0, width: width, height: height)
            )
            return buffer
        }

        static func grab(
            displayId: CGDirectDisplayID,
            includeCursor: Bool
        ) -> (buffer: CVPixelBuffer, timestampNs: Int64)? {
            let bounds = CGDisplayBounds(displayId)
            let rect = windowListCaptureRect(displayBounds: bounds)
            let image = captureImage(includeCursor: includeCursor) {
                imageExcludingPrivacyCovers(rect: rect, includeCursor: includeCursor)
            } unfiltered: {
                CGWindowListCreateImage(
                    rect,
                    .optionOnScreenOnly,
                    kCGNullWindowID,
                    [.bestResolution, .boundsIgnoreFraming]
                ) ?? CGDisplayCreateImage(displayId)
            }
            guard let image, let buffer = pixelBuffer(from: image) else {
                return nil
            }
            let timestampNs = Int64(DispatchTime.now().uptimeNanoseconds)
            return (buffer, timestampNs)
        }

        /// An unfiltered retry can put a second pointer in the video. The
        /// capture loop retries a failed snapshot on the next tick.
        static func captureImage(
            includeCursor: Bool, filtered: () -> CGImage?, unfiltered: () -> CGImage?
        ) -> CGImage? {
            if let image = filtered() { return image }
            return includeCursor ? unfiltered() : nil
        }

        static func exclusions(
            in windows: [[String: Any]], locked: Bool, includeCursor: Bool, registered: Set<UInt32>
        ) -> Set<UInt32> {
            // Keep the login window and shields intact while locked.
            var excluded: Set<UInt32> = locked ? [] : registered.union(HostLocalPrivacyCover.windowIDs(in: windows))
            guard !includeCursor else { return excluded }
            let level = CGWindowLevelForKey(.cursorWindow)
            for window in windows {
                // The system can redact titles on the lock screen. Named
                // status indicators share this level, and apps can be named Cursor.
                guard (window[kCGWindowLayer as String] as? NSNumber)?.int32Value == level,
                    let id = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value
                else { continue }
                let title = window[kCGWindowName as String] as? String ?? ""
                if title == "Cursor" || title.isEmpty { excluded.insert(id) }
            }
            return excluded
        }

        static func imageExcludingPrivacyCovers(rect: CGRect, includeCursor: Bool = true) -> CGImage? {
            let locked = HostScreenLockMonitor.isLocked()
            guard !locked || !includeCursor,
                let windows = CGWindowListCopyWindowInfo(
                    [.optionOnScreenOnly], kCGNullWindowID
                ) as? [[String: Any]]
            else { return nil }
            let excluded = exclusions(
                in: windows, locked: locked, includeCursor: includeCursor,
                registered: HostCaptureExclusionRegistry.shared.windowIDs
            )
            // Even if the cursor is currently absent, use exactly the
            // enumerated IDs. It can reappear between enumeration and capture.
            guard !includeCursor || !excluded.isEmpty else { return nil }
            return composite(rect: rect, windows: windows, excluding: excluded)
        }

        static func composite(rect: CGRect, windows: [[String: Any]], excluding excluded: Set<UInt32>) -> CGImage? {
            var pointers: [UnsafeRawPointer?] = windows.compactMap {
                ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value
            }
            .filter { !excluded.contains($0) }
            .map { UnsafeRawPointer(bitPattern: UInt($0)) }
            guard !pointers.isEmpty,
                let array = CFArrayCreate(kCFAllocatorDefault, &pointers, pointers.count, nil)
            else { return nil }
            return CGImage(
                windowListFromArrayScreenBounds: rect,
                windowArray: array,
                imageOption: [.bestResolution, .boundsIgnoreFraming]
            )
        }

        static func frameInterval(
            profile: RemoteQualityProfile
        ) -> Duration {
            let fps = min(
                max(profile.targetFramesPerSecond, 5),
                fallbackFramesPerSecond
            )
            return .milliseconds(1_000 / fps)
        }
    }
#endif
