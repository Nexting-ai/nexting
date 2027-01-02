import UIKit
import XCTest
@testable import AgentControlLite

final class CCTranscriptTextLayoutTests: XCTestCase {
    @MainActor private func text(_ value: String, bold: Bool = false) -> NSAttributedString {
        NSAttributedString(string: value, attributes: [
            .font: UIFont.systemFont(ofSize: 16, weight: bold ? .bold : .regular),
            .foregroundColor: UIColor.label,
        ])
    }

    @MainActor func testEditsMatchFreshTextAcrossComposedCharactersAndStyleChanges() {
        let view = CCTranscriptTextView()
        view.configureTranscriptDefaults()
        let expected = CCTranscriptTextView()
        expected.configureTranscriptDefaults()
        let prefix = String(repeating: "Line 世界 ", count: 43)
        let examples = [
            text(""), text("first"), text("other"), text("o"), text(""),
            text(prefix), text(prefix + "A ▌"), text(prefix + "A\u{301} ▌"),
            text(prefix + "👨‍👨‍👧‍👧 ▌"), text(prefix + "👨‍👨‍👦‍👦 ▌"),
            text(prefix + "🧪"), text(prefix + "🧫"), text(prefix + "𠮷\r\n"),
            text(prefix + "𠮷\r\nثاني"), text(prefix + "𠮷\r\nثاني", bold: true),
            text(prefix + "𠮷\r\nثاني 末尾"), text("first\nsecond"), text("first\n"),
            text("🇩🇪🇯🇵"), text("🇩🇪🇯🇵🇨🇦"), text(""), text("last"),
        ]
        for next in examples {
            CCIncrementalText.apply(next, to: view)
            expected.attributedText = next
            XCTAssertTrue(view.attributedText.isEqual(to: expected.attributedText))
            XCTAssertEqual(Array(view.text.utf16), Array(next.string.utf16))
        }
    }

