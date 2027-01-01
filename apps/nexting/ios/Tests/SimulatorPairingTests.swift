#if targetEnvironment(simulator)
import XCTest
@testable import NextingCommunity

/// Integration only. A loopback fixture pairs a disposable simulator to a
/// read-only scheduler and revokes just the grant it created. No secrets go
/// into launch arguments. No official endpoint or account is used.
@MainActor
final class SimulatorPairingTests: XCTestCase {
  func testScopedRelayAndRevocation() async throws {
    guard let address = ProcessInfo.processInfo.environment["COMMUNITY_TEST_ORIGIN"] else {
      throw XCTSkip("Requires a disposable loopback HTTPS relay")
    }
    let url = try XCTUnwrap(URL(string: address))
    guard url.scheme == "https", url.host == "127.0.0.1", url.port != nil, url.user == nil, url.password == nil,
          url.query == nil, url.fragment == nil, url.path.isEmpty else {
      XCTFail("Expected the temporary loopback relay"); return
    }
    let http = URLSession(configuration: .ephemeral)
    defer { http.invalidateAndCancel() }
    let (data, response) = try await http.data(from: url.appendingPathComponent("fixture/invite"))
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    let invitation = try XCTUnwrap(SelfHostedSessions.invitation(String(decoding: data, as: UTF8.self)))
    guard SelfHostedSessions.pairingOrigin(invitation)?.host == url.host, invitation.port == url.port else {
      XCTFail("Wrong fixture origin"); return
    }
    let t = SessionTransport(origin: url)
    defer { t.stop() }
    let grant = try await t.redeem(invitation)
    let key = "grant:" + url.absoluteString
    try SessionKeys.write(key, SessionTransport.json(grant))
    let web = try XCTUnwrap(grant["web"] as? [String: Any])
    let bridges = try XCTUnwrap(web["bridges"] as? [String: String])
    XCTAssertEqual(Array(bridges.keys), ["scheduler"])
    do {
      _ = try await t.redeem(invitation)
      XCTFail("An invitation must expire after one successful redemption")
    } catch is PairingCodeUnavailable {}
    var current: CommunityTasks?
    var events = [String]()
    let ready = expectation(description: "Authenticated task snapshot")
    let refreshed = expectation(description: "Refresh receipt for this request")
    let resumed = expectation(description: "Fresh snapshot after foreground")
    let revoked = expectation(description: "Live phone disconnected")
    var sawReady = false, sawReceipt = false, awaitingResume = false, waitingForRevocation = false
    t.event = { name, value in
      events.append(name)
      if name == "authorizationLost" && waitingForRevocation {
        waitingForRevocation = false
        revoked.fulfill()
      }
      guard let state = value as? CommunityTasks else { return }
      current = state
      if state.connected {
        XCTAssertFalse(state.canCreate)
        XCTAssertFalse(state.editable)
        if !sawReady { sawReady = true; ready.fulfill() }
        if state.notice == "confirmed" && !sawReceipt { sawReceipt = true; refreshed.fulfill() }
        if awaitingResume { awaitingResume = false; resumed.fulfill() }
      } else if state.state == "error" && !waitingForRevocation && !sawReady {
        XCTFail("Scheduler failed to connect")
      }
    }
    try await t.start(grant)
    await fulfillment(of: [ready], timeout: 20)
    guard let before = current, before.connected else {
      XCTFail("No verified snapshot. Events \(events.joined(separator: ", "))")
      return
    }
    t.action("task", before.intent("refresh"))
    await fulfillment(of: [refreshed], timeout: 12)
    let view = current?.view
    awaitingResume = true
    t.action("background")
    t.action("foreground")
    await fulfillment(of: [resumed], timeout: 20)
    XCTAssertNotEqual(current?.view, view)
    waitingForRevocation = true
    var request = URLRequest(url: url.appendingPathComponent("fixture/revoke"))
    request.httpMethod = "POST"
    let (_, removed) = try await http.data(for: request)
    XCTAssertEqual((removed as? HTTPURLResponse)?.statusCode, 200)
    await fulfillment(of: [revoked], timeout: 12)
    XCTAssertNil(try SessionKeys.read(key))
  }
}
#endif
