import Highlightr
import UIKit
import os

/// One JavaScriptCore context per renderer. A render can prepare its other
/// content in parallel, including while another thread is highlighting code.
struct PaperCodeHighlighter: Sendable {
    private let highlightLock: OSAllocatedUnfairLock<Highlightr>

    init?() {
        guard let engine = Highlightr() else { return nil }
        engine.setTheme(to: "github")
        highlightLock = OSAllocatedUnfairLock(uncheckedState: engine)
    }

    func highlight(_ trimmed: String, language: String?) -> NSAttributedString? {
        highlightLock.withLockUnchecked { engine in
            autoreleasepool {
                let highlightr = engine
                var result: NSAttributedString?
                _ = ObjCExceptionCatcher.catchException {
                    result = highlightr.highlight(trimmed, as: language, fastRender: true)
                }
                return result
            }
        }
    }
}
