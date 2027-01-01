#if os(macOS)
    import AppKit
    import CoreGraphics
    import Foundation
    import ImageIO
    import NextingRemoteProtocol
    import UniformTypeIdentifiers

    public enum HostAgentFrameError: String, Error, Sendable {
        case frameTooLarge = "frame_too_large"
        case displayLost = "display_lost"
        case captureFailed = "capture_failed"
    }

    /// One on-demand picture for the Agent. Lives only in memory:
    /// never written to disk, never logged.
    public struct HostAgentFrame: Equatable, Sendable {
        public let frameId: String
        public let epoch: UInt64
        public let displayId: String
        public let capturedAt: Int64
        public let width: Int
        public let height: Int
        /// Multiply a picture pixel by this to get display points.
        public let pointsPerPixel: Double
        public let jpeg: Data
        /// Pointer position in picture pixels, nil when it is on another display.
        public let cursor: HostPoint?
        /// Areas the Agent may not click (the indicator), in picture pixels.
        public let blockedRects: [HostRect]
        public let secureInput: Bool

        public init(
            frameId: String, epoch: UInt64, displayId: String, capturedAt: Int64, width: Int, height: Int,
            pointsPerPixel: Double, jpeg: Data, cursor: HostPoint?, blockedRects: [HostRect], secureInput: Bool
        ) {
            self.frameId = frameId
            self.epoch = epoch
            self.displayId = displayId
            self.capturedAt = capturedAt
            self.width = width
            self.height = height
            self.pointsPerPixel = pointsPerPixel
            self.jpeg = jpeg
            self.cursor = cursor
            self.blockedRects = blockedRects
            self.secureInput = secureInput
        }

        /// The same frame without picture bytes, for input mapping bookkeeping.
        public var withoutPicture: HostAgentFrame {
            .init(
                frameId: frameId, epoch: epoch, displayId: displayId, capturedAt: capturedAt, width: width,
                height: height, pointsPerPixel: pointsPerPixel, jpeg: Data(), cursor: cursor,
                blockedRects: blockedRects, secureInput: secureInput)
        }
    }

    public enum HostAgentFrameBudget {
        public static let maxBytes = 245_760
        public static let defaultMaxEdge = 1_440
        public static let maxEdgeRange = 800...1_600
        static let startQuality = 0.72
        static let qualityStep = 0.8
        static let minimumQuality = 0.35
        static let edgeStep = 0.8
        static let maximumRounds = 6

        public static func clampedMaxEdge(_ requested: Int?) -> Int {
            guard let requested else { return defaultMaxEdge }
            return min(max(requested, maxEdgeRange.lowerBound), maxEdgeRange.upperBound)
        }

        public static func plan(width: Int, height: Int, maxEdge: Int) -> (width: Int, height: Int) {
            let long = max(width, height)
            guard long > maxEdge, long > 0 else { return (width, height) }
            let scale = Double(maxEdge) / Double(long)
            return (max(1, Int((Double(width) * scale).rounded())), max(1, Int((Double(height) * scale).rounded())))
        }

        /// Quality 0.72 × 0.8 per try; below 0.35 the long edge shrinks × 0.8
        /// and the ladder restarts; at most six sizes.
        public static func encode(
            _ image: CGImage,
            maxEdge: Int,
            encoder: (CGImage, Double) -> Data?
        ) throws -> (jpeg: Data, width: Int, height: Int) {
            var edge = Double(maxEdge)
            for _ in 0..<maximumRounds {
                let size = plan(width: image.width, height: image.height, maxEdge: max(1, Int(edge.rounded())))
                guard let scaled = scale(image, width: size.width, height: size.height) else {
                    throw HostAgentFrameError.captureFailed
                }
                var quality = startQuality
                while quality >= minimumQuality {
                    if let data = encoder(scaled, quality), data.count <= maxBytes {
                        return (data, size.width, size.height)
                    }
                    quality *= qualityStep
                }
                edge = Double(max(size.width, size.height)) * edgeStep
            }
            throw HostAgentFrameError.frameTooLarge
        }

        public static func imageIOJPEG(_ image: CGImage, _ quality: Double) -> Data? {
            let output = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(
                output, UTType.jpeg.identifier as CFString, 1, nil)
            else { return nil }
            CGImageDestinationAddImage(
                destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { return nil }
            return output as Data
        }

        static func scale(_ image: CGImage, width: Int, height: Int) -> CGImage? {
            if image.width == width && image.height == height { return image }
            guard let context = CGContext(
                data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
            else { return nil }
            context.interpolationQuality = .high
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return context.makeImage()
        }
    }

    public struct HostAgentFrameEncoder: Sendable {
        private let grab: @Sendable (CGDirectDisplayID) -> (image: CGImage, panels: [HostRect])?
        private let geometry: @Sendable (CGDirectDisplayID) -> HostDisplayGeometry?
        private let pointer: @Sendable () -> HostPoint?
        private static let counter = FrameCounter()

        public init(
            grab: (@Sendable (CGDirectDisplayID) -> CGImage?)? = nil,
            geometry: @escaping @Sendable (CGDirectDisplayID) -> HostDisplayGeometry? = HostAgentFrameEncoder.liveGeometry,
            pointer: @escaping @Sendable () -> HostPoint? = {
                CGEvent(source: nil).map { HostPoint(x: $0.location.x, y: $0.location.y) }
            }
        ) {
            if let grab {
                self.grab = { id in grab(id).map { ($0, []) } }
            } else {
                self.grab = { id in Self.agentSnapshot(id) }
            }
            self.geometry = geometry
            self.pointer = pointer
        }

        // End-user screenshots include the panel. Only Agent frames omit it.
        // Derive both exclusions and input barriers from the same frozen list.
        static func skydivePanels(
            in windows: [[String: Any]],
            owner: (pid_t) -> String? = { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
        ) -> [UInt32: HostRect]? {
            var panels: [UInt32: HostRect] = [:]
            for window in windows where window[kCGWindowName as String] as? String == "Nexting OpenSkydive" {
                guard let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                      let bundle = owner(pid) else { return nil }
                guard bundle == RemoteProductIdentity.desktopBundleIdentifier else { continue }
                guard let id = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                      let bounds = window[kCGWindowBounds as String] as? NSDictionary,
                      let rect = CGRect(dictionaryRepresentation: bounds), !rect.isEmpty else { return nil }
                panels[id] = HostRect(x: rect.minX, y: rect.minY, width: rect.width, height: rect.height)
            }
            return panels
        }

        private static func agentSnapshot(_ displayId: CGDirectDisplayID) -> (CGImage, [HostRect])? {
            let rect = CGDisplayBounds(displayId)
            if HostScreenLockMonitor.isLocked() {
                // Preserve the loginwindow shield. Voice capture separately refuses a locked screen.
                return CGWindowListCreateImage(rect, .optionOnScreenOnly, kCGNullWindowID,
                    [.bestResolution, .boundsIgnoreFraming]).map { ($0, []) }
            }
            guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]],
                  let panels = skydivePanels(in: windows) else { return nil }
            let excluded = HostCaptureExclusionRegistry.shared.windowIDs
                .union(HostLocalPrivacyCover.windowIDs(in: windows)).union(panels.keys)
            // Never retry a failed composite as an unfiltered screen capture.
            guard let image = HostDirectDisplayFrame.composite(rect: rect, windows: windows, excluding: excluded)
            else { return nil }
            return (image, Array(panels.values))
        }

        public static let liveGrab: @Sendable (CGDirectDisplayID) -> CGImage? = { agentSnapshot($0)?.0 }

        public static let liveGeometry: @Sendable (CGDirectDisplayID) -> HostDisplayGeometry? = {
            HostDirectDisplayFrame.geometry(displayId: $0)
        }

        public func displayGeometry(_ displayId: CGDirectDisplayID) -> HostDisplayGeometry? {
            geometry(displayId)
        }

        /// `blocked` is in display points (global coordinates, top-left origin).
        public func capture(
            displayId: CGDirectDisplayID,
            epoch: UInt64,
            maxEdge: Int,
            blocked: [HostRect],
            secureInput: Bool,
            now: Int64
        ) throws -> HostAgentFrame {
            guard let display = geometry(displayId) else { throw HostAgentFrameError.displayLost }
            guard let (image, panels) = grab(displayId) else { throw HostAgentFrameError.captureFailed }
            let encoded = try HostAgentFrameBudget.encode(image, maxEdge: maxEdge, encoder: HostAgentFrameBudget.imageIOJPEG)
            let pointsPerPixel = display.framePoints.width / Double(encoded.width)
            let origin = display.framePoints
            let frameRect = HostRect(x: 0, y: 0, width: Double(encoded.width), height: Double(encoded.height))
            let blockedPixels = (blocked + panels).compactMap { rect -> HostRect? in
                let mapped = HostRect(
                    x: (rect.x - origin.x) / pointsPerPixel, y: (rect.y - origin.y) / pointsPerPixel,
                    width: rect.width / pointsPerPixel, height: rect.height / pointsPerPixel)
                return mapped.intersection(frameRect)
            }
            let cursor = pointer().flatMap { point -> HostPoint? in
                guard display.contains(point) else { return nil }
                return HostPoint(x: (point.x - origin.x) / pointsPerPixel, y: (point.y - origin.y) / pointsPerPixel)
            }
            return HostAgentFrame(
                frameId: "f_\(Self.counter.next())", epoch: epoch, displayId: display.id, capturedAt: now,
                width: encoded.width, height: encoded.height, pointsPerPixel: pointsPerPixel, jpeg: encoded.jpeg,
                cursor: cursor, blockedRects: blockedPixels, secureInput: secureInput)
        }
    }

    /// Process-wide, so a frame id is never reused by a later session.
    final class FrameCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var value: UInt64 = 0

        func next() -> UInt64 {
            lock.lock()
            defer { lock.unlock() }
            value += 1
            return value
        }
    }

    extension HostRect {
        func intersection(_ other: HostRect) -> HostRect? {
            let left = max(x, other.x)
            let top = max(y, other.y)
            let right = min(x + width, other.x + other.width)
            let bottom = min(y + height, other.y + other.height)
            guard right > left, bottom > top else { return nil }
            return HostRect(x: left, y: top, width: right - left, height: bottom - top)
        }

        func contains(x px: Double, y py: Double) -> Bool {
            px >= x && px < x + width && py >= y && py < y + height
        }
    }
#endif
