import SwiftUI
import XCTest
@testable import AgentControlLite

final class SessionPresentationTests: XCTestCase {
    func testMarkersHideFromPaperAndOnlyTheLastMarkerCanIdentifyASend() {
        let quoted = "first <!-- nexting-send:old-1 --> quoted"
        let combined = quoted + "\n👋\n<!--nexting-send:new-2--> \n"
        XCTAssertNil(NextingSendMarker.trailingId(in: quoted))
        XCTAssertNil(NextingSendMarker.trailingId(in: "<!-- nexting-send:bad id -->"))
        XCTAssertEqual(NextingSendMarker.trailingId(in: combined), "new-2")
        XCTAssertEqual(NextingSendMarker.strip(combined), "first  quoted\n👋")
        XCTAssertEqual(NextingSendMarker.strip("<!--nexting-send:old-1-->"), "")
    }

    func testTitlesNormalizeWhitespaceAndClipOnlyCompleteCharacters() {
        XCTAssertEqual(NextingChatSessionPolicy.clipTitle("  \t\n "), "")
        XCTAssertEqual(NextingChatSessionPolicy.clipTitle(" \nOne \t two "), "One two")
        XCTAssertEqual(NextingChatSessionPolicy.clipTitle("👨‍👩‍👦你好", max: 2), "👨‍👩‍👦你…")
        XCTAssertEqual(NextingChatSessionPolicy.clipTitle("a b", max: 2), "a…")
        XCTAssertEqual(NextingChatSessionPolicy.clipTitle(String(repeating: "字", count: 40)).count, 40)
    }

    func testTranscriptStatisticsRequireEvidence() {
        let start = Date(timeIntervalSince1970: 100)
        XCTAssertNil(ChatTranscriptFormatting.statsLine(tokens: nil, started: nil, finished: nil))
        XCTAssertNil(ChatTranscriptFormatting.statsLine(tokens: nil, started: start, finished: start.addingTimeInterval(-5)))
        XCTAssertEqual(ChatTranscriptFormatting.statsLine(tokens: 999, started: nil, finished: start), "↓ 999 tokens")
        XCTAssertEqual(ChatTranscriptFormatting.statsLine(tokens: 1200, started: start, finished: start.addingTimeInterval(1.6)), "↓ 1.2k tokens · 2s")
        XCTAssertEqual(ChatTranscriptFormatting.compactedText(tokens: nil, items: nil, isZh: false), "Codex compacted context")
        XCTAssertEqual(ChatTranscriptFormatting.compactedText(tokens: "4k", items: 3, isZh: true), "Codex 已压缩上下文 · 4k · 3 条上下文")
    }

    func testTranscriptKindsAndAttachmentIdentity() {
        XCTAssertNil(CCEntryPresentation.kind("thinking", text: "  \n", subtype: nil))
        XCTAssertNil(CCEntryPresentation.kind("system", text: nil, subtype: "other"))
        XCTAssertNil(CCEntryPresentation.kind("unknown", text: "hi", subtype: nil))
        XCTAssertEqual(CCEntryPresentation.kind("system", text: nil, subtype: "turn_aborted"), .system)
        XCTAssertEqual(CCEntryPresentation.kind("thinking", text: "why", subtype: nil), .thinking)
        let id = CCEntryPresentation.attachmentBlockId(entryId: "a#att1", offset: 3)
        XCTAssertEqual(id, "a#att1#att3")
        XCTAssertEqual(CCEntryPresentation.attachmentOwnerId(id), "a#att1")
        XCTAssertNil(CCEntryPresentation.attachmentOwnerId("a#attfile"))
        XCTAssertEqual(CCEntryPresentation.userBubbleText(text: "  ", files: [], placeholder: "picture"), "picture")
        XCTAssertEqual(CCEntryPresentation.userBubbleText(text: " about \n", files: ["a.txt", nil], placeholder: "picture"),
                       "about\n\n📎 a.txt\n📎 file")
    }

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
