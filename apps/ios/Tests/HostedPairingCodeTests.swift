import XCTest
@testable import AgentControlLite

/// Vector produced by the relay's `generateComputerIdentity` / `computerIdFor`
/// (packages/relay/src/identity.ts): the phone must derive the same computer id.
final class HostedPairingCodeTests: XCTestCase {
  private let identity = "Vyh7/AHnpAeMCW8WuqmkvVZP0FShaBHQNDlElu8TAkA="
  private let computerId = "IRmduwv4_oqoWljc"
  private let cc = "MCowBQYDK2VuAyEAsGTHfD5Ok0AiRagXm3lPPMbss07qJZ2K6ukkbsZq4m4="
  private let codex = "MCowBQYDK2VuAyEAg4G7qgQeWvZUyVnWIYYE0LEyuQHSAr4WBWTrBC0cnU4="

  private func payload(origin: String, _ patch: (inout [String: Any]) -> Void) -> String {
    var payload: [String: Any] = ["v": 2, "origin": origin, "computerId": computerId, "identityPublicKey": identity,
                                  "bridgeKeys": ["cc": cc, "codex": codex], "invite": String(repeating: "A", count: 43),
                                  "secret": String(repeating: "S", count: 43)]
    patch(&payload)
    return HostedPairingCode.base64URLEncode(try! JSONSerialization.data(withJSONObject: payload))
  }
  private func code(origin: String = "https://relay.example.com", _ patch: (inout [String: Any]) -> Void = { _ in }) -> URL {
    URL(string: "nexting-agent-control-oss://pair?v2=" + payload(origin: origin, patch))!
  }

