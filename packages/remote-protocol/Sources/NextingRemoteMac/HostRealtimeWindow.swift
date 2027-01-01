#if os(macOS)
import AppKit
import CoreImage
@preconcurrency import ScreenCaptureKit

public enum RealtimeWindowError: String, Error, Sendable {
    case busy, permissionDenied, targetChanged, interrupted, timeout, invalidFrame, invalidPoint, captureFailed, inputFailed
}

/// Only the newest complete picture is retained. A click spends its reference even if delivery fails.
final class RealtimePictures: @unchecked Sendable {
    private let lock = NSLock()
    private var latest: HostCapturedFrame?
    private var revision: UInt64 = 0
    private var stopped: RealtimeWindowError?

    func publish(_ frame: HostCapturedFrame) {
        guard frame.hasNewContent, !frame.isReplay else { return }
        lock.withLock {
            guard stopped == nil, frame.timestampNs > (latest?.timestampNs ?? -1) else { return }
            // Metal surfaces may submit identical complete frames at every refresh.
            // Keep the capture time current without invalidating the same picture.
            if let latest {
                if !Self.identical(latest.pixelBuffer, frame.pixelBuffer) { revision += 1 }
            } else { revision = 1 }
            latest = frame
        }
    }

    private static func identical(_ a: CVPixelBuffer, _ b: CVPixelBuffer) -> Bool {
        guard CVPixelBufferGetPixelFormatType(a) == HostCaptureStreamPolicy.pixelFormat,
              CVPixelBufferGetPixelFormatType(b) == HostCaptureStreamPolicy.pixelFormat,
              CVPixelBufferGetWidth(a) == CVPixelBufferGetWidth(b),
              CVPixelBufferGetHeight(a) == CVPixelBufferGetHeight(b),
              CVPixelBufferLockBaseAddress(a, .readOnly) == kCVReturnSuccess else { return false }
        defer { CVPixelBufferUnlockBaseAddress(a, .readOnly) }
        guard CVPixelBufferLockBaseAddress(b, .readOnly) == kCVReturnSuccess else { return false }
        defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }
        guard let left = CVPixelBufferGetBaseAddress(a), let right = CVPixelBufferGetBaseAddress(b) else { return false }
        let bytes = CVPixelBufferGetWidth(a) * 4
        let strideA = CVPixelBufferGetBytesPerRow(a), strideB = CVPixelBufferGetBytesPerRow(b)
        for row in 0..<CVPixelBufferGetHeight(a) {
            if memcmp(left + row * strideA, right + row * strideB, bytes) != 0 { return false }
        }
        return true
    }

    func stop(_ reason: RealtimeWindowError) {
        lock.withLock {
            if stopped == nil { stopped = reason }
            latest = nil
        }
    }

    func snapshot() throws -> (UInt64, HostCapturedFrame)? {
        try lock.withLock {
            if let stopped { throw stopped }
            return latest.map { (revision, $0) }
        }
    }

    func deliver(_ expected: UInt64, action: () -> Void) throws {
        try lock.withLock {
            if let stopped { throw stopped }
            guard latest != nil, expected == revision else { throw RealtimeWindowError.invalidFrame }
            action()
        }
    }
}

struct RealtimeClickTicket {
    let id: UUID
    let revision: UInt64
    let geometry: HostDisplayGeometry
    let expires: ContinuousClock.Instant

    func point(id: UUID, x: Int, y: Int, now: ContinuousClock.Instant) throws -> CGPoint {
        guard self.id == id, now < expires else { throw RealtimeWindowError.invalidFrame }
        guard (0..<geometry.pixelWidth).contains(x), (0..<geometry.pixelHeight).contains(y),
              let point = geometry.absolutePoint(pixelX: Double(x) + 0.5, pixelY: Double(y) + 0.5)
        else { throw RealtimeWindowError.invalidPoint }
        return CGPoint(x: point.x, y: point.y)
    }
}

