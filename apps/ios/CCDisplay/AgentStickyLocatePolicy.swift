import Foundation

/// Which user turn the locate bar shows. The reading midpoint owns the
/// bar. Tap locates that same question. Missing older context stays
/// unknown instead of substituting a newer prompt below.
enum AgentStickyLocatePolicy {
    /// Codex evaluates all loaded user boundaries. Missing older context stays
    /// unknown instead of substituting a question below the reading midpoint.
    static func readingUserId(userIdsOldestFirst: [String], passedMidpoint: Set<String>, hasOlder: Bool) -> String? {
        userIdsOldestFirst.last(where: { passedMidpoint.contains($0) })
            ?? (hasOlder ? nil : userIdsOldestFirst.first)
    }

    /// `userIdsOldestFirst` is conversation order. `aboveMidpoint` only
    /// includes currently measurable (visible) user turns.
    static func pinnedUserId(
        userIdsOldestFirst: [String],
        aboveMidpoint: [String: Bool]
    ) -> String? {
        guard !userIdsOldestFirst.isEmpty else { return nil }
        if aboveMidpoint.isEmpty { return nil }

        if let current = userIdsOldestFirst.last(where: { aboveMidpoint[$0] == true }) {
            return current
        }

        guard let newestMeasured = userIdsOldestFirst.last(where: { aboveMidpoint[$0] != nil }),
              let index = userIdsOldestFirst.firstIndex(of: newestMeasured)
        else { return nil }
        if index > 0 { return userIdsOldestFirst[index - 1] }
        return newestMeasured
    }

    /// Bar must stay up during a long tool turn: no measurable user
    /// bubble still pins the latest prompt instead of hiding.
    static func displayPinnedUserId(
        userIdsOldestFirst: [String],
        aboveMidpoint: [String: Bool]
    ) -> String? {
        if let pinned = pinnedUserId(
            userIdsOldestFirst: userIdsOldestFirst,
            aboveMidpoint: aboveMidpoint)
        {
            return pinned
        }
        return userIdsOldestFirst.last
    }

    /// Tap walks to the previous user prompt. The oldest turn locates itself.
    static func tapTargetId(
        pinnedId: String?,
        userIdsOldestFirst: [String]
    ) -> String? {
        guard let pinnedId,
              let index = userIdsOldestFirst.firstIndex(of: pinnedId)
        else { return userIdsOldestFirst.last }
        if index > 0 { return userIdsOldestFirst[index - 1] }
        return pinnedId
    }

    /// Flipped transcript: larger contentY is higher on screen; `visualTopY`
    /// is `frame.maxY` and `bottomInset` is `contentInset.top`.
    /// Unflipped: smaller Y is higher; `visualTopY` is `frame.minY`.
    static func isAtOrAboveMidpoint(
        visualTopY: Double,
        contentOffsetY: Double,
        viewportHeight: Double,
        bottomInset: Double,
        flipped: Bool = true
    ) -> Bool {
        if flipped {
            let center = contentOffsetY + (viewportHeight + bottomInset) / 2
            return visualTopY + 0.5 >= center
        }
        let center = contentOffsetY + max(0, viewportHeight - max(0, bottomInset)) / 2
        return visualTopY <= center + 0.5
    }
}
