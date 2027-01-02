import XCTest

final class AppVersionTests: XCTestCase {
    func testAppCarriesVersionAndBuild() throws {
        for key in ["CFBundleShortVersionString", "CFBundleVersion"] {
            let value = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: key) as? String, key)
            XCTAssertFalse(value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, key)
            XCTAssertFalse(value.contains("$("), key)
        }
    }
}
