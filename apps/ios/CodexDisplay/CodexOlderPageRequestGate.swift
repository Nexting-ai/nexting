import Foundation

struct CodexOlderPageRequestGate {
    private var isUserScrolling = false
    private var requestedDuringGesture = false

    mutating func beginUserScroll() {
        isUserScrolling = true
        requestedDuringGesture = false
    }

    mutating func endDragging(willDecelerate: Bool) {
        if !willDecelerate { isUserScrolling = false }
    }

    mutating func endDecelerating() {
        isUserScrolling = false
    }

    mutating func cancelUserScroll() {
        isUserScrolling = false
        requestedDuringGesture = false
    }

    mutating func shouldRequest(hasOlder: Bool, visibleItem: Int, total: Int) -> Bool {
        guard isUserScrolling, !requestedDuringGesture, hasOlder, total > 0,
              visibleItem >= max(0, total - 4)
        else { return false }
        requestedDuringGesture = true
        return true
    }
}
