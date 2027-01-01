import XCTest
@testable import AgentControlLite

final class SessionKeychainTests: XCTestCase {
  @MainActor func testSimulatorCanSaveReplaceAndRevokeAPairing() throws {
    let origin = try XCTUnwrap(URL(string: "https://\(UUID().uuidString).example"))
    let key = "grant:" + origin.absoluteString
    let first = SessionTransport.json(["web": ["token": "first"]])
    let second = SessionTransport.json(["web": ["token": "second"]])
    XCTAssertNil(try SessionKeys.read(key))
    // Only remove this test's synthetic grants, even when a check fails.
    addTeardownBlock { @MainActor in
      for token in ["first", "second"] {
        try SessionKeys.discardRevokedGrant(origin: origin, token: token)
      }
    }
    try SessionKeys.write(key, first)
    XCTAssertEqual(try SessionKeys.read(key), first)
    try SessionKeys.write(key, second)
    try SessionKeys.discardRevokedGrant(origin: origin, token: "first")
    XCTAssertEqual(try SessionKeys.read(key), second)
    try SessionKeys.discardRevokedGrant(origin: origin, token: "second")
    XCTAssertNil(try SessionKeys.read(key))
  }
}
