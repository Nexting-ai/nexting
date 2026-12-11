import Foundation

/// Pure presentation rules shared by the Codex transcript and compose controls.
/// Kept UIKit-free so regressions can be checked with a standalone Swift binary.
enum CodexTranscriptPresentationPolicy {
    static let fileChangeCollapsedFileLimit = 3
    static let fileChangeExpandedFileLimit = 24

    /// Card geometry scales with the in-app paper type size — same rounded
    /// multiplier as `ChatPaperTypography.spacing`, reachable from this
    /// UIKit-free file (`ChatTextScalePolicy` is Foundation-only). The
    /// standalone check binary has no `nexting_text_scale` default, so it
    /// keeps pinning standard-level geometry.
    private static func scaled(_ base: Double) -> CGFloat {
        CGFloat(ChatTextScalePolicy.scaled(base, level: ChatTextScalePolicy.currentLevel()))
    }

    static var fileChangeHeaderHeight: CGFloat { scaled(88) }
    static var fileChangeFileRowHeight: CGFloat { scaled(36) }
    static var fileChangeDisclosureHeight: CGFloat { scaled(28) }

    static func fileChangeFilesHeight(visibleFileCount: Int) -> CGFloat {
        CGFloat(max(visibleFileCount, 0)) * fileChangeFileRowHeight
    }

    /// Structural lower bound for the constraint-driven file-change card.
    /// Never let a transient Auto Layout conflict or reused stack state become
    /// the collection view's explicit, cached item height.
    static func fileChangeCardMinimumHeight(
        changeCount: Int,
        expanded: Bool
    ) -> CGFloat {
        guard changeCount > 0 else { return 0 }
        let visibleLimit = expanded
            ? fileChangeExpandedFileLimit
            : fileChangeCollapsedFileLimit
        let visibleFileCount = min(changeCount, visibleLimit)
        let showsDisclosure = expanded || changeCount > visibleFileCount
        let header = fileChangeHeaderHeight
        let separator: CGFloat = 1
        let filesTopGap: CGFloat = 10
        let fileRows = fileChangeFilesHeight(visibleFileCount: visibleFileCount)
        let disclosureTopGap: CGFloat = 6
        let disclosure = showsDisclosure ? fileChangeDisclosureHeight : 0
        let bottomInset: CGFloat = 13
        return header + separator + filesTopGap + fileRows
            + disclosureTopGap + disclosure + bottomInset
    }

    static func shouldRenderFileChange(changeCount: Int) -> Bool {
        changeCount > 0
    }

    static func modelChipLabel(_ label: String) -> String {
        var normalized = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if normalized.lowercased().hasPrefix("gpt-") {
            normalized = String(normalized.dropFirst(4))
        }
        normalized = normalized.replacingOccurrences(of: "-", with: " ")
        return String(normalized.prefix(3))
    }
}

/// Language ownership for Codex-only activity chrome. A present Desktop locale
/// wins; old Bridges that omit it retain the phone-language fallback.
enum CodexActivityLocalePolicy {
    static func usesChinese(
        sourceLocale: String?,
        phoneIsChinese: Bool
    ) -> Bool {
        guard let locale = sourceLocale?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
              !locale.isEmpty else {
            return phoneIsChinese
        }
        return locale.hasPrefix("zh")
    }
}

/// UIKit's persistent work view owns intrinsic height above the session controls.
/// The transcript must never insert a duplicate synthetic work row.
enum CodexWorkingStatusPlacement {
    static let host = "above-compose"
    static let statusSitsAboveSessionCard = true
    static let lineHeight: CGFloat = 0
    static func shouldPaintInTranscriptBody() -> Bool { false }
    static func shouldPaintInAboveCompose(isWorking: Bool) -> Bool { isWorking }
    static func extraReservedHeight(isWorking: Bool) -> CGFloat { 0 }
}

/// One paper row's live flags. Kept primitive so the standalone policy
/// check can lock Confirming shimmer / 已处理 without the full session model.
enum CodexLivePaperKind: Equatable {
    case user
    case queuedUser
    case assistant
    case reasoningSummary
    case other
}

