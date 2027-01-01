import AppKit
import Foundation
import NextingRemoteProtocol

/// An explicit user operation after Grok is selected. Observation stays
/// mode-only; this reads the official TUI on the focused TTY.
public actor HostGrokSessionResolver {
    public static let shared = HostGrokSessionResolver()
    private var busy = false

    public static var defaultActiveSessions: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
            ".grok/active_sessions.json")
    }

    /// `allowPaneHandshake: false` keeps the lookup read-only: an older Ghostty
    /// without a `tty` property stays unresolved instead of receiving OSC 7 nonces.
    public func read(
        context: RemoteAgentContext,
        activeSessions: URL? = nil,
        allowPaneHandshake: Bool = true,
        isCurrent: @Sendable () async -> Bool
    ) async -> RemoteAgentContext? {
        let began = ContinuousClock.now
        var outcome = "ineligible"
        defer {
            let duration = began.duration(to: .now)
            let ms = duration.components.seconds * 1000
                + duration.components.attoseconds / 1_000_000_000_000_000
            HostDiag.log("agent resolution \(context.engine.rawValue) outcome=\(outcome) elapsedMs=\(ms)")
        }
        guard !busy, [.grok, .claude].contains(context.engine) else { return nil }
        busy = true
        defer { busy = false }
        outcome = "foreground_changed"
        guard await isCurrent() else { return nil }
        if context.sessionId != nil {
            outcome = "verified_pane_binding"
            return context
        }
        outcome = "registry_unavailable"
        guard let records = Self.records(engine: context.engine, activeSessions: activeSessions),
              !records.isEmpty
        else { return nil }
        let tty: String?
        if context.surfaceId.hasPrefix("/dev/") {
            tty = context.surfaceId
        } else {
            let front = await MainActor.run { NSWorkspace.shared.frontmostApplication }
            guard let front, front.bundleIdentifier == "com.mitchellh.ghostty",
                  await isCurrent()
            else {
                outcome = "tty_unavailable"
                return nil
            }
            tty = HostAgentContextProbe.focusedGhosttyTTY(
                pid: front.processIdentifier, timeout: 0.8, requestedSurfaceId: context.surfaceId,
                handshakeAgentPIDs: allowPaneHandshake ? records.map(\.pid) : nil)
        }
        outcome = "tty_unavailable"
        guard let tty, tty.hasPrefix("/dev/"), await isCurrent() else { return nil }
        let pids = HostAgentContextProbe.processIDs(tty: tty)
        outcome = "ambiguous_or_unmatched"
        guard let sessionId = RemoteGrokSessionIdentity.sessionId(
            focusedTTY: tty, records: records, pidsOnTTY: pids),
              await isCurrent()
        else { return nil }
        outcome = "identified"
        return RemoteAgentContext(
            engine: context.engine,
            sourceDeviceId: context.sourceDeviceId,
            displayId: context.displayId,
            surfaceId: context.surfaceId,
            sessionId: sessionId,
            observationSequence: context.observationSequence,
            resolutionId: context.resolutionId,
            candidateEngines: nil,
            canBindSession: context.canBindSession)
    }

    private static func records(
        engine: RemoteAgentEngine, activeSessions: URL?
    ) -> [RemoteGrokSessionIdentity.Record]? {
        if engine == .claude { return claudeRecords() }
        let url = activeSessions ?? defaultActiveSessions
        let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard values?.isRegularFile == true, values?.isSymbolicLink != true,
              let data = try? Data(contentsOf: url, options: [.mappedIfSafe]),
              !data.isEmpty, data.count <= 131_072
        else { return nil }
        return RemoteGrokSessionIdentity.records(fromJSON: data)
    }

    private static func claudeRecords() -> [RemoteGrokSessionIdentity.Record] {
        let folder = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".claude/sessions")
        guard let files = try? FileManager.default.contentsOfDirectory(
            at: folder, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])
        else { return [] }
        var out: [RemoteGrokSessionIdentity.Record] = []
        for url in files.prefix(128) where url.pathExtension == "json" {
            guard let data = try? Data(contentsOf: url, options: [.mappedIfSafe]),
                  data.count <= 16_384,
                  let item = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { continue }
            let id = (item["sessionId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let pid: Int32?
            if let value = item["pid"] as? Int32 { pid = value }
            else if let value = item["pid"] as? Int { pid = Int32(value) }
            else if let value = item["pid"] as? NSNumber { pid = value.int32Value }
            else { pid = nil }
            guard !id.isEmpty, id != "new", let pid, pid > 0 else { continue }
            out.append(.init(sessionId: id, pid: pid))
        }
        return out
    }
}
