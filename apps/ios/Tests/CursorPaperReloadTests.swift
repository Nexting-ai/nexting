import SwiftUI
import XCTest
@testable import AgentControlLite

@MainActor
final class CursorPaperReloadTests: XCTestCase {
  private func rows(_ blocks: [CursorWireBlock]) -> [CursorTranscriptPresentation.Row] {
    let lines = blocks.map { CursorPaperLine(id: "cursor:" + $0.key, role: $0.kind, text: $0.text, block: $0) }
    return CursorTranscriptPresentation.rows(from: CursorBlockProjection.blocks(lines: lines), isZh: true)
  }
  private func reload(_ paper: CursorSessionPaperView, _ rows: [CursorTranscriptPresentation.Row]) {
    paper.reload(rows: rows, forceFollow: false, lastAssistantId: rows.last(where: { $0.kind == .assistant })?.id,
                 changesLabel: nil, hasFooter: false, footerToken: "", footer: AnyView(EmptyView()))
    paper.layoutIfNeeded()
  }

  /// Real run (Cursor, new session): the reply's last chunk and the next tool
  /// call arrived in one publication. The paper stopped there for the rest of
  /// the turn although every later render carried the new rows.
  func testAnUpdatedRowAndAnAppendedRowInOnePublicationKeepThePaperLive() {
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 700))
    let paper = CursorSessionPaperView(frame: window.bounds)
    window.addSubview(paper)
    window.isHidden = false
    let user = CursorWireBlock(key: "u", kind: "user", text: "运行 sleep 1")
    let thought = CursorWireBlock(key: "t", kind: "thought", text: "Run it")
    var reply = CursorWireBlock(key: "a", kind: "assistant", text: "我来运行这条命令", streaming: true)
    reload(paper, rows([user, thought, reply]))
    let first = paper.displayedItemCount
    XCTAssertEqual(first, paper.renderedItemCount)
    reply.text += "。"; reply.streaming = nil
    let shell = CursorWireBlock(key: "s", kind: "tool", toolName: "Shell", toolCommand: "sleep 1")
    reload(paper, rows([user, thought, reply, shell]))
    XCTAssertGreaterThan(paper.renderedItemCount, first)
    XCTAssertEqual(paper.displayedItemCount, paper.renderedItemCount)
    let done = CursorWireBlock(key: "d", kind: "assistant", text: "命令已执行。")
    reload(paper, rows([user, thought, reply, shell, done]))
    XCTAssertEqual(paper.displayedItemCount, paper.renderedItemCount, "later publications still reach the collection")
  }

  private func visibleButton(_ title: String, in view: UIView) -> Bool {
    if let button = view as? UIButton, button.title(for: .normal) == title {
      var node: UIView? = button
      while let current = node { if current.isHidden { return false }; node = current.superview }
      return true
    }
    return view.subviews.contains { visibleButton(title, in: $0) }
  }

  /// Real run (Cursor, a folder outside git): the computer's answer to the
  /// review read arrived after the reply, with no row changing. The chip
  /// that opens the review never appeared.
  func testAChangesChipArrivingAloneIsDrawn() {
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 700))
    let paper = CursorSessionPaperView(frame: window.bounds)
    window.addSubview(paper)
    window.isHidden = false
    let all = rows([CursorWireBlock(key: "u", kind: "user", text: "改 note.txt"),
                    CursorWireBlock(key: "a", kind: "assistant", text: "已改好。")])
    reload(paper, all)
    XCTAssertFalse(visibleButton(L10n.Cursor.review, in: paper))
    paper.reload(rows: all, forceFollow: false, lastAssistantId: all.last(where: { $0.kind == .assistant })?.id,
                 changesLabel: L10n.Cursor.review, hasFooter: false, footerToken: "", footer: AnyView(EmptyView()))
    paper.layoutIfNeeded()
    XCTAssertTrue(visibleButton(L10n.Cursor.review, in: paper))
  }
}