struct CodexLivePaperRow: Equatable {
    var kind: CodexLivePaperKind
    var isStreaming: Bool
}

/// Runtime activity never makes committed prose streaming. Only the newest
/// actual stream may own a cursor; the newest visible activity owns the sweep.
/// Queued future user messages are not part of the current activity timeline.
enum CodexLivePaperPolicy {
    static func apply(
        rows: [CodexLivePaperRow],
        activityActive: Bool
    ) -> [CodexLivePaperRow] {
        let lastUser = rows.lastIndex { $0.kind == .user } ?? -1
        let latestActivity = rows.lastIndex { $0.kind != .queuedUser }
        return rows.enumerated().map { index, row in
            var next = row
            let ownsActivity = activityActive && index > lastUser && index == latestActivity
            switch row.kind {
            case .reasoningSummary:
                next.isStreaming = false // The native work-display projection owns the sweep.
            case .assistant:
                next.isStreaming = ownsActivity && row.isStreaming
            default:
                break
            }
            return next
        }
    }
}

/// `status: idle` may settle phone-send `isWorking` and stream buffers.
/// It must not wipe a still-active `activity_status` — that is the official
/// working-row / Confirming sweep source.
enum CodexLiveActivityResetPolicy {
    static func shouldClearActivityState(
        fromStatusIdle: Bool,
        activityStillActive: Bool
    ) -> Bool {
        if activityStillActive { return false }
        return fromStatusIdle
    }
}

/// When the pinned live line is on. In-flight phone turn or Mac
/// `activity_status` keeps it up even if Confirming / a command / streaming
/// text is already on paper. JSONL history never turns this on by itself.
enum CodexWorkingRowPolicy {
    static func shouldShow(
        activityActive: Bool,
        phoneTurnInFlight: Bool,
        shapeWorking: Bool,
        lastIsVoicePending: Bool
    ) -> Bool {
        if activityActive { return true }
        if lastIsVoicePending && !phoneTurnInFlight { return false }
        return phoneTurnInFlight || shapeWorking
    }
}

/// Working-box lifetime. Live Desktop `activity_status` is the source; JSONL
/// is completed history and never turns this on by itself.
enum CodexWorkingStatusLifecycle {
    static func shouldShow(
        activityActive: Bool,
        shouldShowWorkingRow: Bool
    ) -> Bool {
        activityActive || shouldShowWorkingRow
    }

    static func shouldHide(
        activityActive: Bool,
        shouldShowWorkingRow: Bool,
        sessionStopped: Bool
    ) -> Bool {
        sessionStopped || (!activityActive && !shouldShowWorkingRow)
    }
}

/// Older-page slot above the oldest painted row. A broken hop 2 still shows
/// loading / failed — it must not look like the transcript starts here.
enum CodexOlderPagePresentation {
    enum Slot: Equatable {
        case hidden
        case hint
        case loading
        case failed
    }

    /// A tail window saved as `startIndex = 0` still has older rows when the
    /// authoritative total is larger than the cached count.
    static func recoverStartIndex(
        cachedStart: Int,
        cachedCount: Int,
        knownTotal: Int?
    ) -> Int {
        if cachedStart > 0 { return cachedStart }
        guard let total = knownTotal, cachedCount > 0, cachedCount < total else {
            return max(0, cachedStart)
        }
        return total - cachedCount
    }

    static func hasOlder(committedStart: Int) -> Bool {
        committedStart > 0
    }

    static func shouldShowSlot(hasOlder: Bool, isLoadingOlder: Bool) -> Bool {
        hasOlder || isLoadingOlder
    }

    static func slot(
        hasOlder: Bool,
        isLoadingOlder: Bool,
        failed: Bool
    ) -> Slot {
        if isLoadingOlder { return .loading }
        if failed && hasOlder { return .failed }
        if hasOlder { return .hint }
        return .hidden
    }
}
