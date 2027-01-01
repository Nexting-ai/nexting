import AppKit
import Darwin
import Foundation
import NextingRemoteProtocol

/// Explicit-tap only: the one path that writes to Agent TTYs. Background
/// observation never reaches it. See RemoteGhosttyPaneHandshake.
extension HostAgentContextProbe {
    static func paneHandshakeTTY(pid: Int32, surfaceId: String, agentPIDs: [Int32]) -> String? {
        var probes: [String: (path: String, sent: Bool, restore: Data)] = [:]
        for agent in agentPIDs where agent > 0 && probes.count < 16 {
            guard belongsToApplication(pid: agent, applicationPID: pid),
                  let endpoint = paneEndpoint(pid: agent), probes[endpoint.tty] == nil,
                  let restore = RemoteGhosttyPaneHandshake.sequence(path: endpoint.cwd)
            else { continue }
            let path = RemoteGhosttyPaneHandshake.probePath(nonce: UUID().uuidString)
            guard let probe = RemoteGhosttyPaneHandshake.sequence(path: path) else { continue }
            probes[endpoint.tty] = (path, writeTTY(endpoint.tty, probe), restore)
        }
        // A partial write may still have moved the pane, so restore every attempt.
        defer { for (tty, probe) in probes { _ = writeTTY(tty, probe.restore) } }
        let sent = probes.filter(\.value.sent).mapValues(\.path)
        var tty: String?
        if !sent.isEmpty {
            let target = NSAppleEventDescriptor(processIdentifier: pid)
            let deadline = ContinuousClock.now.advanced(by: .seconds(1))
            // Ghostty applies OSC 7 after its IO thread parses it. Each poll
            // re-checks the focused surface so a focus change never matches.
            while tty == nil, !Task.isCancelled, ContinuousClock.now < deadline {
                guard let surface = ghosttySurface(
                    target: target, pid: pid, timeout: 0.25, readTTY: false, readWorkingDirectory: true),
                      surface.id == surfaceId
                else { break }
                tty = RemoteGhosttyPaneHandshake.tty(
                    reportedWorkingDirectory: surface.workingDirectory, probes: sent)
                if tty == nil { usleep(25_000) }
            }
        }
        HostDiag.log("agent resolution pane handshake candidates=\(sent.count) matched=\(tty != nil)")
        return tty
    }

    private static func paneEndpoint(pid: Int32) -> (tty: String, cwd: String)? {
        var info = proc_bsdinfo()
        let infoSize = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, infoSize) == infoSize,
              let tty = ttyPath(info) else { return nil }
        var vnode = proc_vnodepathinfo()
        let vnodeSize = Int32(MemoryLayout<proc_vnodepathinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &vnode, vnodeSize) == vnodeSize else { return nil }
        let cwd = withUnsafeBytes(of: &vnode.pvi_cdir.vip_path) { raw in
            String(decoding: raw.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
        return cwd.hasPrefix("/") ? (tty, cwd) : nil
    }

    /// Screen output only (never TUI stdin), non-blocking so a stalled terminal
    /// cannot hold the resolver. Only this user's terminal devices are written.
    private static func writeTTY(_ tty: String, _ data: Data) -> Bool {
        guard tty.hasPrefix("/dev/tty") else { return false }
        let fd = open(tty, O_WRONLY | O_NOCTTY | O_NONBLOCK)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFCHR, info.st_uid == getuid() else { return false }
        let written = data.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        if written > 0 && written < data.count {
            // Never leave an open OSC swallowing the TUI's next output.
            var bell: UInt8 = 0x07
            _ = write(fd, &bell, 1)
        }
        return written == data.count
    }
}
