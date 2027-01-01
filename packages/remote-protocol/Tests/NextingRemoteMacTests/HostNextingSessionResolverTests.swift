import AppKit
import Testing
@testable import NextingRemoteMac
import NextingRemoteProtocol

@MainActor
struct HostNextingSessionResolverTests {
    @Test func windowMarkerTracksSelectionAndClearsWhenPaperLeaves() throws {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 200, height: 200),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.setAccessibilityIdentifier("original-window")
        let marker = HostNextingSessionMarker()
        window.contentView?.addSubview(marker)
        let first = RemoteNextingSessionIdentity(sourceDeviceId: "computer-a", sessionId: "nc-first")
        marker.sessionIdentifier = first.windowIdentifier
        #expect(RemoteNextingSessionIdentity.read(window.accessibilityIdentifier(), sourceDeviceId: "computer-a") == first)
        let second = RemoteNextingSessionIdentity(sourceDeviceId: "computer-a", sessionId: "nc-second")
        marker.sessionIdentifier = second.windowIdentifier
        #expect(RemoteNextingSessionIdentity.read(window.accessibilityIdentifier(), sourceDeviceId: "computer-a") == second)
        marker.sessionIdentifier = nil // Draft or account clear.
        #expect(window.accessibilityIdentifier() == "original-window")
        marker.sessionIdentifier = second.windowIdentifier
        marker.removeFromSuperview() // Cloud, settings, closed paper.
        #expect(window.accessibilityIdentifier() == "original-window")
    }

    @Test func markerMovesWithItsWindowAndDoesNotClearAnotherOwnersValue() {
        _ = NSApplication.shared
        let first = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
        let second = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
        let original = first.accessibilityIdentifier()
        let marker = HostNextingSessionMarker()
        marker.sessionIdentifier = "session-a"
        first.contentView?.addSubview(marker)
        #expect(first.accessibilityIdentifier() == "session-a")
        second.contentView?.addSubview(marker)
        #expect(first.accessibilityIdentifier() == original)
        #expect(second.accessibilityIdentifier() == "session-a")
        second.setAccessibilityIdentifier("new-owner")
        marker.clear()
        #expect(second.accessibilityIdentifier() == "new-owner")
    }

    @Test func unrelatedAppAndCancelledResolutionNeverProduceSession() async {
        let context = RemoteAgentContext(engine: .computer, sourceDeviceId: "computer-a",
            displayId: "1", surfaceId: "app-\(ProcessInfo.processInfo.processIdentifier)")
        #expect(await HostNextingSessionResolver.read(context: context, isCurrent: { true }) == nil)
        #expect(await HostNextingSessionResolver.read(context: context, isCurrent: { false }) == nil)
    }

    @Test func outgoingSwiftUIViewCannotClearTheIncomingPaperMarker() {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
        window.setAccessibilityIdentifier("original")
        let old = HostNextingSessionMarker()
        let new = HostNextingSessionMarker()
        old.sessionIdentifier = "same-session"
        new.sessionIdentifier = "same-session"
        window.contentView?.addSubview(old)
        window.contentView?.addSubview(new)
        old.removeFromSuperview()
        #expect(window.accessibilityIdentifier() == "same-session")
        new.removeFromSuperview()
        #expect(window.accessibilityIdentifier() == "original")
    }
}
