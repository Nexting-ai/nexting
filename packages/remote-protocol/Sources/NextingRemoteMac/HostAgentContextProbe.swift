import AppKit
import ApplicationServices
import Carbon
import Darwin
import Foundation
import NextingRemoteProtocol

/// Runs exclusively on a utility task. Queries only the focused surface; never
/// captures a screen, walks transcript directories, or requests permissions.
public enum HostAgentContextProbe {
    private static let admission = HostAgentProbeAdmission()
    nonisolated(unsafe) private static var terminalBindings = HostAgentTerminalBindings()
    nonisolated(unsafe) private static var paneRecords = HostAgentPaneBindingFile.load()
    private struct Budget {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(250))
        var available: Bool { !Task.isCancelled && ContinuousClock.now < deadline }
    }

    public static func read(displayId: String, includeSession: Bool = true, frames: HostAgentFrameMailbox? = nil, binding: RemoteAgentBindingRequest? = nil) async -> RemoteAgentContext? {
        guard !Task.isCancelled, admission.acquire(minimumInterval: includeSession ? .zero : .seconds(1)) else { return nil }
        defer { admission.release() }
        let front = await MainActor.run { () -> (String, Int32)? in
            guard let app = NSWorkspace.shared.frontmostApplication,
                let bundle = app.bundleIdentifier
            else { return nil }
            return (bundle, app.processIdentifier)
        }
        let budget = Budget()
        let began = ContinuousClock.now
        var outcome = "foreground_or_display_unavailable"
        defer {
            if front?.0 == "com.mitchellh.ghostty" || front?.0 == "com.apple.Terminal" || front?.0 == "com.googlecode.iterm2" {
                let duration = began.duration(to: .now)
                let ms = duration.components.seconds * 1000 + duration.components.attoseconds / 1_000_000_000_000_000
                HostDiag.log("agent observation outcome=\(outcome) elapsedMs=\(ms)")
            }
        }
        guard let (bundle, pid) = front, budget.available,
            RemoteAgentEngine.application(bundleId: bundle) != nil ||
                ["com.mitchellh.ghostty", "com.apple.Terminal", "com.googlecode.iterm2"].contains(bundle),
            let display = UInt32(displayId), focusedWindow(pid: pid, intersects: CGDisplayBounds(display)),
            let device = readDeviceId()
        else { return nil }
        if let engine = RemoteAgentEngine.application(bundleId: bundle) {
            guard budget.available, await MainActor.run(body: { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }) else { return nil }
            return .init(
                engine: engine, sourceDeviceId: device, displayId: displayId, surfaceId: "app-\(pid)")
        }
        outcome = "native_budget_exceeded"
        guard budget.available else { return nil }
        // Missing Automation/scripting support still permits a source-bound chooser.
        // This app-level surface can never establish a current conversation.
        func currentTerminalSurface() -> TerminalSurface {
            terminalSurface(bundle: bundle, pid: pid)
                ?? TerminalSurface(id: "terminal-app-\(pid)", tty: nil)
        }
        let terminal = currentTerminalSurface()
        guard budget.available else { return nil }
        let candidates = registeredProcesses(budget: budget, tty: terminal.tty, includeSession: includeSession)
        let bindingScope: HostAgentTerminalBindings.Scope?
        if bundle == "com.mitchellh.ghostty", UUID(uuidString: terminal.id) != nil,
           let applicationStartedAt = processStartedAt(pid: pid) {
            bindingScope = .init(device: device, applicationPID: pid,
                                 applicationStartedAt: applicationStartedAt, surface: terminal.id)
        } else { bindingScope = nil }
        if let binding {
            guard includeSession, bindingScope != nil, binding.sourceDeviceId == device,
                  binding.surfaceId == terminal.id, (try? binding.validate()) != nil else { return nil }
        }
        let live = candidates.compactMap { candidate -> (Candidate, ProcessIdentity)? in
            guard budget.available, belongsToApplication(pid: candidate.pid, applicationPID: pid),
                  let process = processIdentity(pid: candidate.pid), process.engine == candidate.engine,
                  let tty = process.tty, terminal.tty == nil || terminal.tty == tty,
                  isForeground(pid: candidate.pid) else { return nil }
            return (candidate, process)
        }
        func processBinding(_ row: (Candidate, ProcessIdentity)) -> HostAgentTerminalBindings.Process? {
            guard let started = row.1.startedAt, let tty = row.1.tty else { return nil }
            return .init(pid: row.0.pid, startedAt: started, tty: tty, engine: row.1.engine)
        }
        var bound = bindingScope.flatMap { terminalBindings.resolve($0, live: live.compactMap(processBinding)) }
        var pendingBinding: HostAgentTerminalBindings.Process?
        if let binding {
            let matches = live.filter {
                $0.0.engine == binding.engine && $0.0.sessionId == binding.sessionId &&
                    getpgid($0.0.pid) == $0.0.pid && RemoteAgentSessionEvidence.matchesProcess(
                        registeredAt: $0.0.registeredAt, processStartedAt: $0.1.startedAt)
            }
            guard matches.count == 1, let row = matches.first, let value = processBinding(row) else { return nil }
            pendingBinding = value
            bound = value
        }
        let evidence = live.map { candidate, process -> RemoteTerminalAgentProcess in
            let isBound = bound.map {
                $0.pid == candidate.pid && $0.startedAt == process.startedAt && $0.tty == process.tty && $0.engine == process.engine
            } ?? false
            let surface = terminal.tty ?? (isBound ? terminal.id : process.surfaceId)
            return .init(engine: candidate.engine, surfaceId: surface,
                         sessionId: RemoteAgentSessionEvidence.matchesProcess(
                            registeredAt: candidate.registeredAt, processStartedAt: process.startedAt)
                            ? candidate.sessionId : nil,
                         belongsToApplication: true, isForeground: true, isJobLeader: getpgid(candidate.pid) == candidate.pid)
        }
        guard let match = RemoteTerminalAgentPolicy.resolve(
            surfaceId: terminal.tty ?? terminal.id, terminalCount: nil, processes: evidence), budget.available else {
            outcome = budget.available ? "no_foreground_agent_process" : "native_budget_exceeded"
            return nil
        }
        outcome = "focus_changed_or_budget_exceeded"
        let stillFocused = await MainActor.run {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        }
        guard stillFocused, budget.available,
              focusedWindow(pid: pid, intersects: CGDisplayBounds(display)) else { return nil }
        guard currentTerminalSurface() == terminal, budget.available else { return nil }
        if let pendingBinding, let bindingScope, let binding {
            guard !Task.isCancelled,
                  liveSessionIds(evidence, engine: binding.engine).contains(binding.sessionId)
            else { return nil }
            terminalBindings.bind(pendingBinding, to: bindingScope)
            remember(RemoteAgentPaneBindingRecord(
                sourceDeviceId: device, surfaceId: terminal.id, engine: binding.engine, sessionId: binding.sessionId))
        }
        var engine = match.engine
        var candidateEngines = match.candidateEngines
        if !includeSession, terminal.tty == nil, let engines = candidateEngines, let frames,
           let pane = focusedPane(pid: pid), budget.available {
            let visual = await HostAgentVisualProbe.read(frames: frames, displayId: displayId,
                                                         pane: pane, candidates: engines)
            // Even an unavailable/slow visual result must revalidate the surface
            // after its await. AX notifications are not supported by every build.
            guard !Task.isCancelled,
                  await MainActor.run(body: { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }),
                  focusedPane(pid: pid) == pane,
                  currentTerminalSurface() == terminal else { return nil }
            if let visual, candidates.contains(where: {
                $0.engine == visual && isForeground(pid: $0.pid)
                    && processIdentity(pid: $0.pid)?.engine == visual
                    && belongsToApplication(pid: $0.pid, applicationPID: pid)
            }) {
                // Visual evidence identifies a mode only, never a conversation.
                engine = visual
                candidateEngines = nil
            }
        }
        let stored = RemoteAgentPaneBindingStore.lookup(
            sourceDeviceId: device, surfaceId: terminal.id, engine: binding?.engine, in: paneRecords)
        let boundEngine = binding?.engine ?? stored?.engine ?? engine
        let boundSession = includeSession ? RemoteAgentSessionIdentity.sessionId(
            explicitBind: binding?.sessionId, stored: stored?.sessionId,
            live: liveSessionIds(evidence, engine: boundEngine)) : nil
        outcome = boundSession != nil ? "verified_pane_binding" : (candidateEngines == nil ? "engine_identified" : "terminal_candidates")
        return .init(
            engine: boundSession == nil ? engine : boundEngine, sourceDeviceId: device, displayId: displayId,
            surfaceId: terminal.id, sessionId: boundSession,
            candidateEngines: boundSession == nil ? candidateEngines : nil,
            canBindSession: bindingScope != nil ? true : nil)
    }

    private static func liveSessionIds(_ processes: [RemoteTerminalAgentProcess], engine: RemoteAgentEngine) -> Set<String> {
        Set(processes.compactMap { process in
            guard process.engine == engine, process.isJobLeader else { return nil }
            return process.sessionId
        })
    }

    private static func remember(_ record: RemoteAgentPaneBindingRecord) {
        paneRecords = RemoteAgentPaneBindingStore.upsert(record, into: paneRecords)
        HostAgentPaneBindingFile.save(paneRecords)
    }

    private static func processStartedAt(pid: Int32) -> TimeInterval? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000
    }

    /// Shared local authority for observation and explicit identity requests.
    public static func readDeviceId() -> String? {
        let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
            RemoteProductIdentity.stateDirectoryName + "/account-device.json")
        guard let data = boundedRead(url, maximum: 4096),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: String],
            let id = object["accountDeviceId"], !id.isEmpty, id.utf8.count <= 256
        else { return nil }
        return id
    }

    private static func focusedWindow(pid: Int32, intersects display: CGRect) -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.15)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success,
            let value, CFGetTypeID(value) == AXUIElementGetTypeID()
        else { return false }
        let window = unsafeDowncast(value, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(window, 0.15)
        var position: CFTypeRef?
        var size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &position) == .success,
            AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &size) == .success,
            let position, let size,
            CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
        else { return false }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
            AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &dimensions)
        else { return false }
        return CGRect(origin: point, size: dimensions).intersects(display)
    }

    private static func focusedPane(pid: Int32) -> CGRect? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.04)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let element = unsafeDowncast(value, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(element, 0.04)
        var role: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success,
              role as? String == kAXTextAreaRole else { return nil }
        var position: CFTypeRef?
        var size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size) == .success,
              let position, let size, CFGetTypeID(position) == AXValueGetTypeID(),
              CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &dimensions),
              dimensions.width >= 100, dimensions.height >= 80 else { return nil }
        return CGRect(origin: point, size: dimensions)
    }

    struct TerminalSurface: Equatable {
        let id: String
        let tty: String?
        /// Handshake echo only; never part of focus identity.
        var workingDirectory: String? = nil

        static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id && lhs.tty == rhs.tty }
    }
    private static func terminalSurface(bundle: String, pid: Int32) -> TerminalSurface? {
        let query: String
        switch bundle {
        case "com.mitchellh.ghostty":
            query = "return id of focused terminal of selected tab of front window"
        case "com.apple.Terminal":
            query = "return tty of selected tab of front window"
        case "com.googlecode.iterm2":
            query = "return tty of current session of current window"
        default: return nil
        }
        guard
            let target = NSAppleEventDescriptor(
                descriptorType: typeApplicationBundleID, data: Data(bundle.utf8))
        else { return nil }
        if bundle == "com.mitchellh.ghostty" {
            // Address the actual foreground process: Ghostty -na can create several app instances.
            return ghosttySurface(target: NSAppleEventDescriptor(processIdentifier: pid), pid: pid, timeout: 0.04)
        }
        guard AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false) == noErr
        else { return nil }
        let source =
            "with timeout of 1 seconds\ntell application id \"\(bundle)\"\n\(query)\nend tell\nend timeout"
        var error: NSDictionary?
        guard let result = NSAppleScript(source: source)?.executeAndReturnError(&error).stringValue,
            error == nil, !result.isEmpty, result.utf8.count <= 256
        else { return nil }
        return .init(id: result, tty: result.hasPrefix("/dev/") ? result : nil)
    }

    /// Native get-data event: no script compilation, UI activation or permission prompt.
    /// Ghostty.sdef: window -> selected tab (GWsT) -> focused terminal (GTfT) -> id.
    // Access is serialized by admission. Retry unavailable capabilities after a
    // minute; a busy application is not permanently classified as unsupported.
    nonisolated(unsafe) private static var ghosttyTTYCapability: (pid: Int32, available: Bool, checked: ContinuousClock.Instant)?
    /// `handshakeAgentPIDs` is for explicit taps only: without Ghostty's `tty`
    /// property it writes OSC 7 nonces to those Agents' TTYs. Observation passes nil.
    public static func focusedGhosttyTTY(
        pid: Int32, timeout: TimeInterval, requestedSurfaceId: String? = nil,
        handshakeAgentPIDs: [Int32]? = nil
    ) -> String? {
        guard let surface = ghosttySurface(
            target: NSAppleEventDescriptor(processIdentifier: pid), pid: pid,
            timeout: timeout, useTTYCache: false) else { return nil }
        if let requestedSurfaceId,
           !RemoteAgentIdentityPolicy.acceptsFocusedTerminal(
            surfaceId: surface.id, requestedSurfaceId: requestedSurfaceId, applicationPID: pid) {
            return nil
        }
        if let tty = surface.tty { return tty }
        guard let handshakeAgentPIDs else { return nil }
        return paneHandshakeTTY(pid: pid, surfaceId: surface.id, agentPIDs: handshakeAgentPIDs)
    }

    static func ghosttySurface(
        target: NSAppleEventDescriptor, pid: Int32, timeout: TimeInterval = 0.04,
        useTTYCache: Bool = true, readTTY: Bool = true, readWorkingDirectory: Bool = false
    ) -> TerminalSurface? {
        guard let identity = GhosttyAutomationAdmission.identity(pid: pid),
              let admission = GhosttyAutomationAdmission.acquire(
                targets: [identity], directory: GhosttyAutomationAdmission.observationDirectory) else { return nil }
        var uncertain = false
        var responded = false
        defer { admission.finish(uncertain ? .uncertain : responded ? .responsive : .notSent) }
        func object(want: OSType, form: OSType, key: NSAppleEventDescriptor,
                    container: NSAppleEventDescriptor) -> NSAppleEventDescriptor? {
            let record = NSAppleEventDescriptor.record()
            record.setDescriptor(.init(typeCode: want), forKeyword: AEKeyword(keyAEDesiredClass))
            record.setDescriptor(.init(enumCode: form), forKeyword: AEKeyword(keyAEKeyForm))
            record.setDescriptor(key, forKeyword: AEKeyword(keyAEKeyData))
            record.setDescriptor(container, forKeyword: AEKeyword(keyAEContainer))
            return record.coerce(toDescriptorType: typeObjectSpecifier)
        }
        func property(_ code: OSType, of container: NSAppleEventDescriptor) -> NSAppleEventDescriptor? {
            object(want: OSType(cProperty), form: OSType(formPropertyID), key: .init(typeCode: code), container: container)
        }
        // Use Ghostty's application property GFWn, not the standard cWindow class:
        // its scripting dictionary declares Gwnd, and standalone app instances need PID targeting.
        guard let window = property(0x4746576e, of: .null()),
              let tab = property(0x47577354, of: window),
              let terminal = property(0x47546654, of: tab),
              let id = property(OSType(pID), of: terminal) else { return nil }
        func get(_ specifier: NSAppleEventDescriptor) -> NSAppleEventDescriptor? {
            let event = NSAppleEventDescriptor(eventClass: OSType(kAECoreSuite), eventID: OSType(kAEGetData),
                targetDescriptor: target, returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
            event.setParam(specifier, forKeyword: AEKeyword(keyDirectObject))
            guard !uncertain else { return nil }
            do {
                let noPrompt = NSAppleEventDescriptor.SendOptions(rawValue: UInt(kAEDoNotPromptForUserConsent))
                let reply = try event.sendEvent(options: [.waitForReply, .neverInteract, .dontRecord, noPrompt],
                                                timeout: max(timeout, 0.25))
                let code = reply.paramDescriptor(forKeyword: AEKeyword(keyErrorNumber))?.int32Value ?? 0
                if ![-1743, -1744].contains(code) { responded = true }
                if [-1712, -609, -600].contains(code) { uncertain = true }
                guard code == 0 else { return nil }
                return reply.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))
            } catch {
                let code = (error as NSError).code
                // Only explicit permission/unsupported-object replies are safe;
                // all other transport exceptions consume the shared budget.
                uncertain = ![-1743, -1744, -1708, -1728, -1700].contains(code)
                return nil
            }
        }
        guard let value = get(id)?.stringValue, !value.isEmpty, value.utf8.count <= 256 else { return nil }
        // Only the focused surface is evidence. Enumerating every terminal
        // burns the observation budget and makes an unrelated busy tab hide
        // the Agent entry; a terminal count cannot identify a conversation.
        var tty: String?
        let cached = ghosttyTTYCapability
        if readTTY, !useTTYCache || cached?.pid != pid || cached?.available == true ||
            cached.map({ $0.checked.duration(to: .now) >= .seconds(60) }) ?? true {
            tty = property(0x47747479, of: terminal).flatMap { get($0)?.stringValue }
            if useTTYCache {
                ghosttyTTYCapability = (pid, tty?.hasPrefix("/dev/") == true, .now)
            }
        }
        let workingDirectory = readWorkingDirectory
            ? property(ghosttyWorkingDirectoryCode, of: terminal).flatMap { get($0)?.stringValue } : nil
        return .init(id: value, tty: tty?.hasPrefix("/dev/") == true ? tty : nil,
                     workingDirectory: workingDirectory)
    }

    /// Ghostty.sdef terminal `working directory` (Gwdr).
    private static let ghosttyWorkingDirectoryCode: OSType = 0x47776472

    static func belongsToApplication(pid: Int32, applicationPID: Int32) -> Bool {
        var current = pid
        for _ in 0..<16 {
            guard current > 1 else { return false }
            if current == applicationPID { return true }
            guard let parent = parentProcessID(pid: current), parent > 1, parent != current else { return false }
            current = parent
        }
        return false
    }

    static func parentProcessID(pid: Int32) -> Int32? {
        guard pid > 0 else { return nil }
        // Ghostty starts a root-owned /usr/bin/login between itself and the
        // user's shell. proc_pidinfo denies that process even though its parent
        // is public process-table information (the same evidence used by ps).
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.size
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0,
              size == MemoryLayout<kinfo_proc>.size, info.kp_proc.p_pid == pid else { return nil }
        return info.kp_eproc.e_ppid
    }

    private struct Candidate {
        let pid: Int32
        let engine: RemoteAgentEngine
        let sessionId: String?
        var registeredAt: TimeInterval? = nil
    }
    private static func registeredProcesses(budget: Budget, tty: String?, includeSession: Bool) -> [Candidate] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        var result: [Candidate] = []
        let claude = home.appendingPathComponent(".claude/sessions")
        // This directory contains only small live-process registrations, not history.
        let entries = includeSession ? FileManager.default.enumerator(
            at: claude, includingPropertiesForKeys: nil, options: [.skipsSubdirectoryDescendants]) : nil
        var examined = 0
        while includeSession, budget.available, examined < 128, let url = entries?.nextObject() as? URL {
            examined += 1
            guard budget.available else { return result }
            guard url.pathExtension == "json", let data = boundedRead(url, maximum: 16_384),
                let item = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                let pid = item["pid"] as? Int32, let id = item["sessionId"] as? String
            else { continue }
            result.append(
                .init(
                    pid: pid, engine: .claude, sessionId: id,
                    registeredAt: (item["startedAt"] as? Double).map { $0 / 1000 }))
        }
        if includeSession, budget.available, let data = boundedRead(
            home.appendingPathComponent(".grok/active_sessions.json"), maximum: 131_072),
            let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
        {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            for row in rows.prefix(128) {
                guard budget.available else { return result }
                guard let pid = row["pid"] as? Int32,
                    let id = (row["session_id"] ?? row["sessionId"]) as? String
                else { continue }
                let registered = (row["opened_at"] as? String).flatMap { formatter.date(from: $0) }?
                    .timeIntervalSince1970
                result.append(.init(pid: pid, engine: .grok, sessionId: id, registeredAt: registered))
            }
        }
        // Terminal modes without live registrations can still be recognized
        // by their real executable and exact terminal identity, with no task guess.
        guard budget.available else { return result }
        let pids = processIDs(tty: tty)
        let scanDeadline = ContinuousClock.now.advanced(by: .milliseconds(40))
        if !pids.isEmpty {
            for pid in pids where pid > 0 {
                guard budget.available, ContinuousClock.now < scanDeadline else { return result }
                var name = [CChar](repeating: 0, count: 256)
                guard proc_name(pid, &name, UInt32(name.count)) > 0,
                    !result.contains(where: { $0.pid == pid }) else { continue }
                let command = String(decoding: name.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }, as: UTF8.self)
                // Interpreted CLIs keep their interpreter process name. Only
                // inspect terminal foreground jobs, never background Node workers.
                let engine: RemoteAgentEngine?
                if let known = RemoteAgentEngine.command(executable: command) {
                    engine = known
                } else if ["node", "bun"].contains(command) || command.first?.isNumber == true,
                          let process = processIdentity(pid: pid),
                          process.tty != nil, isForeground(pid: pid) {
                    engine = process.engine
                } else { engine = nil }
                guard let engine else { continue }
                result.append(.init(pid: pid, engine: engine, sessionId: nil))
                if result.count >= 256 { break }
            }
        }
        return result
    }

    static func processIDs(tty: String?) -> [Int32] {
        var pids = [Int32](repeating: 0, count: 4096)
        let capacity = Int32(pids.count * MemoryLayout<Int32>.size)
        let count: Int32
        if let tty {
            var info = stat()
            guard stat(tty, &info) == 0, (info.st_mode & S_IFMT) == S_IFCHR else { return [] }
            // proc_listpids returns bytes; proc_listallpids returns PID count.
            count = proc_listpids(UInt32(PROC_TTY_ONLY), UInt32(bitPattern: info.st_rdev), &pids, capacity)
                / Int32(MemoryLayout<Int32>.size)
        } else { count = proc_listallpids(&pids, capacity) }
        return count > 0 ? Array(pids.prefix(min(Int(count), pids.count))) : []
    }

    private struct ProcessIdentity {
        let engine: RemoteAgentEngine
        let surfaceId: String?
        let tty: String?
        let startedAt: TimeInterval?
    }
    static func ttyPath(_ info: proc_bsdinfo) -> String? {
        guard info.e_tdev != UInt32.max,
              let name = devname(Int32(bitPattern: info.e_tdev), S_IFCHR) else { return nil }
        return "/dev/" + String(cString: name)
    }

    private static func processIdentity(pid: Int32) -> ProcessIdentity? {
        guard pid > 0 else { return nil }
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var bytes = [UInt8](repeating: 0, count: 262_144)
        var size = bytes.count
        guard sysctl(&mib, 3, &bytes, &size, nil, 0) == 0, size > 4 else { return nil }
        let argc = Int(bytes[0]) | Int(bytes[1]) << 8 | Int(bytes[2]) << 16 | Int(bytes[3]) << 24
        guard argc > 0, argc < 4096 else { return nil }
        let strings = bytes[4..<size].split(separator: 0).map { String(decoding: $0, as: UTF8.self) }
        guard let executable = strings.first else { return nil }
        let argv = Array(strings.dropFirst().prefix(argc))
        guard
            let engine = RemoteAgentEngine.process(executable: executable, arguments: argv)
        else { return nil }
        // Extract only the terminal correlation key. Never persist/log env or argv.
        let surface = strings.dropFirst(argc + 1).first(where: { $0.hasPrefix("GHOSTTY_SURFACE_ID=") })
            .map { String($0.dropFirst("GHOSTTY_SURFACE_ID=".count)) }
        var info = proc_bsdinfo()
        let infoSize = Int32(MemoryLayout<proc_bsdinfo>.size)
        var tty: String?
        var startedAt: TimeInterval?
        if proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, infoSize) == infoSize {
            tty = ttyPath(info)
            startedAt = Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000
        }
        return .init(engine: engine, surfaceId: surface, tty: tty, startedAt: startedAt)
    }

    /// tcgetpgrp on another login session's slave TTY returns ENOTTY on macOS.
    /// The kernel process snapshot exposes that TTY's foreground group without
    /// opening it, acquiring a controlling terminal, or changing the user's job.
    static func isForeground(pid: Int32) -> Bool {
        guard pid > 0 else { return false }
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return false }
        // Group members are candidates (including wrapped CLIs). Only the job
        // leader can establish exact identity in RemoteTerminalAgentPolicy.
        return info.e_tdev != UInt32.max && info.e_tpgid > 0 && info.e_tpgid == info.pbi_pgid
    }

    private static func boundedRead(_ url: URL, maximum: Int) -> Data? {
        let descriptor = open(url.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
        guard descriptor >= 0 else { return nil }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
            info.st_size <= maximum
        else { return nil }
        guard let data = try? file.read(upToCount: maximum + 1), data.count <= maximum else { return nil }
        return data
    }
}
