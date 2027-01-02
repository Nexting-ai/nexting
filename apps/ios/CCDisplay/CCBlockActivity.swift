import Foundation

/// Decide which tool rows are still running and whether the transcript needs a separate indicator.
enum CCBlockActivity {
    static func shapeTail(_ blocks: [CCBlock]) -> CCBlock? {
        blocks.last(where: { CCEntryPresentation.attachmentOwnerId($0.id) == nil }) ?? blocks.last
    }

    /// tool_use rows after the last tool_result are still executing while the
    /// turn is live; inert history never animates.
    static func applyActivity(_ blocks: [CCBlock], active: Bool, localUserIds: Set<String>) -> (blocks: [CCBlock], shapeWorking: Bool, activity: String?) {
        guard active, let last = shapeTail(blocks) else { return (blocks, false, nil) }
        if last.kind == .user,
           CCWorkingRowPolicy.trailingUserBubbleIsLocal(
               failed: last.failed, isLocalPending: localUserIds.contains(last.id)) {
            return (blocks, false, nil)
        }
        var out = blocks
        var activity: String?
        let lastResultIdx = out.lastIndex(where: { $0.kind == .toolResult })
        for i in out.indices where out[i].kind == .toolUse {
            if lastResultIdx == nil || i > lastResultIdx! {
                out[i].isRunning = true
                activity = out[i].toolName
            }
        }
        let shapeWorking = last.kind != .assistant && last.kind != .system && last.kind != .voicePending
        return (out, shapeWorking, activity)
    }

    static func shouldShowWorkingRow(blocks: [CCBlock], isWorking: Bool, shapeWorking: Bool) -> Bool {
        guard isWorking || shapeWorking else { return false }
        guard let last = shapeTail(blocks) else { return true }
        if last.kind == .user && last.failed { return false }
        switch last.kind {
        case .assistant: return !last.isStreaming
        case .thinking, .voicePending: return false
        case .toolUse: return !last.isRunning
        default: return true
        }
    }
}
