import CoreGraphics
import XCTest
@testable import NextingRemoteMac

final class HostSystemDialogPolicyTests: XCTestCase {
    let modal = Int(CGWindowLevelForKey(.modalPanelWindow))

    func testOrder() {
        XCTAssertEqual(HostSystemDialogPolicy.needsHuman(locked: true, secureInput: true, windows: []), .screenLocked)
        XCTAssertEqual(HostSystemDialogPolicy.needsHuman(locked: false, secureInput: true, windows: []), .secureInput)
        XCTAssertEqual(HostSystemDialogPolicy.needsHuman(
            locked: false, secureInput: false,
            windows: [["kCGWindowOwnerName": "SecurityAgent", "kCGWindowLayer": modal]]), .systemDialog)
        XCTAssertEqual(HostSystemDialogPolicy.needsHuman(
            locked: false, secureInput: false,
            windows: [["kCGWindowOwnerName": "coreautha", "kCGWindowLayer": NSNumber(value: modal + 10)]]), .systemDialog)
        XCTAssertNil(HostSystemDialogPolicy.needsHuman(
            locked: false, secureInput: false, windows: [["kCGWindowOwnerName": "Figma", "kCGWindowLayer": 0]]))
        XCTAssertNil(HostSystemDialogPolicy.needsHuman(
            locked: false, secureInput: false, windows: [["kCGWindowOwnerName": "SecurityAgent", "kCGWindowLayer": 0]]))
        XCTAssertNil(HostSystemDialogPolicy.needsHuman(locked: false, secureInput: false, windows: [["junk": 1]]))
    }

    func testOwnerNames() {
        XCTAssertTrue(HostSystemDialogPolicy.ownerNames.isSuperset(of: ["SecurityAgent", "coreautha"]))
    }
}