/// Local, explicit window session. Never routes through an App surface or a global HID post.
@MainActor
public final class HostRealtimeWindow {
    public struct Picture: Sendable {
        public let id: UUID
        public let width: Int
        public let height: Int
        public let jpeg: Data
        public let captureNs: Int64
    }

    private let application: NSRunningApplication
    private let windowID: CGWindowID
    private let bounds: CGRect
    private let stream: SCStream
    private let output: CaptureOutput
    private let pictures: RealtimePictures
    private var stopMonitoring: (() -> Void)?
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var ticket: RealtimeClickTicket?
    private var lastRead: UInt64 = 0
    private var lastReadAt = ContinuousClock.now
    private var ended = false
    private var reading = false
    private var expiry: Task<Void, Never>?

    private init(application: NSRunningApplication, window: SCWindow) throws {
        self.application = application
        windowID = window.windowID
        bounds = window.frame
        guard bounds.width >= 2, bounds.height >= 2, bounds.width <= 16384, bounds.height <= 16384 else {
            throw RealtimeWindowError.targetChanged
        }
        let size = HostAgentFrameBudget.plan(width: Int(bounds.width), height: Int(bounds.height), maxEdge: 1440)
        let display = HostDisplayGeometry(id: String(windowID),
            framePoints: HostRect(x: bounds.minX, y: bounds.minY, width: bounds.width, height: bounds.height),
            pixelWidth: size.width, pixelHeight: size.height)
        let config = SCStreamConfiguration()
        HostDisplayCapture.configureVideo(config, output: size, fps: 60)
        config.ignoreShadowsSingleWindow = true
        config.showsCursor = false
        config.capturesAudio = false
        let box = RealtimePictures()
        pictures = box
        output = CaptureOutput(display: display, handler: { box.publish($0) }, stopHandler: { _ in box.stop(.captureFailed) })
        stream = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: config, delegate: output)
        try stream.addStreamOutput(output, type: .screen,
            sampleHandlerQueue: DispatchQueue(label: "nexting.realtime.window", qos: .userInteractive))
    }

    public static func open(pid: pid_t, windowID: CGWindowID) async throws -> HostRealtimeWindow {
        guard CGPreflightScreenCaptureAccess(), CGPreflightPostEventAccess() else {
            throw RealtimeWindowError.permissionDenied
        }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard pid > 0, let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy == .regular,
              let window = content.windows.first(where: { $0.windowID == windowID && $0.owningApplication?.processID == pid })
        else { throw RealtimeWindowError.targetChanged }
        let host = try HostRealtimeWindow(application: app, window: window)
        try host.validate()
        let box = host.pictures
        // Background window operations must not compete with the user in this window.
        // Stop on keyboard input anywhere, or pointer input in the bound window.
        let rect = host.bounds
        host.stopMonitoring = HostAppLiveHumanSignals.liveTap(mask: HostHumanInputFilter.mask) { [weak host] type, point, mark in
            guard HostHumanInputFilter.isHuman(type: type, userData: mark),
                  type == .keyDown || rect.contains(point) else { return }
            box.stop(.interrupted)
            Task { @MainActor in await host?.close() }
        }
        guard host.stopMonitoring != nil else { throw RealtimeWindowError.permissionDenied }
        do {
            try await host.stream.startCapture()
            try host.validate()
            // Bound the lifetime even if a local client goes idle with stdin open.
            host.expiry = Task { [host] in
                do { try await Task.sleep(for: .seconds(120)) }
                catch { return }
                await host.close()
            }
            return host
        } catch {
            await host.close()
            throw error
        }
    }

    private func validate(point: CGPoint? = nil) throws {
        guard !ended else { throw RealtimeWindowError.interrupted }
        guard !application.isTerminated,
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        else { throw RealtimeWindowError.targetChanged }
        let signals = HostLiveSystemSignals()
        guard HostSystemDialogPolicy.needsHuman(locked: signals.locked(), secureInput: signals.secureInput(), windows: list) == nil
        else { throw RealtimeWindowError.interrupted }
        // Query the actual hit-test window; transparent overlays can span the entire screen.
        if let point {
            let screenPoint = CGPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
            guard NSWindow.windowNumber(at: screenPoint, belowWindowWithWindowNumber: 0) == Int(windowID)
            else { throw RealtimeWindowError.targetChanged }
        }
        for window in list {
            guard let raw = window[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: raw) else { continue }
            if window[kCGWindowNumber as String] as? UInt32 == windowID {
                guard window[kCGWindowOwnerPID as String] as? Int32 == application.processIdentifier,
                      rect == bounds else { throw RealtimeWindowError.targetChanged }
                return
            }
        }
        throw RealtimeWindowError.targetChanged
    }

    public func observe() async throws -> Picture {
        guard !reading else { throw RealtimeWindowError.busy }
        reading = true
        defer { reading = false }
        ticket = nil
        let deadline = ContinuousClock.now + .seconds(2)
        while ContinuousClock.now < deadline {
            try Task.checkCancellation()
            if let (revision, frame) = try pictures.snapshot(),
               revision > lastRead || ContinuousClock.now - lastReadAt >= .milliseconds(100) {
                try validate()
                let image = CIImage(cvPixelBuffer: frame.pixelBuffer)
                guard let cg = context.createCGImage(image, from: image.extent) else { throw RealtimeWindowError.captureFailed }
                let encoded = try HostAgentFrameBudget.encode(cg, maxEdge: 1440, encoder: HostAgentFrameBudget.imageIOJPEG)
                let id = UUID()
                let geometry = HostDisplayGeometry(id: frame.display.id, framePoints: frame.display.framePoints,
                    pixelWidth: encoded.width, pixelHeight: encoded.height)
                try Task.checkCancellation()
                ticket = RealtimeClickTicket(id: id, revision: revision, geometry: geometry, expires: .now + .milliseconds(250))
                lastRead = revision
                lastReadAt = .now
                return Picture(id: id, width: encoded.width, height: encoded.height, jpeg: encoded.jpeg, captureNs: frame.timestampNs)
            }
            try await Task.sleep(for: .milliseconds(1))
        }
        throw RealtimeWindowError.timeout
    }

    public func click(frameID: UUID, x: Int, y: Int) throws {
        guard let current = ticket else { throw RealtimeWindowError.invalidFrame }
        ticket = nil
        let point = try current.point(id: frameID, x: x, y: y, now: .now)
        try validate(point: point)
        // NSEvent carries the destination window number. In a process that does not own
        // that window, AppKit flips the supplied Y against the primary display when
        // constructing the underlying event. Keep the resulting coordinates local.
        // Mutating CGEvent.location afterwards discards the window-local position.
        let local = CGPoint(x: point.x - bounds.minX,
                            y: CGDisplayBounds(CGMainDisplayID()).height - (point.y - bounds.minY))
        let events = try [NSEvent.EventType.leftMouseDown, .leftMouseUp].map { type in
            guard let event = NSEvent.mouseEvent(with: type, location: local, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(windowID),
                context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0)?.cgEvent
            else { throw RealtimeWindowError.inputFailed }
            event.setIntegerValueField(.eventSourceUserData, value: HostAgentInputMark)
            event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowID))
            event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowID))
            return event
        }
        try Task.checkCancellation()
        guard ContinuousClock.now < current.expires else { throw RealtimeWindowError.invalidFrame }
        try pictures.deliver(current.revision) {
            for event in events { event.postToPid(application.processIdentifier) }
        }
    }

    public func close() async {
        guard !ended else { return }
        ended = true
        expiry?.cancel()
        expiry = nil
        ticket = nil
        pictures.stop(.interrupted)
        stopMonitoring?()
        stopMonitoring = nil
        output.deactivate()
        do { try await stream.stopCapture() }
        catch { NSLog("NextingRealtime capture stop failed: %@", error.localizedDescription) }
    }
}
#endif
