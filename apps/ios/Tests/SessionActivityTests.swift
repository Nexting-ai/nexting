import XCTest
@testable import AgentControlLite

final class SessionActivityTests: XCTestCase {
    func testCarriedAnswerTargetsTheOriginalPageAfterAnError() {
        let input = #"{"questions":[{"question":"Continue?","options":[{"label":"Yes"},{"label":"No"}]}]}"#
        let reply = #"Your questions have been answered: "Continue?"="Yes". You can now continue with these answers in mind."#
        let page = CCBlockProjection.blocks(from: [
            CCWireBlock(seq: 7, kind: "tool_use", uuid: "q", name: "AskUserQuestion", inputJson: input),
            CCWireBlock(seq: 8, kind: "tool_result", text: reply, isError: true),
        ], carry: .init())
        XCTAssertNil(page.rows.first?.askAnswers)
        XCTAssertEqual(page.carryOut.openAsk?.abs, 7)
        XCTAssertNil(page.carryOut.openAsk?.offset)
        let next = CCBlockProjection.blocks(from: [
            CCWireBlock(seq: 7, kind: "tool_use", uuid: "other", name: "Read", inputJson: "{}"),
            CCWireBlock(seq: 9, kind: "tool_result", text: reply, toolUseId: "q"),
        ], carry: page.carryOut)
        XCTAssertNil(next.rows.first?.askAnswers)
        XCTAssertEqual(next.backPatches, [.init(askAbs: 7, row: 0, answers: ["Continue?": "Yes"])])
        XCTAssertNil(next.carryOut.openAsk)
    }

    func testHiddenRowsAndToolActivityResetAtTheNextUserTurn() {
        let rows = CCBlockProjection.blocks(from: [
            CCWireBlock(seq: 0, kind: "user_text", text: "first", hiddenOnOfficialWindow: true),
            CCWireBlock(seq: 1, kind: "tool_use", name: "Read"),
            CCWireBlock(seq: 2, kind: "tool_result", text: "ok"),
            CCWireBlock(seq: 3, kind: "user_text", text: "second"),
            CCWireBlock(seq: 4, kind: "tool_use", name: "Search"),
        ], carry: .init()).rows
        XCTAssertEqual(rows.map(\.hiddenOnOfficialWindow), [true, true, true, false, false])
        let live = CCBlockActivity.applyActivity(rows, active: true, localUserIds: [])
        XCTAssertEqual(live.activity, "Search")
        XCTAssertEqual(live.blocks.filter(\.isRunning).map(\.toolName), ["Search"])
        XCTAssertFalse(CCBlockActivity.shouldShowWorkingRow(blocks: live.blocks, isWorking: true, shapeWorking: true))
        let pending = CCBlockActivity.applyActivity(Array(rows.dropLast()), active: true, localUserIds: ["history:3"])
        XCTAssertFalse(pending.shapeWorking)
        XCTAssertNil(pending.activity)
    }

    func testGroupingUsesTheReadersHistoryBounds() {
        let rows = CodexBlockProjection.blocks(from: [
            CodexWireBlock(seq: 0, kind: "tool_use", name: "codex_activity", inputJson: #"{"activity":"image_view","file":"a.png"}"#),
            CodexWireBlock(seq: 1, kind: "tool_use", name: "codex_activity", inputJson: #"{"activity":"image_view","file":"b.png"}"#),
        ]).rows
        let grouped = CodexBlockActivity.compactToolActivity(rows) { items in
            XCTAssertEqual(items.count, 2)
            return 8..<12
        }
        XCTAssertEqual(grouped.count, 1)
        XCTAssertEqual(grouped.first?.historyRange, 8..<12)
        let empty = CodexBlockActivity.compactToolActivity([]) { _ in
            XCTFail("An empty transcript has no ranges")
            return nil
        }
        XCTAssertTrue(empty.isEmpty)
    }

    func testUnknownHandoffCannotBeDiscardedOrRetried() {
        let date = Date(timeIntervalSince1970: 100)
        let local = CodexDeliveryStatus.waitingForConnection(since: date)
        let uncertain = CodexDeliveryStatus.waitingForConnection(since: date, handOffUnknown: true)
        XCTAssertNil(local.handOffUnknown)
        XCTAssertTrue(local.allowsDiscard)
        XCTAssertFalse(uncertain.allowsDiscard)
        XCTAssertFalse(uncertain.allowsRetry)
        XCTAssertEqual(uncertain.waitingSince, date)
        XCTAssertTrue(CodexDeliveryStatus.failedRetryable(reason: "offline").allowsRetry)
        XCTAssertFalse(CodexDeliveryStatus.unconfirmed(checkAgainAvailable: false).checkAgainAvailable)
    }

    func testCacheVisibilityAndUnavailableCopy() {
        let media = GrokCachePolicy.isDisplayable(state:thumbURL:url:)
        XCTAssertFalse(media("loading", "thumb", "file"))
        XCTAssertFalse(media("unavailable", nil, "file"))
        XCTAssertFalse(media("pending", "thumb", nil))
        XCTAssertFalse(media("ready", nil, nil))
        XCTAssertTrue(media("ready", "thumb", nil))
        XCTAssertTrue(media(nil, nil, "file"))
        XCTAssertEqual(GrokHistoryUserCopy.attachmentCopy(reason: "source_missing", isZh: false),
                       "The original image is no longer on this computer")
        XCTAssertEqual(GrokHistoryUserCopy.attachmentCopy(reason: "unknown", isZh: true),
                       "图片暂时无法显示")
        XCTAssertEqual(GrokTuiStatusPolicy.statusTickSeconds, 1)
    }

    func testImageReadinessRequiresLocalBytesAndFailuresWin() {
        let state = GrokHistoryRecoveryPolicy.clientMediaState
        XCTAssertEqual(state("ready", false, false), .loading)
        XCTAssertEqual(state("pending", true, false), .ready)
        XCTAssertEqual(state("ready", true, true), .unavailable)
        XCTAssertEqual(state("unknown", false, false), .pending)
        XCTAssertEqual(GrokTuiStatusPolicy.elapsedLabel(-0.5), "0s")
        XCTAssertEqual(GrokTuiStatusPolicy.lineLabel("permission_prompt"), "Action Required")
        XCTAssertNil(GrokTuiStatusPolicy.lineLabel("future"))
    }
}
