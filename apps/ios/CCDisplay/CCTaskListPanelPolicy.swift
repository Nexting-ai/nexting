import Foundation

/// Composer-adjacent Claude Code task plan. This is live work, not a recap.
/// Keep the derived list cached; only the overlay's visibility is gated here.
enum CCTaskListPanelPolicy {
    /// Matches the idle official TUI: the overlay exists while something is
    /// still pending or in progress, and is gone once every remaining item
    /// is completed (or the list is empty).
    static func shouldShow(_ list: CCTodoList?) -> Bool {
        guard let items = list?.items else { return false }
        return items.contains { !$0.isCompleted }
    }
}
