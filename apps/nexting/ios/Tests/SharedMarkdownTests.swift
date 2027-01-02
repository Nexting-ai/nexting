import UIKit
import XCTest
@testable import NextingCommunity

final class SharedMarkdownTests: XCTestCase {
  func testCodeFencesKeepUnicodeOffsetsAndPartialInput() throws {
    let input = "前👩🏽‍💻\n```swift\nlet x = 1\n```\n后\n```js\npartial"
    let parts = PaperMarkdownSyntax.splitCodeBlocks(input)
    XCTAssertEqual(parts.map(\.content), ["前👩🏽‍💻\n", "let x = 1\n", "\n后\n```js\npartial"])
    XCTAssertEqual(parts.map(\.isCodeBlock), [false, true, false])
    XCTAssertEqual(parts.map(\.language), [nil, "swift", nil])
    let untyped = try XCTUnwrap(PaperMarkdownSyntax.splitCodeBlocks("```\na\n```").first)
    XCTAssertNil(untyped.language)
    XCTAssertTrue(untyped.isCodeBlock)
    XCTAssertEqual(PaperMarkdownSyntax.parseListItem("17. 后"), "后")
    XCTAssertEqual(PaperMarkdownSyntax.parseListItem("- 前"), "前")
    XCTAssertEqual(PaperMarkdownSyntax.parseListItem("* 🧪"), "🧪")
    for plain in ["v1. item", "1.", "1.2", ". item", "**bold**"] {
      XCTAssertNil(PaperMarkdownSyntax.parseListItem(plain))
    }
  }

  @MainActor func testCopyPayloadAndCacheBelongToTheirSurface() throws {
    let markdown = "Heading\n```swift\nlet x = 1\n```"
    let codex = PaperMarkdownRenderer.codex
    let cursor = PaperMarkdownRenderer.cursor
    for (owner, other, prefix) in [(codex, cursor, "nexting"), (cursor, codex, "agentcontrol.cursor")] {
      let text = owner.render(markdown, isStreaming: true)
      let location = try XCTUnwrap(text.string.range(of: "Copy"))
      let offset = NSRange(location, in: text.string).location
      let attrs = text.attributes(at: offset, effectiveRange: nil)
      XCTAssertEqual(attrs[.init(prefix + ".codePayload")] as? String, "let x = 1")
      XCTAssertEqual(attrs[.init(prefix + ".codeHeader")] as? Bool, true)
      XCTAssertNotNil(attrs[.init(prefix + ".codeBlock")])
      XCTAssertNil(attrs[other.codeBlockAttribute])
      XCTAssertNil(attrs[other.codePayloadAttribute])
      let link = try XCTUnwrap(attrs[.link] as? URL)
      XCTAssertEqual(owner.codeBlockContent(for: link), "let x = 1")
      XCTAssertNil(other.codeBlockContent(for: link))
      XCTAssertNil(owner.codeBlockContent(for: try XCTUnwrap(URL(string: "https://example.org"))))
      owner.purgeCachedRenders()
      XCTAssertEqual(owner.render(markdown, isStreaming: true).string, text.string)
    }
  }

  @MainActor func testSharedInlineContentKeepsLinksAndDropsImageMarkup() throws {
    let line = "**One** `two` [link](https://example.org/three) ![alt](https://example.org/image)"
    for text in [PaperMarkdownRenderer.codex.render(line, isStreaming: true),
                 PaperMarkdownRenderer.cursor.render(line), CCMarkdownNSRenderer.render(line)] {
      XCTAssertEqual(text.string.trimmingCharacters(in: .whitespacesAndNewlines), "One two link")
      let link = try XCTUnwrap(text.string.range(of: "link"))
      let attrs = text.attributes(at: NSRange(link, in: text.string).location, effectiveRange: nil)
      XCTAssertEqual((attrs[.link] as? URL)?.absoluteString, "https://example.org/three")
      let code = try XCTUnwrap(text.string.range(of: "two"))
      XCTAssertNotNil(text.attribute(.backgroundColor, at: NSRange(code, in: text.string).location, effectiveRange: nil))
    }
  }
}
