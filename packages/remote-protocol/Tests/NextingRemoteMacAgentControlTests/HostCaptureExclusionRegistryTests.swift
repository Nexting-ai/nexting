import XCTest
@testable import NextingRemoteMac

final class HostCaptureExclusionRegistryTests: XCTestCase {
    func testOwnersMergeAndNeverOverwriteEachOther() {
        let registry = HostCaptureExclusionRegistry()
        registry.set([1, 2])
        registry.set([9], for: HostCaptureExclusionRegistry.agentIndicatorOwner)
        XCTAssertEqual(registry.windowIDs, [1, 2, 9])
        registry.set([])
        XCTAssertEqual(registry.windowIDs, [9], "clearing the privacy covers keeps the indicator excluded")
        registry.set([3])
        registry.set([], for: HostCaptureExclusionRegistry.agentIndicatorOwner)
        XCTAssertEqual(registry.windowIDs, [3])
        XCTAssertEqual(registry.windowIDs(for: HostCaptureExclusionRegistry.privacyOwner), [3])
    }
}
