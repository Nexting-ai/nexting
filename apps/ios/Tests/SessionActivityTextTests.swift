import XCTest
@testable import AgentControlLite

/// The run/Stop line comes from the shared session protocol in English.
final class SessionActivityTextTests: XCTestCase {
  func testChineseShowsTheRunLineInChinese() {
    XCTAssertEqual(L10n.activityZh("Working…"), "工作中…")
    XCTAssertEqual(L10n.activityZh("Finished"), "已完成")
    XCTAssertEqual(L10n.activityZh("Stopped"), "已停止")
    XCTAssertEqual(L10n.activityZh("Waiting for your response"), "等待你的回复")
    XCTAssertEqual(L10n.activityZh("Stop refused: not accepted"), "停止被拒绝：not accepted")
  }

  func testAnEarlierUnconfirmedStopIsKeptAfterTheCurrentState() {
    let suffix = "Earlier Stop remains unconfirmed; check this conversation on your computer."
    XCTAssertEqual(L10n.activityZh("Working… " + suffix), "工作中… 之前的停止仍未确认，请在电脑上查看这条会话。")
    XCTAssertEqual(L10n.activityZh(suffix), "之前的停止仍未确认，请在电脑上查看这条会话。")
  }

  func testUnknownTextIsShownUnchanged() {
    XCTAssertEqual(L10n.activityZh("电脑尚未确认。"), "电脑尚未确认。")
  }

  func testHistoryFailuresReadInChinese() {
    let busy = "Could not load history (acp_session_busy). Your displayed messages are kept. Try Refresh again."
    XCTAssertEqual(L10n.historyZh(busy), "这个会话正在电脑上运行，结束后可刷新查看最新内容。已显示的内容会保留。")
    XCTAssertEqual(L10n.historyZh("Could not load history (unavailable). Your displayed messages are kept. Try Refresh again."),
                   "没能读取历史（unavailable）。已显示的内容会保留，请稍后刷新。")
    XCTAssertNil(L10n.historyZh("电脑尚未确认。"))
  }
}
