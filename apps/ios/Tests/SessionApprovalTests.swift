import XCTest
@testable import AgentControlLite

/// The approval sheet's data: readable lines from the session layer, the raw
/// request folded behind them, and which answer is primary.
final class SessionApprovalTests: XCTestCase {
    private func decode(_ json: String) throws -> SessionApproval {
        try JSONDecoder().decode(SessionApproval.self, from: Data(json.utf8))
    }

    func testReadableLinesDecodeAndFoldTheRawRequest() throws {
        let card = try decode(#"""
        {"id":"r","title":"Run rm -rf build","detail":"{\n  \"command\": \"rm -rf build\"\n}",
         "fields":[{"kind":"command","label":"命令","value":"rm -rf build"},
                   {"kind":"file","label":"文件","value":"build","detail":"/project/build"}],
         "buttons":["仅允许这一次","拒绝","始终允许"],"pending":false,"enabled":true,"hint":""}
        """#)
        XCTAssertEqual(card.fields.map(\.kind), ["command", "file"])
        XCTAssertEqual(card.fields[1].detail, "/project/build")
        XCTAssertTrue(card.detailFolded)
        XCTAssertEqual(card.primaryIndex, 0)
        XCTAssertFalse(card.showsComputerNote)
    }

    func testAnOlderScreenWithoutLinesStillShowsTheRequest() throws {
        let card = try decode(#"{"id":"r","title":"T","detail":"{}","buttons":["拒绝"],"pending":false,"enabled":true}"#)
        XCTAssertTrue(card.fields.isEmpty)
        XCTAssertFalse(card.detailFolded, "without lines the raw request is the content")
        XCTAssertNil(card.primaryIndex, "a refusal is never the primary answer")
        XCTAssertTrue(card.showsComputerNote)
    }

    func testAMalformedLineDropsTheLinesNotTheCard() throws {
        let card = try decode(#"{"id":"r","title":"T","detail":"","fields":[{"kind":1}],"buttons":["Yes","No"],"pending":false,"enabled":true}"#)
        XCTAssertTrue(card.fields.isEmpty)
        XCTAssertEqual(card.primaryIndex, 0)
    }

    func testRefusalsAreSecondary() {
        for label in ["拒绝", "拒绝计划", "取消请求", "Reject", "No, and tell Claude what to do differently"] {
            XCTAssertTrue(SessionApproval.isRefusal(label), label)
        }
        for label in ["仅允许这一次", "本次会话允许", "接受计划", "Yes", "Allow once"] {
            XCTAssertFalse(SessionApproval.isRefusal(label), label)
        }
    }
}
