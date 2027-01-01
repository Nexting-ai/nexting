import Darwin
import Foundation
import Testing
@testable import NextingRemoteMac

@Test func foregroundAgentCanBeReadFromOutsideItsTerminalSession() throws {
    let helper = Process()
    helper.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
    helper.arguments = ["-c", """
import os, signal, sys
ready_read, ready_write = os.pipe()
pid, master = os.forkpty()
if pid == 0:
    os.close(ready_read)
    os.write(ready_write, b'1')
    os.close(ready_write)
    os.execv('/bin/sleep', ['sleep', '30'])
os.close(ready_write)
os.read(ready_read, 1)
os.close(ready_read)
print(pid, flush=True)
try:
    sys.stdin.readline()
finally:
    try: os.kill(pid, signal.SIGTERM)
    except ProcessLookupError: pass
    os.waitpid(pid, 0)
    os.close(master)
"""]
    let output = Pipe()
    let control = Pipe()
    helper.standardOutput = output
    helper.standardInput = control
    try helper.run()
    defer {
        try? control.fileHandleForWriting.close()
        helper.waitUntilExit()
    }
    let line = String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)
    let pid = try #require(Int32(line.trimmingCharacters(in: .whitespacesAndNewlines)))
    // Reproduce the former failure from a different login session: opening
    // the slave does not make tcgetpgrp usable by the remote host.
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    #expect(proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size)
    let device = try #require(devname(Int32(bitPattern: info.e_tdev), S_IFCHR))
    let tty = "/dev/" + String(cString: device)
    let focusedProcesses = HostAgentContextProbe.processIDs(tty: tty)
    #expect(focusedProcesses.contains(pid))
    #expect(!focusedProcesses.contains(helper.processIdentifier), "a TTY lookup must exclude other terminal sessions")
    #expect(HostAgentContextProbe.processIDs(tty: "/does-not-exist").isEmpty)
    let fd = open(tty, O_RDONLY | O_NONBLOCK | O_NOCTTY)
    #expect(fd >= 0)
    if fd >= 0 {
        defer { close(fd) }
        #expect(tcgetpgrp(fd) == -1)
        #expect(errno == ENOTTY)
    }
    #expect(HostAgentContextProbe.isForeground(pid: pid))
    #expect(!HostAgentContextProbe.isForeground(pid: helper.processIdentifier))
    #expect(!HostAgentContextProbe.isForeground(pid: -1))
}


@Test func processParentLookupReadsKernelTableAndRejectsMissingProcesses() {
    #expect(HostAgentContextProbe.parentProcessID(pid: getpid()) == getppid())
    #expect(HostAgentContextProbe.parentProcessID(pid: -1) == nil)
    #expect(HostAgentContextProbe.parentProcessID(pid: Int32.max) == nil)
    #expect(HostAgentContextProbe.belongsToApplication(pid: getpid(), applicationPID: getppid()))
    #expect(!HostAgentContextProbe.belongsToApplication(pid: getpid(), applicationPID: Int32.max))
}

/// On a Mac with open Ghostty login shells this covers the exact root-owned
/// intermediary from the reported incident, without starting/changing any shell.
@Test func rootOwnedLoginDoesNotBreakApplicationAncestry() {
    var pids = [Int32](repeating: 0, count: 4096)
    let count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<Int32>.size))
    guard count > 0 else { return }
    var checked = 0
    for pid in pids.prefix(min(Int(count), pids.count)) where pid > 1 {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.size
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size == MemoryLayout<kinfo_proc>.size,
              info.kp_eproc.e_ppid > 1 else { continue }
        let name = withUnsafeBytes(of: info.kp_proc.p_comm) { bytes in
            String(decoding: bytes.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
        guard name == "login" else { continue }
        checked += 1
        #expect(HostAgentContextProbe.belongsToApplication(pid: pid, applicationPID: info.kp_eproc.e_ppid))
    }
    print("Root login ancestry: checked \(checked) live intermediaries")
}
