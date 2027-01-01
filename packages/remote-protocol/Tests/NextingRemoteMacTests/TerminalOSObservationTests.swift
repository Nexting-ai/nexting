#if os(macOS)
import CoreGraphics
import Foundation
import XCTest
@testable import NextingRemoteMac

final class TerminalOSObservationTests: XCTestCase {
    private let auditID = "kCGSSessionAuditIDKey"
    private let screenLocked = "CGSSessionScreenIsLocked"
    private let console: [String: Any] = [
        kCGSessionUserIDKey as String: 501, "kCGSSessionAuditIDKey": 101,
        kCGSessionOnConsoleKey as String: true, kCGSessionLoginDoneKey as String: true,
    ]

    private func observe(
        _ session: [String: Any]?, users: [[String: Any]]? = nil, locked: Any? = false,
        uid: uid_t = 501, securitySession: UInt32? = 101
    ) -> TerminalOSObservation {
        var properties: [String: Any] = ["IOConsoleUsers": users ?? [console]]
        properties["IOConsoleLocked"] = locked
        return TerminalOSObserver.observation(session, uid: uid, securitySession: securitySession, consoleProperties: properties, now: 1)
    }

    func testConsoleWithoutLegacyConsoleSetCanStartWithKnownLockState() {
        let unlocked = observe(console)
        XCTAssertTrue(unlocked.available)
        XCTAssertEqual(unlocked.session, "101")
        XCTAssertEqual(unlocked.lock, .unlocked)
        XCTAssertEqual(observe(console, locked: true).lock, .locked)
    }

    func testOnlyTheLoggedInCallerSessionCanStart() {
        XCTAssertFalse(observe(nil).available)
        XCTAssertFalse(observe(console, uid: 0).available)
        XCTAssertFalse(observe(console, uid: 502).available)
        XCTAssertFalse(observe(console, securitySession: nil).available)
        XCTAssertFalse(observe(console, securitySession: 102).available)
        var input = console
        input[kCGSessionOnConsoleKey as String] = false
        XCTAssertFalse(observe(input).available)
        input = console
        input[kCGSessionLoginDoneKey as String] = 1
        XCTAssertFalse(observe(input).available)
        input = console
        input[auditID] = 101.5
        XCTAssertFalse(observe(input).available)
    }

    func testUnknownConsoleEvidenceNeverBecomesUnlocked() {
        for invalid in [nil, 0, "false", NSNull()] as [Any?] {
            XCTAssertEqual(observe(console, locked: invalid).lock, .unknown)
        }
        XCTAssertEqual(observe(console, users: []).lock, .unknown)
        XCTAssertEqual(observe(console, users: [console, console]).lock, .unknown)
        var other = console
        other[auditID] = 102
        XCTAssertEqual(observe(console, users: [other]).lock, .unknown)
        other = console
        other[kCGSessionUserIDKey as String] = 502
        XCTAssertEqual(observe(console, users: [other]).lock, .unknown)
        for invalid: Any in [0, "false", NSNull()] {
            var malformed = console
            malformed[screenLocked] = invalid
            XCTAssertEqual(observe(malformed).lock, .unknown)
            XCTAssertEqual(observe(console, users: [malformed]).lock, .unknown)
        }
    }

    func testExplicitSessionLockTakesPrecedenceOverTheConsoleFlag() {
        var locked = console
        locked[screenLocked] = true
        XCTAssertEqual(observe(locked).lock, .locked)
        XCTAssertEqual(observe(console, users: [locked]).lock, .locked)
        var unlocked = console
        unlocked[screenLocked] = false
        XCTAssertEqual(observe(unlocked, users: [unlocked], locked: true).lock, .locked)
    }
}
#endif
