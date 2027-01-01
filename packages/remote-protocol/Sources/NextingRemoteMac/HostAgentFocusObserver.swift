import AppKit
import ApplicationServices
import NextingRemoteProtocol

/// One observer for the foreground terminal only. Notification handlers perform
/// no recognition and create no Tasks; they overwrite a one-slot signal.
@MainActor
public final class HostAgentFocusObserver {
    private let signals: HostAgentObservationSignals
    private var stopped = false
    private var activation: NSObjectProtocol?
    private var observer: AXObserver?
    private var application: AXUIElement?
    private var observedPID: pid_t?
    private let notifications = [kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification]

    public init(signals: HostAgentObservationSignals) { self.signals = signals }

    public func start() {
        guard !stopped, activation == nil else { return }
        activation = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.observeForegroundApplication() }
        }
        observeForegroundApplication()
    }

    private func observeForegroundApplication() {
        signals.invalidate()
        let front = NSWorkspace.shared.frontmostApplication
        guard observedPID != front?.processIdentifier else { return }
        removeAXObserver()
        guard let front, let bundle = front.bundleIdentifier,
              ["com.mitchellh.ghostty", "com.apple.Terminal", "com.googlecode.iterm2", "com.openai.codex", RemoteProductIdentity.desktopBundleIdentifier, "com.todesktop.230313mzl4w4u92"].contains(bundle),
              AXIsProcessTrusted() else { return }
        var newObserver: AXObserver?
        guard AXObserverCreate(front.processIdentifier, { _, _, _, context in
            guard let context else { return }
            Unmanaged<HostAgentObservationSignals>.fromOpaque(context).takeUnretainedValue().invalidate()
        }, &newObserver) == .success, let newObserver else { return }
        let app = AXUIElementCreateApplication(front.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.05)
        for name in notifications {
            // Unsupported notifications use the five-second fallback instead.
            _ = AXObserverAddNotification(newObserver, app, name as CFString,
                                          Unmanaged.passUnretained(signals).toOpaque())
        }
        observer = newObserver
        application = app
        observedPID = front.processIdentifier
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(newObserver), .commonModes)
    }

    private func removeAXObserver() {
        if let observer {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
            if let application {
                for name in notifications { _ = AXObserverRemoveNotification(observer, application, name as CFString) }
            }
        }
        observer = nil
        application = nil
        observedPID = nil
    }

    public func stop() {
        stopped = true
        if let activation { NSWorkspace.shared.notificationCenter.removeObserver(activation) }
        activation = nil
        removeAXObserver()
    }
}
