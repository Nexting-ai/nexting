import XCTest
@testable import AgentControlLite

final class SessionStringsTests: XCTestCase {
    func testTaskLabelsPreserveActivityAndUnknownStatuses() {
        XCTAssertEqual(L10n.CC.subagentRosterSummary(running: 1, activity: nil),
                       L10n.isZh ? "1 个子 Agent 运行中" : "1 subagent running")
        XCTAssertEqual(L10n.CC.subagentRosterSummary(running: 2, activity: "Read(a.ts)"),
                       L10n.isZh ? "2 个子 Agent 运行中 · Read(a.ts)" : "2 subagents running · Read(a.ts)")
        XCTAssertEqual(L10n.CC.subagentStatus("new_state"), "new_state")
        XCTAssertEqual(L10n.CC.taskBlockedBy(["3", "5"]),
                       L10n.isZh ? "被 #3、#5 阻塞" : "Blocked by #3, #5")
    }

    func testReviewSummariesAndContinuationLabels() {
        XCTAssertEqual(L10n.Codex.reviewSummary(shown: 1, total: 3),
                       L10n.isZh ? "只读审核 · 显示前 1 / 3 个文件" : "Read-only review · first 1 of 3 files")
        XCTAssertEqual(L10n.Codex.reviewSummary(shown: 3, total: 3),
                       L10n.isZh ? "只读审核 · 3 个文件" : "Read-only review · 3 files")
        XCTAssertEqual(L10n.CodexTable.field(2, "Tags", continuation: true),
                       L10n.isZh ? "第 2 行 · Tags（续）" : "Row 2 · Tags (continued)")
        XCTAssertEqual(L10n.CodexTable.header(3, continuation: false),
                       L10n.isZh ? "表头 · 第 3 列" : "Header · column 3")
    }

    func testHiddenAndRemovedConnectionNamesStayDistinct() {
        typealias List = L10n.ConnectionMode.AgentList
        XCTAssertEqual(List.visibility("Test", hidden: true), L10n.isZh ? "显示 Test" : "Show Test")
        XCTAssertEqual(List.currentMode("Test", removed: true),
                       L10n.isZh ? "当前模式 · Test（已从列表移除）" : "Current mode · Test (Removed from the list)")
        XCTAssertEqual(List.currentMode("Test", removed: false),
                       L10n.isZh ? "当前模式 · Test（已隐藏）" : "Current mode · Test (Hidden)")
        XCTAssertEqual(L10n.Settings.textSizeStandard, L10n.isZh ? "标准" : "Standard")
    }

    func testDeliveryChoicesAndReaderSpecificFallbacks() {
        XCTAssertEqual(L10n.Cursor.changesCount(5), L10n.isZh ? "更改 +5" : "Changes +5")
        XCTAssertEqual(L10n.Cursor.deliveryRetry, L10n.Codex.deliveryRetry)
        XCTAssertNotEqual(L10n.Cursor.deliveryUnknown, L10n.Cursor.deliveryWaiting)
        XCTAssertEqual(L10n.Grok.attachmentLimit(3), L10n.isZh ? "最多 3 个附件" : "Up to 3 attachments")
        XCTAssertEqual(L10n.Grok.working, L10n.isZh ? "正在处理..." : "Working…")
        XCTAssertNil(L10n.Codex.sendFailureReason(nil))
        XCTAssertNil(L10n.Codex.sendFailureReason(""))
        XCTAssertEqual(L10n.Codex.sendFailureReason("Try again"), "Try again")
    }
}