    @MainActor func testSizingPreservesInputAndUsesTheConfiguredRow() {
        final class Host: UIView, CCHeightCaching {
            var heights: [String: CGFloat] = ["visible": 79]
            func ccCachedHeight(for id: String) -> CGFloat? { heights[id] }
            func ccSetCachedHeight(_ h: CGFloat, for id: String) { heights[id] = h }
        }
        let host = Host()
        let cell = CCAssistantCell(frame: CGRect(x: 0, y: 0, width: 300, height: 1))
        host.addSubview(cell)
        cell.cacheId = "visible"
        let attrs = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: 4, section: 0))
        attrs.frame = CGRect(x: 10, y: 20, width: 300, height: 1)
        attrs.zIndex = 4
        let fitted = cell.preferredLayoutAttributesFitting(attrs)
        XCTAssertEqual(fitted.frame.height, 79)
        XCTAssertEqual(fitted.frame.width, 300)
        XCTAssertEqual(fitted.zIndex, 4)
        XCTAssertEqual(fitted.indexPath, attrs.indexPath)
        XCTAssertEqual(attrs.frame.height, 1)
        cell.cacheId = "second"
        cell.configure(CCBlock(id: "second", kind: .assistant, text: "Some text", isError: false, streamKey: nil))
        let next = cell.preferredLayoutAttributesFitting(attrs)
        XCTAssertGreaterThan(next.frame.height, 1)
        XCTAssertEqual(host.heights["second"], next.frame.height)
        XCTAssertEqual(host.heights["visible"], 79)
    }

    @MainActor func testReusedReplyMatchesAFreshCellAfterStreamingAndTables() {
        let attrs = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: 0, section: 0))
        for width in [CGFloat(300), 645] {
            let frame = CGRect(x: 0, y: 0, width: width, height: 1)
            attrs.frame = frame
            let cell = CCAssistantCell(frame: frame)
            for (index, value) in ["", "one", "one two", "one two\n三", "| A | B |\n| --- | --- |\n| 1 | 2 |",
                                   "ordinary | text", String(repeating: "A longer answer ", count: 30)].enumerated() {
                var block = CCBlock(id: "a", kind: .assistant, text: value, isError: false, streamKey: nil)
                block.isStreaming = index < 4
                block.statsLine = index.isMultiple(of: 2) ? "1 s" : nil
                cell.configure(block)
                let fresh = CCAssistantCell(frame: frame)
                fresh.configure(block)
                XCTAssertEqual(cell.preferredLayoutAttributesFitting(attrs).frame.height,
                               fresh.preferredLayoutAttributesFitting(attrs).frame.height, accuracy: 0.01)
            }
        }
    }

    @MainActor func testSingleLineAppendEditsOnlyTheChangedTailAndRetainsSelection() {
        let view = CCTranscriptTextView()
        view.configureTranscriptDefaults()
        let prefix = String(repeating: "one long paragraph ", count: 20)
        view.attributedText = text(prefix + "old ▌")
        let selection = NSRange(location: 10, length: 6)
        view.selectedRange = selection
        let next = text(prefix + "new answer ▌")
        CCIncrementalText.apply(next, to: view)
        XCTAssertTrue(view.attributedText.isEqual(to: next))
        XCTAssertEqual(view.selectedRange, selection)
    }

    @MainActor func testSameTextCanChangeStyleBeforeTheEditedSuffix() {
        let view = CCTranscriptTextView()
        view.configureTranscriptDefaults()
        view.attributedText = text("ordinary first line\npartial")
        let restyled = NSMutableAttributedString(attributedString: text("ordinary first line\npartial answer"))
        restyled.addAttribute(.foregroundColor, value: UIColor.systemRed, range: NSRange(location: 0, length: 8))
        CCIncrementalText.apply(restyled, to: view)
        XCTAssertTrue(view.attributedText.isEqual(to: restyled))
        CCIncrementalText.apply(restyled, to: view)
        XCTAssertTrue(view.attributedText.isEqual(to: restyled))
    }

    @MainActor func testSelectionBelongsToOneReplyEvenWhenAReusedCellShowsTheSameText() throws {
        func findText(in view: UIView) -> CCTranscriptTextView? {
            if let text = view as? CCTranscriptTextView { return text }
            for child in view.subviews {
                if let found = findText(in: child) { return found }
            }
            return nil
        }
        let frame = CGRect(x: 0, y: 0, width: 375, height: 100)
        let cell = CCAssistantCell(frame: frame)
        let prefix = String(repeating: "common words ", count: 5)
        var block = CCBlock(id: "first", kind: .assistant, text: prefix, isError: false, streamKey: nil)
        block.isStreaming = true
        cell.configure(block)
        let view = try XCTUnwrap(findText(in: cell.contentView))
        let selection = NSRange(location: 3, length: 4)
        view.selectedRange = selection
        block.text += "more"
        cell.configure(block)
        XCTAssertEqual(view.selectedRange, selection)
        var other = CCBlock(id: "second", kind: .assistant, text: block.text, isError: false, streamKey: nil)
        other.isStreaming = true
        cell.configure(other)
        XCTAssertEqual(view.selectedRange.length, 0)
        view.selectedRange = selection
        cell.prepareForReuse()
        cell.configure(other)
        XCTAssertEqual(view.selectedRange.length, 0)
    }

    @MainActor func testStreamingTableAndCommittedReplyKeepTheSameRows() throws {
        let value = "# Header\n| A | B |\n| --- | --- |\n| 甲 | 🧪 |\n**tail**"
        for streaming in [true, false, true] {
            let result = CCMarkdownNSRenderer.transcriptSegments(value, isStreaming: streaming)
            guard result.count == 3, case .text(let head) = result[0],
                  case .table(let rows) = result[1], case .text(let tail) = result[2] else {
                return XCTFail("Expected heading, table and text")
            }
            XCTAssertEqual(head.string, "Header")
            XCTAssertEqual(rows, [["A", "B"], ["甲", "🧪"]])
            XCTAssertEqual(tail.string, streaming ? "tail ▌" : "tail")
        }
        let link = CCMarkdownNSRenderer.transcript("[sample](https://example.org)", streaming: false)
        let url = try XCTUnwrap(link.attribute(.link, at: 0, effectiveRange: nil) as? URL)
        XCTAssertEqual(url.absoluteString, "https://example.org")
    }

    @MainActor func testCodeActionReturnsOnlyTheBodyForItsOwnURLScheme() throws {
        let value = CCMarkdownNSRenderer.transcript("```\nbody\n```", streaming: false)
        let copy = (value.string as NSString).range(of: "Copy")
        guard copy.location != NSNotFound else { return XCTFail("Missing code action") }
        let link = try XCTUnwrap(value.attribute(.link, at: copy.location, effectiveRange: nil) as? URL)
        XCTAssertEqual(link.scheme, "agentcontrol-copy")
        XCTAssertEqual(CCMarkdownNSRenderer.codeBlockContent(for: link), "body")
        var unrelated = try XCTUnwrap(URLComponents(url: link, resolvingAgainstBaseURL: false))
        unrelated.scheme = "https"
        XCTAssertNil(CCMarkdownNSRenderer.codeBlockContent(for: try XCTUnwrap(unrelated.url)))
    }
}
