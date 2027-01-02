import SwiftUI
import UIKit
import XCTest
@testable import AgentControlLite

final class SharedRendererTests: XCTestCase {
    func testConcurrentHighlightsKeepTheRightSourceText() throws {
        let renderer = try XCTUnwrap(PaperCodeHighlighter())
        let finished = expectation(description: "each call returns its own text")
        finished.expectedFulfillmentCount = 16
        for index in 0..<16 {
            DispatchQueue.global().async {
                let code = "let sample\(index) = \(index)"
                let result = renderer.highlight(code, language: "swift")
                XCTAssertEqual(result?.string, code)
                finished.fulfill()
            }
        }
        wait(for: [finished], timeout: 15)
    }

    @MainActor
    func testReviewOnlyShowsTheDiffWhenItHasContent() {
        func measure(_ diff: String) -> CGFloat {
            let view = CursorReviewDetails(
                additions: 2, deletions: 1, files: ["Sources/Feature.swift"], diff: diff
            ) { Image(systemName: $0) }
            let host = UIHostingController(rootView: VStack { view })
            return host.sizeThatFits(in: CGSize(width: 320, height: 1000)).height
        }
        let empty = measure("")
        XCTAssertGreaterThan(empty, 0)
        XCTAssertGreaterThan(measure("- a\n+ b\n+ c"), empty)
    }

    @MainActor
    func testMissingAndInvalidImageDataUseTheHostPlaceholder() {
        func showsPlaceholder(_ data: Data?) -> Bool {
            var used = false
            let preview = CursorArtifactPreview(imageData: data) {
                used = true
                return Text("Image unavailable")
            }
            let host = UIHostingController(rootView: preview)
            let size = host.sizeThatFits(in: CGSize(width: 300, height: 200))
            XCTAssertGreaterThan(size.height, 0)
            return used
        }
        XCTAssertTrue(showsPlaceholder(nil))
        XCTAssertTrue(showsPlaceholder(Data([0, 1])))
        let image = UIGraphicsImageRenderer(size: CGSize(width: 100, height: 50)).pngData { context in
            UIColor.blue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 100, height: 50))
        }
        XCTAssertFalse(showsPlaceholder(image))
    }
}
