import AppKit
import CoreGraphics
import Foundation
import NextingRemoteProtocol

/// One answer to "which Agent session is in front on this Mac?". Reuses the
/// remote-entry observation and resolvers. Claude Code, Grok and Cursor are
/// read-only. Unless an input is in progress (`minimumIdleSecondsForSideEffects`)
/// Codex may use its Copy-deeplink route and a Ghostty build without a `tty`
/// property may use the OSC 7 pane handshake, as remote does. Every answer
/// leaves one `computer focus` line in the host diagnostics.
public enum HostComputerFocusProbe {
    public static func read(sourceDeviceId: String, now: @Sendable () -> Date = Date.init) async -> RemoteComputerFocus? {
        // Sampled once, before any resolver: the Codex copy posts its own events.
        let idle = idleSeconds()
        let idleMs = idle.map { String(Int($0 * 1000)) } ?? "unknown"
        func answer(_ outcome: String, front: String = "-", _ focus: RemoteComputerFocus? = nil) -> RemoteComputerFocus? {
            HostDiag.log("computer focus outcome=\(outcome) front=\(front) idleMs=\(idleMs)")
            return focus
        }
        guard !Task.isCancelled else { return answer("cancelled") }
        guard AXIsProcessTrusted() else { return answer("accessibility_missing") }
        guard HostAgentContextProbe.readDeviceId() == sourceDeviceId else { return answer("device_mismatch") }
        guard let frontPID = await MainActor.run(body: { NSWorkspace.shared.frontmostApplication?.processIdentifier })
        else { return answer("no_frontmost_app") }
        var observed: RemoteAgentContext?
        for display in activeDisplays() where observed == nil && !Task.isCancelled {
            observed = await HostAgentContextProbe.read(displayId: String(display))
        }
        guard let observed else { return answer("no_agent_in_front") }
        let front = observed.candidateEngines.map { $0.map(\.rawValue).joined(separator: "+") } ?? observed.engine.rawValue
        let isCurrent: @Sendable () async -> Bool = {
            await MainActor.run { NSWorkspace.shared.frontmostApplication?.processIdentifier == frontPID }
        }
        var resolved: [RemoteAgentContext?] = []
        for engine in RemoteComputerFocusPolicy.engines(for: observed, idleSeconds: idle) where !Task.isCancelled {
            guard let seed = RemoteAgentIdentityPolicy.explicitContext(
                requestedEngine: engine, requestedSurfaceId: observed.surfaceId,
                sourceDeviceId: sourceDeviceId, displayId: observed.displayId, probed: observed)
            else { continue }
            switch engine {
            case .cursor:
                resolved.append(await HostCursorSessionResolver.shared.read(context: seed, isCurrent: isCurrent))
            case .claude, .grok:
                resolved.append(await HostGrokSessionResolver.shared.read(
                    context: seed,
                    allowPaneHandshake: RemoteComputerFocusPolicy.allowsSideEffects(idleSeconds: idle),
                    isCurrent: isCurrent))
            case .codex:
                resolved.append(await HostCodexSessionResolver.shared.read(context: seed, isCurrent: isCurrent).context)
            case .computer:
                continue
            }
        }
        guard await isCurrent() else { return answer("foreground_changed", front: front) }
        let focus = RemoteComputerFocusPolicy.focus(
            from: resolved, sourceDeviceId: sourceDeviceId, idleSeconds: idle,
            observedAt: Int64(now().timeIntervalSince1970 * 1000))
        if let focus { return answer("identified_\(focus.engine.rawValue)", front: front, focus) }
        let skipped = RemoteComputerFocusPolicy.allowsSideEffects(idleSeconds: idle) ? "" : "_input_in_progress"
        return answer("unresolved\(skipped)", front: front)
    }

    private static func activeDisplays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [CGMainDisplayID()] }
        var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &displays, &count) == .success else { return [CGMainDisplayID()] }
        let main = CGMainDisplayID()
        return Array(displays.prefix(Int(count))).sorted { lhs, _ in lhs == main }
    }

    /// The most recent input from hardware or from posted events. Remote
    /// control injects posted events, so a Mac being driven from the phone is
    /// never "idle" here even though nobody touches its keyboard.
    private static func idleSeconds() -> Double? {
        guard let any = CGEventType(rawValue: ~0) else { return nil }
        let values = [CGEventSourceStateID.combinedSessionState, .hidSystemState]
            .map { CGEventSource.secondsSinceLastEventType($0, eventType: any) }
            .filter { $0.isFinite && $0 >= 0 }
        return values.min()
    }
}
