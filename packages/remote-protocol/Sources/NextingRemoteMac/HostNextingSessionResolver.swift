import AppKit
import ApplicationServices
import NextingRemoteProtocol

public struct HostNextingSessionResolver {
    public static func read(
        context: RemoteAgentContext, isCurrent: @Sendable () async -> Bool
    ) async -> RemoteAgentContext? {
        guard context.engine == .computer,
              RemoteAgentIdentityPolicy.isDesktopSurface(context.surfaceId),
              let pid = Int32(context.surfaceId.dropFirst(4)),
              !Task.isCancelled, await isCurrent() else { return nil }
        let applicationMatches = await MainActor.run {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid &&
                NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == RemoteProductIdentity.desktopBundleIdentifier
        }
        guard applicationMatches, AXIsProcessTrusted() else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.15)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let window = unsafeDowncast(value, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(window, 0.15)
        guard let identity = readIdentity(window, sourceDeviceId: context.sourceDeviceId),
              !Task.isCancelled, await isCurrent() else { return nil }
        // A picker can outlive a foreground/window switch. Do not return the
        // old app's retained focused window or a marker from another display.
        var currentWindow: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &currentWindow) == .success,
              let currentWindow, CFEqual(window, currentWindow),
              let display = UInt32(context.displayId),
              windowIntersects(window, display: CGDisplayBounds(display)),
              await MainActor.run(body: { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }),
              !Task.isCancelled, await isCurrent() else { return nil }
        return .init(engine: .computer, sourceDeviceId: context.sourceDeviceId,
                     displayId: context.displayId, surfaceId: context.surfaceId, sessionId: identity.sessionId)
    }

    /// Electron exposes the mounted workspace region's DOM ID through AX.
    /// Only identifiers and bounded child references are read, never transcript.
    private static func readIdentity(_ window: AXUIElement, sourceDeviceId: String) -> RemoteNextingSessionIdentity? {
        var nativeIdentifier: CFTypeRef?
        if AXUIElementCopyAttributeValue(window, kAXIdentifierAttribute as CFString, &nativeIdentifier) == .success,
           let identity = RemoteNextingSessionIdentity.read(nativeIdentifier as? String, sourceDeviceId: sourceDeviceId) { return identity }
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(700))
        var queue: [(AXUIElement, Int)] = [(window, 0)]
        var index = 0
        while index < queue.count, index < 256, !Task.isCancelled, ContinuousClock.now < deadline {
            let (element, depth) = queue[index]
            index += 1
            AXUIElementSetMessagingTimeout(element, 0.05)
            var identifier: CFTypeRef?
            // AXWebConstants.h defines this as a CFSTR macro, which Swift cannot import.
            if AXUIElementCopyAttributeValue(element, "AXDOMIdentifier" as CFString, &identifier) == .success,
               let identity = RemoteNextingSessionIdentity.read(identifier as? String, sourceDeviceId: sourceDeviceId) { return identity }
            guard depth < 12 else { continue }
            var children: CFArray?
            if AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, 64, &children) == .success,
               let children = children as? [AXUIElement] {
                queue.append(contentsOf: children.prefix(max(0, 256 - queue.count)).map { ($0, depth + 1) })
            }
        }
        return nil
    }

    private static func windowIntersects(_ window: AXUIElement, display: CGRect) -> Bool {
        var position: CFTypeRef?
        var size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &size) == .success,
              let position, let size,
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return false }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &dimensions) else { return false }
        return CGRect(origin: point, size: dimensions).intersects(display)
    }
}

/// The marker belongs to the mounted paper. Switching pages, closing its window,
/// or showing a draft clears it; no stale file remains after the App exits.
@MainActor
public final class HostNextingSessionMarker: NSView {
    private static let owners = NSMapTable<NSWindow, HostNextingSessionMarker>(
        keyOptions: .weakMemory, valueOptions: .weakMemory)
    private weak var markedWindow: NSWindow?
    private var previousIdentifier: String?
    private var publishedIdentifier: String?
    public var sessionIdentifier: String? {
        didSet { publish() }
    }

    public override func viewWillMove(toWindow newWindow: NSWindow?) {
        clear()
        super.viewWillMove(toWindow: newWindow)
    }

    public override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        publish()
    }

    public func clear() {
        if let markedWindow, Self.owners.object(forKey: markedWindow) === self {
            if markedWindow.accessibilityIdentifier() == publishedIdentifier {
                markedWindow.setAccessibilityIdentifier(previousIdentifier)
            }
            Self.owners.removeObject(forKey: markedWindow)
        }
        markedWindow = nil
        previousIdentifier = nil
        publishedIdentifier = nil
    }

    private func publish() {
        guard let window, let sessionIdentifier else { clear(); return }
        if markedWindow !== window || Self.owners.object(forKey: window) !== self {
            clear()
            markedWindow = window
            if let owner = Self.owners.object(forKey: window) {
                previousIdentifier = owner.previousIdentifier
            } else {
                previousIdentifier = window.accessibilityIdentifier()
            }
            Self.owners.setObject(self, forKey: window)
        }
        publishedIdentifier = sessionIdentifier
        window.setAccessibilityIdentifier(sessionIdentifier)
    }
}
