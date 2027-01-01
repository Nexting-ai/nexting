#if os(macOS)
    import CoreGraphics
    import Foundation

    public enum HostHumanInputFilter {
        /// Pointer motion, presses, drags, wheel and key presses. Modifier
        /// changes and releases alone never pause the Agent.
        public static let types: [CGEventType] = [
            .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown,
            .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown,
        ]

        public static let mask: CGEventMask = types.reduce(0) { $0 | (CGEventMask(1) << $1.rawValue) }

        public static func isHuman(type: CGEventType, userData: Int64) -> Bool {
            types.contains(type) && userData != HostAgentInputMark
        }
    }

    /// Listen-only HID tap: any unmarked local input means a person is at
    /// this Mac. Without a tap the Agent may not control the screen at all.
    public final class HostHumanInputMonitor: @unchecked Sendable {
        public typealias TapFactory = (CGEventMask, @escaping @Sendable (CGEventType, Int64) -> Void) -> (() -> Void)?

        private let tapFactory: TapFactory
        private let throttleSeconds: TimeInterval
        private let lock = NSLock()
        private var stopTap: (() -> Void)?
        private var lastFired: TimeInterval = -.infinity

        public init(throttleSeconds: TimeInterval = 0.2, tapFactory: @escaping TapFactory = { HostHumanInputMonitor.liveTap(mask: $0, handler: $1) }) {
            self.tapFactory = tapFactory
            self.throttleSeconds = throttleSeconds
        }

        /// false = `human_monitor_unavailable`.
        public func start(onHuman: @escaping @Sendable () -> Void) -> Bool {
            stop()
            lock.lock()
            lastFired = -.infinity
            lock.unlock()
            let stopper = tapFactory(HostHumanInputFilter.mask) { [weak self] type, userData in
                guard HostHumanInputFilter.isHuman(type: type, userData: userData), let self else { return }
                guard self.shouldFire(now: ProcessInfo.processInfo.systemUptime) else { return }
                onHuman()
            }
            guard let stopper else { return false }
            lock.lock()
            stopTap = stopper
            lock.unlock()
            return true
        }

        public func stop() {
            lock.lock()
            let stopper = stopTap
            stopTap = nil
            lock.unlock()
            stopper?()
        }

        private func shouldFire(now: TimeInterval) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard now - lastFired >= throttleSeconds else { return false }
            lastFired = now
            return true
        }

        public static func liveTap(
            mask: CGEventMask, handler: @escaping @Sendable (CGEventType, Int64) -> Void
        ) -> (() -> Void)? {
            let box = TapBox(handler: handler)
            let unmanaged = Unmanaged.passRetained(box)
            guard let port = CGEvent.tapCreate(
                tap: .cghidEventTap, place: .tailAppendEventTap, options: .listenOnly,
                eventsOfInterest: mask, callback: humanTapCallback, userInfo: unmanaged.toOpaque())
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

    final class TapBox: @unchecked Sendable {
        let handler: @Sendable (CGEventType, Int64) -> Void
        var port: CFMachPort?

        init(handler: @escaping @Sendable (CGEventType, Int64) -> Void) {
            self.handler = handler
        }
    }

    private func humanTapCallback(
        proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, userInfo: UnsafeMutableRawPointer?
    ) -> Unmanaged<CGEvent>? {
        guard let userInfo else { return Unmanaged.passUnretained(event) }
        let box = Unmanaged<TapBox>.fromOpaque(userInfo).takeUnretainedValue()
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let port = box.port { CGEvent.tapEnable(tap: port, enable: true) }
            return Unmanaged.passUnretained(event)
        }
        box.handler(type, event.getIntegerValueField(.eventSourceUserData))
        return Unmanaged.passUnretained(event)
    }
#endif
