import XCTest
@testable import AgentControlLite

final class SessionLinkStatusTests: XCTestCase {
  private func status(_ state: String, relay: String = "connected", computer: String = "online", failures: Int = 0,
                      reconnects: Int = 0, phoneOnline: Bool = true, content: Bool = true) -> SessionLinkStatus {
    SessionLinkStatus(state: state, link: SessionLink(relay: relay, computer: computer, syncFailures: failures, reconnects: reconnects),
                      phoneOnline: phoneOnline, computer: "Mac", hasContent: content, zh: true)
  }
  func testReadyHasNoBarAndGreenDot() {
    let ready = status("ready")
    XCTAssertNil(ready.bar)
    XCTAssertEqual(ready.dot, .live)
    XCTAssertEqual(ready.phoneLink.value, "已连接")
    XCTAssertEqual(ready.computerLink.value, "已同步")
  }
  func testSyncingIsAQuietLineNotAnError() {
    let syncing = status("synchronizing")
    XCTAssertEqual(syncing.bar?.text, "正在同步…")
    XCTAssertEqual(syncing.bar?.tappable, false)
    XCTAssertEqual(syncing.dot, .working)
    XCTAssertFalse(syncing.readFailure)
  }
  func testInterruptedNeedsTwoRealFailuresAndIsTappable() {
    XCTAssertEqual(status("synchronizing", failures: 1).bar?.tappable, false)
    let interrupted = status("synchronizing", failures: 1, reconnects: 1)
    XCTAssertEqual(interrupted.bar?.text, "实时同步已断开，正在重试 · 点按立即重连")
    XCTAssertEqual(interrupted.bar?.tappable, true)
  }
  func testComputerOfflineComesFromTheRelayNotATimeout() {
    let offline = status("offline", computer: "offline")
    XCTAssertEqual(offline.dot, .down)
    XCTAssertEqual(offline.bar?.text, "Mac 已离线 · 显示的是上次内容")
    XCTAssertEqual(offline.computerLink.value, "电脑已离线")
    // The relay itself unreachable is not "computer offline".
    let unreachable = status("offline", relay: "offline", computer: "unknown", reconnects: 1)
    XCTAssertNotEqual(unreachable.dot, .down)
    XCTAssertEqual(unreachable.computerLink.value, "等待中转确认")
  }
  func testPhoneOfflineDimsAndExplains() {
    let offline = status("offline", relay: "offline", computer: "unknown", phoneOnline: false)
    XCTAssertTrue(offline.dimmed)
    XCTAssertEqual(offline.bar?.text, "网络不可用 · 恢复后自动更新")
    XCTAssertEqual(offline.phoneLink.value, "手机网络不可用")
  }
  func testReadFailureOnlyWithoutAnythingSavedToShow() {
    XCTAssertTrue(status("error", content: false).readFailure)
    XCTAssertFalse(status("error", content: true).readFailure)
    XCTAssertFalse(status("synchronizing", content: false).readFailure)
  }
  func testCopyNeverCallsTheComputerAServer() {
    for state in ["ready", "synchronizing", "offline", "error", "connecting"] {
      for computer in ["online", "offline", "preparing", "unknown"] {
        let value = status(state, computer: computer, failures: 2, content: false)
        for text in [value.bar?.text ?? "", value.phoneLink.value, value.computerLink.value, value.computerLink.title] {
          XCTAssertFalse(text.contains("服务器"), text)
        }
      }
    }
  }
}