  func testDerivesTheRelayComputerId() {
    XCTAssertEqual(HostedPairingCode.computerId(Data(base64Encoded: identity)!), computerId)
  }
  func testParsesAValidCode() throws {
    let parsed = try XCTUnwrap(HostedPairingCode.parse(code()))
    XCTAssertEqual(parsed.computerId, computerId)
    XCTAssertEqual(parsed.bridgeKeys, ["cc": cc, "codex": codex])
    XCTAssertEqual(parsed.invite.count, 43)
    XCTAssertNotNil(SelfHostedSessions.invitation(code().absoluteString))
    XCTAssertEqual(SelfHostedSessions.pairingOrigin(code())?.absoluteString, "https://relay.example.com")
  }
  func testRejectsInconsistentOrUnsafeCodes() {
    XCTAssertNil(HostedPairingCode.parse(code { $0["computerId"] = "AAAAAAAAAAAAAAAA" }), "id not derived from the key")
    XCTAssertNil(HostedPairingCode.parse(code { $0["bridgeKeys"] = ["cc": "AAAA"] }), "bridge key is not X25519 SPKI")
    XCTAssertNil(HostedPairingCode.parse(code { $0["bridgeKeys"] = ["mail": self.cc] }), "unknown engine")
    XCTAssertNil(HostedPairingCode.parse(code { $0["bridgeKeys"] = [String: String]() }), "no pinned key")
    XCTAssertNil(HostedPairingCode.parse(code { $0["invite"] = "short" }))
    XCTAssertNil(HostedPairingCode.parse(code { $0["v"] = 1 }))
    XCTAssertNil(HostedPairingCode.parse(code { $0.removeValue(forKey: "secret") }), "no approval secret")
    let https = URL(string: "https://relay.example.com/#pair=v2." + payload(origin: "https://relay.example.com") { _ in })!
    XCTAssertNil(HostedPairingCode.parse(https), "the code with its secret is never accepted as an https link")
    XCTAssertNil(SelfHostedSessions.invitation(https.absoluteString))
    XCTAssertNil(HostedPairingCode.parse(URL(string: "nexting-agent-control-oss://other?v2=" + payload(origin: "https://relay.example.com") { _ in })!))
    XCTAssertNil(HostedPairingCode.parse(code(origin: "http://relay.example.com")), "relay origin must be https")
    XCTAssertNil(HostedPairingCode.parse(code(origin: "https://test-hosted-relay.nexting.ai")), "production host without hosted allowance")
  }
  func testOriginAllowsOnlyTheConfiguredHostedHost() {
    let hosted = URL(string: "https://test-hosted-relay.nexting.ai/")!
    XCTAssertFalse(SelfHostedSessions.isOrigin(hosted, hostedHost: ""))
    XCTAssertTrue(SelfHostedSessions.isOrigin(hosted, hostedHost: "test-hosted-relay.nexting.ai"))
    XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://nexting.ai/")!, hostedHost: "test-hosted-relay.nexting.ai"))
    XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://app.pinclaw.ai/")!, hostedHost: "test-hosted-relay.nexting.ai"))
    XCTAssertTrue(SelfHostedSessions.isOrigin(URL(string: "https://example.trycloudflare.com/")!))
    // Nexting's product hosts stay refused even when a build names one as its hosted relay.
    for host in ["nexting.ai", "api.nexting.ai", "bridge.nexting.ai", "media.nexting.ai", "pinclaw.ai", "api.pinclaw.ai", "bridge.pinclaw.ai", "media.pinclaw.ai"] {
      XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://\(host)/")!, hostedHost: host), host)
    }
  }
  func testOriginAllowsOneLabelUnderTheTunnelZone() {
    let zone = "zone.nexting.ai"
    XCTAssertTrue(SelfHostedSessions.isOrigin(URL(string: "https://k3f9x2.zone.nexting.ai/")!, hostedHost: "", tunnelZone: zone))
    XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://k3f9x2.zone.nexting.ai/")!, hostedHost: "", tunnelZone: ""), "no zone in this build")
    XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://zone.nexting.ai/")!, hostedHost: "", tunnelZone: zone), "the zone itself")
    XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://a.b.zone.nexting.ai/")!, hostedHost: "", tunnelZone: zone), "deeper names")
    XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://k3f9x2zone.nexting.ai/")!, hostedHost: "", tunnelZone: zone), "suffix without a dot")
    XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://k3f9x2.other.nexting.ai/")!, hostedHost: "", tunnelZone: zone), "another Nexting name")
    XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "http://k3f9x2.zone.nexting.ai/")!, hostedHost: "", tunnelZone: zone), "https only")
    // Nexting's product hosts stay refused even under a build's tunnel zone.
    for host in ["api.nexting.ai", "bridge.nexting.ai", "media.nexting.ai"] {
      XCTAssertFalse(SelfHostedSessions.isOrigin(URL(string: "https://\(host)/")!, hostedHost: "", tunnelZone: "nexting.ai"), host)
    }
  }
  func testSelfHostedInvitationStillAccepted() {
    XCTAssertNotNil(SelfHostedSessions.invitation("https://example.trycloudflare.com/#invite=" + String(repeating: "b", count: 43)))
    XCTAssertNil(SelfHostedSessions.invitation("https://example.trycloudflare.com/#invite=short"))
  }
  /// Vector from deploy/hosted.mjs (Node): the phone's proof must match the computer's check.
  func testPairingMacMatchesTheComputer() {
    let secret = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"
    XCTAssertEqual(HostedPairingCode.pairingMac(secret: secret, info: "nexting-agent-control phone approval v1", message: "hello"), "xfo7A6Mub6J6kAE_1zn6MpwpudHGyXIAaG_DO6lnnCk")
    XCTAssertEqual(HostedPairingCode.pairingMac(secret: secret, info: "nexting-agent-control pairing id v1", message: "").map { String($0.prefix(22)) }, "z0GUhT5TDoTZqxkQkVIy6k")
    XCTAssertNil(HostedPairingCode.pairingMac(secret: "short", info: "x", message: "y"))
  }
  func testGrantMustStayWithinThePins() throws {
    let parsed = try XCTUnwrap(HostedPairingCode.parse(code()))
    XCTAssertTrue(parsed.accepts(grantComputerId: computerId, engines: ["cc"]))
    XCTAssertTrue(parsed.accepts(grantComputerId: nil, engines: ["cc", "codex"]))
    XCTAssertFalse(parsed.accepts(grantComputerId: "BBBBBBBBBBBBBBBB", engines: ["cc"]), "another computer")
    XCTAssertFalse(parsed.accepts(grantComputerId: computerId, engines: ["cc", "cursor"]), "an Agent the code did not pin")
    XCTAssertFalse(parsed.accepts(grantComputerId: computerId, engines: []))
  }
}
