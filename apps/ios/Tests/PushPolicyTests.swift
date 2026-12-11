import XCTest
import UserNotifications
@testable import AgentControlLite

final class PushPolicyTests: XCTestCase {
  func testOnlyTheOfficialAppRegistersForRemotePush() {
    XCTAssertTrue(PushPolicy.canUseRemotePush(bundleID: "ai.nexting.opensource.sessions"))
    XCTAssertFalse(PushPolicy.canUseRemotePush(bundleID: "ai.nexting.opensource.sessions.tests"))
    XCTAssertFalse(PushPolicy.canUseRemotePush(bundleID: "dev.example.agentcontrol"))
    XCTAssertFalse(PushPolicy.canUseRemotePush(bundleID: nil))
    // A non-official build still answers the settings row truthfully.
    XCTAssertEqual(PushPolicy.status(enabled: true, authorization: .authorized, official: false, computer: "", zh: false),
                   "This build alerts only while the app runs")
  }

  func testTokenIsLowercaseHex() {
    XCTAssertEqual(PushPolicy.hex(Data([0x00, 0xab, 0x10, 0xff])), "00ab10ff")
  }

  func testEnvironmentFollowsTheSigningProfile() {
    func profile(_ aps: String) -> Data {
      Data(("garbage<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>Entitlements</key><dict>"
        + "<key>aps-environment</key><string>\(aps)</string></dict></dict></plist>trailer").utf8)
    }
    XCTAssertEqual(PushPolicy.environment(profile: nil, simulator: true), "sandbox")
    XCTAssertEqual(PushPolicy.environment(profile: nil, simulator: false), "production", "App Store and TestFlight carry no profile")
    XCTAssertEqual(PushPolicy.environment(profile: profile("development"), simulator: false), "sandbox")
    XCTAssertEqual(PushPolicy.environment(profile: profile("production"), simulator: false), "production")
  }

  func testTapRouteNeedsEngineAndSession() {
    XCTAssertEqual(PushPolicy.route(["nexting": ["v": 1, "kind": "done", "computerId": "abcd", "engine": "codex", "sessionId": "t1"]]),
                   PushRoute(engine: "codex", sessionId: "t1"))
    XCTAssertNil(PushPolicy.route(["nexting": ["kind": "done"]]))
    XCTAssertNil(PushPolicy.route(["aps": ["alert": "x"]]))
  }

  func testLocalAlertsSkipTheOpenConversationAndDeferToLockScreenPush() {
    XCTAssertFalse(PushPolicy.showLocal(viewingThatSession: true, appActive: true, remoteRegistered: false))
    XCTAssertTrue(PushPolicy.showLocal(viewingThatSession: false, appActive: true, remoteRegistered: true))
    XCTAssertTrue(PushPolicy.showLocal(viewingThatSession: true, appActive: false, remoteRegistered: false))
    XCTAssertFalse(PushPolicy.showLocal(viewingThatSession: false, appActive: false, remoteRegistered: true))
  }

  func testTextMatchesTheGatewayKeysAndOmitsTitlesWhenOff() {
    XCTAssertEqual(PushPolicy.text(kind: "done", title: "Fix login", zh: true), "「Fix login」已完成")
    XCTAssertEqual(PushPolicy.text(kind: "needs_approval", title: nil, zh: true), "需要你批准")
    XCTAssertEqual(PushPolicy.text(kind: "needs_approval", title: "  ", zh: false), "Needs your approval")
    XCTAssertEqual(PushPolicy.text(kind: "done", title: nil, zh: false), "Finished")
    XCTAssertEqual(PushPolicy.text(kind: "done", title: String(repeating: "标", count: 100), zh: true).count, 80 + 5)
    for (key, zh) in [("PUSH_DONE", "已完成"), ("PUSH_NEEDS_APPROVAL", "需要你批准")] {
      let bundle = Bundle(for: PushNotifications.self)
      let table = bundle.path(forResource: "Localizable", ofType: "strings", inDirectory: nil, forLocalization: "zh-Hans")
      XCTAssertNotNil(table, "zh-Hans alert strings ship with the app")
      XCTAssertEqual((NSDictionary(contentsOfFile: table ?? "") as? [String: String])?[key], zh)
    }
  }

  func testSettingsStatusExplainsEveryState() {
    let zh = { (computer: String, auth: UNAuthorizationStatus) in
      PushPolicy.status(enabled: true, authorization: auth, official: true, computer: computer, zh: true)
    }
    XCTAssertEqual(PushPolicy.status(enabled: false, authorization: .authorized, official: true, computer: "registered", zh: true), "已关闭")
    XCTAssertEqual(zh("registered", .authorized), "锁屏时也会提醒")
    XCTAssertEqual(zh("self_hosted", .authorized), "自建中转没有锁屏通知，App 运行时会提醒")
    XCTAssertEqual(zh("", .denied), "未允许通知，请在系统设置中打开")
    XCTAssertEqual(zh("", .notDetermined), "连上电脑后会询问是否允许")
    XCTAssertEqual(zh("unavailable", .authorized), "电脑暂时没能登记，下次连接时重试")
    XCTAssertEqual(zh("", .authorized), "等待电脑确认")
  }
}
