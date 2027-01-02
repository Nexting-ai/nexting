import SwiftUI
import XCTest
@testable import AgentControlLite

final class SessionPresentationTests: XCTestCase {
    func testAppearanceKeepsExistingSettingsAndFollowsSystemByDefault() {
        XCTAssertEqual(NextingAppearance.storageKey, "nexting_appearance")
        XCTAssertEqual(NextingAppearance.allCases.map(\.rawValue), ["system", "light", "dark"])
        XCTAssertNil(NextingAppearance.system.colorScheme)
        XCTAssertEqual(NextingAppearance.light.colorScheme, .light)
        XCTAssertEqual(NextingAppearance.dark.colorScheme, .dark)
    }

    func testAnswersKeepQuotedCommasAndRejectIncompleteOrReorderedQuestions() {
        let prompts = CCAskAnswers.askQuestionTexts(#"{"questions":[{"question":"Which?"},{"question":"Why?"}]}"#)
        XCTAssertEqual(prompts, ["Which?", "Why?"])
        let answer = #"Your questions have been answered: "Which?"="A, B", "Why?"=(no option selected). You can now continue with these answers in mind."#
        let expected = ["Which?": "A, B", "Why?": "(no option selected)"]
        XCTAssertEqual(CCAskAnswers.parseAskAnswers(answer, questions: prompts), expected)
        XCTAssertNil(CCAskAnswers.parseAskAnswers(answer, questions: prompts.reversed()))
        XCTAssertNil(CCAskAnswers.parseAskAnswers(answer, questions: prompts + ["Where?"]))
        XCTAssertNil(CCAskAnswers.parseAskAnswers(String(answer.dropLast()), questions: prompts))
        XCTAssertEqual(CCAskAnswers.askQuestionTexts("{}"), [])
    }

    func testCommandsReadTheOldKeyAndWriteOnlyTheCanonicalKey() throws {
        let legacy = Data(#"{"type":"search","cmd":"find file","query":"file"}"#.utf8)
        let command = try JSONDecoder().decode(CodexCommandAction.self, from: legacy)
        XCTAssertEqual(command, CodexCommandAction(type: "search", command: "find file", query: "file"))
        let encoded = try JSONEncoder().encode(command)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: String])
        XCTAssertEqual(object["command"], "find file")
        XCTAssertNil(object["cmd"])
        let both = Data(#"{"type":"list","command":"new","cmd":"old"}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(CodexCommandAction.self, from: both).command, "new")
        XCTAssertThrowsError(try JSONDecoder().decode(CodexCommandAction.self, from: Data("{}".utf8)))
    }

    func testFileChangesAcceptBothKindShapesAndPreserveRenameTargets() throws {
        let bytes = Data(#"[{"path":"old","kind":{"type":"update","move_path":"new"},"diff":"patch"},{"path":"gone","kind":"delete"}]"#.utf8)
        let changes = try JSONDecoder().decode([CodexFileUpdateChange].self, from: bytes)
        XCTAssertEqual(changes, [
            CodexFileUpdateChange(path: "old", kindType: "update", movePath: "new", diff: "patch"),
            CodexFileUpdateChange(path: "gone", kindType: "delete", diff: "")
        ])
        let encoded = try JSONEncoder().encode(changes)
        XCTAssertEqual(try JSONDecoder().decode([CodexFileUpdateChange].self, from: encoded), changes)
    }
}
