import AppKit
import ApplicationServices
import Carbon
import Darwin
import Foundation
import NextingRemoteProtocol

/// An explicit user operation, never a periodic probe. No permissions are
/// requested and no application is launched, activated, patched or resumed.
public actor HostCodexSessionResolver {
    public static let shared = HostCodexSessionResolver()
    private var busy = false
    private var copyRouteCache: (path: String, inode: ino_t, mtime: timespec, size: off_t, ok: Bool)?

    /// The resolver's final internal step, for fixed-vocabulary diagnostics.
    public typealias Attempt = (context: RemoteAgentContext?, step: String)

    public func read(
        context: RemoteAgentContext,
        isCurrent: @Sendable () async -> Bool
    ) async -> Attempt {
        guard !busy else {
            HostDiag.log("agent resolution codex outcome=busy")
            return (.init(engine: context.engine, sourceDeviceId: context.sourceDeviceId,
                          displayId: context.displayId, surfaceId: context.surfaceId, resolutionFailure: .busy), "busy")
        }
        busy = true
        // The copy/restore window must never reach remote clipboard sync.
        let suppression = HostClipboardSuppression.begin()
        defer {
            busy = false
            HostClipboardSuppression.end(suppression)
        }
        return await readAttempt(context: context, isCurrent: isCurrent,
                                 deadline: .now.advanced(by: RemoteCodexIdentityPolicy.copyBudget),
                                 allowsFreshAttempt: true, expectedWindow: nil)
    }

    private func readAttempt(
        context: RemoteAgentContext,
        isCurrent: @Sendable () async -> Bool,
        deadline: ContinuousClock.Instant,
        allowsFreshAttempt: Bool,
        expectedWindow: AXUIElement?
    ) async -> Attempt {
        let began = ContinuousClock.now
        var outcome = "ineligible"
        defer {
            let duration = began.duration(to: .now)
            let ms = duration.components.seconds * 1000 + duration.components.attoseconds / 1_000_000_000_000_000
            HostDiag.log("agent resolution codex outcome=\(outcome) elapsedMs=\(ms)")
        }
        func failed() -> Attempt {
            let reason: RemoteAgentResolutionFailure
            switch outcome {
            case "busy": reason = .busy
            case "cancelled", "not_current", "foreground_not_codex", "foreground_pid_changed",
                 "input_or_focus_changed", "window_changed": reason = .targetChanged
            case "unsupported_copy_route", "shortcut_overridden_or_unreadable",
                 "unsupported_keyboard_layout", "shortcut_unavailable": reason = .unsupported
            case "request_expired_before_shortcut_check", "request_expired_before_copy", "timeout_or_cancelled": reason = .timedOut
            case "ineligible", "window_unavailable", "clipboard_unavailable", "copy_route_unavailable": reason = .unavailable
            default: reason = .unconfirmed
            }
            return (.init(engine: context.engine, sourceDeviceId: context.sourceDeviceId,
                          displayId: context.displayId, surfaceId: context.surfaceId, resolutionFailure: reason), outcome)
        }
        guard context.engine == .codex, context.sessionId == nil,
              context.surfaceId.hasPrefix("app-"),
              let display = UInt32(context.displayId), AXIsProcessTrusted()
        else { return failed() }
        guard let observedPID = Int32(context.surfaceId.dropFirst(4)), observedPID > 0,
              context.surfaceId == "app-\(observedPID)" else { return failed() }
        // A restarted process is a new target. Never relabel its session with an old PID.
        // The Codex desktop app shows "ChatGPT" in the menu bar; its bundle is com.openai.codex.
        outcome = "foreground_not_codex"
        guard let foreground = await Self.currentForegroundApp() else { return failed() }
        outcome = "foreground_pid_changed"
        guard foreground.pid == observedPID else { return failed() }
        outcome = "cancelled"
        guard !Task.isCancelled else { return failed() }
        outcome = "not_current"
        guard await isCurrent() else { return failed() }
        let appURL = foreground.url
        let activePID = foreground.pid
        outcome = "copy_route_unavailable"
        guard let supportsCopy = supportsCopyRoute(at: appURL, deadline: deadline) else { return failed() }
        outcome = "unsupported_copy_route"
        guard supportsCopy else { return failed() }
        outcome = "request_expired_before_shortcut_check"
        guard !Task.isCancelled, ContinuousClock.now < deadline, await isCurrent() else { return failed() }
        outcome = "shortcut_overridden_or_unreadable"
        guard Self.defaultShortcutIsAvailable(pid: activePID) else { return failed() }
        outcome = "unsupported_keyboard_layout"
        guard Self.supportedKeyboardLayout() else { return failed() }
        outcome = "window_unavailable"
        guard let window = Self.focusedWindow(pid: activePID, display: display) else { return failed() }
        if let expectedWindow, !CFEqual(window, expectedWindow) {
            outcome = "window_changed"; return failed()
        }
        outcome = "clipboard_unavailable"
        guard let backup = Self.snapshotClipboard() else { return failed() }
        outcome = "request_expired_before_copy"
        guard await isCurrent(), !Task.isCancelled, ContinuousClock.now < deadline else { return failed() }
        outcome = "input_or_focus_changed"
        guard let current = await Self.currentForegroundApp(),
              current.url == appURL, current.pid == activePID,
              Self.noHeldInput(), NSPasteboard.general.changeCount == backup.revision
        else { return failed() }
        guard let beforeCopy = Self.focusedWindow(pid: activePID, display: display), CFEqual(window, beforeCopy) else {
            outcome = "window_changed"; return failed()
        }

        let board = NSPasteboard.general
        var ownedReply: (revision: Int, text: String)?
        defer {
            // Best effort only: changeCount has no compare-and-swap operation.
            // In particular never undo a later user's copy on cancellation.
            if let reply = ownedReply {
                Self.restoreIfUnchanged(backup, replyRevision: reply.revision, replyText: reply.text, to: board)
            }
        }
        outcome = "shortcut_unavailable"
        guard Self.postCopyShortcut(pid: activePID) else { return failed() }
        outcome = "timeout_or_cancelled"
        let started = ContinuousClock.now
        var receipt = RemoteCodexClipboardReceipt(initialRevision: backup.revision)
        var globalRetrySent = false
        while !Task.isCancelled, ContinuousClock.now < deadline {
            guard await isCurrent(), !Task.isCancelled else { return failed() }
            let revision = board.changeCount
            var text: String?
            if revision != backup.revision {
                // Only plain text from this time window; never transmit other
                // clipboard formats or the user's original clipboard data.
                guard let value = board.string(forType: .string), value.utf8.count <= 128,
                      board.changeCount == revision else { return failed() }
                text = value
                if ownedReply == nil, revision == backup.revision + 1,
                   RemoteCodexCopyPolicy.sessionId(in: value) != nil {
                    ownedReply = (revision, value)
                }
            }
            let elapsed = started.duration(to: .now)
            let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
            switch receipt.observe(revision: revision, text: text, elapsed: seconds) {
            case .waiting: break
            case .rejected:
                // Diagnose competing writes versus an invalid/mutating reply without
                // recording clipboard contents, session IDs, or absolute revisions.
                let delta = revision.subtractingReportingOverflow(backup.revision)
                let changeCount = delta.overflow ? "overflow" : String(delta.partialValue)
                HostDiag.log("agent resolution codex clipboard rejected reason=\(receipt.rejectionReason ?? "unknown") revisionDelta=\(changeCount) canonicalLink=\(text.flatMap(RemoteCodexCopyPolicy.sessionId(in:)) != nil) globalRetry=\(globalRetrySent)")
                outcome = "clipboard_reply_rejected"
                // Some desktop builds broadcast the first copy to several mounted
                // headers. Never accept the last link from that burst. Perform at
                // most one new copy, in the SAME admission/deadline and window.
                if allowsFreshAttempt, !globalRetrySent, receipt.permitsFreshAttempt,
                   let text,
                   await Self.clipboardStayedQuiet(board, revision: revision, text: text,
                                                  deadline: deadline, isCurrent: isCurrent),
                   let current = await Self.currentForegroundApp(),
                   current.url == appURL, current.pid == activePID, Self.noHeldInput(),
                   let retryWindow = Self.focusedWindow(pid: activePID, display: display),
                   CFEqual(window, retryWindow) {
                    HostDiag.log("agent resolution codex fresh attempt after cold clipboard burst")
                    outcome = "cold_burst_retried"
                    return await readAttempt(context: context, isCurrent: isCurrent,
                                             deadline: deadline, allowsFreshAttempt: false,
                                             expectedWindow: window)
                }
                return failed()
            case .resolved(let id):
                guard let current = await Self.currentForegroundApp(),
                      current.url == appURL, current.pid == activePID,
                      board.changeCount == revision, await isCurrent(),
                      !Task.isCancelled else { return failed() }
                guard let afterCopy = Self.focusedWindow(pid: activePID, display: display), CFEqual(window, afterCopy) else {
                    outcome = "window_changed"; return failed()
                }
                outcome = "resolved"
                return (.init(engine: .codex, sourceDeviceId: context.sourceDeviceId,
                              displayId: context.displayId, surfaceId: context.surfaceId, sessionId: id), outcome)
            }
            // Electron builds occasionally ignore a PID-targeted key event
            // even while the app is frontmost. Retry once through the normal
            // HID tap after a short quiet window, rechecking the same app and
            // held-input state first. This is still a single explicit copy
            // operation; never send both events back-to-back.
            if !globalRetrySent, revision == backup.revision, seconds >= 0.35,
               let current = await Self.currentForegroundApp(),
               current.url == appURL, current.pid == activePID, Self.noHeldInput(),
               let retryWindow = Self.focusedWindow(pid: activePID, display: display), CFEqual(window, retryWindow) {
                globalRetrySent = true
                _ = Self.postCopyShortcutGlobally()
            }
            do { try await Task.sleep(for: .milliseconds(20)) } catch { return failed() }
        }
        return failed()
    }

    /// A named pasteboard can exercise this without reading the user's clipboard
    /// or invoking another app. Churn, cancellation and expiry fail closed.
    static func clipboardStayedQuiet(
        _ board: NSPasteboard, revision: Int, text: String,
        deadline: ContinuousClock.Instant,
        isCurrent: @Sendable () async -> Bool
    ) async -> Bool {
        let until = ContinuousClock.now.advanced(by: .milliseconds(100))
        while !Task.isCancelled, ContinuousClock.now < deadline {
            guard await isCurrent(), !Task.isCancelled, ContinuousClock.now < deadline,
                  board.changeCount == revision, board.string(forType: .string) == text,
                  board.changeCount == revision else { return false }
            if ContinuousClock.now >= until { return true }
            do { try await Task.sleep(for: .milliseconds(20)) } catch { return false }
        }
        return false
    }

    private static func currentForegroundApp() async -> (pid: Int32, url: URL)? {
        await MainActor.run {
            guard let app = NSWorkspace.shared.frontmostApplication,
                  app.bundleIdentifier == "com.openai.codex"
            else { return nil }
            guard let url = app.bundleURL else { return nil }
            return (app.processIdentifier, url)
        }
    }

    private func supportsCopyRoute(at url: URL, deadline: ContinuousClock.Instant) -> Bool? {
        let began = ContinuousClock.now
        var outcome = "unreadable"
        defer {
            let elapsed = began.duration(to: .now)
            let ms = elapsed.components.seconds * 1000 + elapsed.components.attoseconds / 1_000_000_000_000_000
            HostDiag.log("agent resolution codex catalog outcome=\(outcome) elapsedMs=\(ms)")
        }
        let path = url.appendingPathComponent("Contents/Resources/app.asar").path
        let fd = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size > 0 else { return nil }
        if let cache = copyRouteCache, cache.path == path, cache.inode == info.st_ino,
           cache.mtime.tv_sec == info.st_mtimespec.tv_sec, cache.mtime.tv_nsec == info.st_mtimespec.tv_nsec,
           cache.size == info.st_size {
            outcome = "cached"
            return cache.ok
        }
        let result = HostCodexCopyCatalog.supportsCopy(fileSize: UInt64(info.st_size), isCurrent: {
            !Task.isCancelled && ContinuousClock.now < deadline
        }, read: { offset, count in
            var bytes = [UInt8](repeating: 0, count: count)
            let length = pread(fd, &bytes, count, off_t(offset))
            return length == count ? Data(bytes) : nil
        })
        guard let ok = result else { outcome = "cancelled_or_unreadable"; return nil }
        // Do not publish/cache a result if auto-update replaced or changed the
        // archive during this read. The next explicit attempt reads it afresh.
        var after = stat(), current = stat()
        guard fstat(fd, &after) == 0, stat(path, &current) == 0,
              after.st_ino == info.st_ino, current.st_ino == info.st_ino,
              after.st_size == info.st_size, current.st_size == info.st_size,
              after.st_mtimespec.tv_sec == info.st_mtimespec.tv_sec,
              after.st_mtimespec.tv_nsec == info.st_mtimespec.tv_nsec,
              current.st_mtimespec.tv_sec == info.st_mtimespec.tv_sec,
              current.st_mtimespec.tv_nsec == info.st_mtimespec.tv_nsec,
              !Task.isCancelled, ContinuousClock.now < deadline else { outcome = "changed_or_expired"; return nil }
        copyRouteCache = (path, info.st_ino, info.st_mtimespec, info.st_size, ok)
        outcome = ok ? "supported" : "unsupported"
        return ok
    }

    private static func noHeldInput() -> Bool {
        let modifiers: CGEventFlags = [.maskCommand, .maskAlternate, .maskControl, .maskShift]
        return !(0..<128).contains { CGEventSource.keyState(.combinedSessionState, key: CGKeyCode($0)) }
            && CGEventSource.flagsState(.combinedSessionState).intersection(modifiers).isEmpty
            && !CGEventSource.buttonState(.combinedSessionState, button: .left)
            && !CGEventSource.buttonState(.combinedSessionState, button: .right)
            && !CGEventSource.buttonState(.combinedSessionState, button: .center)
    }

    private static func supportedKeyboardLayout() -> Bool {
        guard let input = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
              let raw = TISGetInputSourceProperty(input, kTISPropertyInputSourceID) else { return false }
        let id = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
        // The physical L key below is valid only for these audited layouts.
        return ["com.apple.keylayout.ABC", "com.apple.keylayout.US"].contains(id)
    }

    private static func postCopyShortcut(pid: Int32) -> Bool {
        guard let source = CGEventSource(stateID: .privateState),
              let down = CGEvent(keyboardEventSource: source, virtualKey: 37, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: 37, keyDown: false) else { return false }
        down.flags = [.maskCommand, .maskAlternate]
        up.flags = [.maskCommand, .maskAlternate]
        // A PID target avoids sending the shortcut to another application if
        // OS focus changes. The foreground app is revalidated with the reply.
        down.postToPid(pid)
        up.postToPid(pid)
        return true
    }

    private static func postCopyShortcutGlobally() -> Bool {
        guard let source = CGEventSource(stateID: .privateState),
              let down = CGEvent(keyboardEventSource: source, virtualKey: 37, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: 37, keyDown: false) else { return false }
        down.flags = [.maskCommand, .maskAlternate]
        up.flags = [.maskCommand, .maskAlternate]
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        return true
    }

    private static func focusedWindow(pid: Int32, display: UInt32) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.15)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let window = unsafeDowncast(value, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(window, 0.15)
        var position: CFTypeRef?
        var size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &size) == .success,
              let position, let size, CFGetTypeID(position) == AXValueGetTypeID(),
              CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &dimensions),
              CGDisplayBounds(display).contains(CGRect(origin: point, size: dimensions)) else { return nil }
        return window
    }

    struct ClipboardBackup {
        let revision: Int
        let items: [[NSPasteboard.PasteboardType: Data]]
    }

    static func snapshotClipboard(_ board: NSPasteboard = .general) -> ClipboardBackup? {
        func decline(_ reason: String) -> ClipboardBackup? {
            // Fixed reasons only: no clipboard types, values, paths or revisions.
            HostDiag.log("agent resolution codex clipboard backup outcome=declined reason=\(reason)")
            return nil
        }
        let revision = board.changeCount
        let items = board.pasteboardItems ?? []
        guard items.count <= 32 else { return decline("item_limit") }
        // Universal Clipboard can advertise these alternate text encodings
        // without materializing them. A valid UTF-8 representation preserves
        // the text; missing file/image/custom data must still fail closed.
        let textAliases: Set<NSPasteboard.PasteboardType> = [
            .init("com.apple.traditional-mac-plain-text"), .init("public.utf16-plain-text"),
            .init("com.trolltech.anymime.text--plain"),
        ]
        var snapshot: [[NSPasteboard.PasteboardType: Data]] = []
        var bytes = 0
        var omittedAliases = 0
        for item in items {
            guard !item.types.isEmpty, item.types.count <= 64 else { return decline("format_limit") }
            var values: [NSPasteboard.PasteboardType: Data] = [:]
            var missingAliases = 0
            for type in item.types {
                guard let data = item.data(forType: type) else {
                    guard textAliases.contains(type) else { return decline("unreadable_format") }
                    missingAliases += 1
                    continue
                }
                bytes += data.count
                guard bytes <= 16_777_216 else { return decline("byte_limit") }
                values[type] = data
            }
            if missingAliases > 0 {
                guard let text = values[.string], String(data: text, encoding: .utf8) != nil else {
                    return decline("missing_utf8_fallback")
                }
            }
            omittedAliases += missingAliases
            snapshot.append(values)
        }
        guard board.changeCount == revision else { return decline("clipboard_changed") }
        if omittedAliases > 0 {
            HostDiag.log("agent resolution codex clipboard backup outcome=preserved missingTextAliases=\(omittedAliases) items=\(items.count) bytes=\(bytes)")
        }
        return .init(revision: revision, items: snapshot)
    }

    static func restoreIfUnchanged(_ backup: ClipboardBackup, replyRevision: Int,
                                   replyText: String, to board: NSPasteboard) {
        guard board.changeCount == replyRevision, board.string(forType: .string) == replyText,
              board.changeCount == replyRevision else { return }
        let items = backup.items.map { values in
            let item = NSPasteboardItem()
            for (type, data) in values { item.setData(data, forType: type) }
            return item
        }
        board.clearContents()
        if !items.isEmpty { _ = board.writeObjects(items) }
    }

    private static func defaultShortcutIsAvailable(pid: Int32) -> Bool {
        // Read only CODEX_HOME from the actual desktop process. The remote host
        // may have a different environment. Never log argv or environment.
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var bytes = [UInt8](repeating: 0, count: 262_144)
        var size = bytes.count
        guard sysctl(&mib, 3, &bytes, &size, nil, 0) == 0, size > 4 else { return false }
        let argc = Int(bytes[0]) | Int(bytes[1]) << 8 | Int(bytes[2]) << 16 | Int(bytes[3]) << 24
        guard argc > 0, argc < 4096 else { return false }
        var cursor = 4
        while cursor < size, bytes[cursor] != 0 { cursor += 1 } // executable
        while cursor < size, bytes[cursor] == 0 { cursor += 1 } // kernel padding
        for _ in 0..<argc { // preserve empty argv entries when locating env
            guard cursor < size else { return false }
            while cursor < size, bytes[cursor] != 0 { cursor += 1 }
            cursor += 1
        }
        guard cursor <= size else { return false }
        let environment = bytes[cursor..<size].split(separator: 0).map { String(decoding: $0, as: UTF8.self) }
        let custom = environment.first { $0.hasPrefix("CODEX_HOME=") }.map { String($0.dropFirst(11)) }
        let home: URL
        if let custom, !custom.isEmpty {
            guard custom.hasPrefix("/"), custom.utf8.count <= 4096 else { return false }
            home = URL(fileURLWithPath: custom, isDirectory: true)
        } else {
            home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".codex")
        }
        let path = home.appendingPathComponent("keybindings.json").path
        let fd = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { return errno == ENOENT }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size <= 65_536,
              let data = try? file.read(upToCount: 65_537), data.count <= 65_536 else { return false }
        return RemoteCodexCopyPolicy.allowsDefaultShortcut(keymap: data)
    }
}
