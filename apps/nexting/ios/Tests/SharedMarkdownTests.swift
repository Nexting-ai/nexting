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
    for (owner, other, prefix, excluded) in [
      (codex, cursor, "nexting", "agentcontrol.cursor"),
      (cursor, codex, "agentcontrol.cursor", "nexting")
    ] {
      let text = owner.render(markdown, isStreaming: true)
      let location = try XCTUnwrap(text.string.range(of: "Copy"))
      let offset = NSRange(location, in: text.string).location
      let attrs = text.attributes(at: offset, effectiveRange: nil)
      XCTAssertEqual(attrs[.init(prefix + ".codePayload")] as? String, "let x = 1")
      XCTAssertEqual(attrs[.init(prefix + ".codeHeader")] as? Bool, true)
      XCTAssertNotNil(attrs[.init(prefix + ".codeBlock")])
      XCTAssertNil(attrs[.init(excluded + ".codeBlock")])
      XCTAssertNil(attrs[.init(excluded + ".codePayload")])
      let link = try XCTUnwrap(attrs[.link] as? URL)
      XCTAssertEqual(link.scheme, "agentcontrol-copy")
      XCTAssertEqual(owner.codeBlockContent(for: link), "let x = 1")
      XCTAssertNil(other.codeBlockContent(for: link))
      XCTAssertNil(owner.codeBlockContent(for: try XCTUnwrap(URL(string: "https://example.org"))))
      owner.purgeCachedRenders()
      XCTAssertEqual(owner.render(markdown, isStreaming: true).string, text.string)
    }
  }

  @MainActor func testBodyUsesTheSurfaceSchemeAndHighlightPolicy() throws {
    let body = PaperMarkdownBody(prefix: "fixture", copyScheme: "fixture-copy")
    let markdown = "# Title\n\nName | Count\n--- | ---\nTea | 2\n\n```swift\nlet tea = 2\n```"
    var calls = 0
    let text = body.render(markdown, isStreaming: false, purpose: .transcript) { code, language in
      calls += 1
      XCTAssertEqual(language, "swift")
      XCTAssertEqual(code, "let tea = 2")
      return nil
    }
    XCTAssertEqual(calls, 1)
    XCTAssertTrue(text.string.hasPrefix("Title"))
    XCTAssertTrue(text.string.contains("Tea"))
    XCTAssertTrue(text.string.hasSuffix("let tea = 2"))
    XCTAssertFalse(text.string.contains("---"))
    let copy = try XCTUnwrap(text.string.range(of: "Copy"))
    let attrs = text.attributes(at: NSRange(copy, in: text.string).location, effectiveRange: nil)
    let url = try XCTUnwrap(attrs[.link] as? URL)
    XCTAssertEqual(url.scheme, "fixture-copy")
    XCTAssertEqual(body.codeBlockContent(for: url), "let tea = 2")
    let alternate = try XCTUnwrap(URL(string: "other-copy://" + (url.host ?? "")))
    XCTAssertNil(body.codeBlockContent(for: alternate))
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
