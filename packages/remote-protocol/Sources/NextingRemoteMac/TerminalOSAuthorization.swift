#if os(macOS)
import AppKit
import CoreGraphics
import Foundation
import IOKit
import OpenDirectory
import Darwin
import Security

public enum TerminalOSLock: String, Sendable, Codable { case locked, unlocked, unknown }
public struct TerminalOSObservation: Sendable, Equatable {
    public let owner: String
    public let session: String
    public let lock: TerminalOSLock
    public let available: Bool
    public let observedAt: TimeInterval
    public init(owner: String, session: String, lock: TerminalOSLock, available: Bool, observedAt: TimeInterval) {
        self.owner = owner; self.session = session; self.lock = lock; self.available = available; self.observedAt = observedAt
    }
}

/// Notifications trigger a fresh query; they never independently prove unlocked state.
public enum TerminalOSObserver {
    private static let auditIDKey = "kCGSSessionAuditIDKey"
    private static let screenLockedKey = "CGSSessionScreenIsLocked"

    public static func current() -> TerminalOSObservation {
        let startedAt = ProcessInfo.processInfo.systemUptime
        var sessionID: SecuritySessionId = 0
        var attributes = SessionAttributeBits()
        let status = SessionGetInfo(callerSecuritySession, &sessionID, &attributes)
        let graphicalSession = status == errSecSuccess && attributes.contains(.sessionHasGraphicAccess) && !attributes.contains(.sessionIsRoot)
        return observation(
            CGSessionCopyCurrentDictionary() as? [String: Any], uid: getuid(),
            securitySession: graphicalSession ? sessionID : nil,
            consoleProperties: readConsoleProperties(), now: startedAt
        )
    }

    static func observation(
        _ dictionary: [String: Any]?, uid: uid_t, securitySession: SecuritySessionId?,
        consoleProperties: [String: Any]?, now: TimeInterval
    ) -> TerminalOSObservation {
        let owner = String(uid)
        guard uid != 0, let sessionID = securitySession, sessionID != 0, sessionID != callerSecuritySession,
              let dictionary, isLoggedInConsole(dictionary, uid: uid, sessionID: sessionID) else {
            return .init(owner: owner, session: "unavailable", lock: .unknown, available: false, observedAt: now)
        }
        let lock = lockState(dictionary, consoleProperties: consoleProperties, uid: uid, sessionID: sessionID)
        return .init(owner: owner, session: String(sessionID), lock: lock, available: true, observedAt: now)
    }

    private static func readConsoleProperties() -> [String: Any]? {
        let root = IORegistryGetRootEntry(kIOMainPortDefault)
        guard root != IO_OBJECT_NULL else { return nil }
        defer { IOObjectRelease(root) }
        var properties: Unmanaged<CFMutableDictionary>?
        guard IORegistryEntryCreateCFProperties(root, &properties, kCFAllocatorDefault, 0) == KERN_SUCCESS else { return nil }
        return properties?.takeRetainedValue() as? [String: Any]
    }

    private static func lockState(
        _ session: [String: Any], consoleProperties: [String: Any]?, uid: uid_t, sessionID: SecuritySessionId
    ) -> TerminalOSLock {
        guard let users = consoleProperties?["IOConsoleUsers"] as? [[String: Any]],
              let consoleLocked = bool(consoleProperties?["IOConsoleLocked"]) else { return .unknown }
        let active = users.filter { bool($0[kCGSessionOnConsoleKey as String]) == true }
        guard active.count == 1, let console = active.first,
              isLoggedInConsole(console, uid: uid, sessionID: sessionID) else { return .unknown }

        // The per-session flag can be absent while unlocked. Require the
        // kernel's explicit console state for the same active login session.
        var locked = consoleLocked
        for raw in [session[screenLockedKey], console[screenLockedKey]].compactMap({ $0 }) {
            guard let screenLocked = bool(raw) else { return .unknown }
            locked = locked || screenLocked
        }
        return locked ? .locked : .unlocked
    }

    private static func isLoggedInConsole(_ session: [String: Any], uid: uid_t, sessionID: SecuritySessionId) -> Bool {
        uint32(session[kCGSessionUserIDKey as String]) == uid && uint32(session[auditIDKey]) == sessionID &&
            bool(session[kCGSessionOnConsoleKey as String]) == true && bool(session[kCGSessionLoginDoneKey as String]) == true
    }

    private static func uint32(_ raw: Any?) -> UInt32? {
        guard let value = raw as? NSNumber, CFGetTypeID(value) == CFNumberGetTypeID() else { return nil }
        return UInt32(exactly: value.doubleValue)
    }

    private static func bool(_ raw: Any?) -> Bool? {
        guard let value = raw as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return nil }
        return value.boolValue
    }
}

public enum TerminalPasswordOutcome: String, Sendable { case success, invalid, unsupported, expired }
/// Validates ONLY the current local UID's directory record. Never logs in, unlocks, spawns or changes credentials.
public struct TerminalLocalPasswordVerifier: Sendable {
    public init() {}
    public func verify(password: inout Data, expected: TerminalOSObservation) -> TerminalPasswordOutcome {
        defer { password.resetBytes(in: 0..<password.count); password.removeAll(keepingCapacity: false) }
        let before = TerminalOSObserver.current()
        guard before.available, before.lock != .unknown, before.owner == expected.owner, before.session == expected.session,
              before.lock == expected.lock, getuid() == geteuid(), getuid() != 0 else { return .expired }
        guard (1...4096).contains(password.count), let text = String(data: password, encoding: .utf8), !text.utf8.contains(0),
              let entry = getpwuid(getuid()), let namePointer = entry.pointee.pw_name else { return .unsupported }
        let username = String(cString: namePointer)
        do {
            let node = try ODNode(session: ODSession.default(), name: "/Local/Default")
            let record = try node.record(withRecordType: kODRecordTypeUsers, name: username, attributes: [kODAttributeTypeUniqueID])
            let identifiers = try record.values(forAttribute: kODAttributeTypeUniqueID) as? [String]
            guard identifiers == [String(getuid())] else { return .unsupported }
            try record.authenticationAllowed()
            try record.verifyPassword(text)
            let after = TerminalOSObserver.current()
            guard after.available, after.owner == before.owner, after.session == before.session, after.lock == before.lock else { return .expired }
            return .success
        } catch { return .invalid }
    }
}
#endif
