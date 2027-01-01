#if os(macOS)
import AppKit
import CoreGraphics
import Foundation

/// Human-priority signals for app surfaces (App-wide pause per pid).
///
/// - Activation (`NSWorkspace.didActivateApplicationNotification`) needs no permission.
/// - A listen-only HID tap runs only when Input Monitoring is *already* granted
///   (`CGPreflightListenEventAccess`, which never prompts). Mouse-down/scroll map to the
///   owner of the topmost on-screen window under the pointer; key-down maps to the
///   frontmost app. Agent-marked events are ignored. Without the tap the source reports
///   `activation_only`.
///
/// It never posts events, moves the pointer, activates or raises anything.
@MainActor
public final class HostAppLiveHumanSignals: HostAppHumanSignalSource {
    public typealias TapFactory = (CGEventMask, @escaping (CGEventType, CGPoint, Int64) -> Void) -> (() -> Void)?

    public static let tapTypes: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown]
    public static let tapMask: CGEventMask = tapTypes.reduce(0) { $0 | (CGEventMask(1) << $1.rawValue) }

    private let listenAccess: () -> Bool
    private let tapFactory: TapFactory
    private let frontmost: () -> Int32?
    private let windowOwner: (CGPoint) -> Int32?
    private let clock: () -> TimeInterval
    private var observer: NSObjectProtocol?
    private var stopTap: (() -> Void)?
    private var lastScroll: TimeInterval = -.infinity
    public private(set) var humanSignal = "activation_only"

    public init(
        listenAccess: @escaping () -> Bool = { CGPreflightListenEventAccess() },
        tapFactory: @escaping TapFactory = { HostAppLiveHumanSignals.liveTap(mask: $0, handler: $1) },
        frontmost: @escaping () -> Int32? = { NSWorkspace.shared.frontmostApplication?.processIdentifier },
        windowOwner: @escaping (CGPoint) -> Int32? = { HostAppLiveHumanSignals.windowOwner(at: $0) },
        clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.listenAccess = listenAccess; self.tapFactory = tapFactory
        self.frontmost = frontmost; self.windowOwner = windowOwner; self.clock = clock
    }

    public func frontmostProcess() -> Int32? { frontmost() }

    public func start(onHuman: @escaping @MainActor (Int32) -> Void) {
        stop()
        observer = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            let pid = app.processIdentifier
            MainActor.assumeIsolated { onHuman(pid) }
        }
        humanSignal = "activation_only"
        // Never request Input Monitoring from the AX route: only use a grant that already exists.
        guard listenAccess() else { return }
        let stopper = tapFactory(Self.tapMask) { [weak self] type, location, userData in
            MainActor.assumeIsolated {
                guard let self, let pid = self.attribute(type: type, location: location, userData: userData) else { return }
                onHuman(pid)
            }
        }
        if let stopper { stopTap = stopper; humanSignal = "hid" }
    }

    public func stop() {
        if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        observer = nil
        stopTap?()
        stopTap = nil
    }

    /// Which pid a human event belongs to; nil for agent-marked, filtered or throttled events.
    func attribute(type: CGEventType, location: CGPoint, userData: Int64) -> Int32? {
        guard Self.tapTypes.contains(type), userData != HostAgentInputMark else { return nil }
        if type == .keyDown { return frontmost() }
        if type == .scrollWheel {
            let now = clock()
            guard now - lastScroll >= 0.1 else { return nil }
            lastScroll = now
        }
        return windowOwner(location)
    }

    /// Topmost on-screen window containing `point` (global top-left coordinates, as CGEvent
    /// locations and `kCGWindowBounds`). Bounds and owner pid need no screen-recording grant.
    public nonisolated static func windowOwner(at point: CGPoint) -> Int32? {
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
        for info in windows {
            guard let raw = info[kCGWindowBounds as String] as? NSDictionary, let bounds = CGRect(dictionaryRepresentation: raw),
                  bounds.contains(point), (info[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let pid = info[kCGWindowOwnerPID as String] as? Int32 else { continue }
            return pid
        }
        return nil
    }

    public nonisolated static func liveTap(mask: CGEventMask, handler: @escaping (CGEventType, CGPoint, Int64) -> Void) -> (() -> Void)? {
        let box = AppSignalTapBox(handler: handler)
        let unmanaged = Unmanaged.passRetained(box)
        guard let port = CGEvent.tapCreate(
            tap: .cghidEventTap, place: .tailAppendEventTap, options: .listenOnly,
            eventsOfInterest: mask, callback: appSignalTapCallback, userInfo: unmanaged.toOpaque())
        else {
            unmanaged.release()
            return nil
        }
        box.port = port
        guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0) else {
            CFMachPortInvalidate(port)
            unmanaged.release()
            return nil
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        return {
            CGEvent.tapEnable(tap: port, enable: false)
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
            CFMachPortInvalidate(port)
            unmanaged.release()
        }
    }
}

final class AppSignalTapBox: @unchecked Sendable {
    let handler: (CGEventType, CGPoint, Int64) -> Void
    var port: CFMachPort?
    init(handler: @escaping (CGEventType, CGPoint, Int64) -> Void) { self.handler = handler }
}

/// Runs on the main run loop (the source is added to `CFRunLoopGetMain`).
private func appSignalTapCallback(
    proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let userInfo else { return Unmanaged.passUnretained(event) }
    let box = Unmanaged<AppSignalTapBox>.fromOpaque(userInfo).takeUnretainedValue()
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let port = box.port { CGEvent.tapEnable(tap: port, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    box.handler(type, event.location, event.getIntegerValueField(.eventSourceUserData))
    return Unmanaged.passUnretained(event)
}
#endif
